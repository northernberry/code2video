import {cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs';
import {basename,dirname,extname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {digest,lockedContract,readJSON} from './contracts.mjs';
import {deliveryContract} from './media.mjs';
import {descriptor} from './project.mjs';
import {applyProposal,offlineProposer} from './source-editor.mjs';
import {budgetOf,driveRepair} from './repair-policy.mjs';
import {boundedChild} from './child.mjs';
import {validateChecks} from './render-jobs.mjs';
import {validateAnchors} from './audio-anchor.mjs';
import {processMetrics} from './process-metrics.mjs';
import {validatePixelChecks} from './pixel-check.mjs';

const child=fileURLToPath(new URL('../scripts/repair-child.mjs',import.meta.url));
const skip=new Set(['.git','node_modules','artifacts','.cache']);
const save=(path,data)=>writeFileSync(path,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
function rel(p){if(typeof p!=='string'||isAbsolute(p)||p.includes('\\')||p.split('/').some(s=>!s||s.startsWith('.')||skip.has(s)))throw Error('Invalid relative project file');return p;}
function inside(root,p){const r=relative(root,p);return !isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep);}
function manifest(root){const files=Object.create(null);let size=0;
  function walk(sub){for(const f of readdirSync(join(root,sub),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name,'en'))){
    if(skip.has(f.name)||f.name==='.DS_Store'||f.name.startsWith('._'))continue;
    const p=join(sub,f.name),full=join(root,p);if(f.isSymbolicLink()||(!f.isFile()&&!f.isDirectory()))throw Error('Snapshot requires regular files: '+p);
    if(f.isDirectory())walk(p);else{size+=lstatSync(full).size;if(size>64*1024*1024)throw Error('Source snapshot exceeds 64 MiB');files[p]=digest(readFileSync(full));}
  }}walk('');return files;
}
export const treeHash=files=>digest(JSON.stringify(Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0)));
function copyTree(src,dst){cpSync(src,dst,{recursive:true,force:false,errorOnExist:true,filter:p=>!skip.has(basename(p))&&basename(p)!=='.DS_Store'&&!basename(p).startsWith('._')});}
export const defaultBudget={totalMs:180000,reserveMs:55000,checkMs:30000,proposeMs:3000,proxyMs:18000,previewMs:30000,maxRounds:5};

// The caller owns the spec and trusted tools. No package installs, secrets, remote model or shell interpolation.
export async function campaign(specFile,output,provider={name:'offline-jsx-sequence-and-text',propose:offlineProposer}){
  const config=readJSON(specFile),base=dirname(realpathSync(specFile));
  if(typeof config.project!=='string'||typeof config.contract!=='string')throw Error('Project and independent contract required');
  const descriptorFile=realpathSync(resolve(base,config.project)),input=dirname(descriptorFile),desc=descriptor(readJSON(descriptorFile));
  const contractPath=realpathSync(resolve(base,config.contract));
  if(inside(input,contractPath)||inside(input,realpathSync(specFile)))throw Error('Task and contract must be outside editable project');
  const contractBytes=readFileSync(contractPath),contract=lockedContract(contractBytes,config),dc=deliveryContract(config);
  if(dc.width!==contract.stage.width||dc.height!==contract.stage.height||dc.fps!==contract.master_clock.fps||
    (dc.frame_count!==null&&dc.frame_count!==contract.master_clock.frames)||contract.master_clock.frames/dc.fps<dc.duration_s[0]||contract.master_clock.frames/dc.fps>dc.duration_s[1])throw Error('Frozen task and contract disagree');
  const checks=validateChecks(config.screenChecks??[],contract),anchors=validateAnchors(config.audioChecks??[],contract),policy=budgetOf(config.policy??defaultBudget);
  const pixelChecks=validatePixelChecks(config.pixelChecks??[],contract);
  if(!Array.isArray(config.editable)||!config.editable.length||new Set(config.editable).size!==config.editable.length)throw Error('Explicit author file allowlist required');
  const original=manifest(input),editable=config.editable.map(rel);
  for(const a of config.assets??[])if(!Object.hasOwn(original,a.path)||original[a.path]!==a.sha256||editable.includes(a.path))throw Error('Missing, editable or changed task asset');
  for(const a of anchors)if(original[a.source]!==a.sha256)throw Error('Missing or changed independent word reference');
  for(const r of contract.constraints.filter(r=>r.type==='audio_clip'))if(!desc.publicDir||original[join(desc.publicDir,r.source)]!==r.sha256||editable.includes(join(desc.publicDir,r.source)))throw Error('Missing, editable or changed audio clip');
  for(const f of editable)if(!Object.hasOwn(original,f)||!['.jsx','.tsx','.js','.ts','.css'].includes(extname(f))||lstatSync(join(input,f)).size>256*1024)throw Error('Editable file must be small author source: '+f);
  let parent=resolve(output);while(!existsSync(parent)&&dirname(parent)!==parent)parent=dirname(parent);
  if(inside(input,resolve(realpathSync(parent),relative(parent,resolve(output)))))throw Error('Output must be outside source project');
  mkdirSync(output,{recursive:true});if(inside(input,realpathSync(output)))throw Error('Output aliases source project');
  const out=mkdtempSync(join(realpathSync(output),'repair-'));const descriptors=basename(descriptorFile);
  const ids=new Map(),sources=id=>Object.fromEntries(editable.map(f=>[f,readFileSync(join(out,id,f),'utf8')]));
  function checked(id){const files=manifest(join(out,id));if(treeHash(files)!==ids.get(id))throw Error('Version changed since creation: '+id);
    if(Object.keys(files).length!==Object.keys(original).length||Object.entries(original).some(([k,v])=>!Object.hasOwn(files,k)||(!editable.includes(k)&&files[k]!==v)))throw Error('Frozen project input changed');
    return files;}
  const start='version-0';copyTree(input,join(out,start));ids.set(start,treeHash(original));checked(start);
  save(join(out,'frozen.json'),{task:config,taskInputSha256:digest(readFileSync(specFile)),contractSha256:digest(contractBytes),editable,baseline:ids.get(start),provider:provider.name});
  writeFileSync(join(out,'contract.json'),contractBytes,{flag:'wx'});
  const results={},startsByVersion=new Map(),rangeByVersion=new Map();let serial=0;
  async function run(id,kind,ms){checked(id);lockedContract(readFileSync(join(out,'contract.json')),config);
    const action=String(++serial).padStart(2,'0')+'-'+kind,dir=join(out,action);mkdirSync(dir);
    const job={project:join(out,id,descriptors),kind,out:dir};
    if(kind==='check')Object.assign(job,{contract,anchors:anchors.map(a=>({caption:a.caption})),rangeOnly:rangeByVersion.get(id)??null});
    else Object.assign(job,{task:{delivery:config.delivery},checks,anchors,pixelChecks,starts:startsByVersion.get(id)??{},focus:checks[0]?.frame??pixelChecks[0]?.frame??Math.floor(contract.master_clock.frames/2)});
    const path=join(dir,'result.json');await boundedChild(process.execPath,[child,path],{ms,input:JSON.stringify(job)});
    checked(id);const result=readJSON(path);if(kind==='check')startsByVersion.set(id,result.onsets??{});results[action]={version:id,version_sha256:ids.get(id),path:relative(out,path),verdict:result.verdict};
    return {...result,artifact_dir:action};
  }
  const expectedObservations=[...checks.map(c=>'screen:'+c.id),...pixelChecks.map(c=>'pixel:'+c.id),...anchors.map(c=>'audio:'+c.id)];
  const flow=await driveRepair({policy,initial:start,expectedObservations,check:(id,ms)=>run(id,'check',ms),render:run,
    propose:async(id,report,tried,ms)=>{checked(id);if(report.version!==id)throw Error('Source and report versions disagree');
      const packet={composition:desc.composition,sources:sources(id),report,tried};
      const file=join(out,'request-'+(++serial)+'.json');save(file,packet);return provider.propose(structuredClone(packet),ms);},
    apply:async(id,proposal,n)=>{checked(id);const before=sources(id),texts=applyProposal(before,proposal),next='version-'+n;
      const range=proposal.probeRange;if(range!==undefined&&(!Array.isArray(range)||range.length!==2||!range.every(Number.isSafeInteger)||range[0]<0||range[1]<=range[0]||range[1]>contract.master_clock.frames))throw Error('Invalid author probe interval');
      if(Object.keys(texts).every(k=>texts[k]===before[k]))return id;
      copyTree(join(out,id),join(out,next));for(const [path,text] of Object.entries(texts))writeFileSync(join(out,next,path),text);
      ids.set(next,treeHash(manifest(join(out,next))));checked(next);save(join(out,'edit-'+n+'.json'),proposal);
      if(range)rangeByVersion.set(next,[...range]);
      return next;}});
  if(treeHash(manifest(input))!==ids.get(start))throw Error('Original source changed while running');
  lockedContract(readFileSync(resolve(base,config.contract)),config);
  checked(flow.current);if(flow.delivery)checked(flow.delivery.version);
  const result={format:2,task:config.task_id,provider:provider.name,contract_sha256:digest(contractBytes),versions:Object.fromEntries(ids),jobs:results,...flow,process:processMetrics(flow)};
  save(join(out,'report.json'),result);return {out,result};
}
// A trusted JSON stdin/stdout editor adapter. Caller, not the video/response, chooses the executable.
export function externalProvider(exe,args=[]){if(!isAbsolute(exe)||!existsSync(exe))throw Error('Use absolute trusted provider executable');
  return {name:'external:'+basename(exe),async propose(packet,ms){const text=await boundedChild(exe,args,{ms,input:JSON.stringify(packet),
    cwd:dirname(exe),env:{PATH:process.env.PATH??'',LANG:'C.UTF-8'}});return JSON.parse(text);}};}
