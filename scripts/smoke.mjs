import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bundle} from '@remotion/bundler';
import {renderMedia,selectComposition} from '@remotion/renderer';
import {lockedContract,digest,readJSON} from '../src/contracts.mjs';
import {openProbe} from '../src/remotion.mjs';
import {checkScene} from '../src/check.mjs';
import {checkMedia,probeMedia} from '../src/media.mjs';
import {timingPatch} from '../src/repair.mjs';
import {decodedCue} from '../src/decoded-fixture.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const base=resolve(process.argv[2]??join(root,'artifacts'));
mkdirSync(base,{recursive:true});const dir=mkdtempSync(join(base,'smoke-'));
const lockPath=join(root,'contracts/intro.json'), task=readJSON(join(root,'tasks/intro.json'));
const contract=()=>lockedContract(readFileSync(lockPath),task);
const save=(name,value)=>writeFileSync(join(dir,name),JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const runs={}, encoded={}; let patch;
const probe=await openProbe();
try {
  // These are injected variants of one scene, NOT five independent tasks.
  for (const [name,expected,code] of [['clean','pass'],['late','fail','T03_visible_interval'],['overlap','fail','S01_overlap'],['outside','fail','S02_safe_area'],['unbound','unverified','U03_binding_never_observed']]) {
    const state=await probe.capture(name), report=checkScene(contract(),state);save(name+'.state.json',state);
    assert.equal(report.verdict,expected,name);if(code)assert.deepEqual(report.diagnostics.map(d=>d.check_id),[code]);
    runs[name]=report;
  }
  patch=timingPatch(runs.late);assert.deepEqual(patch,{parameter:'captionOffset',adjustment:-6});
  const state=await probe.capture('late',patch.adjustment);save('repaired.state.json',state);
  runs.repaired=checkScene(contract(),state);assert.equal(runs.repaired.verdict,'pass');
} finally {await probe.close();}

const serveUrl=await bundle({entryPoint:join(root,'scenes/entry.jsx'),outDir:mkdtempSync(join(tmpdir(),'c2v-bundle-')),enableCaching:false});
for (const [name,inputProps] of [['clean',{variant:'clean'}],['late',{variant:'late'}],['repaired',{variant:'late',captionOffset:patch.adjustment}]]) {
  const output=join(dir,name+'.mp4'), browserExecutable=process.env.C2V_CHROME;
  const composition=await selectComposition({serveUrl,id:'Intro',inputProps,browserExecutable});
  await renderMedia({composition,serveUrl,inputProps,outputLocation:output,codec:'h264',audioCodec:'aac',pixelFormat:'yuv420p',
    concurrency:1,offthreadVideoThreads:1,disallowParallelEncoding:true,browserExecutable,overwrite:false,logLevel:'error',
    ffmpegOverride:({args})=>[...args.slice(0,-1),'-threads:v','1',args.at(-1)]});
  const meta=probeMedia(output);
  for(const stream of meta.streams.filter(s=>['video','audio'].includes(s.codec_type))) assert.equal(Number(stream.start_time),0,'fixture requires shared start PTS');
  const delivery=checkMedia(task,meta), decoded=decodedCue(output);
  assert.equal(delivery.verdict,'pass');assert.deepEqual(decoded.pixel_intervals,name==='late'?[[21,51]]:[[15,45]]);
  assert.ok(Math.abs(decoded.audio_onset_s-0.5)<1/30,'audio onset independently decoded');
  assert.ok(Math.abs(decoded.caption_minus_audio_s-(name==='late'?0.2:0))<1/30,'final audio / pixel offset');
  encoded[name]={sha256:digest(readFileSync(output)),delivery,decoded};
}
const mute=join(dir,'control-no-audio.mp4');
execFileSync(process.env.C2V_FFMPEG||'ffmpeg',['-v','error','-nostdin','-i',join(dir,'clean.mp4'),'-map','0:v:0','-c','copy','-an',mute],{timeout:20000});
const muteResult=checkMedia(task,probeMedia(mute));assert.equal(muteResult.verdict,'fail');assert.deepEqual(muteResult.diagnostics.map(d=>d.field),['audio']);
const weakened=structuredClone(contract());weakened.constraints[0].tolerance=6;
assert.throws(()=>lockedContract(Buffer.from(JSON.stringify(weakened)),task),/K01/);
const summary={version:1,fixture:task.task_id,contract_sha256:task.contract_sha256,
  mode:'one synthetic scene; deterministic parameter repair, no model',runs,patch,encoded,controls:{muted:muteResult,weakening:'rejected'}};
save('summary.json',summary);
console.log(JSON.stringify({run:dir,verdict:'pass',fixture:task.task_id,stages:Object.fromEntries(Object.entries(runs).map(([k,r])=>[k,r.verdict])),
  decoded:Object.fromEntries(Object.entries(encoded).map(([k,e])=>[k,e.decoded]))},null,2));
