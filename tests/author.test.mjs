import test from 'node:test';import assert from 'node:assert/strict';import {fileURLToPath} from 'node:url';import {execFileSync} from 'node:child_process';
import {checkAuthorResponse} from '../src/author.mjs';import {readJSON} from '../src/contracts.mjs';
import {admitAuthor,publicAuthorBrief} from '../src/author.mjs';import {digest} from '../src/contracts.mjs';import {defaultBudget} from '../src/campaign.mjs';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,symlinkSync,rmSync,readdirSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const brief=readJSON(new URL('../fixtures/author/brief.json',import.meta.url));const r=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('../fixtures/author/offline.mjs',import.meta.url))],{input:JSON.stringify(brief)}));
test('admit generated contract + source when every engine-owned requirement maps to the exact rule',()=>{checkAuthorResponse(brief,r);});
test('ignoring a requirement, loosening tolerance, shrinking the stage, and introducing unrelated exemption are not valid authoring',()=>{
 for(const edit of [q=>delete q.coverage['TITLE-SAFE'],q=>q.contract.constraints[0].tolerance=5,q=>q.contract.stage.width--,q=>q.coverage['TITLE-SAFE']=0,q=>q.files['project.json']='{}']){const q=structuredClone(r);edit(q);assert.throws(()=>checkAuthorResponse(brief,q));}
});
test('public author packet excludes grading/internal fields; admitted policy, binary assets and word checks come from task owner',t=>{
  const tmp=mkdtempSync(join(tmpdir(),'c2v-author-assets-'));t.after(()=>rmSync(tmp,{recursive:true}));const root=join(tmp,'owner'),base=join(tmp,'out');
  mkdirSync(join(root,'public'),{recursive:true});mkdirSync(base);const bytes=Buffer.from([0,255,1]),path='public/test.wav',sha256=digest(bytes);writeFileSync(join(root,path),bytes);
  const b={...brief,private_labels:['do-not-send'],policy:defaultBudget,assets:[{path,sha256}],audioChecks:[{id:'cue',word:'ready',source:path,sha256,caption:'title',toleranceFrames:1}]};
  const response={...r,project:{...r.project,publicDir:'public'},policy:{},audioChecks:[]};const shown=publicAuthorBrief(b);assert.equal(shown.private_labels,undefined);assert.equal(shown.policy,undefined);
  const out=admitAuthor(b,response,base,root),task=readJSON(join(out,'task.json'));assert.deepEqual(task.audioChecks,b.audioChecks);assert.deepEqual(task.policy,defaultBudget);assert.deepEqual(readFileSync(join(out,'project',path)),bytes);
  for(const bad of [{...b,assets:[]},{...b,policy:{...defaultBudget,maxRounds:6}},{...b,assets:[{path:'public/../bad.wav',sha256}]}])assert.throws(()=>admitAuthor(bad,response,base,root));
  assert.throws(()=>admitAuthor(b,{...response,files:{...r.files,[path]:'replace me'}},base,root));writeFileSync(join(root,path),'changed');assert.throws(()=>admitAuthor(b,response,base,root),/hash mismatch/);
  writeFileSync(join(tmp,'external.wav'),bytes);symlinkSync(join(tmp,'external.wav'),join(root,'public/linked.wav'));assert.throws(()=>admitAuthor({...brief,assets:[{path:'public/linked.wav',sha256}]},response,base,root),/Invalid task asset/);
  assert.equal(readdirSync(base).length,1);
});
