import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertContract,lockedContract,readJSON} from '../src/contracts.mjs';
import {checkScene} from '../src/check.mjs';
import {checkMedia,deliveryContract} from '../src/media.mjs';
import {timingPatch} from '../src/repair.mjs';
import {compareEndpoints} from '../src/seam.mjs';

const contract=()=>readJSON(new URL('../contracts/intro.json',import.meta.url));
// Fixtures here test the checker; the real browser/codec tests live in scripts/smoke.mjs.
const state=(offset=0)=>({clock:{fps:30,frames:60},stage:{width:640,height:360},samples:Array.from({length:60},(_,frame)=>({frame,
  items:[{id:'brand',visible:true,box:[460,30,140,40]},...(frame>=15+offset && frame<45+offset?[{id:'caption',visible:true,box:[48,218,240,56]}]:[])]}))});
const cross=s=>{for(const r of s.samples){if(r.items[1]) r.items[1].box=[380,32,240,56];}return s;};
const go=(c,s)=>checkScene(c,s);
test('decoded endpoint tolerance includes equality and counts channels, not pixels',()=>{
  const buf=Buffer.alloc(600);buf.fill(32,300,303);assert.equal(compareEndpoints(buf,300).verdict,'pass');
  buf[303]=32;assert.equal(compareEndpoints(buf,300).verdict,'fail');buf.fill(2,300);assert.equal(compareEndpoints(buf,300).verdict,'pass');
  buf.fill(3,300);assert.equal(compareEndpoints(buf,300).verdict,'fail');assert.throws(()=>compareEndpoints(buf.subarray(0,599),300));
});
test('known-good state',()=>assert.equal(go(contract(),state()).verdict,'pass'));
test('weaker but internally valid contract is rejected against independently frozen task',()=>{const c=contract();c.constraints[0].tolerance=6;assertContract(c);assert.throws(()=>lockedContract(Buffer.from(JSON.stringify(c)),readJSON(new URL('../tasks/intro.json',import.meta.url))),/K01/);});
test('master interval and signed delta drive a repair without changing the contract',()=>{
  const c=contract(),before=JSON.stringify(c),r=go(c,state(6));assert.equal(r.verdict,'fail');assert.deepEqual(r.diagnostics[0].delta_frames,[6,6]);
  assert.deepEqual(r.diagnostics[0].delta_seconds,[0.2,0.2]);assert.equal(go(c,state(6+timingPatch(r).adjustment)).verdict,'pass');assert.equal(JSON.stringify(c),before);
});
test('early is negative, not absolute error',()=>assert.deepEqual(go(contract(),state(-3)).diagnostics[0].delta_frames,[-3,-3]));
test('inclusive tolerance boundary',()=>{const c=contract();c.constraints[0].tolerance=2;assert.equal(go(c,state(2)).verdict,'pass');assert.equal(go(c,state(3)).verdict,'fail');});
test('wrong rate or viewport invalidates a pass',()=>{const s=state();s.clock.fps=60;assert.equal(go(contract(),s).verdict,'fail');});
test('one missing frame is unverified',()=>{const s=state();s.samples.splice(17,1);assert.equal(go(contract(),s).verdict,'unverified');});
test('duplicate frame cannot fill missing sample',()=>{const s=state();s.samples[18].frame=17;assert.equal(go(contract(),s).verdict,'unverified');});
test('duplicate element ID or malformed box is not usable evidence',()=>{for(const edit of [row=>row.push(row[0]),row=>row[0].box[0]=NaN]){const s=state();edit(s.samples[0].items);assert.equal(go(contract(),s).verdict,'unverified');}});
test('never observed binding stays unverified',()=>{const s=state();s.samples.forEach(row=>row.items=row.items.slice(0,1));assert.equal(go(contract(),s).verdict,'unverified');});
test('disappear then reappear is not one continuous interval, not safe to auto-repair',()=>{const s=state();s.samples[33].items[1].visible=false;const report=go(contract(),s);assert.equal(report.verdict,'fail');assert.equal(timingPatch(report),null);});
test('overlap exemption is pair- and interval-specific (end exclusive)',()=>{const c=contract(),s=cross(state());assert.equal(go(c,s).verdict,'fail');c.declared_overlaps=[{a:'brand',b:'caption',start:15,end:44,reason:'transition'}];assert.deepEqual(go(c,s).diagnostics[0].frame_ranges,[[44,45]]);c.declared_overlaps[0].end=45;assert.equal(go(c,s).verdict,'pass');});
test('safe-area geometry uses stage pixels',()=>{const s=state();s.samples[23].items[1].box[0]=-10;assert.equal(go(contract(),s).diagnostics[0].max_overflow_px,22);});
test('unknown refs, orphan exception, impossible range, threshold and silent downgrade are invalid',()=>{
  for (const edit of [c=>c.constraints[0].id='unknown',c=>c.constraints[0].tolerance=30,c=>c.constraints.pop() && (c.declared_overlaps=[{a:'brand',b:'caption',start:0,end:1,reason:'test'}]),c=>c.constraints[0].end=99,c=>c.constraints[3].max_ratio=1.1,c=>c.constraints[0].type='optional',c=>c.constraints.push(c.constraints[0]),c=>c.constraints.shift()]){
    const c=contract();edit(c);assert.throws(()=>assertContract(c));
  }
});
const task=()=>({delivery:{width:640,height:360,fps:30,duration_s:[2,2],frame_count:60,audio_required:true,video_format:'MP4'}});
const meta=()=>({format:{format_name:'mov,mp4,m4a,3gp,3g2,mj2',tags:{major_brand:'isom'}},streams:[{codec_type:'video',width:640,height:360,avg_frame_rate:'30/1',duration:'2.0',nb_frames:'60'},{codec_type:'audio'}]});
test('delivery contract is read independently of artifact',()=>{const m=meta();assert.equal(checkMedia(task(),m).verdict,'pass');m.streams[0].duration='2.2';assert.equal(checkMedia(task(),m).verdict,'fail');});
test('optional audio is not forbidden or required',()=>{const t=task(),m=meta();m.streams.pop();assert.equal(checkMedia(t,m).verdict,'fail');t.delivery.audio_required=false;assert.equal(checkMedia(t,m).verdict,'pass');});
test('frame count missing on exact-count task is unverified, not a synthesized success',()=>{const m=meta();delete m.streams[0].nb_frames;assert.equal(checkMedia(task(),m).verdict,'unverified');});
test('poster frame and MOV renamed as MP4 do not pass',()=>{const m=meta();m.streams[0].disposition={attached_pic:1};assert.equal(checkMedia(task(),m).verdict,'fail');const other=meta();other.format.tags.major_brand='qt  ';assert.equal(checkMedia(task(),other).verdict,'fail');});
test('unknown container brand is unverified',()=>{const m=meta();m.format.tags.major_brand='xxxx';assert.equal(checkMedia(task(),m).verdict,'unverified');});
test('absent delivery dimensions reject the task, not a negative on the video',()=>{const t=task();delete t.delivery.width;assert.throws(()=>deliveryContract(t));});
test('CLI preserves pass / fail / unverified / input-error exit codes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'c2v-test-')),file=join(dir,'state.json');
  for(const [s,code] of [[state(),0],[state(6),1],[{...state(),samples:[]},2]]){
    writeFileSync(file,JSON.stringify(s));const r=spawnSync(process.execPath,['bin/c2v.mjs','check','contracts/intro.json',file]);assert.equal(r.status,code,String(r.stderr));assert.ok(JSON.parse(r.stdout).input_sha256);
  }
  assert.equal(spawnSync(process.execPath,['bin/c2v.mjs','validate',join(dir,'absent')]).status,3);
});
