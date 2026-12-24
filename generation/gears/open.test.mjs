import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {directorRequest} from '../plan.mjs';

// Test real handoff without invoking any model or rendering generated files.
test('no hard rules: generate a standalone ungraded project only',()=>{
  const root=dirname(fileURLToPath(import.meta.url));
  const load=name=>JSON.parse(readFileSync(join(root,name),'utf8'));
  const temp=mkdtempSync(join(tmpdir(),'c2v-ungraded-'));
  const brief=load('brief.json'),plan=load('plan.json');
  delete brief.requirements;
  plan.briefHash=directorRequest(brief).briefHash;
  plan.beats.forEach(b=>b.rules=[]);
  for(const [name,data] of Object.entries({brief,plan})) writeFileSync(join(temp,name),JSON.stringify(data),{flag:'wx'});
  const result=JSON.parse(execFileSync(process.execPath,[join(root,'../draft.mjs'),'build',join(temp,'brief'),join(temp,'plan'),join(root,'Scene.jsx'),temp],{encoding:'utf8'}));
  assert.equal(result.status,'ungraded');
  for (const name of ['task.json','contract.json','admission.json']) assert.equal(existsSync(join(result.out,name)),false);
  for (const name of ['project/entry.jsx','project/project.json','direction.json','draft.json']) assert.equal(existsSync(join(result.out,name)),true);
});
