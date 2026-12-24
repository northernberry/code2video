import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {digest,readJSON} from './contracts.mjs';

export const ARMS=['video','video_measurement'];
export const TASKS=['quote','stats'];
export const LIMITS={model:'deepseek-v4.1-flash-1017',reviewOutput:1024,editOutput:1024,maxContexts:8,maxPhysical:16,
  maxWallSecondsPerPost:180,retries:0,optionalEdits:1,sceneFrames:64};
const sha={bank:'debfd295437bd5dc45fbdcb05446e08576b7e4446c031a4615e2e6e3884c0cb3',
  qualification:'0bfdf1aee466e6d83fa6347b86bfd297edd4fab7a8455f5f99037d7605e1c325',
  public:'04ef26b3dafda1e8441f8795aa66e44f552ac691cbeabac56339274797227db8',
  labels:'f9864c4306411d8864c70e5b10cd3a06ec667fbdff07ec8273dad7a476111d21',
  pilot:'51b682a19da60ac9b872396ca9945bd6de1cd78643eddbafbe36771fef894fe7'};
export const sha256=sha;
export function locked(path,hash){const b=readFileSync(path);if(digest(b)!==hash)throw Error('Source identity changed: '+path);return JSON.parse(b);}
export function loadInputs(root){
  const bank=join(root,'repair-M46X5Q6m','bank-iyNNIt'),pack=join(root,'e0-ready-HTcaIRlH','blind-gW3irO');
  const cases=locked(join(bank,'cases.json'),sha.bank),qualification=locked(join(bank,'qualification.json'),sha.qualification);
  const pub=locked(join(pack,'public/index.json'),sha.public),truth=locked(join(pack,'private/labels.json'),sha.labels),
    pilot=locked(join(root,'e0-ready-HTcaIRlH/pilot6-D9nJRF/public/index.json'),sha.pilot);
  const oldTasks=new Set(truth.filter(c=>pilot.some(r=>r.token===c.token)).map(c=>c.task));
  if(oldTasks.size!==3||TASKS.some(t=>oldTasks.has(t))||!qualification.ok)throw Error('Not a qualified, task-held-out set');
  const selected=truth.filter(c=>TASKS.includes(c.task)&&[c.task+'-clean',c.task+'-signature'].includes(c.id));
  if(selected.length!==4||new Set(selected.map(c=>c.mp4_sha256)).size!==4)throw Error('Incomplete paired inputs');
  return {bank,pack,selected:selected.map(c=>{const src=join(bank,c.id),folder=join(pack,'public',c.token),
    br=locked(join(folder,'brief.json'),c.brief_sha256),index=pub.find(x=>x.token===c.token),row=cases.find(x=>x.id===c.id);
    if(!index||!row||!qualification.records.some(r=>r.id===c.id&&r.ok)||row.input_sha256!==c.input_sha256||
      index.mp4_sha256!==c.mp4_sha256||index.brief_sha256!==c.brief_sha256||digest(readFileSync(join(folder,'final.mp4')))!==c.mp4_sha256||
      pilot.some(p=>p.mp4_sha256===c.mp4_sha256)||!br.objects.signature)throw Error('Stale case');
    const contract=readJSON(join(src,'contract.json')),source=readFileSync(join(src,'project/entry.tsx'),'utf8'),task=readJSON(join(src,'task.json'));
    if(digest(readFileSync(join(src,'contract.json')))!==task.contract_sha256||digest(JSON.stringify({task:row.task_sha256,source:digest(source)}))!==row.input_sha256)throw Error('Source or contract drift');
    return {...c,src,folder,br,contract,source,taskSpec:task};})};
}

export function measureDOM(state){
  if(state.evidenceIssues?.length||state.clock.frames!==state.samples.length||!state.samples.length)throw Error('Incomplete source timeline');
  let left=Infinity,right=-Infinity;
  for(const [f,s] of state.samples.entries()){
    const obs=s.items?.filter(x=>x.id==='signature')??[];
    if(s.frame!==f||obs.length!==1||!obs[0].visible||obs[0].bindingIssue)throw Error('Not one visible bound signature per frame');
    const [x,,w]=obs[0].box;if(!Number.isFinite(x)||!(w>0)||x+w<=0||x>=state.stage.width)throw Error('Signature outside observable screen');
    const edge=Math.max(0,x);left=Math.min(left,edge);right=Math.max(right,edge);
  }
  return {region:'gold corner signature',quantity:'left margin of the screen-clipped element box in px',required_min:2,
    observed_min:left,observed_max:right,frame_range:[0,state.clock.frames-1]};
}
export const REVIEW_SYSTEM='Independently inspect the supplied rendered 2D video against its public brief. Every image is one consecutive full-size frame, starting at frame 0. There is no audio. Decide before seeing source code whether an edit is needed. Return only JSON: {"decision":"keep|edit","reason":"short observed reason"}. Keep an already correct project; do not change it for style alone.';
export const EDIT_INSTRUCTION='Your review decision is locked. You now have the author entry file. Return only JSON: {"edits":[{"before":"unique exact substring","after":"replacement"}]}. Return 0 to 4 edits. Make the smallest justified change, keep the gold signature a 10x10 px square in the upper left, preserve the rest of the artwork and all timing. Do not change dependencies, bindings or load external assets.';
export function reviewText(brief,arm,measurement){if(!ARMS.includes(arm))throw Error('Unknown arm');
  return 'Public brief: '+JSON.stringify(brief)+'\nFrames follow in presentation order; no source or test labels are supplied.'+
    (arm==='video_measurement'?'\nRead-only layout measurement: '+JSON.stringify(measurement):'');}
export function plainResponse(text){let v;try{v=JSON.parse(text);}catch{throw Error('invalid JSON response');}if(!v||Array.isArray(v)||typeof v!=='object')throw Error('expected JSON object');return v;}
export function decision(v){if(!v||!['keep','edit'].includes(v.decision)||typeof v.reason!=='string'||!v.reason.trim())throw Error('invalid decision');return {decision:v.decision,reason:v.reason};}
export function editSource(original,v){
  if(!v||!Array.isArray(v.edits)||v.edits.length>4)throw Error('invalid edits');const changes=[];
  for(const e of v.edits){if(!e||Object.keys(e).sort().join(',')!=='after,before'||typeof e.before!=='string'||!e.before.length||typeof e.after!=='string'||e.after.length>4096||e.before===e.after)throw Error('invalid replacement');
    const i=original.indexOf(e.before);if(i<0||original.indexOf(e.before,i+1)!==-1)throw Error('non-unique or stale edit');changes.push([i,i+e.before.length,e.after]);}
  let out=original,last=Infinity;for(const [a,b,s] of changes.sort((u,v)=>v[0]-u[0])){if(b>last)throw Error('overlapping edit');out=out.slice(0,a)+s+out.slice(b);last=a;}
  return out;
}

// This is an independent *final RGB* measurement, not the DOM diagnostic supplied to B.
// It checks upper/left margins, approximate shape/area and the declared upper-left location. A deleted
// mark is not a repair. Color thresholds allow YUV420 compression; unchanged background is
// checked separately. Limit the ROI because unrelated content might use the same color.
export function pixelMark(rgb,frames){const W=96,H=96,stride=W*H*3;if(rgb.length!==frames*stride||frames<1)throw Error('incomplete decoded frames');
  let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity,edge=0,malformed=0,missing=0;
  for(let f=0;f<frames;f++){let x0=W,y0=H,x1=-1,y1=-1,n=0;
    for(let y=0;y<H;y++)for(let x=0;x<W;x++){const i=f*stride+(y*W+x)*3,r=rgb[i],g=rgb[i+1],b=rgb[i+2];
      if(Math.abs(r-220)<=41&&Math.abs(g-184)<=41&&Math.abs(b-100)<=41&&r-g>8&&g-b>20){n++;x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);}}
    if(!n){missing++;continue;}minX=Math.min(x0,minX);minY=Math.min(y0,minY);maxX=Math.max(x0,maxX);maxY=Math.max(y0,maxY);if(x0<2||y0<2)edge++;
    if(n<68||n>135||x1-x0+1<8||x1-x0+1>12||y1-y0+1<8||y1-y0+1>12||x1===W-1||y1===H-1)malformed++;
  }return {pass:!missing&&!edge&&!malformed,frames,min_x:isFinite(minX)?minX:null,max_x:isFinite(maxX)?maxX:null,min_y:isFinite(minY)?minY:null,max_y:isFinite(maxY)?maxY:null,edge_frames:edge,shape_or_position_fail_frames:malformed,missing_frames:missing};}
