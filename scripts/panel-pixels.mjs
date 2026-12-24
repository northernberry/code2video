// Independent oracle: official Remotion renderStill + ffmpeg pixel samples, no project.mjs/check.mjs/DOM data.
import {bundle} from '@remotion/bundler';
import {openBrowser,renderStill,selectComposition} from '@remotion/renderer';
import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../corpus/',import.meta.url));
const beforeAfter=[{host:'rve',id:'Count',before:24,after:25,roi:[190,74,260,210],kind:'digit'},
  {host:'life',id:'BarChart',before:20,after:30,roi:[75,175,50,400],kind:'bar'}];
const base=resolve(process.argv[2]??'artifacts');mkdirSync(base,{recursive:true});const out=mkdtempSync(join(base,'pixels-'));
const tmp=mkdtempSync(join(tmpdir(),'c2v-stills-')),browserExecutable=process.env.C2V_CHROME;
const browser=await openBrowser('chrome',{browserExecutable});const results=[];
try{
  for(const p of beforeAfter){
    const host=join(root,p.host),serveUrl=await bundle({entryPoint:join(host,'entry.tsx'),rootDir:host,outDir:join(tmp,p.host),enableCaching:false,gitSource:null});
    const composition=await selectComposition({serveUrl,id:p.id,inputProps:{},puppeteerInstance:browser});let counts=[];
    for(const f of [p.before,p.after]){
      const file=join(out,p.id+'-'+f+'.png');await renderStill({serveUrl,composition,frame:f,output:file,imageFormat:'png',inputProps:{},puppeteerInstance:browser,
        logLevel:'error',overwrite:false});
      const [x,y,w,h]=p.roi, rgb=execFileSync(process.env.C2V_FFMPEG||'ffmpeg',['-v','error','-nostdin','-threads','1','-i',file,
        '-vf','crop='+[w,h,x,y].join(':'),'-frames:v','1','-threads:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{timeout:15000,maxBuffer:2*1024*1024});
      if(rgb.length!==w*h*3)throw Error('Incomplete pixel evidence');let count=0;
      for(let i=0;i<rgb.length;i+=3){const [r,g,b]=[rgb[i],rgb[i+1],rgb[i+2]];
        if(p.kind==='digit' ? r>25 && g>30 && b>48 && r>=b-25 : b>210 && r>75 && r<130 && g>70 && g<130)count++;
      }counts.push(count);
    }
    const ok=counts[0]===0 && counts[1]>0;results.push({composition:p.id,frames:[p.before,p.after],roi:p.roi,matching_pixels:counts,ok});
    if(!ok)break;
  }
}finally{await browser.close({silent:true});rmSync(tmp,{recursive:true,force:true});}
const ok=results.length===beforeAfter.length&&results.every(r=>r.ok);writeFileSync(join(out,'summary.json'),JSON.stringify({scope:'selected image transitions only',ok,results},null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({out,ok,results}));if(!ok)process.exitCode=1;
