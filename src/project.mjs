// A trusted, registered Remotion 4.0.550 project, not an executable project config.
// No scene names, frame constants, CSS mutations, expected answers or project-specific imports here.
import {bundle} from '@remotion/bundler';
import {chromium} from 'playwright-core';
import {createServer} from 'node:http';
import {createReadStream} from 'node:fs';
import {mkdtemp,realpath,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,extname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {readJSON,safeAssetPath} from './contracts.mjs';
import {inspectAudioAsset} from './audio-clock.mjs';

const inside=(root,path)=>{const rel=relative(root,path);return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep);};
const isObject=x=>x!==null && typeof x==='object' && !Array.isArray(x);
const only=(x,keys)=>isObject(x) && Object.keys(x).every(k=>keys.includes(k));
export function descriptor(x){
  if(!only(x,['version','entry','composition','publicDir','bindings','inputProps']) || x.version!==1 ||
     ![x.entry,x.composition].every(v=>typeof v==='string' && v.trim()) || isAbsolute(x.entry) ||
     (x.publicDir!==undefined && (typeof x.publicDir!=='string'||!x.publicDir||isAbsolute(x.publicDir))) ||
     (x.inputProps!==undefined&&!isObject(x.inputProps)) || (x.bindings!==undefined&&!isObject(x.bindings))) throw Error('Invalid project descriptor');
  for(const [id,b] of Object.entries(x.bindings??{})) if(!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id) ||
    !only(b,['selector','text'])||typeof b.selector!=='string'||!b.selector.trim()||b.selector.length>1024||
    (b.text!==undefined&&typeof b.text!=='string')) throw Error('Invalid DOM binding: '+id);
  return x;
}
const mime={'.html':'text/html','.js':'text/javascript','.json':'application/json','.css':'text/css','.svg':'image/svg+xml',
  '.png':'image/png','.jpg':'image/jpeg','.woff2':'font/woff2','.mp4':'video/mp4','.wav':'audio/wav'};
async function serve(root){
  const server=createServer(async(req,res)=>{
    try{
      if(req.method!=='GET' && req.method!=='HEAD') {res.writeHead(405).end();return;}
      const name=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
      const path=await realpath(resolve(root,'.'+(name==='/'?'/index.html':name)));
      if(!inside(root,path)||!(await stat(path)).isFile()) throw Error('not served');
      res.setHeader('Content-Type',mime[extname(path)]??'application/octet-stream');
      if(req.method==='HEAD')res.end();else createReadStream(path).on('error',()=>res.destroy()).pipe(res);
    }catch{res.writeHead(404).end();}
  });
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
  return {origin:'http://127.0.0.1:'+server.address().port,close:()=>new Promise(ok=>server.close(ok))};
}

// Executed in the browser. CSS layout visibility and AABBs, not glyph pixels/occlusion.
function readFrame({bindings,width,height,frame,audioSources}){
  const stage=document.getElementById('remotion-canvas'), r=stage?.getBoundingClientRect();
  if(!r?.width||!r.height)throw Error('No measurable composition stage');
  const items=[],owned=new Map();
  function register(id,el){
    const prior=owned.get(el);owned.set(el,id);
    const b=el.getBoundingClientRect();let visible=b.width>0&&b.height>0&&getComputedStyle(el).visibility==='visible';
    for(let p=el;p;p=p.parentElement){const css=getComputedStyle(p);if(css.display==='none'||Number(css.opacity)===0)visible=false;if(p===stage)break;}
    items.push({id,visible,box:[(b.x-r.x)*width/r.width,(b.y-r.y)*height/r.height,b.width*width/r.width,b.height*height/r.height],
      ...(prior && prior!==id?{bindingIssue:'DOM node also bound as '+prior}:{})});
  }
  for(const el of stage.querySelectorAll('[data-c2v-id]'))if(!Object.hasOwn(bindings,el.dataset.c2vId))register(el.dataset.c2vId,el);
  for(const [id,b] of Object.entries(bindings)){
    const matches=[...stage.querySelectorAll(b.selector)].filter(el=>b.text===undefined||el.textContent.trim()===b.text);
    for(const el of matches)register(id,el);
  }
  if(!audioSources.length)return {frame,items};
  // The registered renderer schedule, not the expected trim. Match only local staticFile assets.
  if(typeof window.remotion_collectAssets!=='function')return {frame,items,audio:null};
  const paths=new Map(audioSources.map(source=>[new URL((window.remotion_staticBase||'')+'/'+source.split('/').map(encodeURIComponent).join('/'),location.href).href,source]));
  const audio=window.remotion_collectAssets().filter(a=>a.type==='audio'&&paths.has(a.src)).map(a=>({source:paths.get(a.src),id:a.id,master:a.frame,media:a.mediaFrame,rate:a.playbackRate}));
  return {frame,items,audio};
}

async function ready(page){
  await page.waitForFunction(()=>window.remotion_cancelledError!==undefined||window.remotion_renderReady===true,null,{timeout:8000});
  if(await page.evaluate(()=>window.remotion_cancelledError!==undefined))throw Error('Project cancelled its render');
}
export async function openProject(file){
  const dir=dirname(await realpath(file));const d=descriptor(readJSON(file));
  const entryPoint=await realpath(resolve(dir,d.entry));
  if(!inside(dir,entryPoint))throw Error('Project entry outside descriptor directory');
  const publicDir=d.publicDir?await realpath(resolve(dir,d.publicDir)):null;
  if(publicDir&&!inside(dir,publicDir))throw Error('Project publicDir outside descriptor directory');
  const out=await mkdtemp(join(tmpdir(),'c2v-project-'));let web,browser;
  const close=async()=>{try{await browser?.close();}finally{try{await web?.close();}finally{await rm(out,{recursive:true,force:true});}}};
  try{
    await bundle({entryPoint,rootDir:dir,publicDir,outDir:out,enableCaching:false,gitSource:null});
    web=await serve(await realpath(out));
    browser=await chromium.launch({executablePath:process.env.C2V_CHROME||undefined,headless:true});
  }catch(e){await close();throw e;}
  // Optional trusted Node-side instrument, never read from the project or input props.
  return {close,async capture(override={},range=null,audioSources=[],inspectFrame=null){
    if(inspectFrame!==null&&typeof inspectFrame!=='function')throw Error('Invalid frame inspector');
    if(!isObject(override))throw Error('Project input props must be a JSON object');
    if(!Array.isArray(audioSources)||!audioSources.every(safeAssetPath)||new Set(audioSources).size!==audioSources.length)throw Error('Invalid audio source selection');
    const audioAssets=Object.fromEntries(audioSources.map(s=>[s,inspectAudioAsset(publicDir,s)]));
    const context=await browser.newContext({viewport:{width:960,height:540},serviceWorkers:'block'});
    try{
      const page=await context.newPage(), issues=new Set();
      page.on('pageerror',e=>issues.add('page: '+e.message));
      page.on('response',r=>{if(r.status()>=400 && new URL(r.url()).pathname!=='/favicon.ico')issues.add('asset HTTP '+r.status()+': '+new URL(r.url()).pathname);});
      await context.route('**/*',async route=>{const u=new URL(route.request().url());if(u.origin===web.origin||['data:','blob:'].includes(u.protocol))await route.continue();else{issues.add('external asset blocked');await route.abort();}});
      page.on('requestfailed',r=>{if(r.url().startsWith(web.origin+'/')&&r.failure()?.errorText!=='net::ERR_ABORTED')issues.add('failed local request: '+new URL(r.url()).pathname);});
      await page.addInitScript(props=>{
        window.process ??= {}; window.process.env ??= {}; window.process.env.NODE_ENV='production';
        Object.assign(window,{remotion_puppeteerTimeout:8000,remotion_inputProps:JSON.stringify(props),remotion_initialFrame:0,
          remotion_isMainTab:true,remotion_attempt:1,remotion_audioEnabled:true,remotion_videoEnabled:true,remotion_sampleRate:48000});
      },{...(d.inputProps??{}),...override});
      await page.goto(web.origin,{waitUntil:'load',timeout:15000});
      await page.waitForFunction(()=>typeof window.remotion_setBundleMode==='function',null,{timeout:8000});
      if(await page.evaluate(()=>window.remotion_version)!=='4.0.550')throw Error('Untested Remotion bundle version');
      await page.evaluate(()=>window.remotion_setBundleMode({type:'evaluation'}));await ready(page);
      const m=await page.evaluate(id=>window.remotion_calculateComposition(id),d.composition);
      const {width,height,fps,durationInFrames:frames}=m;
      if(![width,height,frames].every(v=>Number.isSafeInteger(v)&&v>0)||Math.max(width,height)>8192||frames>14400||!(fps>0&&fps<=240))throw Error('Unsupported composition metadata');
      if(range!==null&&(!Array.isArray(range)||range.length!==2||!range.every(Number.isSafeInteger)||range[0]<0||range[1]<=range[0]||range[1]>frames))throw Error('Invalid half-open capture range');
      await page.setViewportSize({width,height});
      await page.evaluate(({m,id})=>window.remotion_setBundleMode({type:'composition',compositionName:id,
        serializedResolvedPropsWithSchema:m.serializedResolvedPropsWithCustomSchema,compositionDurationInFrames:m.durationInFrames,
        compositionFps:m.fps,compositionHeight:m.height,compositionWidth:m.width,compositionDefaultCodec:m.defaultCodec,
        compositionDefaultOutName:m.defaultOutName,compositionDefaultPixelFormat:m.defaultPixelFormat,compositionDefaultVideoImageFormat:m.defaultVideoImageFormat,
        compositionDefaultProResProfile:m.defaultProResProfile,compositionDefaultSampleRate:m.defaultSampleRate}),{m,id:d.composition});
      await ready(page);await page.waitForSelector('#remotion-canvas',{timeout:8000});
      await page.evaluate(()=>document.fonts.ready.then(()=>true));
      const samples=[];
      for(let frame=range?.[0]??0;frame<(range?.[1]??frames);frame++){
        await page.evaluate(({frame,id})=>window.remotion_setFrame(frame,id,1),{frame,id:d.composition});
        await ready(page);
        const s=await page.evaluate(readFrame,{bindings:d.bindings??{},width,height,frame,audioSources});
        if(inspectFrame)s.observation=await inspectFrame(page,frame);
        samples.push(s);
      }
      const failedFonts=await page.evaluate(async()=>{await document.fonts.ready;return [...document.fonts].filter(f=>f.status==='error').map(f=>f.family);});
      for(const family of failedFonts)issues.add('failed declared font: '+family);
      return {source:'remotion-registered-composition-dom',composition:d.composition,clock:{fps,frames},stage:{width,height},samples,evidenceIssues:[...issues],...(audioSources.length?{audioAssets}:{})};
    }finally{await context.close();}
  }};
}
