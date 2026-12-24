// Engine-only rehearsal: local PCM and layout capture. No model, MP4 or bank generation.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {admitAuthor} from '../src/author.mjs';import {checkScene} from '../src/check.mjs';import {openProject} from '../src/project.mjs';
import {digest,readJSON} from '../src/contracts.mjs';import {doJob} from '../src/render-jobs.mjs';
const base=resolve(process.argv[2]??'artifacts');mkdirSync(base,{recursive:true});
const out=mkdtempSync(join(base,'clock-check-')),root=join(out,'owner');mkdirSync(join(root,'public'),{recursive:true});
// A real WAV with 8,000 samples; ffprobe supplies its own duration/time base.
const wav=Buffer.alloc(44+16000);wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(16000,40);
for(let i=0;i<8000;i++)wav.writeInt16LE(Math.round(12000*Math.sin(i*Math.PI/10)),44+2*i);
writeFileSync(join(root,'public/tone.wav'),wav,{flag:'wx'});
const hash=digest(wav),audio={type:'audio_clip',source:'tone.wav',sha256:hash,src_in:2,src_out:6,master_in:3,master_out:7};
const rules=[{type:'visible_interval',id:'opening',start:1,end:4,tolerance:0},{type:'visible_interval',id:'closing',start:4,end:7,tolerance:1},
  {type:'shot_boundary',before:'opening',after:'closing',gap_frames:0},audio];
const contract={version:'0.1-frame',master_clock:{fps:10,frames:10},stage:{width:320,height:180},objects:['opening','closing'],constraints:rules};
const brief={task_id:'clock-gate',brief:'Two adjacent shots with a trimmed sound.',delivery:{width:320,height:180,fps:10,frame_count:10,duration_s:[1,1],audio_required:true,video_format:'MP4'},assets:[{path:'public/tone.wav',sha256:hash}],requirements:rules.map((rule,i)=>({id:'R'+i,rule}))};
const response={coverage:Object.fromEntries(rules.map((_,i)=>['R'+i,i])),contract,project:{version:1,entry:'entry.jsx',publicDir:'public',composition:'ClockCard'},editable:['entry.jsx'],files:{'entry.jsx':readFileSync(new URL('../fixtures/clock-audit/entry.jsx',import.meta.url),'utf8')}};
const admitted=admitAuthor(brief,response,out,root),project=join(admitted,'project/project.json');
assert.equal(readJSON(join(admitted,'task.json')).assets[0].sha256,hash);
const checks=[];const probe=await openProject(project);
try{
  for(const [name,props,want,code] of [['good',{},'pass'],['gap',{cut:5},'fail','T02_shot_boundary'],['overlap',{cut:3},'fail','T02_shot_boundary'],
    ['late-track',{clip:4},'fail','T04_audio_clip'],['wrong-trim',{trim:3},'fail','T04_audio_clip'],['non-unit rate',{rate:2},'unverified','U05_audio_clock'],['undecodable-font',{badFont:true},'unverified','U04_incomplete_project']]){
    const state=await probe.capture(props,null,['tone.wav']),report=checkScene(contract,state);
    assert.equal(report.verdict,want,JSON.stringify({name,report,audio:state.samples.map(s=>s.audio),assets:state.audioAssets}));
    if(code)assert.deepEqual(report.diagnostics.map(d=>d.check_id),[code]);
    if(name==='undecodable-font')assert.ok(report.diagnostics[0].issues.some(x=>x.includes('failed declared font: C2VCorrupt')));
    checks.push({name,report,...(name==='good'?{ticks:state.audioAssets['tone.wav'],schedule:state.samples.flatMap(s=>s.audio.map(a=>[s.frame,a.media]))}:{})});
  }
}finally{await probe.close();}
assert.equal((await doJob({kind:'check',contract,project})).verdict,'pass');
const changed=structuredClone(contract);changed.constraints[3]={...audio,src_in:8,src_out:12};
assert.equal((await doJob({kind:'check',contract:changed,project})).diagnostics.find(d=>d.check_id==='T04_audio_clip')?.reason,'requested trim exceeds actual source');
// Separate throwaway copy with no public audio; the source and good copy stay intact.
const absent=admitAuthor(brief,response,out,root);renameSync(join(absent,'project/public/tone.wav'),join(absent,'withheld-tone.wav'));
const missing=await doJob({kind:'check',contract,project:join(absent,'project/project.json')});assert.equal(missing.verdict,'unverified');
const receipt={checks,out_of_source:'rejected',missing:missing.diagnostics,model_calls:0,mp4_outputs:0};
writeFileSync(join(out,'receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx'});console.log(JSON.stringify({out,checks:checks.map(v=>[v.name,v.report.verdict]),out_of_source:receipt.out_of_source,missing:missing.verdict}));
