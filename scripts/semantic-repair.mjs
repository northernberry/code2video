// This is a different injected error in the known audio/visual card, not an independent project.
import assert from 'node:assert/strict';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {campaign,defaultBudget} from '../src/campaign.mjs';
import {digest,readJSON} from '../src/contracts.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base=resolve(process.argv[2]??'artifacts');
mkdirSync(base,{recursive:true});const out=mkdtempSync(join(base,'semantic-'));console.log('Evidence:',out);
cpSync(join(root,'scenes'),join(out,'input'),{recursive:true});const file=join(out,'input/intro.jsx'),original=readFileSync(file,'utf8');
assert.equal(original.split('>First light<').length,2);const broken=original.replace('>First light<','>Last light<');writeFileSync(file,broken);
const bytes=readFileSync(join(root,'contracts/intro.json'));writeFileSync(join(out,'contract.json'),bytes,{flag:'wx'});
const first=readJSON(join(root,'tasks/intro.json'));assert.equal(digest(bytes),first.contract_sha256);
const task={...first,task_id:'intro-visible-text',project:'input/project.json',contract:'contract.json',editable:['intro.jsx'],policy:defaultBudget,
  screenChecks:[{id:'caption',text:'First light',frame:28,roi:[49,219,238,54],minConfidence:65}]};
const cfg=join(out,'task.json');writeFileSync(cfg,JSON.stringify(task,null,2)+'\n',{flag:'wx'});
const {out:run,result:r}=await campaign(cfg,out);assert.equal(r.delivery?.status,'verified',JSON.stringify({stop:r.stop,delivery:r.delivery,trace:r.trace}));
const jobs=Object.entries(r.jobs);assert.equal(readJSON(join(run,jobs[0][1].path)).verdict,'pass','layout cannot see the typo');
const obs=r.trace.find(t=>t.stage==='semantic_feedback');assert.equal(obs.diagnostics[0].actual.toLowerCase(),'last light');
assert.equal(r.rounds,1);assert.equal(r.delivery.semantic.observations[0].actual.toLowerCase(),'first light');assert.equal(readFileSync(join(run,r.delivery.version,'intro.jsx'),'utf8'),original);
assert.equal(readFileSync(file,'utf8'),broken);console.log(JSON.stringify({run,ok:true,rounds:r.rounds,seen:obs.diagnostics,final:r.delivery.semantic.observations}));
