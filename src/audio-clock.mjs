import {execFileSync} from 'node:child_process';
import {readFileSync,realpathSync,statSync} from 'node:fs';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {digest,safeAssetPath} from './contracts.mjs';

// Actual local file, not an author-supplied duration. Keep integer ticks and a rational
// time base so an exclusive end exactly on the last sample is legal at any integer fps.
export function inspectAudioAsset(publicDir,source){
  if(!safeAssetPath(source))throw Error('Invalid public audio path');
  if(!publicDir)return {issue:'no public asset directory'};
  try{
    const path=realpathSync(resolve(publicDir,source)),rel=relative(realpathSync(publicDir),path);
    if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||!statSync(path).isFile()||statSync(path).size>64*1024*1024)return {issue:'not a bounded project asset'};
    const hash=digest(readFileSync(path));
    const {streams}=JSON.parse(execFileSync(process.env.C2V_FFPROBE||'ffprobe',['-v','error','-protocol_whitelist','file,pipe',
      '-select_streams','a','-show_entries','stream=duration_ts,time_base','-of','json',path],{encoding:'utf8',timeout:15000,maxBuffer:256*1024}));
    if(streams?.length!==1||!Number.isSafeInteger(streams[0].duration_ts)||streams[0].duration_ts<=0||!/^([1-9]\d*)\/([1-9]\d*)$/.test(streams[0].time_base))return {sha256:hash,issue:'no unique measured audio duration'};
    return {sha256:hash,ticks:streams[0].duration_ts,time_base:streams[0].time_base};
  }catch{return {issue:'local audio identity or duration unavailable'};}
}

export function checkAudioClip(r,state,ref){
  const common={target:r.source,contract_ref:ref};
  const unknown=reason=>({check_id:'U05_audio_clock',...common,reason});
  if(!Object.hasOwn(state.audioAssets??{},r.source))return unknown('no measured source');
  const asset=state.audioAssets[r.source];
  if(!asset||!Number.isSafeInteger(asset.ticks)||asset.ticks<=0||!/^([1-9]\d*)\/([1-9]\d*)$/.test(asset.time_base)||asset.sha256!==r.sha256)return unknown('source identity or measured duration unavailable');
  const [num,den]=asset.time_base.split('/').map(BigInt),fps=BigInt(state.clock.fps);
  const sourceLimit=BigInt(asset.ticks)*num*fps;
  const expected={master:[r.master_in,r.master_out],source:[r.src_in,r.src_out]},evidence='renderer audio schedule + measured local source duration';
  const fail=fields=>({check_id:'T04_audio_clip',...common,evidence,expected,...fields});
  if(BigInt(r.src_out)*den>sourceLimit)return fail({reason:'requested trim exceeds actual source',source_ticks:asset.ticks,time_base:asset.time_base});
  const seen=new Set(),observed=[];
  for(const {frame,audio} of state.samples){
    if(!Array.isArray(audio))return unknown('missing renderer sample');
    const matches=audio.filter(a=>a?.source===r.source);if(matches.length>1)return unknown('multiple simultaneous uses of the same source');
    if(!matches.length)continue;const [a]=matches;
    if(typeof a.id!=='string'||!a.id||a.master!==frame||a.rate!==1||!Number.isSafeInteger(a.media))return unknown('unsupported or inconsistent source clock');
    seen.add(a.id);observed.push([frame,a.media]);
  }
  if(seen.size!==1)return unknown(seen.size?'multiple instances of bound asset':'no bound audio instance observed');
  const [[start,sourceStart]]=observed,[last,sourceLast]=observed.at(-1);
  const actual={master:[start,last+1],source:[sourceStart,sourceLast+1]},bad=observed.find(([f,s],i)=>f!==start+i||s!==sourceStart+i||s<0||BigInt(s+1)*den>sourceLimit);
  if(bad||start!==r.master_in||last+1!==r.master_out||sourceStart!==r.src_in||sourceLast+1!==r.src_out)
    return fail({actual,...(bad?{first_mismatched_frame:bad[0],media_frame:bad[1]}:{}),source_ticks:asset.ticks,time_base:asset.time_base});
  return null;
}
