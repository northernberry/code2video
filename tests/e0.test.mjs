import test from 'node:test';import assert from 'node:assert/strict';import {publicBrief,scoreE0} from '../src/e0.mjs';import {readJSON} from '../src/contracts.mjs';
import {measureSignature} from '../src/blind-gate.mjs';
import {materializeBank,bankData} from '../src/bank.mjs';import {verifyCaseSources} from '../src/e0.mjs';import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
test('a different imported scene cannot inherit a frozen clean/defect identity',()=>{
 const tmp=mkdtempSync(join(tmpdir(),'c2v-bank-lock-'));try{const {out}=materializeBank(tmp),rows=bankData();assert.equal(verifyCaseSources(out,rows),30);
 writeFileSync(join(out,rows[0].id,'project/upstream/templates/lower-third.tsx'),'changed dependency');assert.throws(()=>verifyCaseSources(out,rows),/Changed case dependency/);}finally{rmSync(tmp,{recursive:true,force:true});}
});
test('pixel qualification: inside, touching edge, and no reliable colored marker remain distinct',()=>{
 function frame(a,b){const rgb=Buffer.alloc(24*24*3);for(let y=8;y<18;y++)for(let x=a;x<b;x++)rgb.set([220,184,100],(y*24+x)*3);return rgb;}
 assert.equal(measureSignature(frame(8,18),1).verdict,'pass');assert.equal(measureSignature(frame(0,2),1).verdict,'fail');assert.equal(measureSignature(frame(0,0),1).verdict,'unverified');
});
test('blind materials contain requirements, not injected labels or creator/variant names',()=>{const b=publicBrief(readJSON(new URL('../corpus/contracts/lower.json',import.meta.url)));assert.deepEqual(b.rules.map(r=>r.id),['R0','R1','R2']);assert.ok(!/artifact|broken|failures|lower\.json|source_sha|labels/.test(JSON.stringify(b)));});
test('E0 covers every frozen rule; unknowns and missing rows cannot count as correct passes',()=>{
 const t={token:'x',mp4_sha256:'v',brief_sha256:'b',kind:'defect',labels:['R1'],rule_ids:['R0','R1']};const r={...t,status:'measured',rules:[{id:'R0',verdict:'pass'},{id:'R1',verdict:'fail'}]};assert.deepEqual(scoreE0([t],[r]).detected_labels,[1,1]);
 assert.equal(scoreE0([t],[]).missing,1);assert.equal(scoreE0([t],[{...r,rules:[r.rules[0],{id:'R1',verdict:'unknown'}]}]).measured,0);assert.throws(()=>scoreE0([t],[{...r,rules:[]} ]));assert.throws(()=>scoreE0([t],[{...r,mp4_sha256:'wrong'}]));
});
