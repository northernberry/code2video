import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';

export function compareEndpoints(rgb,frameBytes) {
  if(!Number.isSafeInteger(frameBytes)||frameBytes<3||frameBytes%3||rgb.length!==2*frameBytes) throw Error('Expected exactly two decoded RGB frames');
  let sum=0,large=0;
  for(let i=0;i<frameBytes;i++) {const d=Math.abs(rgb[i]-rgb[i+frameBytes]);sum+=d;if(d>8)large++;}
  // W0100 task brief gives both bounds. Count channels, not pixels or luminance.
  return {verdict:sum<=2*frameBytes&&large*100<=frameBytes?'pass':'fail',channels:frameBytes,
    mean_abs_channels_u8:sum/frameBytes,fraction_abs_gt8:large/frameBytes,limits:{mean_u8:2,fraction_gt8:0.01}};
}
export function checkW0100Seam(file) {
  const size=1920*1080*3;
  const rgb=execFileSync(process.env.C2V_FFMPEG||'ffmpeg',['-v','error','-nostdin','-threads','2','-i',resolve(file),
    '-map','0:v:0','-vf','select=eq(n\\,0)+eq(n\\,1799)','-fps_mode','passthrough','-frames:v','2',
    '-f','rawvideo','-threads:v','1','-pix_fmt','rgb24','pipe:1'],{maxBuffer:2*size+65536,timeout:90000});
  return {scope:'decoded-loop-endpoint-only',frames:[0,1799],...compareEndpoints(rgb,size)};
}
