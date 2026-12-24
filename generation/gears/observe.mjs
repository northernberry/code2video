// Fixture-specific independent readback. Only the encoded video and expected
// geometry are inputs. Never import the generated plan, renderer or motion code.
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const targets = [[24,0,0],[84,22.5,-36],[155,45,-72]];
export function judgeMarks(rows) {
  return rows.length===targets.length && targets.every(([frame,a,b],i)=>{
    const row=rows[i];
    return row?.frame===frame && Number.isFinite(row.left) && Number.isFinite(row.right) &&
      Math.abs(row.left-a)<1.5 && Math.abs(row.right-b)<1.5;
  });
}

async function observe(file) {
  const browser=await chromium.launch({executablePath:process.env.C2V_CHROME,headless:true});
  try {
    const page=await browser.newPage();
    return await page.evaluate(async ({bytes,frames})=>{
      const video=document.createElement('video');
      const canvas=document.createElement('canvas');
      canvas.width=960; canvas.height=540;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      function wait(event) {
        return new Promise((ok,fail)=>{
          const timer=setTimeout(()=>fail(Error('Timed out: '+event)),8000);
          video.onerror=()=>{clearTimeout(timer);fail(Error('Video decode failed'));};
          video.addEventListener(event,()=>{clearTimeout(timer);ok();},{once:true});
        });
      }
      const loaded=wait('loadeddata');
      video.src='data:video/mp4;base64,'+bytes;
      await loaded;
      if (video.videoWidth!==960 || video.videoHeight!==540 || Math.abs(video.duration-8)>.02) throw Error('Wrong test film');
      function angle(cx,left) {
        const pixels=ctx.getImageData(cx-60,225,120,120).data;
        let dx=0,dy=0,count=0;
        for(let y=0;y<120;y++) for(let x=0;x<120;x++) {
          const u=x-59.5,v=y-59.5,r=Math.hypot(u,v);
          if (r<24 || r>54) continue;
          const i=4*(120*y+x), red=pixels[i],green=pixels[i+1],blue=pixels[i+2];
          if (left ? red-green>65 && red-blue>85 : green-red>65 && blue-red>55) {
            dx+=u;dy+=v;count++;
          }
        }
        if(count<65 || Math.hypot(dx,dy)<count*29) throw Error('Missing or ambiguous mark');
        return Math.round(Math.atan2(dx,-dy)*18000/Math.PI)/100;
      }
      const results=[];
      for(const frame of frames) {
        const ready=wait('seeked');
        video.currentTime=(frame+.5)/24;
        await ready;
        ctx.drawImage(video,0,0);
        results.push({frame,left:angle(249,true),right:angle(496,false)});
      }
      return results;
    },{bytes:readFileSync(file,'base64'),frames:targets.map(t=>t[0])});
  } finally { await browser.close(); }
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const rows=await observe(process.argv[2]);
  const pass=judgeMarks(rows);
  console.log(JSON.stringify({scope:'three marker directions on decoded MP4',rows,pass}));
  if(!pass) process.exitCode=1;
}
