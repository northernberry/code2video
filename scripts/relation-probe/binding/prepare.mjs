// Does NOT send requests. One optional author experiment, apart from other 1017 work.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {digest,readJSON} from '../../../src/contracts.mjs';
import {model,packet,guidance} from './protocol.mjs';
import {inventory} from './inventory.mjs';
const [source,run]=process.argv.slice(2);
assert(source,'usage: node prepare.mjs SOURCE_ROOT [ALREADY_FROZEN_DIR]');
const pinned=(relative,expected)=>{
  const data=readFileSync(join(source,relative));
  assert.equal(digest(data),expected,relative);return data.toString('utf8');
};
const prompt=pinned('source/tasks/W0049/prompt.txt','bf36ef33eea743379ce471366a861d1c8f0f2c4b140ad9eebb076e0d91469cb7');
const task=JSON.parse(pinned('source/tasks/W0049/task.json','84dc771d01224d37c266c9c2ae0778ca4853a1f607c630fc640d83f9ddbd3031'));
const brief=readJSON(join(source,'W0049/brief.json'));
assert.equal(task.task_id,'W0049');
assert.equal(task.prompt.trimEnd(),prompt.trimEnd());
assert.deepEqual(brief,{task_id:'W0049',brief:prompt,delivery:{...task.delivery,frame_count:960},assets:[]});
for(const item of inventory)assert(prompt.includes(item.anchor));
const original=JSON.parse(pinned('W0049/request.json','7cfa5d1597793ec17af76c49468e99d71b7b960c08e128d63fde47b228205c76'));
const req=packet(brief);
const changed=structuredClone(original);
changed.model=model;changed.messages[0].content+='\n\n'+guidance.director;
assert.equal(digest(JSON.stringify(req)),digest(JSON.stringify(changed)),'unplanned director change');
const raw=JSON.stringify(req);
const reserve=maxIn=>({maxIn,maxOut:req.max_tokens,cny:(2188*maxIn+8750*req.max_tokens)/1e9});
const director=reserve(24000),writer=reserve(100000);
assert(Buffer.byteLength(raw)+6000<=director.maxIn);
const lock={task:brief.task_id,model,scope:'offline freeze only; no paid calls authorized by this file',
  input:digest(JSON.stringify(brief)),directorBytes:Buffer.byteLength(raw),directorHash:digest(raw),
  writerBase:digest(readFileSync(new URL('../../../generation/writer.md',import.meta.url))),
  writerExtra:digest(guidance.writer),inventory:digest(JSON.stringify(inventory)),
  tools:Object.fromEntries(['protocol.mjs','inventory.mjs','scan.mjs','prepare.mjs','../../../generation/plan.mjs'].map(name=>
    [name,digest(readFileSync(new URL(name,import.meta.url)))])),
  charges:{director,writer,estimateCny:director.cny+writer.cny,plannedCapCny:1,
    allowance:'UTF-8 request bytes + 6000; estimate only, not a billing receipt',
    listPerMillionCny:[2.188,8.75],priceReference:'https://help.aliyun.com/zh/model-studio/deepseek-v4-1-flash'},
  stops:'One request per stage. No repair, retry or fallback. Stop on invalid plan, version mismatch, incomplete response, missing usage, or exceeded allowance. Do not run unreviewed source.',
  callsAtFreeze:0};
assert.equal(lock.input,'a3387bbabc7a59bd6f299b026e06735091b7e82b10c4c550e42a332e60ae98d8');
assert.equal(lock.writerBase,'b017596879dc4e6f5c18a9d91799dcd8179cec0944213aacccfce8fba07c7814');
assert(lock.charges.estimateCny<=lock.charges.plannedCapCny);
const folder=run??mkdtempSync('artifacts/binding-W0049-');
const files={'director.json':raw,'writer-addition.txt':guidance.writer,'inventory.json':JSON.stringify(inventory,null,2),'freeze.json':JSON.stringify(lock,null,2)};
for(const [name,body] of Object.entries(files)){
  const f=join(folder,name);
  if(!run)writeFileSync(f,body,{mode:0o600,flag:'wx'});
  assert.equal(digest(readFileSync(f)),digest(body),name);
}
console.log(JSON.stringify({folder,hash:digest(files['freeze.json']),...lock}));
