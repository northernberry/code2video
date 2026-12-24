import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';

function numeric(value) {if (value === undefined || value === null || value === '') return null; const n=Number(value);return Number.isFinite(n)?n:null;}
function rate(value) {const [a,b]=String(value).split('/').map(Number);return a>0&&b>0?a/b:null;}
export function deliveryContract(task) {
  const d=task?.delivery;
  if (!d || ![d.width,d.height].every(n=>Number.isSafeInteger(n)&&n>0) ||
    !Number.isFinite(d.fps)||d.fps<=0 || typeof d.audio_required!=='boolean' || d.video_format?.toUpperCase()!=='MP4' ||
    !Array.isArray(d.duration_s)||d.duration_s.length!==2||!d.duration_s.every(n=>Number.isFinite(n)&&n>0)||d.duration_s[1]<d.duration_s[0] ||
    (d.frame_count!==undefined && !(Number.isSafeInteger(d.frame_count)&&d.frame_count>0))) throw Error('Unsupported delivery contract');
  return {width:d.width,height:d.height,fps:d.fps,duration_s:d.duration_s,audio_required:d.audio_required,frame_count:d.frame_count??null};
}
export function probeMedia(path) {
  return JSON.parse(execFileSync(process.env.C2V_FFPROBE || 'ffprobe', ['-v','error','-show_streams','-show_format','-of','json',resolve(path)],{encoding:'utf8',timeout:20000,maxBuffer:2*1024*1024}));
}
export function checkMedia(task,probe) {
  const c=deliveryContract(task), diagnostics=[], streamListKnown=Array.isArray(probe?.streams)&&probe.streams.every(s=>s&&typeof s.codec_type==='string'), streams=streamListKnown?probe.streams:[];
  const videos=streams.filter(s=>s.codec_type==='video'&&!s.disposition?.attached_pic);
  const test=(field,actual,expected,ok)=>{if(actual===null||!ok) diagnostics.push({check_id:'O01_output',field,expected,actual,kind:actual===null?'unverified':'fail'});};
  const format=typeof probe?.format?.format_name==='string'?probe.format.format_name.split(','):[], brand=typeof probe?.format?.tags?.major_brand==='string'?probe.format.tags.major_brand.trim():null;
  // MOV and MP4 share a demuxer; checking the file extension or format_name alone is insufficient.
  const knownMP4=brand && /^(isom|iso[2-9]|mp4[12]|avc1|M4V|dash|MSNV)$/.test(brand);
  test('mp4',!format.length?null:!format.includes('mp4')?false:!brand?null:knownMP4?true:brand==='qt'?false:null,true,format.includes('mp4')&&knownMP4);
  test('video_stream_count',streamListKnown?videos.length:null,1,videos.length===1);
  const s=videos[0]??{}, actual={width:numeric(s.width),height:numeric(s.height),fps:rate(s.avg_frame_rate),
    duration_s:numeric(s.duration),frame_count:numeric(s.nb_frames),audio:streamListKnown?streams.some(s=>s.codec_type==='audio'):null};
  for(const field of ['width','height']) test(field,actual[field],c[field],actual[field]===c[field]);
  test('fps',actual.fps,c.fps,actual.fps!==null && Math.abs(actual.fps-c.fps)<1e-6);
  // Allow at most half of one frame for rounding reported stream duration.
  test('duration_s',actual.duration_s,c.duration_s,actual.duration_s>=c.duration_s[0]-0.5/c.fps && actual.duration_s<=c.duration_s[1]+0.5/c.fps);
  if(c.frame_count!==null) test('frame_count',actual.frame_count,c.frame_count,actual.frame_count===c.frame_count);
  if(c.audio_required) test('audio',actual.audio,true,actual.audio);
  return {scope:'delivery-metadata-only',verdict:diagnostics.some(d=>d.kind==='fail')?'fail':diagnostics.length?'unverified':'pass',actual,contract:c,diagnostics};
}
