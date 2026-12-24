import assert from 'node:assert/strict';import {mkdirSync,mkdtempSync,cpSync,readFileSync,writeFileSync} from 'node:fs';import {join,resolve} from 'node:path';import {fileURLToPath} from 'node:url';
import {campaign} from '../src/campaign.mjs';import {digest} from '../src/contracts.mjs';
const corpus=fileURLToPath(new URL('../corpus/',import.meta.url));const base=resolve(process.argv[2]??'artifacts');mkdirSync(base,{recursive:true});const out=mkdtempSync(join(base,'reserve-'));
cpSync(join(corpus,'rve'),join(out,'input'),{recursive:true});const file=join(out,'input/entry.tsx'),src=readFileSync(file,'utf8');assert.equal(src.split('4+delay').length,2);writeFileSync(file,src.replace('4+delay','8+delay'));
const bytes=readFileSync(join(corpus,'contracts/lower.json'));writeFileSync(join(out,'contract.json'),bytes,{flag:'wx'});
// The first check is allowed, but starting BOTH a proposal and another check would consume the final reserve.
const task={task_id:'lower-final-reserve',project:'input/lower.json',contract:'contract.json',contract_sha256:digest(bytes),editable:['entry.tsx'],
  policy:{totalMs:105000,reserveMs:70000,checkMs:30000,proposeMs:10000,proxyMs:6000,previewMs:9000,maxRounds:5},delivery:{width:960,height:540,fps:30,duration_s:[58/30,58/30],frame_count:58,audio_required:false,video_format:'MP4'}};
const taskfile=join(out,'task.json');writeFileSync(taskfile,JSON.stringify(task,null,2)+'\n',{flag:'wx'});const {out:run,result:r}=await campaign(taskfile,out);
assert.equal(r.stop,'final_reserve');assert.equal(r.rounds,0);assert.equal(r.delivery.version,'version-0');assert.equal(r.report.verdict,'fail');assert.equal(r.delivery.status,'best_effort');assert.equal(r.delivery.media.verdict,'pass');
assert.ok(!r.trace.some(t=>t.stage==='propose'));console.log(JSON.stringify({run,stop:r.stop,rounds:r.rounds,status:r.delivery.status,open_errors:r.report.diagnostics.length}));
