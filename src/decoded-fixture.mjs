import {execFileSync} from 'node:child_process';

// Independent, purposely fixture-specific semantic proxy. It reads only the MP4, never
// code, IDs, contract or DOM. The selected pixel patch is inside the orange caption card.
export function decodedCue(file) {
  const decode=args=>execFileSync(process.env.C2V_FFMPEG || 'ffmpeg',
    ['-nostdin','-v','error','-threads','1','-i',file,...args,'pipe:1'],{maxBuffer:4*1024*1024,timeout:25000});
  const rgb=decode(['-map','0:v:0','-vf','crop=4:4:54:224,scale=1:1','-fps_mode','passthrough','-f','rawvideo','-pix_fmt','rgb24']);
  const pcm=decode(['-map','0:a:0','-ac','1','-ar','48000','-f','s16le']);
  if(rgb.length!==60*3 || pcm.length<2*48000*1.9) throw Error('Decoded evidence incomplete');
  const intervals=[];
  for(let f=0;f<60;f++) {
    if(rgb[f*3]>180 && rgb[f*3+1]>95 && rgb[f*3+2]<150) {
      if(intervals.at(-1)?.[1]===f) intervals.at(-1)[1]++;
      else intervals.push([f,f+1]);
    }
  }
  let onset=null;
  for(let i=0;i<pcm.length/2;i++) if(Math.abs(pcm.readInt16LE(i*2))>2000){onset=i/48000;break;}
  if(onset===null || intervals.length!==1) throw Error('Expected one visible caption card and an audible cue');
  return {pixel_intervals:intervals,audio_onset_s:onset,caption_minus_audio_s:intervals[0][0]/30-onset};
}
