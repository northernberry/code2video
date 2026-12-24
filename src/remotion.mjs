import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';

// Read DOM after the ROOT frame commits, not after a guessed delay and not from the manifest.
function snapshot() {
  const stage=document.querySelector('[data-c2v-stage]');
  const r=stage.getBoundingClientRect(), width=Number(stage.dataset.width), height=Number(stage.dataset.height);
  if(!r.width || !r.height) throw Error('Missing stage dimensions');
  const items=[...stage.querySelectorAll('[data-c2v-id]')].map(el=>{
    const b=el.getBoundingClientRect(); let visible=b.width>0 && b.height>0 && getComputedStyle(el).visibility==='visible';
    for(let p=el;p;p=p.parentElement){const s=getComputedStyle(p); if(s.display==='none'||Number(s.opacity)===0) visible=false;}
    return {id:el.dataset.c2vId,visible,box:[(b.x-r.x)*width/r.width,(b.y-r.y)*height/r.height,b.width*width/r.width,b.height*height/r.height]};
  });
  return {frame:Number(stage.dataset.frame), clock:{fps:Number(stage.dataset.fps),frames:Number(stage.dataset.frames)},stage:{width,height},items};
}

export async function openProbe() {
  const js=(await build({entryPoints:[fileURLToPath(new URL('../scenes/player.jsx',import.meta.url))],bundle:true,
    write:false,format:'iife',define:{'process.env.NODE_ENV':'"production"'},logLevel:'silent'})).outputFiles[0].contents;
  const server=createServer((req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if(path==='/scene.js'){res.setHeader('Content-Type','application/javascript');res.end(js);}
    else if(path==='/'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><style>*{margin:0}</style><div id="root"></div><script src="/scene.js"></script>');}
    else {res.statusCode=404;res.end();}
  });
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
  let browser;
  const close=async()=>{try {if(browser) await browser.close();} finally {await new Promise(ok=>server.close(ok));}};
  try {browser=await chromium.launch({executablePath:process.env.C2V_CHROME || undefined,headless:true});}
  catch(error){await close();throw error;}
  return {close, async capture(variant,captionOffset=0) {
    const page=await browser.newPage({viewport:{width:800,height:600}});
    try {
      const origin='http://127.0.0.1:'+server.address().port;
      await page.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
      await page.goto(origin+'/?variant='+encodeURIComponent(variant)+'&offset='+captionOffset);
      await page.waitForFunction(()=>typeof window.c2vSeek==='function' && document.querySelector('[data-c2v-stage]'),null,{timeout:8000});
      await page.evaluate(()=>document.fonts.ready);
      const {clock,stage}=await page.evaluate(snapshot), samples=[];
      if(!Number.isInteger(clock.frames)||clock.frames<1||clock.frames>14400) throw Error('Invalid root frame count');
      for(let frame=0;frame<clock.frames;frame++){
        await page.evaluate(f=>window.c2vSeek(f),frame);
        await page.waitForFunction(f=>document.querySelector('[data-c2v-stage]')?.dataset.frame===String(f),frame,{timeout:3000});
        const got=await page.evaluate(snapshot);
        if(got.frame!==frame || got.clock.fps!==clock.fps || got.clock.frames!==clock.frames || got.stage.width!==stage.width || got.stage.height!==stage.height) throw Error('Capture clock or stage changed');
        samples.push({frame:got.frame,items:got.items});
      }
      return {source:'remotion-player-dom',clock,stage,samples};
    } finally {await page.close();}
  }};
}
