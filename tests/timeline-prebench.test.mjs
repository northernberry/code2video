import test from 'node:test';import assert from 'node:assert/strict';
import {assertContract} from '../src/contracts.mjs';import {checkScene,witnessOnly} from '../src/check.mjs';import {checkAudioClip} from '../src/audio-clock.mjs';
import {publicBrief,hiddenLabels} from '../src/e0.mjs';import {checkMedia} from '../src/media.mjs';import {processMetrics} from '../src/process-metrics.mjs';
import {measureLitFrame,validatePixelChecks} from '../src/pixel-check.mjs';
const win=(id,start,end,tolerance=0)=>({type:'visible_interval',id,start,end,tolerance});
const layout=(rules=[])=>({version:'0.1-frame',objects:['a','b'],master_clock:{fps:10,frames:10},stage:{width:10,height:10},constraints:[win('a',1,4),win('b',4,7,1),...rules]});
const cut=(g=0)=>({type:'shot_boundary',before:'a',after:'b',gap_frames:g});
const clockCase=(n=4)=>({clock:{fps:10,frames:10},stage:{width:10,height:10},samples:Array.from({length:10},(_,frame)=>({frame,items:[['a',1,4],['b',n,n+3]].map(([id,s,e])=>({id,visible:frame>=s&&frame<e,box:[1,1,1,1]}))}))});
test('adjacent shots: exact cut, requested pause/dissolve, and undeclared gap or overlap',()=>{
  for(const [start,g,expected] of [[4,0,'pass'],[3,-1,'pass'],[5,1,'pass'],[3,0,'fail'],[5,0,'fail']]){
    const r=checkScene(layout([cut(g)]),clockCase(start));assert.equal(r.verdict,expected);if(expected==='fail')assert.equal(r.diagnostics[0].actual,start-4);
  }
});
test('contradictory timing fails admission, including an impossible cycle but not zero-gap simultaneous onsets',()=>{
  assert.throws(()=>assertContract(layout([cut(2)])),/contradict/);
  const c=layout();c.constraints=[win('a',1,8,5),win('b',1,8,5)];
  const after=(a,b,g)=>({type:'event_order',before:a,after:b,min_gap:g,max_gap:g});c.constraints.push(after('a','b',1),after('b','a',1));assert.throws(()=>assertContract(c),/contradict/);
  c.constraints.splice(2,2,after('a','b',0),after('b','a',0));assertContract(c);
});
const audio={type:'audio_clip',source:'tone.wav',sha256:'1'.repeat(64),src_in:6,src_out:10,master_in:3,master_out:7};
const astate=()=>({...clockCase(),audioAssets:{'tone.wav':{sha256:audio.sha256,ticks:44100,time_base:'1/44100'}},samples:clockCase().samples.map(s=>({...s,audio:s.frame>=3&&s.frame<7?[{source:'tone.wav',id:'instance',master:s.frame,media:s.frame+3,rate:1}]:[]}))});
const audioCheck=s=>checkAudioClip(audio,s,'#/constraints/2');
test('audio check: exact sample boundary, source overrun by a single sample, same endpoints with a mid-clip discontinuity',()=>{
  const s=astate();assert.equal(audioCheck(s),null);s.audioAssets['tone.wav'].ticks--;assert.equal(audioCheck(s).reason,'requested trim exceeds actual source');
  s.audioAssets['tone.wav'].ticks++;s.samples[4].audio[0].media++;assert.equal(audioCheck(s).first_mismatched_frame,4);
});
test('audio check: no inference from contract, missing asset, wrong source hash, ambiguous instance or unsupported speed',()=>{
  for(const mutate of [s=>delete s.samples[0].audio,s=>s.audioAssets={},s=>s.audioAssets['tone.wav'].sha256='2'.repeat(64),s=>s.samples[3].audio.push(s.samples[3].audio[0]),s=>s.samples[3].audio[0].rate=2,s=>s.samples[4].audio[0].id='different',s=>s.samples.forEach(x=>x.audio=[])]){
    const s=astate();mutate(s);assert.equal(checkScene(layout([audio]),s).verdict,'unverified');}
  for(const change of [{src_in:-1},{source:'../other'},{master_out:11},{src_out:9},{sha256:'bad'}])assert.throws(()=>assertContract(layout([{...audio,...change}])));
});
test('missing clock/streams are unknown, but measured mismatches remain defects',()=>{
  for(const x of [{},null,{...clockCase(),stage:null}])assert.equal(checkScene(layout(),x).verdict,'unverified');
  assert.equal(checkScene(layout(),{...clockCase(),clock:{fps:24,frames:10}}).verdict,'fail');
  const t={delivery:{width:10,height:10,fps:10,frame_count:10,duration_s:[1,1],audio_required:true,video_format:'MP4'}};
  assert.equal(checkMedia(t,{}).verdict,'unverified');assert.equal(checkMedia(t,{streams:[]}).verdict,'fail');
});
test('partial witnesses cannot cite frames outside source or requested range, malformed geometry or visibility',()=>{
  const c=layout([{type:'safe_area',id:'a',margin:2}]);const s=clockCase();s.samples=[s.samples[2]];
  assert.equal(witnessOnly(c,s,[1,3]).diagnostics[0].frame,2);assert.equal(witnessOnly(c,s,[3,4]),null);
  for(const f of [-1,10,2.5])assert.equal(witnessOnly(c,{...s,samples:[{...s.samples[0],frame:f}]}),null);
  s.samples[0].items[0].visible='yes';assert.equal(witnessOnly(c,s),null);
});
test('public rules and private identity mapping cover all live types without exposing source hash or an observed value',()=>{
  const c=layout([cut(),audio,{type:'event_order',before:'a',after:'b',min_gap:2,max_gap:4},
    {type:'framing_2d',id:'a',start:1,end:3,area:[0,1]},{type:'framing_2d',id:'a',start:3,end:4,area:[0,1]}]);
  const b=publicBrief(assertContract(c));assert.equal(b.rules.length,8);assert.ok(!JSON.stringify(b).includes(audio.sha256));
  assert.deepEqual(hiddenLabels(c,['T02_shot_boundary:a:b','T04_audio_clip:tone.wav','T02_event_order:a:b','C02_screen_framing:a@#/constraints/6']),['R3','R4','R5','R7']);
  assert.throws(()=>hiddenLabels(c,['C02_screen_framing:a']),/ambiguous/);
});
test('process times come from completed render stages; skipped preview is null; stderr/remote calls are not guessed',()=>{
  const row=(stage,status,start_ms,elapsed_ms)=>({stage,status,start_ms,elapsed_ms});
  const r=processMetrics({elapsed_ms:99,trace:[row('proxy','error',1,3),row('propose','ok',4,5),row('preview','ok',21,10),row('final','ok',31,50)]});
  assert.equal(r.time_to_first_preview_ms,31);assert.equal(r.time_to_first_full_preview_ms,31);assert.equal(r.render_job_attempts,3);assert.equal(r.editor_proposals_attempted,1);
  assert.equal(processMetrics({elapsed_ms:21,trace:[{stage:'proxy',status:'skipped_for_final_reserve'}]}).time_to_first_preview_ms,null);
  assert.throws(()=>processMetrics({elapsed_ms:21,trace:[row('preview','ok',3,-1)]}));
});
test('non-black is opt-in per ROI/frame; equality at the fraction passes, equal luma stays dark, absent bytes cannot certify',()=>{
  const v={id:'body',type:'non_black',frame:0,roi:[0,0,2,1],max_luma:16,min_lit_fraction:0.5},c=layout();validatePixelChecks([v],c);
  assert.equal(measureLitFrame(Buffer.from([16,16,16,17,17,17]),v).verdict,'pass');assert.equal(measureLitFrame(Buffer.alloc(6,16),v).verdict,'fail');assert.equal(measureLitFrame(Buffer.alloc(0),v).verdict,'unverified');
  for(const patch of [{min_lit_fraction:undefined},{max_luma:undefined},{frame:10},{roi:[1,1,10,10]}])assert.throws(()=>validatePixelChecks([{...v,...patch}],c));
});
