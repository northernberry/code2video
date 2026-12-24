// Offline, isolated after the response is frozen. No automatic model retry or repair fallback.
import {cpSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';import {join,resolve} from 'node:path';import {execFileSync} from 'node:child_process';
import {ARMS,decision,editSource,loadInputs,pixelMark} from '../src/heldout-pair.mjs';import {preservationMask,compareOutside} from '../src/heldout-guard.mjs';
import {doJob} from '../src/render-jobs.mjs';import {digest,readJSON} from '../src/contracts.mjs';import {checkMedia,probeMedia} from '../src/media.mjs';
const [rootArg,planArg,cellArg,reviewArg,patchArg,outputArg]=process.argv.slice(2);
if(!outputArg)throw Error('Usage: eval ARTIFACT_ROOT PLAN_DIR CELL_INDEX REVIEW_JSON PATCH_JSON_OR_DASH NEW_OUTPUT');
const plan=resolve(planArg),raw=readFileSync(join(plan,'cells.json')),protocol=readJSON(join(plan,'protocol.json'));
if(digest(raw)!==protocol.cells_sha256)throw Error('Changed pair plan');const cells=JSON.parse(raw),idx=Number(cellArg),cell=cells[idx];
if(!Number.isInteger(idx)||!cell||!ARMS.includes(cell.arm))throw Error('Not a frozen cell');const {selected}=loadInputs(resolve(rootArg)),c=selected.find(r=>r.token===cell.case_token),ref=selected.find(r=>r.task===c?.task&&r.kind==='clean');
if(!c||digest(c.source)!==cell.entry_sha256||!ref)throw Error('Unknown or changed case');
const review=decision(readJSON(reviewArg));let src=c.source;
if(review.decision==='keep'){if(patchArg!=='-')throw Error('Keep may not access or edit source');}
else{if(patchArg==='-')throw Error('No edit response');src=editSource(src,readJSON(patchArg));}
const out=resolve(outputArg);if(existsSync(out))throw Error('New arm output required');mkdirSync(out,{recursive:true});
const project=join(out,'project');cpSync(join(c.src,'project'),project,{recursive:true});writeFileSync(join(project,'entry.tsx'),src);
const projectFile=join(project,'project.json'),layout=await doJob({kind:'check',project:projectFile,contract:c.contract}),final=await doJob({kind:'final',project:projectFile,task:c.taskSpec,checks:[],anchors:[],starts:{},out});
const mp4=join(out,'final.mp4'),decoded=execFileSync(process.env.C2V_FFMPEG||'ffmpeg',['-v','error','-nostdin','-threads','1','-i',mp4,'-map','0:v:0','-vf','crop=96:96:0:0','-fps_mode','passthrough','-threads:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{timeout:30000,maxBuffer:8*1024*1024});
const meta=checkMedia(c.taskSpec,probeMedia(mp4));const visual=decoded.length===64*96*96*3?pixelMark(decoded,64):{pass:false,reason:'wrong decoded frame count'};
let preserve=null;
if(meta.verdict==='pass'&&visual.pass){preserve=await compareOutside(mp4,join(ref.folder,'final.mp4'),960,720,64,{exclude:preservationMask(visual,c.kind==='clean')});}
const ok=layout.verdict==='pass'&&final.verdict==='pass'&&meta.verdict==='pass'&&visual.pass&&preserve?.pass===true;
const result={case_token:c.token,cell_index:idx,arm:cell.arm,task:c.task,baseline_normal:c.kind==='clean',decision:review.decision,
 source_changed:src!==c.source,baseline_source_sha256:cell.entry_sha256,selected_source_sha256:digest(src),candidate_mp4_sha256:final.sha256,layout,metadata:meta,visual,preservation:preserve,
 outcome:!ok?'failed':c.kind==='clean'?'normal_preserved':src===c.source?'unverified':'repaired',ok};
writeFileSync(join(out,'evaluation.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({idx,decision:review.decision,outcome:result.outcome,ok}));
