// Cross-project admission test, not a model benchmark. Run trusted, pinned sources only.
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,cpSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {openProject} from '../src/project.mjs';
import {assertContract,readJSON,digest} from '../src/contracts.mjs';
import {checkScene} from '../src/check.mjs';

const corpus=fileURLToPath(new URL('../corpus/',import.meta.url));
const family={lower:'rve',skills:'rve',count:'rve',chart:'life',ring:'life',toggle:'life'};
// Faults are scene inputs (not modified expectations). Freeze both code and labels before the first run.
const faults={lower:{props:{delay:4},keys:['T03_visible_interval:accent','T03_visible_interval:name']},
  skills:{props:{dx:-1000},keys:['S02_safe_area:marker','S02_safe_area:react']},
  count:{props:{length:59},keys:['T01_clock_or_stage:composition']},
  chart:{props:{startDelay:3},keys:['T03_visible_interval:dot','T03_visible_interval:weekday','T03_visible_interval:weekend']},
  ring:{props:{dx:400},keys:['S02_safe_area:track']},
  toggle:{props:{shift:-3},keys:['T03_visible_interval:dark','T03_visible_interval:knob']}};

const freeze=readJSON(join(corpus,'freeze.json'));
for(const [path,sha] of Object.entries(freeze.sha256))if(digest(readFileSync(join(corpus,path)))!==sha)throw Error('Protocol drift: '+path);
for(const [path,blob] of Object.entries(freeze.upstream_blobs)){
  const b=readFileSync(join(corpus,path)),h=createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
  if(h!==blob)throw Error('Upstream source drift: '+path);
}
const geometry=readJSON(join(corpus,'geometry.json'));
const base=resolve(process.argv[2]??'artifacts');mkdirSync(base,{recursive:true});const out=mkdtempSync(join(base,'panel-'));
const selection=process.argv.slice(3);const names=selection.length?selection:Object.keys(family);
if(!names.length||names.some(x=>!Object.hasOwn(family,x))||new Set(names).size!==names.length)throw Error('Invalid scene panel');
const temp=mkdtempSync(join(tmpdir(),'c2v-foreign-projects-'));const results=[];
const save=(file,obj)=>writeFileSync(join(out,file),JSON.stringify(obj,null,2)+'\n',{flag:'wx'});
function validateGeometry(state,labels){
  const rows=[];
  for(const l of labels){
    const found=state.samples[l.frame]?.items.filter(i=>i.id===l.id && i.visible)??[];
    if(found.length!==1){rows.push({...l,observed:null,max_error_px:null,ok:false});continue;}
    const b=found[0].box, values=l.center?[b[0]+b[2]/2,b[1]+b[3]/2]:b, want=l.center??l.box;
    const err=Math.max(...want.flatMap((v,k)=>v===null?[]:[Math.abs(values[k]-v)]));rows.push({...l,observed:values,max_error_px:err,ok:err<=geometry.tolerance_px});
  }return rows;
}
function scheduleErrors(c,state){
  return c.constraints.filter(r=>r.type.startsWith('visible_')).map(r=>{
    const expected=r.intervals??[[r.start,r.end]],actual=[];
    for(const {frame,items} of state.samples)if(items.some(o=>o.id===r.id&&o.visible)){
      if(actual.at(-1)?.[1]===frame) actual.at(-1)[1]++; else actual.push([frame,frame+1]);
    }
    const err=expected.length!==actual.length?null:Math.max(...expected.flatMap(([a,b],i)=>[Math.abs(a-actual[i][0]),Math.abs(b-actual[i][1])]));return {id:r.id,expected,actual,max_error_frames:err,ok:err===0};
  });
}
try{
  for(const group of new Set(names.map(n=>family[n])))cpSync(join(corpus,group),join(temp,group),{recursive:true});
  for(const name of names){
    const c=assertContract(readJSON(join(corpus,'contracts',name+'.json'))), folder=join(temp,family[name]),file=join(folder,name+'.json');
    const r={name,source:family[name],clean:null,fault:null,geometry:[],timing:[],unknowns:[],ok:false};
    results.push(r);
    const probe=await openProject(file);
    try{
      const clean=await probe.capture();save(name+'-clean-state.json',clean);r.clean=checkScene(c,clean);
      r.geometry=validateGeometry(clean,geometry[name]);r.timing=scheduleErrors(c,clean);
      const f=faults[name],bad=await probe.capture(f.props);save(name+'-fault-state.json',bad);r.fault=checkScene(c,bad);
      const keys=r.fault.diagnostics.map(d=>d.check_id+':'+d.target).sort();
      const matches=JSON.stringify(keys)===JSON.stringify([...f.keys].sort());
      r.expected_diagnostics=f.keys;
      if(name==='skills'){
        const missing=checkScene(c,await probe.capture({asset:'absent.svg'}));
        r.unknowns.push({case:'unavailable-local-asset',verdict:missing.verdict,code:missing.diagnostics[0]?.check_id,ok:missing.verdict==='unverified'&&missing.diagnostics[0]?.check_id==='U04_incomplete_project'});
      }
      r.ok=r.clean.verdict==='pass' && r.fault.verdict==='fail'&&matches&&r.geometry.every(g=>g.ok)&&r.timing.every(t=>t.ok)&&r.unknowns.every(x=>x.ok);
    }finally{await probe.close();}
    if(name==='lower'){
      // Same real project, deliberately bad binding maps: no scene mutation.
      for(const [what,selector,code] of [['missing-selector','[data-never-exists]','U03_binding_never_observed'],['ambiguous-selector','div','U02_invalid_binding']]){
        const bad=readJSON(file);bad.bindings.name={selector};const alt=join(folder,what+'.json');writeFileSync(alt,JSON.stringify(bad),{flag:'wx'});
        const p=await openProject(alt);try{const a=checkScene(c,await p.capture()),actual=a.diagnostics.map(d=>d.check_id);r.unknowns.push({case:what,verdict:a.verdict,codes:actual,ok:a.verdict==='unverified'&&actual.includes(code)});}finally{await p.close();}
      }r.ok=r.ok&&r.unknowns.every(x=>x.ok);
    }
    save(name+'-result.json',r);console.log(name,JSON.stringify({ok:r.ok,clean:r.clean.verdict,fault:r.fault.verdict,unknown:r.unknowns.length}));
    if(!r.ok){process.exitCode=1;break;} // stop on first discrepancy; keep all evidence
  }
}catch(e){process.exitCode=3;save('error.json',{message:e.message,stack:e.stack});console.error(e.message);}
finally{rmSync(temp,{recursive:true,force:true});}
const ok=!process.exitCode && results.length===names.length&&results.every(x=>x.ok);
save('summary.json',{ok,selection:names,freeze_sha256:digest(readFileSync(join(corpus,'freeze.json'))),results});
console.log('Evidence:',out);if(!ok&&!process.exitCode)process.exitCode=1;
