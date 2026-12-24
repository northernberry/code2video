// Old hand-labelled project, NEVER a 1017 trial. Verify reader using reversible DOM controls.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {digest} from '../../../src/contracts.mjs';
import {openProject} from '../../../src/project.mjs';
import {mentions} from './protocol.mjs';
import {byBeat,scanBindings} from './scan.mjs';
const dir=process.argv[2];
const hashes={
  'project.json':'d52320d68580e9fcea46105d6c70a5762c16fb9d1039dfb0dc0b5ac2afbe7d03',
  'entry.jsx':'234bca40e2e30b0742bfd6d5d7b865c02e2cbdc6e04be3d37f451ab0e1b291f7',
  'Scene.jsx':'8e1e5f570e91eb187c2d21efc9f9276d0743b5af11fe97da0648d98d6bea3384',
  'plan.json':'5961b9a85e0e9a7387fd54b061d280ca5988d06100145f5f5b6bcc4be54d0322',
  'motion.js':'eadb1db2c768ddc8c70efbf49723f69d168d53c751dfb028f0a6a6ac61d4f4ba'
};
for(const [name,hash] of Object.entries(hashes))assert.equal(digest(readFileSync(join(dir,name))),hash);
const {result}=mentions([{id:'fixture',start:409,end:412,action:' @capybara-cream.body @disk @unbound '}]);
const keys=result.map(m=>m.key);
const p=await openProject(join(dir,'project.json'));
try{
  const capture=await p.capture({},[409,412],[],async page=>{
    const original=await page.evaluate(scanBindings,keys);
    assert.deepEqual(original.map(x=>x.status),['located','located','located','entity_missing']);
    const ref=await page.evaluate(()=>document.querySelector('#remotion-canvas svg').outerHTML);
    for(const [mode,status] of Object.entries({missing:'part_missing',duplicate:'part_multiple',nested:'located',swapped:'located',restore:'located'})){
      await page.evaluate(mode=>{
        const owner=document.querySelector('[data-c2v-id="capybara-cream"]');
        const [body,highlight]=owner.querySelectorAll(':scope > path');
        if(mode==='nested')highlight.dataset.c2vId='child';else delete highlight.dataset.c2vId;
        body.dataset.c2vPart=['missing','swapped'].includes(mode)?'held':'body';
        if(['nested','duplicate','swapped'].includes(mode))highlight.dataset.c2vPart='body';else delete highlight.dataset.c2vPart;
      },mode);
      const scan=await page.evaluate(scanBindings,keys);
      assert.equal(scan[1].status,status);
      if(mode==='swapped')assert.notDeepEqual(scan[1].box,original[1].box);
      if(['nested','restore'].includes(mode))assert.deepEqual(scan,original);
    }
    assert.equal(await page.evaluate(()=>document.querySelector('#remotion-canvas svg').outerHTML),ref);
    return original;
  });
  assert.deepEqual(capture.evidenceIssues,[]);
  const summary=byBeat(result,capture.samples);
  assert.equal(summary[1].identity,'semantic_review');
  assert.equal(summary[3].identity,'unverified');
  console.log(JSON.stringify({test:'developer control only',frames:3,summary}));
}finally{await p.close();}
