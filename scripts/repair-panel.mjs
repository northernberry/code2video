import assert from 'node:assert/strict';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {campaign,defaultBudget} from '../src/campaign.mjs';
import {recognize} from '../src/render-jobs.mjs';
import {sequenceProposer} from '../src/source-editor.mjs';
import {digest,readJSON} from '../src/contracts.mjs';
const corpus=fileURLToPath(new URL('../corpus/',import.meta.url));
const base=resolve(process.argv[2]??'artifacts');mkdirSync(base,{recursive:true});const out=mkdtempSync(join(base,'repair-panel-'));
const save=(f,v)=>writeFileSync(f,JSON.stringify(v,null,2)+'\n',{flag:'wx'});
const freeze=readJSON(join(corpus,'freeze.json'));
const checks={lower:{group:'rve',src:'4+delay',broken:'10+delay',delta:6,text:'John Smith',roi:[69,359,155,41],frame:46},
              toggle:{group:'life',src:'6+shift',broken:'3+shift',delta:-3,text:'Dark Mode',roi:[246,310,100,29],frame:47}};
const results=[];console.log('Panel:',out);
for(const name of process.argv.slice(3).length?process.argv.slice(3):Object.keys(checks)){
  const a=checks[name];if(!a)throw Error('Unknown frozen case');const source=join(corpus,a.group),dir=join(out,name);mkdirSync(dir);
  const proj=join(dir,'input');cpSync(source,proj,{recursive:true});
  let original=readFileSync(join(proj,'entry.tsx'),'utf8');assert.equal(digest(original),freeze.sha256[a.group+'/entry.tsx']);
  assert.equal(original.split(a.src).length,2);const broken=original.replace(a.src,a.broken);writeFileSync(join(proj,'entry.tsx'),broken);
  const bytes=readFileSync(join(corpus,'contracts',name+'.json'));assert.equal(digest(bytes),freeze.sha256['contracts/'+name+'.json']);
  const c=JSON.parse(bytes),cf=join(dir,'contract.json');writeFileSync(cf,bytes,{flag:'wx'});
  const ck={id:'label',roi:a.roi,text:a.text,frame:a.frame,minConfidence:65};
  const task={task_id:name,project:'input/'+name+'.json',contract:'contract.json',contract_sha256:digest(readFileSync(cf)),editable:['entry.tsx'],
    screenChecks:[ck],policy:defaultBudget,delivery:{...c.stage,fps:c.master_clock.fps,duration_s:Array(2).fill(c.master_clock.frames/c.master_clock.fps),
      frame_count:c.master_clock.frames,audio_required:false,video_format:'MP4'}};
  const taskfile=join(dir,'task.json');save(taskfile,task);
  const packets=[];
  const provider={name:name==='lower'?'offline-multistep-feedback-control':'offline-jsx-sequence',propose(packet){
    assert.deepEqual(Object.keys(packet).sort(),['composition','report','sources','tried']);assert.deepEqual(Object.keys(packet.sources),['entry.tsx']);
    const s=packet.sources['entry.tsx'],ds=packet.report.diagnostics;
    packets.push({version:packet.report.version,source_sha256:digest(s),diagnostics:ds});
    const clock=ds.find(d=>d.check_id==='T01_clock_or_stage');
    if(name==='lower'&&clock){ // use this version's measured/required clock, never a clean source
      const actual=String(clock.actual.clock.frames),token='durationInFrames={'+actual+'}';assert.equal(s.split(token).length,2);
      const at=s.indexOf(token)+'durationInFrames={'.length;
      return {edits:[{file:'entry.tsx',baseSha256:digest(s),start:at,end:at+actual.length,text:String(clock.expected.clock.frames)}]};
    }
    const p=sequenceProposer(packet);if(!p)return null;
    if(name==='lower'&&packets.length===1){ // deliberately leave the same rules two frames late
      const edit=p.edits[0];edit.text=String(Number(edit.text)+2);
    }else if(name==='lower'&&packets.length===2){ // fix timing but also break a different rule
      const token='durationInFrames={58}',i=s.indexOf(token);assert.ok(i>=0);
      const at=i+token.indexOf('58');p.edits.push({file:'entry.tsx',start:at,end:at+2,text:'60',baseSha256:digest(s)});
    }return p;
  }};
  const {out:run,result:r}=await campaign(taskfile,dir,provider);
  const first=readJSON(join(run,Object.values(r.jobs)[0].path));assert.ok(first.diagnostics.every(d=>d.delta_frames?.[0]===a.delta));assert.ok(first.diagnostics.length);
  assert.equal(r.delivery?.status,'verified',JSON.stringify({stop:r.stop,delivery:r.delivery,trace:r.trace}));assert.equal(r.report.verdict,'pass');
  assert.notEqual(r.versions[r.current],r.versions['version-0']);assert.equal(r.delivery.version,r.current);assert.equal(digest(readFileSync(join(proj,'entry.tsx'))),digest(broken));
  assert.equal(readFileSync(join(run,r.delivery.version,'entry.tsx'),'utf8'),original); // held OUT of provider; audit after delivery only
  assert.equal(digest(readFileSync(cf)),task.contract_sha256);assert.equal(r.delivery.semantic.observations[0].verdict,'pass');
  for(const packet of packets)assert.equal(packet.source_sha256,digest(readFileSync(join(run,packet.version,'entry.tsx'))));
  if(name==='lower'){
    assert.deepEqual(packets.map(p=>p.version),['version-0','version-1','version-2']);
    assert.deepEqual(packets.slice(0,2).map(p=>p.diagnostics.map(d=>d.delta_frames[0])),[[6,6],[2,2]]);
    assert.deepEqual(packets[2].diagnostics.map(d=>[d.check_id,d.expected.clock.frames,d.actual.clock.frames]),[['T01_clock_or_stage',58,60]]);
  }
  const final=join(run,r.delivery.artifact_dir,'final.mp4');
  const negative=await recognize([{check:{...ck,text:'Different words'},file:final,video:true}]);assert.equal(negative.verdict,'fail');
  results.push({name,run:run.slice(out.length+1),diagnostics:first.diagnostics,packets,rounds:r.rounds,stop:r.stop,delivery:r.delivery,edits:r.trace.filter(t=>t.stage==='candidate'),
    elapsed_ms:r.elapsed_ms,wrong_text:negative,unchanged_input:true,frozen_contract:true});
  console.log(name,r.rounds,r.versions[r.current],r.delivery.semantic.observations[0]);
}
save(join(out,'summary.json'),{mode:'offline typed source editor; synthetic errors, two external scenes',results});
