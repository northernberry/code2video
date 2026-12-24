import {execFileSync} from 'node:child_process';

// Task-owned luminance thresholds. Full-resolution decoded RGB, one frame at a time.
// Integer BT.709 weights on 8-bit code values; not a perceptual or aesthetic judge.
export function validatePixelChecks(list,c){
  if(!Array.isArray(list)||list.length>12)throw Error('Invalid pixel checks');const ids=new Set();
  for(const v of list){if(!v||v.type!=='non_black'||typeof v.id!=='string'||!/^[\w-]{1,40}$/.test(v.id)||ids.has(v.id)||
    !Number.isSafeInteger(v.frame)||v.frame<0||v.frame>=c.master_clock.frames||!Number.isSafeInteger(v.max_luma)||v.max_luma<0||v.max_luma>=255||
    !Number.isFinite(v.min_lit_fraction)||v.min_lit_fraction<=0||v.min_lit_fraction>1||
    !Array.isArray(v.roi)||v.roi.length!==4||!v.roi.every(Number.isSafeInteger))throw Error('Missing explicit non-black frame/thresholds');
    const [x,y,w,h]=v.roi;if(x<0||y<0||w<1||h<1||x+w>c.stage.width||y+h>c.stage.height)throw Error('Pixel crop outside stage');ids.add(v.id);
  }return list;
}
export function measureLitFrame(rgb,v){
  const pixels=v.roi[2]*v.roi[3];if(!Buffer.isBuffer(rgb)||rgb.length!==pixels*3)return {id:v.id,verdict:'unverified',reason:'incomplete RGB crop'};
  let lit=0;for(let i=0;i<rgb.length;i+=3)if(2126*rgb[i]+7152*rgb[i+1]+722*rgb[i+2]>10000*v.max_luma)lit++;
  const actual=lit/pixels,diagnostic={check_id:'V03_non_black',target:v.id,frame:v.frame,roi:v.roi,expected:v.min_lit_fraction,actual,lit,pixels,max_luma:v.max_luma};
  return {id:v.id,verdict:actual>=v.min_lit_fraction?'pass':'fail',diagnostic};
}
export function observePixels(file,v,video){
  const [x,y,w,h]=v.roi;const filter=(video?'select=eq(n\\,'+v.frame+'),':'')+'format=rgb24,crop='+[w,h,x,y].join(':');
  try{const rgb=execFileSync(process.env.C2V_FFMPEG||'ffmpeg',['-nostdin','-v','error','-threads','1','-i',file,'-map','0:v:0','-vf',filter,'-frames:v','1','-threads:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{timeout:30000,maxBuffer:w*h*3+1024,stdio:['ignore','pipe','pipe']});
    return {...measureLitFrame(rgb,v),evidence:video?'decoded-final-mp4':'full-size-preview-pixels'};
  }catch{return {id:v.id,verdict:'unverified',reason:'could not decode requested RGB crop'};}
}
