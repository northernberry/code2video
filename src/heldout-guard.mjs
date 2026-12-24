import {spawn} from 'node:child_process';
export function frameDiff(a,b,width,height,exclude=[{x:0,y:0,w:128,h:128}]){if(a.length!==width*height*3||b.length!==a.length)throw Error('bad decoded frame length');let sum=0,n=0,large=0;
  for(let y=0;y<height;y++){
    const spans=exclude.filter(r=>y>=r.y&&y<r.y+r.h).map(r=>[Math.max(0,r.x),Math.min(width,r.x+r.w)]).sort((a,b)=>a[0]-b[0]);let left=0;
    function scan(right){for(let k=(y*width+left)*3;k<(y*width+right)*3;k++){const d=Math.abs(a[k]-b[k]);sum+=d;large+=Number(d>12);n++;}}
    for(const [l,r] of spans){if(l>left)scan(l);left=Math.max(left,r);}if(left<width)scan(width);
  }
  if(n===0)throw Error('no background pixels');return {mean:sum/n,fraction:large/n};}
async function* raw(file,size,children){const cmd=spawn(process.env.C2V_FFMPEG||'ffmpeg',['-v','error','-nostdin','-threads','1','-i',file,'-map','0:v:0','-an','-fps_mode','passthrough','-threads:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{stdio:['ignore','pipe','ignore']});children.push(cmd);
  const exit=new Promise((ok)=>{cmd.once('error',()=>ok(-1));cmd.once('close',ok);});let bytes=Buffer.allocUnsafe(size),at=0;
  for await(const chunk of cmd.stdout){let p=0;while(p<chunk.length){const part=Math.min(size-at,chunk.length-p);chunk.copy(bytes,at,p,p+part);at+=part;p+=part;if(at===size){yield bytes;bytes=Buffer.allocUnsafe(size);at=0;}}}
  if(at||await exit!==0)throw Error('incomplete FFmpeg evidence');}
export async function compareOutside(a,b,width,height,n,{exclude,maxMeanLimit=1,maxFractionLimit=.002}={}){const kids=[],it=[raw(a,width*height*3,kids),raw(b,width*height*3,kids)];let maxMean=0,maxFraction=0;const failed=[];
  try{for(let i=0;i<n;i++){const [x,y]=await Promise.all(it.map(k=>k.next()));if(x.done||y.done)throw Error('frame count mismatch');const d=frameDiff(x.value,y.value,width,height,exclude);maxMean=Math.max(maxMean,d.mean);maxFraction=Math.max(maxFraction,d.fraction);if(d.mean>maxMeanLimit||d.fraction>maxFractionLimit)failed.push(i);}
    if((await Promise.all(it.map(k=>k.next()))).some(r=>!r.done))throw Error('unconsumed frames');return {pass:!failed.length,frames:n,maxMean,maxFraction,failed};
  }finally{for(const k of kids)if(k.exitCode===null&&!k.killed)k.kill('SIGTERM');}}

export function preservationMask(mark,normal=false){
  if(!mark.pass)throw Error('A missing or malformed marker cannot excuse background changes');
  if(normal)return []; // clean controls: keep the entire canvas, including the original signature
  const cover=(x,y,w=10,h=10)=>({x:Math.max(0,x-8),y:Math.max(0,y-8),w:w+16,h:h+16});
  return [cover(8,8),cover(mark.min_x,mark.min_y,10+mark.max_x-mark.min_x,10+mark.max_y-mark.min_y)];
}
