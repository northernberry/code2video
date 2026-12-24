import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readJSON} from '../../../src/contracts.mjs';
import {writerRequest} from '../../../generation/plan.mjs';
import {packet,mentions,guidance} from './protocol.mjs';
import {linkRoles} from './inventory.mjs';
import {byBeat} from './scan.mjs';
import {attribution} from '../observation/diagnostics.mjs';
const beat=(action,id='a')=>({id,action,start:0,end:2});

test('no analyst roles, labels or hidden feedback in the two author messages',()=>{
  const load=name=>readJSON(new URL('../../../generation/gears/'+name+'.json',import.meta.url));
  const b=load('brief'),p=load('plan');
  const direct=packet(b);
  assert.equal(direct.model,'deepseek-v4.1-flash-1017');
  assert.deepEqual(direct.response_format,{type:'json_object'});
  assert.equal(direct.messages.length,2);
  assert(!JSON.stringify(direct).includes('栗色'));
  p.beats[0].action+=' @driver.pin';
  const {instructions,...rest}=writerRequest(b,p);
  const write=packet(b,p);
  assert.equal(write.model,direct.model);
  assert.deepEqual(write.messages,[{role:'system',content:instructions+'\n\n'+guidance.writer},
    {role:'user',content:JSON.stringify(rest)}]);
  assert(!write.response_format);
  p.beats.at(-1).end++;
  assert.throws(()=>packet(b,p),/timeline/);
});

test('parse within action; dedupe by beat, retain bad tokens; do not accept a valid prefix',()=>{
  const r=mentions([beat('轮 @A.p 与 @B， @A.p @A.b.c @1bad @A. @坏'),beat(' @A.p ','b')]);
  assert.deepEqual(r.result.map(x=>x.key),['A','A.p','B','A','A.p']);
  assert.deepEqual(r.unparsed.map(x=>x.token),['@A.b.c','@1bad','@A.','@坏']);
});

test('a partial plan cannot shrink the denominator or substitute an arbitrary name',()=>{
  const {result}=mentions([beat(' @a @b.chin ')]);
  const entry=key=>({key,beat:'a',note:'checked from action'});
  const rows=linkRoles(result,{E1:entry('a'),P1:entry('a'),E2:{state:'unnamed',note:'no name'},P2:entry('b.chin')});
  assert.equal(rows.length,10);
  assert.equal(rows.filter(r=>r.state==='pending').length,6);
  assert.equal(rows.find(r=>r.id==='P1').state,'whole_only');
  assert.equal(rows.find(r=>r.id==='P2').state,'parent_unresolved');
  assert.equal(linkRoles(result,{E1:entry('a'),E2:entry('a')})[0].state,'name_collision');
  assert.throws(()=>linkRoles(result,{E1:entry('writerOnly')}),/Not a declared/);
});

test('missing frame != missing binding; unique wrong node still needs semantic review',()=>{
  const {result}=mentions([beat('@A')]);
  const samples=['entity_missing','located'].map((status,frame)=>({frame,observation:[{key:'A',status}]}));
  const [item]=byBeat(result,samples);
  assert.deepEqual(item.counts,{entity_missing:1,located:1});
  assert.deepEqual(item.reviewFrames,[1]);assert.equal(item.identity,'semantic_review');
  const candidate={raw:item,key:'capture-one',stable:true};
  assert.equal(attribution(candidate,null).target,null);
  const answer={key:candidate.key,identity:'different',note:'only a highlight'};
  assert.deepEqual(attribution(candidate,answer),{state:'binding_rejected',target:null});
  assert.throws(()=>byBeat(result,[samples[0]]),/Incomplete/);
  assert.throws(()=>byBeat(result,[samples[0],{frame:1,observation:[]}]),/Incomplete/);
});
