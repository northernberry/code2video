// Offline preparation only. Labels and editable source are separate from the blind review packet.
import assert from 'node:assert/strict';import {readFileSync,writeFileSync,copyFileSync,mkdirSync,mkdtempSync,cpSync} from 'node:fs';
import {join,resolve} from 'node:path';import {execFileSync} from 'node:child_process';
import {loadInputs,LIMITS,ARMS,measureDOM,pixelMark,reviewText,REVIEW_SYSTEM,EDIT_INSTRUCTION,editSource} from '../src/heldout-pair.mjs';
import {digest,readJSON} from '../src/contracts.mjs';import {verifyCaseSources} from '../src/e0.mjs';import {openProject} from '../src/project.mjs';
import {checkScene} from '../src/check.mjs';import {doJob} from '../src/render-jobs.mjs';
const [rootArg,outArg]=process.argv.slice(2);if(!rootArg||!outArg)throw Error('Usage: heldout-pair-plan ECS_ARTIFACT_ROOT NEW_OUTPUT_PARENT');
const root=resolve(rootArg),{bank,selected}=loadInputs(root);verifyCaseSources(bank);
mkdirSync(outArg,{recursive:true});const out=mkdtempSync(join(resolve(outArg),'pair-plan-'));console.log('Frozen panel:',out);
const save=(f,v)=>writeFileSync(f,JSON.stringify(v,null,2)+'\n',{flag:'wx'});
const decode=(file,filter)=>execFileSync(process.env.C2V_FFMPEG||'ffmpeg',['-v','error','-nostdin','-threads','1','-i',file,'-an','-vf',filter,'-fps_mode','passthrough',
  '-frames:v','64','-threads:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{timeout:30000,maxBuffer:8*1024*1024});
const marks=file=>pixelMark(decode(file,'crop=96:96:0:0'),64);
const summaries=[],cells=[];
for(const c of selected.sort((a,b)=>a.token.localeCompare(b.token))){
  const dir=join(out,c.token);mkdirSync(dir);const clip=join(c.folder,'final.mp4');
  const probe=await openProject(join(c.src,'project/project.json'));let state;try{state=await probe.capture();}finally{await probe.close();}
  const report=checkScene(c.contract,state),measurement=measureDOM(state),pixels=marks(clip),clean=c.kind==='clean';
  assert.equal(measurement.observed_min,clean?8:0);assert.equal(pixels.min_x,measurement.observed_min);assert.equal(pixels.pass,clean);assert.equal(report.verdict,clean?'pass':'fail');
  // Shared public inputs: no token embeds case type or previous E0 data. The writable file is not provided until decision lock.
  const pub=join(dir,'review');mkdirSync(pub);copyFileSync(clip,join(pub,'final.mp4'));save(join(pub,'brief.json'),c.br);
  const blind=reviewText(c.br,'video',measurement),numerical=reviewText(c.br,'video_measurement',measurement);assert.ok(numerical.startsWith(blind+'\nRead-only layout measurement: '));
  writeFileSync(join(dir,'edit-entry.tsx'),c.source,{flag:'wx'});
  for(const arm of ARMS){const text=arm==='video'?blind:numerical;
    const cell={case_token:c.token,arm,model:LIMITS.model,frame_count:64,mp4_sha256:c.mp4_sha256,brief_sha256:c.brief_sha256,
      review_system_sha256:digest(REVIEW_SYSTEM),review_text_sha256:digest(text),edit_instruction_sha256:digest(EDIT_INSTRUCTION),entry_sha256:digest(c.source),
      review_output_limit:1024,edit_output_limit:1024,edit_opportunities:1,max_posts:2};cells.push(cell);save(join(dir,arm+'-review.json'),{system:REVIEW_SYSTEM,text});}
  const references={};
  for(const type of ['clean','signature']){const ref=selected.find(x=>x.task===c.task&&x.id===c.task+'-'+type);references[type]=ref.mp4_sha256;}
  summaries.push({id:c.id,token:c.token,task:c.task,clean,source_input_hash:c.input_sha256,measurement,pixels,baseline_checks:report,reference_mp4s:references});console.log('verified',c.id);
}
// Evaluator qualification without models: in each context, apply exactly one known source
// change on a throwaway copy. Real render AND full contract/decoded image must work.
const controls=[];
for(const c of selected.filter(x=>x.kind==='defect')){
  const dir=join(out,'oracle-'+c.task);mkdirSync(dir);const project=join(dir,'project');cpSync(join(c.src,'project'),project,{recursive:true});
  const repaired=editSource(c.source,{edits:[{before:'left:-8,top:8',after:'left:8,top:8'}]});
  const ref=selected.find(v=>v.task===c.task&&v.kind==='clean');assert.equal(repaired,ref.source);
  writeFileSync(join(project,'entry.tsx'),repaired);const projectFile=join(project,'project.json');
  const check=await doJob({kind:'check',project:projectFile,contract:c.contract});assert.equal(check.verdict,'pass');
  const final=await doJob({kind:'final',project:projectFile,task:c.taskSpec,checks:[],anchors:[],starts:{},out:dir});const visual=marks(join(dir,'final.mp4'));
  assert.equal(final.verdict,'pass');assert.equal(visual.pass,true);const guard=await backgroundGuard(join(dir,'final.mp4'),join(ref.folder,'final.mp4'),64,visual);
  assert.equal(guard.pass,true,JSON.stringify(guard));controls.push({id:c.id,positive_control:true,source_sha256:digest(repaired),output_sha256:final.sha256,visual,guard,media:final.media.verdict});
}
// Make a harmless but visible extra edit outside the corner: a square is fixed but the movie
// must not be credited if the rest of the artwork was damaged.
{
  const c=selected.find(x=>x.id==='quote-signature'),ref=selected.find(x=>x.id==='quote-clean'),dir=join(out,'regression-control');mkdirSync(dir);
  cpSync(join(c.src,'project'),join(dir,'project'),{recursive:true});const changes={edits:[{before:'left:-8,top:8',after:'left:8,top:8'},
    {before:'<Screen {...input} {...propsForArt}/>',after:'<div style={{opacity:0}}><Screen {...input} {...propsForArt}/></div>'}]};
  writeFileSync(join(dir,'project/entry.tsx'),editSource(c.source,changes));
  await doJob({kind:'final',project:join(dir,'project/project.json'),task:c.taskSpec,checks:[],anchors:[],starts:{},out:dir});
  const visual=marks(join(dir,'final.mp4')),guard=await backgroundGuard(join(dir,'final.mp4'),join(ref.folder,'final.mp4'),64,visual);
  assert.ok(visual.pass&&!guard.pass);controls.push({id:c.id,regression_control:true,visual,guard});
}
save(join(out,'inputs.json'),summaries);save(join(out,'cells.json'),cells);
save(join(out,'protocol.json'),{version:1,limits:LIMITS,model_calls:0,unexposed_tasks:['quote','stats'],old_e0_tasks:['lower','chart','counter'],
  design:'2 tasks x clean/defective x 2 arms; diagnosis-before-code, edit only if requested; no cross-arm or across-case history; exactly same public/editable evidence within pairs except numeric diagnostic.',
  common_edit_instruction:EDIT_INSTRUCTION,order:[0,3,5,6,1,2,4,7],cell_count:cells.length,cells_sha256:digest(readFileSync(join(out,'cells.json'))),controls});
console.log(JSON.stringify({out,contexts:cells.length,paid_posts:0,controls:controls.map(c=>({id:c.id,mark:c.visual.pass,guard:c.guard.pass}))}));

async function backgroundGuard(file,ref,frames,visual){
  const {compareOutside,preservationMask}=await import('../src/heldout-guard.mjs');
  return compareOutside(file,ref,960,720,frames,{exclude:preservationMask(visual)});
}
