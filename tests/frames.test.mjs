import test from 'node:test';import assert from 'node:assert/strict';
import {checkScene,witnessOnly} from '../src/check.mjs';import {assertContract} from '../src/contracts.mjs';
const c={version:'0.1-frame',stage:{width:100,height:100},master_clock:{fps:30,frames:5},objects:['dot','bar'],constraints:[
  {type:'visible_interval',id:'dot',start:0,end:5,tolerance:0},{type:'visible_interval',id:'bar',start:2,end:5,tolerance:0},
  {type:'event_order',before:'dot',after:'bar',min_gap:2,max_gap:2},{type:'framing_2d',id:'dot',start:1,end:4,area:[0.09,0.11],headroom:[0.05,0.15]}]};
const s=()=>({clock:c.master_clock,stage:c.stage,samples:Array.from({length:5},(_,f)=>({frame:f,items:[{id:'dot',visible:true,box:[2,10,50,20]},{id:'bar',visible:f>=2,box:[2,60,10,5]}]}))});
test('event gap and 2D in-frame bounding-box share/headroom pass',()=>assert.equal(checkScene(c,s()).verdict,'pass'));
test('off-screen projection is clipped; end frame is exclusive',()=>{const st=s();st.samples[2].items[0].box[0]=90;st.samples[4].items[0].box[1]=-50;const r=checkScene(c,st);assert.deepEqual(r.diagnostics[0].frame_ranges,[[2,3]]);assert.equal(r.diagnostics[0].first_actual.area,.02);});
test('event relation is not guessed from contract or from source code',()=>{const st=s();st.samples[1].items[1].visible=true;assert.equal(checkScene(c,st).diagnostics.find(d=>d.check_id==='T02_event_order').actual,1);});
test('inverted fill range and unrelated/unbound event do not silently pass',()=>{const x=structuredClone(c);x.constraints[3].area=[.8,.2];assert.throws(()=>assertContract(x));x.constraints.pop();x.constraints[2].after='absent';assert.throws(()=>assertContract(x));});
test('changed-range checks can reject but can never admit a candidate, nor inspect an undeclared frame',()=>{const st=s();st.samples=st.samples.slice(1,3);assert.equal(witnessOnly(c,st),null);st.samples[1].items[0].box[0]=99;const w=witnessOnly(c,st);assert.equal(w.partial,true);assert.equal(w.diagnostics[0].frame,2);st.samples[1].frame=4;assert.equal(witnessOnly(c,st),null);});
