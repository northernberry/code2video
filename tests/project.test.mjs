import test from 'node:test';
import assert from 'node:assert/strict';
import {descriptor} from '../src/project.mjs';
import {checkScene} from '../src/check.mjs';
import {assertContract} from '../src/contracts.mjs';

const base=()=>({version:1,entry:'index.ts',composition:'Example',bindings:{label:{selector:'.label',text:'END'}}});
test('project maps may describe existing nodes without editing the component',()=>assert.deepEqual(descriptor(base()),base()));
test('project description rejects executable/unknown option names and malformed selector specs',()=>{
  for(const edit of [x=>x.unused=true,x=>x.version=2,x=>x.entry='/tmp/unrelated',x=>x.composition='',x=>x.bindings.label.selector='',x=>x.bindings.label.text=4,x=>x.bindings={bad:{script:'...'}}]){
    const x=base();edit(x);assert.throws(()=>descriptor(x));
  }
});
const contract=()=>({version:'0.1-frame',master_clock:{fps:10,frames:8},stage:{width:100,height:100},objects:['dot'],
  constraints:[{type:'visible_windows',id:'dot',intervals:[[0,2],[4,8]],tolerance:0}]});
const state=()=>({clock:{fps:10,frames:8},stage:{width:100,height:100},samples:Array.from({length:8},(_,frame)=>({frame,items:[{id:'dot',box:[3,4,10,12],visible:frame<2||frame>=4}]}))});
test('a shared node cannot certify two independent IDs; report binding, not media failure',()=>{
  const s=state();s.samples[1].items[0].bindingIssue='DOM node also bound as sibling';
  assert.equal(checkScene(contract(),s).diagnostics[0].check_id,'U02_invalid_binding');
});
test('legitimate re-entry passes; filling a deliberate gap is a detectable regression',()=>{
  const c=contract(),s=state();assert.equal(checkScene(c,s).verdict,'pass');s.samples[3].items[0].visible=true;
  assert.deepEqual(checkScene(c,s).diagnostics[0].actual,[[0,2],[3,8]]);
});
test('touching, overlapping, reversed, out-of-range and conflicting windows are rejected',()=>{
  for(const win of [[[0,2],[2,8]],[[0,5],[4,8]],[[3,1]],[[0,9]],[]]){const c=contract();c.constraints[0].intervals=win;assert.throws(()=>assertContract(c));}
  const c=contract();c.constraints.push({type:'visible_interval',id:'dot',start:0,end:8,tolerance:0});assert.throws(()=>assertContract(c));
});
test('one missing local asset cannot produce a clean report despite apparently complete bounding boxes',()=>{
  const s=state();s.evidenceIssues=['asset HTTP 404'];const r=checkScene(contract(),s);assert.equal(r.verdict,'unverified');assert.equal(r.diagnostics[0].check_id,'U04_incomplete_project');
});
