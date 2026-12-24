// Offline reveal only: this program never calls a model or supplies labels to the sender.
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {scoreE0} from '../src/e0.mjs';
const [run,pilot]=process.argv.slice(2);
if(!run||!pilot)throw Error('Usage: node scripts/score-deepseek-e0.mjs FINISHED_RUN PILOT_ROOT');
const j=p=>JSON.parse(readFileSync(p,'utf8')),pad=n=>String(n).padStart(2,'0');
const ix=j(join(pilot,'public/index.json'));
if(ix.length!==6)throw Error('Pilot identity/size mismatch');
const receipts=ix.map((e,i)=>{
  const r=j(join(run,pad(i+1)+'-receipt.json')),sent=j(join(run,pad(i+1)+'-intent.json'));
  if(r.gate!=='pass'||r.model_reported!=='deepseek-v4.1-flash-1017'||r.attempt!==i+1||r.token!==e.token||r.mp4_sha256!==e.mp4_sha256||r.brief_sha256!==e.brief_sha256||!r.vision?.ok||r.request_sha256!==sent.request_sha256||sent.token!==e.token||r.automatic_retries!==0)throw Error('Unverified or incomplete pilot: no reveal');
  return r;
});
const labels=j(join(pilot,'private/labels.json')),responses=receipts.map(r=>({token:r.token,mp4_sha256:r.mp4_sha256,brief_sha256:r.brief_sha256,status:'measured',rules:r.rules}));
const score=scoreE0(labels,responses),cases=receipts.map(r=>{
  const c=labels.find(x=>x.token===r.token),p=c.pixel_review,actual=r.rules.find(x=>x.id===p.rule);
  return {task:c.task,case:c.id,token:c.token,ground_truth:p.observed.verdict,predicted:actual.verdict,reason:actual.reason,frame:actual.frame??null,rule:p.rule,
    image_tokens:r.vision.provider_image_tokens??null,rules_unknown:r.rules.filter(x=>x.verdict==='unknown').map(x=>x.id)};
});
const tally=Object.fromEntries(['pass','fail'].map(t=>[t,Object.fromEntries(['pass','fail','unknown'].map(v=>[v,cases.filter(c=>c.ground_truth===t&&c.predicted===v).length]))]));
const paired=[...new Set(cases.map(c=>c.task))].sort().map(task=>{
  const rs=cases.filter(c=>c.task===task);if(rs.length!==2||new Set(rs.map(c=>c.ground_truth)).size!==2)throw Error('Unbalanced pair');
  return {task,clean:rs.find(c=>c.ground_truth==='pass').predicted,defect:rs.find(c=>c.ground_truth==='fail').predicted,both_correct:rs.every(c=>c.ground_truth===c.predicted)};
});
const sum=f=>receipts.reduce((n,r)=>n+f(r),0),input=sum(r=>r.usage.prompt_tokens),output=sum(r=>r.usage.completion_tokens),image=sum(r=>r.vision.provider_image_tokens??0);
const report={status:'blind_pilot_scored',model:receipts[0].model_reported,physical_attempts:receipts.length,retries:0,frames:sum(r=>r.frames),
  input_tokens:input,output_tokens:output,explicit_image_tokens:image,list_price_ceiling_cny:(input*2.188+output*8.75)/1e6,authorized_cap_cny:15,
  public_visual_transport:'Every decoded full-size RGB frame in order as PNG, one conversation per clip; no audio.',
  primary:{scope:'independently pixel-qualified gold signature safe-area only',tally,paired,cases},exploratory:score};
for(const [name,obj] of [['model-rows.json',responses],['score.json',report]])writeFileSync(join(run,name),JSON.stringify(obj,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({model:report.model,attempts:report.physical_attempts,frames:report.frames,input,output,image,cny_upper:report.list_price_ceiling_cny,tally,paired,whole_brief_unknown:score.unknown}));
