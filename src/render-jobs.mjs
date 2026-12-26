import {readFileSync,accessSync,mkdtempSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {bundle} from '@remotion/bundler';
import {renderMedia,renderStill,selectComposition,openBrowser} from '@remotion/renderer';
import {descriptor,openProject} from './project.mjs';
import {readJSON,digest} from './contracts.mjs';
import {checkScene,witnessOnly} from './check.mjs';
import {checkMedia,probeMedia} from './media.mjs';
import {observeAnchors} from './audio-anchor.mjs';
import {observePixels} from './pixel-check.mjs';
import {execFf} from './ffbin.mjs';
const require=createRequire(import.meta.url);
export const normalText=s=>s.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase('en');
export function readVerdict(expected,text,confidence,minConfidence){
  if(!Number.isFinite(confidence)||confidence<minConfidence||!normalText(text))return 'unverified';
  return normalText(text)===normalText(expected)?'pass':'fail';
}
export function validateChecks(checks,c){
  if(!Array.isArray(checks)||checks.length>12)throw Error('Invalid image checks');const ids=new Set();
  for(const s of checks){if(!s||!['id','frame','roi','text','minConfidence'].every(k=>Object.hasOwn(s,k))||
      !/^[\w-]{1,40}$/.test(s.id)||ids.has(s.id)||!Number.isInteger(s.frame)||s.frame<0||s.frame>=c.master_clock.frames||
      !Array.isArray(s.roi)||s.roi.length!==4||!s.roi.every(Number.isSafeInteger)||typeof s.text!=='string'||!s.text.trim()||
      !Number.isFinite(s.minConfidence)||s.minConfidence<0||s.minConfidence>100)throw Error('Invalid image check');
    const [x,y,w,h]=s.roi;if(x<0||y<0||w<=0||h<=0||x+w>c.stage.width||y+h>c.stage.height)throw Error('Crop outside stage');ids.add(s.id);
  }return checks;
}
function crop(file,s,video){const [x,y,w,h]=s.roi;
  const vf=(video?'select=eq(n\\,'+s.frame+'),':'')+'crop='+[w,h,x,y].join(':')+',scale=iw*3:ih*3:flags=lanczos,format=gray';
  return execFf('ffmpeg',['-v','error','-nostdin','-threads','1','-i',file,'-vf',vf,'-frames:v','1','-threads:v','1','-f','image2pipe','-vcodec','png','pipe:1'],{timeout:20000,maxBuffer:8*1024*1024});
}
export async function recognize(inputs){
  if(!inputs.length)return {verdict:'pass',observations:[]};
  const {createWorker,PSM}=require('tesseract.js');const langPath=join(dirname(require.resolve('@tesseract.js-data/eng/package.json')),'4.0.0_best_int');
  accessSync(join(langPath,'eng.traineddata.gz'));
  const worker=await createWorker('eng',1,{langPath,cacheMethod:'none'});const observations=[];
  try{await worker.setParameters({tessedit_pageseg_mode:PSM.SINGLE_LINE});for(const {check,file,video} of inputs){
    const bytes=crop(file,check,video),{data:{text,confidence}}=await worker.recognize(bytes);
    observations.push({id:check.id,channel:'screen',frame:check.frame,roi:check.roi,expected:check.text,actual:text.trim(),confidence,
      evidence:video?'decoded-final-mp4':'full-size-preview-pixels',crop_sha256:digest(bytes),verdict:readVerdict(check.text,text,confidence,check.minConfidence)});
  }}finally{await worker.terminate();}
  return {verdict:observations.some(r=>r.verdict==='fail')?'fail':observations.some(r=>r.verdict==='unverified')?'unverified':'pass',observations};
}
export async function doJob(job){
  if(job.kind==='check'){const probe=await openProject(job.project);try{
    // A requested range can supply a witness, never the new version's whole diagnostics.
    const state=await probe.capture({},null,job.contract.constraints.filter(r=>r.type==='audio_clip').map(r=>r.source)),report=checkScene(job.contract,state),onsets={};
    let witness;if(job.rangeOnly){const [start,end]=job.rangeOnly,samples=state.samples.slice(start,end),w=witnessOnly(job.contract,{...state,samples},job.rangeOnly);if(w)witness={...w,range:job.rangeOnly,sampled:samples.length};}
    for(const a of job.anchors??[]){const s=state.samples.find(s=>s.items.some(o=>o.id===a.caption&&o.visible));if(s)onsets[a.caption]=s.frame;}
    return {...report,onsets,...(witness?{witness}:{})};}finally{await probe.close();}}
  const project=descriptor(readJSON(job.project)),dir=dirname(job.project),inputProps=project.inputProps??{},browserExecutable=process.env.C2V_CHROME;
  const tmp=mkdtempSync(join(tmpdir(),'c2v-stage-'));let browser;
  try{
    const repoNodeModules=fileURLToPath(new URL('../node_modules',import.meta.url));
    const serveUrl=await bundle({entryPoint:resolve(dir,project.entry),rootDir:dir,publicDir:project.publicDir?resolve(dir,project.publicDir):null,
      outDir:tmp,enableCaching:false,gitSource:null,
      webpackOverride:c=>({...c,resolve:{...c.resolve,modules:[...(c.resolve?.modules??['node_modules']),repoNodeModules]}})});browser=await openBrowser('chrome',{browserExecutable});
    const opts={serveUrl,inputProps,puppeteerInstance:browser,overwrite:false,logLevel:'error'};
    const composition=await selectComposition({...opts,id:project.composition});
    if(job.kind==='final'){
      const file=join(job.out,'final.mp4');await renderMedia({...opts,composition,outputLocation:file,codec:'h264',audioCodec:'aac',pixelFormat:'yuv420p',imageFormat:'png',concurrency:1,
        offthreadVideoThreads:1,disallowParallelEncoding:true,ffmpegOverride:({args})=>[...args.slice(0,-1),'-threads:v','1',args.at(-1)]});
      const media=checkMedia(job.task,probeMedia(file)),semantic=await recognize(job.checks.map(check=>({file,check,video:true})));
      mergeAnchors(semantic,'pixel',(job.pixelChecks??[]).map(v=>observePixels(file,v,true)));
      mergeAnchors(semantic,'audio',observeAnchors(file,job.anchors??[],dir,job.starts,composition.fps));
      return {verdict:media.verdict==='fail'||semantic.verdict==='fail'?'fail':media.verdict==='pass'&&semantic.verdict==='pass'?'pass':'unverified',file:'final.mp4',sha256:digest(readFileSync(file)),media,semantic};
    }
    if(!['proxy','preview'].includes(job.kind))throw Error('Unsupported stage');
    const probeChecks=[...job.checks,...(job.pixelChecks??[])];const frames=job.kind==='preview'&&probeChecks.length?[...new Set(probeChecks.map(c=>c.frame))]:[job.focus];const images=[];
    for(const f of frames){const name=job.kind+'-'+f+'.png',file=join(job.out,name);await renderStill({...opts,composition,frame:f,imageFormat:'png',scale:job.kind==='proxy'?0.5:1,output:file});images.push({frame:f,file:name,sha256:digest(readFileSync(file))});}
    const semantic=await recognize(job.kind==='preview'?job.checks.map(check=>({check,file:join(job.out,'preview-'+check.frame+'.png'),video:false})):[]);
    if(job.kind==='preview')mergeAnchors(semantic,'pixel',(job.pixelChecks??[]).map(v=>observePixels(join(job.out,'preview-'+v.frame+'.png'),v,false)));
    if(job.kind==='preview'&&job.anchors?.length){const wav=join(job.out,'preview-audio.wav');
      await renderMedia({...opts,composition,codec:'wav',outputLocation:wav,concurrency:1});
      mergeAnchors(semantic,'audio',observeAnchors(wav,job.anchors,dir,job.starts,composition.fps));}
    return {verdict:semantic.verdict,images,semantic};
  }finally{try{await browser?.close({silent:true});}finally{rmSync(tmp,{recursive:true,force:true});}}
}
function mergeAnchors(semantic,channel,observations){semantic.observations.push(...observations.map(o=>({...o,channel})));semantic.verdict=semantic.observations.some(r=>r.verdict==='fail')?'fail':semantic.observations.some(r=>r.verdict==='unverified')?'unverified':'pass';}
