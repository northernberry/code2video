import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,copyFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
import {campaign,defaultBudget} from '../src/campaign.mjs';
import {digest,readJSON} from '../src/contracts.mjs';
const root=fileURLToPath(new URL('../fixtures/word-cue/',import.meta.url)),base=resolve(process.argv[2]??'artifacts');mkdirSync(base,{recursive:true});
const out=mkdtempSync(join(base,'word-')),input=join(out,'input');mkdirSync(join(input,'public'),{recursive:true});
for(const src of ['entry.jsx','project.json'])copyFileSync(join(root,src),join(input,src));copyFileSync(join(root,'contract.json'),join(out,'contract.json'));
const wav=join(input,'public/paper.wav');const ff=process.env.C2V_FFMPEG||'ffmpeg';
// Fixed English word, CPU synthesis, no provider/key/download. Remove leading silence so the
// independent acceptance window is determined by source playback placement within one frame.
execFileSync(ff,['-nostdin','-v','error','-f','lavfi','-i','flite=text=paper:voice=slt','-af','silenceremove=start_periods=1:start_threshold=-42dB:start_silence=0',
  '-ac','1','-ar','16000','-c:a','pcm_s16le',wav],{timeout:20000});
const a={id:'paper-anchor',word:'paper',source:'public/paper.wav',sha256:digest(readFileSync(wav)),caption:'word',toleranceFrames:1,clipStartFrame:18};
const task={task_id:'spoken-word-caption',project:'input/project.json',contract:'contract.json',contract_sha256:digest(readFileSync(join(out,'contract.json'))),editable:['entry.jsx'],audioChecks:[a],
  policy:defaultBudget,delivery:{width:640,height:360,fps:30,duration_s:[2.4,2.4],frame_count:72,audio_required:true,video_format:'MP4'}};
const taskfile=join(out,'task.json');writeFileSync(taskfile,JSON.stringify(task,null,2)+'\n',{flag:'wx'});
const {out:run,result:r}=await campaign(taskfile,out);assert.equal(r.delivery?.status,'verified',JSON.stringify({stop:r.stop,delivery:r.delivery,trace:r.trace}));
const feedback=r.trace.find(t=>t.stage==='semantic_feedback')?.diagnostics[0];assert.equal(feedback?.check_id,'T03_word_sync');assert.ok(Math.abs(feedback.delta_frames-6)<=1);
assert.equal(r.rounds,1);const anchor=r.delivery.semantic.observations[0];assert.ok(Math.abs(anchor.captionFrame-18)<=1);assert.ok(Math.abs(anchor.word_s-0.6)<1/30);
const fixed=readFileSync(join(run,r.delivery.version,'entry.jsx'),'utf8');assert.notEqual(fixed,readFileSync(join(root,'entry.jsx'),'utf8'));
assert.equal(readJSON(join(run,'report.json')).contract_sha256,task.contract_sha256);console.log(JSON.stringify({out,run,ok:true,feedback,final:anchor}));
// No DOM/annotation for this confirmation: scan the decoded pixels for the caption's
// light glyphs on dark background, then compare to independently matched final audio.
const mp4=join(run,r.delivery.artifact_dir,r.delivery.file),rgb=execFileSync(ff,['-v','error','-nostdin','-threads','1','-i',mp4,'-map','0:v:0','-vf','crop=180:72:80:168','-fps_mode','passthrough','-f','rawvideo','-threads:v','1','-pix_fmt','rgb24','pipe:1'],{timeout:15000,maxBuffer:4*1024*1024});
const stride=180*72*3;assert.equal(rgb.length,72*stride);const visible=[];
for(let frame=0;frame<72;frame++){let lit=0;for(let j=frame*stride;j<(frame+1)*stride;j+=3)if(rgb[j]>160&&rgb[j+1]>160&&rgb[j+2]>145)lit++;if(lit>30)visible.push(frame);}
assert.ok(visible.length&&Math.abs(visible[0]-anchor.audioFrame)<=1);assert.equal(visible[0],anchor.captionFrame);
writeFileSync(join(out,'decoded-sync.json'),JSON.stringify({run:run.slice(out.length+1),final_sha256:r.delivery.sha256,
  evidence:'final MP4 only: light caption pixels + matched reference audio',decoded_caption_frame:visible[0],audio_frame:anchor.audioFrame,audio_onset_s:anchor.word_s,
  difference_frames:visible[0]-anchor.audioFrame},null,2)+'\n',{flag:'wx'});
