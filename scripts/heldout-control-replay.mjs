// Exercise the exact post-response evaluator without impersonating a model.
import assert from 'node:assert/strict';import {execFileSync} from 'node:child_process';import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';import {readJSON} from '../src/contracts.mjs';
const [root,plan,base]=process.argv.slice(2);if(!base)throw Error('Usage: heldout-control-replay ROOT PLAN EXISTING_OUT_PARENT');
const evaluator=fileURLToPath(new URL('./heldout-pair-evaluate.mjs',import.meta.url)),out=mkdtempSync(join(resolve(base),'adapter-check-'));
const cells=readJSON(join(plan,'cells.json')),inputs=readJSON(join(plan,'inputs.json'));
const save=(f,x)=>writeFileSync(f,JSON.stringify(x,null,2)+'\n',{flag:'wx'});const rows=[];
for(const name of ['keep-normal','edit-defect']){const edit=name==='edit-defect';const item=inputs.find(x=>x.task==='stats'&&x.clean!==edit),index=cells.findIndex(c=>c.case_token===item.token&&c.arm==='video');
 const view=join(out,name+'-review.json'),patch=join(out,name+'-edits.json'),candidate=join(out,name);
 save(view,{decision:edit?'edit':'keep',reason:'Offline truth control, never supplied to a model'});
 if(edit)save(patch,{edits:[{before:'left:-8,top:8',after:'left:8,top:8'}]});
 execFileSync(process.execPath,[evaluator,root,plan,String(index),view,edit?patch:'-',candidate],{timeout:140000,stdio:['ignore','pipe','inherit']});
 const r=readJSON(join(candidate,'evaluation.json'));assert.equal(r.outcome,edit?'repaired':'normal_preserved');assert.equal(r.ok,true);assert.equal(r.source_changed,edit);
 rows.push({control:name,output:r.outcome,hash:r.candidate_mp4_sha256,pixel:r.visual,guard:r.preservation});
}save(join(out,'summary.json'),{model_calls:0,rows});console.log(JSON.stringify({out,verified:rows.length,model_calls:0}));
