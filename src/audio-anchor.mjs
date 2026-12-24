import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {digest} from './contracts.mjs';
export const anchorRate=16000, block=80; // 5 ms; no assumption about the requested frame number.
function pcm(path){const b=execFileSync(process.env.C2V_FFMPEG||'ffmpeg',['-nostdin','-v','error','-threads','1','-i',path,'-map','0:a:0','-ac','1','-ar',String(anchorRate),'-f','s16le','pipe:1'],{maxBuffer:24*1024*1024,timeout:20000});return Int16Array.from({length:b.length/2},(_,i)=>b.readInt16LE(i*2));}
export function energy(samples){const a=[];for(let i=0;i+block<=samples.length;i+=block){let sum=0;for(let j=i;j<i+block;j++)sum+=samples[j]*samples[j];a.push(Math.sqrt(sum/block));}return a;}
export function locateReference(refPCM,mixPCM){
  const r=energy(refPCM),m=energy(mixPCM);if(r.length<8||r.length>800||m.length>36000||m.length<r.length)return null;
  const peak=Math.max(...r),cut=Math.max(90,peak*0.08);if(peak<200)return null;
  const onset=r.findIndex((v,i)=>v>=cut&&r[i+1]>=cut);if(onset<0)return null;
  const mean=r.reduce((a,b)=>a+b,0)/r.length,d=r.map(v=>v-mean),norm=d.reduce((a,b)=>a+b*b,0);if(norm===0)return null;
  let best=-1,at=-1;const scores=[];
  for(let off=0;off+r.length<=m.length;off++){let dot=0,sum=0,sq=0;for(let j=0;j<r.length;j++){const x=m[off+j];sum+=x;sq+=x*x;dot+=d[j]*x;}
    const v=dot/Math.sqrt(norm*Math.max(1,sq-sum*sum/r.length));scores.push(v);if(v>best){best=v;at=off;}}
  let rival=-1;for(let i=0;i<scores.length;i++)if(Math.abs(i-at)>=10)rival=Math.max(rival,scores[i]);
  if(best<0.93||best-rival<0.025)return null;return {word_s:(at+onset)*block/anchorRate,clip_offset_s:at*block/anchorRate,reference_onset_s:onset*block/anchorRate,correlation:best,runner_up:rival};
}
export function validateAnchors(list,c){
  if(!Array.isArray(list)||list.length>12)throw Error('Invalid audio anchors');const ids=new Set();
  for(const x of list){if(!x||!/^[\w-]{1,40}$/.test(x.id)||ids.has(x.id)||!c.objects.includes(x.caption)||typeof x.word!=='string'||!x.word.trim()||
     typeof x.source!=='string'||!x.source||x.source.startsWith('/')||x.source.split(/[\\/]/).some(s=>!s||s.startsWith('.'))||
     !/^[0-9a-f]{64}$/.test(x.sha256)||!Number.isInteger(x.toleranceFrames)||x.toleranceFrames<0||x.toleranceFrames>c.master_clock.fps/2||
     (x.clipStartFrame!==undefined&&(!Number.isSafeInteger(x.clipStartFrame)||x.clipStartFrame<0||x.clipStartFrame>=c.master_clock.frames)))throw Error('Invalid audio anchor');ids.add(x.id);}
  return list;
}
export function observeAnchors(file,list,sourceDir,starts,fps){
  if(!list.length)return [];let mix;try{mix=pcm(file);}catch{return list.map(x=>({id:x.id,verdict:'unverified',reason:'no decodable audio'}));}
  return list.map(x=>{
    const path=resolve(sourceDir,x.source);if(digest(readFileSync(path))!==x.sha256)throw Error('Changed reference audio');
    const hit=locateReference(pcm(path),mix),captionFrame=starts[x.caption];if(!hit||!Number.isInteger(captionFrame))return {id:x.id,verdict:'unverified',reason:'missing/ambiguous acoustic or caption evidence'};
    const audioFrame=Math.round(hit.word_s*fps),delta_frames=captionFrame-audioFrame;
    const playFrame=Math.round(hit.clip_offset_s*fps);if(x.clipStartFrame!==undefined&&playFrame!==x.clipStartFrame)
      return {id:x.id,verdict:'fail',...hit,diagnostic:{check_id:'T04_audio_source_position',target:x.id,expected:x.clipStartFrame,actual:playFrame}};
    return {id:x.id,word:x.word,evidence:'reference-audio matched to rendered PCM + measured layout onset',...hit,audioFrame,captionFrame,delta_frames,
      verdict:Math.abs(delta_frames)<=x.toleranceFrames?'pass':'fail',diagnostic:{check_id:'T03_word_sync',target:x.caption,expected:audioFrame,actual:captionFrame,delta_frames}};
  });
}
