// Read only the already frozen clean stats clip. The two thresholds below are harness
// controls for the identical known-gold ROI, not a new task label or a default policy.
import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
import {digest} from '../src/contracts.mjs';import {observePixels} from '../src/pixel-check.mjs';
const f=process.argv[2];assert.equal(digest(readFileSync(f)),'7aacee22fa45e9b6792cf6f1499b49049d4bb7345a38eb41e925cc8c4314b629');
const v={id:'gold',type:'non_black',frame:0,roi:[8,8,10,10],max_luma:80,min_lit_fraction:.5};
for(const [rule,want] of [[v,'pass'],[{...v,max_luma:240},'fail'],[{...v,frame:64},'unverified']]){
  const r=observePixels(f,rule,true);assert.equal(r.verdict,want,JSON.stringify(r));console.log(JSON.stringify(r));}
