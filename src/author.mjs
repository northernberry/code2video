import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,statSync,realpathSync} from 'node:fs';import {join,resolve,relative,sep,isAbsolute} from 'node:path';
import {assertContract,digest,safeAssetPath} from './contracts.mjs';import {descriptor} from './project.mjs';import {deliveryContract} from './media.mjs';
import {validateAnchors} from './audio-anchor.mjs';import {budgetOf} from './repair-policy.mjs';
import {validateChecks} from './render-jobs.mjs';
import {validatePixelChecks} from './pixel-check.mjs';

// Engine owns requirement IDs and machine-confirmed values. This does NOT infer them from prose.
// No rubric, answer, injected variant or reference source from the test owner is given to the author.
const plain=x=>x&&typeof x==='object'&&!Array.isArray(x);
function stable(x){if(Array.isArray(x))return x.map(stable);if(plain(x))return Object.fromEntries(Object.keys(x).sort().map(k=>[k,stable(x[k])]));return x;}
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
// The public manifest contains names and digests only. Never take a host path from the author.
function assetManifest(brief){
  const list=brief.assets??[];if(!Array.isArray(list))throw Error('Invalid task asset manifest');const assets=new Map();
  for(const a of list){if(!a||!safeAssetPath(a.path)||!a.path.startsWith('public/')||!/^([a-f0-9]{64})$/.test(a.sha256)||assets.has(a.path))throw Error('Invalid or duplicate task asset');assets.set(a.path,a.sha256);}
  return assets;
}
export function publicAuthorBrief(b){return Object.fromEntries(['task_id','brief','delivery','requirements','screenChecks','audioChecks','pixelChecks','assets','declared_overlaps'].filter(k=>Object.hasOwn(b,k)).map(k=>[k,b[k]]));}
export function checkAuthorResponse(brief,r){
  if(!plain(brief)||!brief.task_id||!brief.brief||!Array.isArray(brief.requirements)||!brief.requirements.length||
    !brief.requirements.every(v=>v&&typeof v.id==='string'&&v.id&&plain(v.rule))||new Set(brief.requirements.map(x=>x.id)).size!==brief.requirements.length)throw Error('Invalid structured brief');
  const dc=deliveryContract(brief);
  if(!plain(r)||!plain(r.coverage)||!plain(r.files)||!Array.isArray(r.editable)||!r.editable.length||Object.keys(r.files).length>32)throw Error('Invalid author result');
  const c=assertContract(r.contract),project=descriptor(r.project);const fps=c.master_clock.fps,duration=c.master_clock.frames/fps;
  if(c.stage.width!==dc.width||c.stage.height!==dc.height||dc.fps!==fps||duration<dc.duration_s[0]||duration>dc.duration_s[1]||(dc.frame_count!==null&&dc.frame_count!==c.master_clock.frames))throw Error('K01: wrong delivery clock/stage');
  const keys=Object.keys(r.coverage),indices=Object.values(r.coverage);
  if(keys.length!==brief.requirements.length||new Set(indices).size!==indices.length)throw Error('K01: incomplete or ambiguous hard requirement coverage');
  for(const {id,rule} of brief.requirements){const i=r.coverage[id];if(!Object.hasOwn(r.coverage,id)||!Number.isSafeInteger(i)||i<0||!same(c.constraints[i],rule))throw Error('K01: missing or changed hard requirement '+id);}
  if(!same(c.declared_overlaps??[],brief.declared_overlaps??[]))throw Error('K02: unapproved intent exemption');
  const valid=p=>typeof p==='string'&&/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:jsx?|tsx?|css|svg|json)$/.test(p)&&!p.split('/').includes('node_modules')&&p!=='project.json'&&!p.endsWith('package.json');
  for(const [p,value] of Object.entries(r.files))if(!valid(p)||typeof value!=='string'||Buffer.byteLength(value)>256*1024)throw Error('Invalid authored file');
  if(!Object.hasOwn(r.files,project.entry)||r.editable.some(p=>!valid(p)||!Object.hasOwn(r.files,p)||! /\.(jsx?|tsx?|css)$/.test(p))||new Set(r.editable).size!==r.editable.length)throw Error('Missing entry or invalid editable sources');
  const assets=assetManifest(brief),anchors=validateAnchors(brief.audioChecks??[],c);
  if(assets.size&&project.publicDir!=='public')throw Error('Frozen assets require the public directory');
  for(const p of assets.keys())if(Object.keys(r.files).some(f=>f===p||f.startsWith(p+'/')||p.startsWith(f+'/')))throw Error('Author file collides with a frozen asset');
  for(const a of anchors)if(assets.get(a.source)!==a.sha256)throw Error('Word reference missing from frozen task assets');
  for(const r of c.constraints.filter(r=>r.type==='audio_clip'))if(assets.get('public/'+r.source)!==r.sha256)throw Error('Audio clip missing from frozen task assets');
  if(brief.policy!==undefined)budgetOf(brief.policy);
  validatePixelChecks(brief.pixelChecks??[],c);validateChecks(brief.screenChecks??[],c);return c;
}
export function admitAuthor(brief,response,base,assetRoot){const c=checkAuthorResponse(brief,response),files=[];let bytes=0;
  for(const [name,hash] of assetManifest(brief)){
    if(!assetRoot)throw Error('Trusted brief directory required for task assets');
    const root=realpathSync(assetRoot),path=realpathSync(resolve(root,name)),rel=relative(root,path),info=statSync(path);
    if(isAbsolute(rel)||!rel||rel==='..'||rel.startsWith('..'+sep)||!info.isFile()||(bytes+=info.size)>64*1024*1024)throw Error('Invalid task asset on disk');
    const data=readFileSync(path);if(digest(data)!==hash)throw Error('Frozen task asset hash mismatch');files.push([name,data]);
  }
  mkdirSync(base,{recursive:true});
  const out=mkdtempSync(join(resolve(base),'authored-')),dir=join(out,'project');mkdirSync(dir);
  for(const [name,data] of files){const dest=join(dir,name);mkdirSync(join(dest,'..'),{recursive:true});writeFileSync(dest,data,{flag:'wx'});}
  for(const [p,text] of Object.entries(response.files)){const dest=join(dir,p);mkdirSync(join(dest,'..'),{recursive:true});writeFileSync(dest,text,{flag:'wx'});}
  const save=(p,x)=>writeFileSync(join(out,p),JSON.stringify(x,null,2)+'\n',{flag:'wx'});save('project/project.json',response.project);save('contract.json',c);
  const task={task_id:brief.task_id,project:'project/project.json',contract:'contract.json',contract_sha256:digest(readFileSync(join(out,'contract.json'))),
    editable:response.editable,delivery:brief.delivery,screenChecks:brief.screenChecks??[],audioChecks:brief.audioChecks??[],pixelChecks:brief.pixelChecks??[],assets:brief.assets??[],...(brief.policy?{policy:brief.policy}:{})};save('task.json',task);save('admission.json',{requirements:brief.requirements.map(x=>x.id),coverage:response.coverage,contract_sha256:task.contract_sha256,scope:'known structured requirements only'});return out;}
