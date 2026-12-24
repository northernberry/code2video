import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {digest} from '../src/contracts.mjs';
import {sequenceProposer,offlineProposer,applyProposal} from '../src/source-editor.mjs';
import {driveRepair,budgetOf,repairVerdict} from '../src/repair-policy.mjs';
import {boundedChild} from '../src/child.mjs';
import {readVerdict,validateChecks} from '../src/render-jobs.mjs';
import {treeHash} from '../src/campaign.mjs';

const p={totalMs:1200,reserveMs:250,checkMs:100,proposeMs:90,proxyMs:100,previewMs:150,maxRounds:3};
const ok={verdict:'pass',diagnostics:[]};const bad=(...ids)=>({verdict:'fail',diagnostics:ids.map(id=>({check_id:'T03',target:id}))});
const unknown={verdict:'unverified',diagnostics:[{check_id:'U03',target:'missing'}]};
const finalOK={verdict:'pass',file:'final.mp4',sha256:'a'.repeat(64),media:{verdict:'pass'},semantic:{verdict:'pass'}};
function game(options={}){let time=0;const called=[];const tick=n=>{time+=n;};
  const acts={policy:p,initial:'base',now:()=>time,
    check:async(id)=>{tick(5);return id==='base'?bad('a'):ok;},
    propose:async()=>{tick(5);return {edits:[1]};},apply:async(_,q)=>'v'+q.edits[0],render:async(id,kind)=>{called.push([kind,id]);tick(5);return kind==='final'?finalOK:{verdict:'pass'};}};
  return {run:()=>driveRepair({...acts,...(typeof options==='function'?options({tick,called}):options)}),called};}
test('budget reserve and bounded round count cannot be disabled',()=>{for(const q of [{maxRounds:0},{maxRounds:6},{totalMs:200},{reserveMs:0},{checkMs:NaN}])assert.throws(()=>budgetOf({...p,...q}));});
test('source repair produces an actual edit from a signed diagnostic, in either direction',()=>{
  for(const [group,id,str,damaged,delta] of [['rve','LowerThird','4+delay','8+delay',4],['life','Settings','6+shift','3+shift',-3]]){
    const clean=readFileSync(new URL('../corpus/'+group+'/entry.tsx',import.meta.url),'utf8'),src={'author.tsx':clean.replace(str,damaged)};
    const q=sequenceProposer({composition:id,sources:src,tried:[],report:{diagnostics:[{check_id:'T03_visible_interval',delta_frames:[delta,0]}]}});
    assert.equal(applyProposal(src,q)['author.tsx'],clean);assert.notEqual(src['author.tsx'],clean);
  }
});
test('unsupported diagnostics never guess a source edit',()=>assert.equal(sequenceProposer({sources:{},report:bad('x'),tried:[]}),null));
test('policy files, stale buffers, overlapping edits and invalid offsets are refused',()=>{
 const s={'author.tsx':'ABCDEF'},e={file:'author.tsx',start:1,end:2,text:'Z',baseSha256:digest('ABCDEF')};
 for(const fields of [{file:'contract.json'},{file:'../entry.tsx'},{baseSha256:'old'},{end:8},{start:1.5},{start:0,end:0}])assert.throws(()=>applyProposal(s,{edits:[{...e,...fields}]}));
 assert.throws(()=>applyProposal(s,{edits:[e,e]}));assert.deepEqual(applyProposal(s,{edits:[e,{...e,start:3,end:4,text:'Q'}]}),{'author.tsx':'AZCQEF'});
});
test('the next packet uses the changed source version and ALL its current failures, even if more rules fail',async()=>{
 const packets=[];const g=game({check:id=>id==='base'?bad('a'):id==='v1'?bad('b','c'):ok,
   propose:(id,r)=>{packets.push([id,r.version,r.diagnostics.map(d=>d.target)]);return {edits:[packets.length]};}});const r=await g.run();
 assert.deepEqual(packets,[['base','base',['a']],['v1','v1',['b','c']]]);assert.equal(r.delivery.status,'verified');assert.equal(r.delivery.version,'v2');
 assert.deepEqual(g.called,[['proxy','v2'],['preview','v2'],['final','v2']]);
});
test('the magnitude, sign or count of failures never selects the next version: +6 -> +2 -> -7 -> pass',async()=>{
 const packets=[];const delta={base:6,v1:2,v2:-7};const g=game({check:id=>id==='v3'?ok:{verdict:'fail',diagnostics:[{check_id:'T03',target:'caption',delta_frames:delta[id]}]},
   propose:(id,r)=>{packets.push([id,r.diagnostics[0].delta_frames]);return {edits:[packets.length]};}});const r=await g.run();
 assert.deepEqual(packets,[['base',6],['v1',2],['v2',-7]]);assert.equal(r.rounds,3);assert.equal(r.delivery.version,'v3');assert.equal(r.delivery.status,'verified');
});
test('at the round limit the latest completely measured FAIL is delivered, even if it broke two new rules',async()=>{
 const g=game({policy:{...p,maxRounds:1},check:id=>id==='base'?bad('a'):bad('a','b','c')});const r=await g.run();
 assert.equal(r.stop,'round_limit');assert.equal(r.current,'v1');assert.equal(r.delivery.version,'v1');assert.equal(r.delivery.status,'best_effort');
 assert.deepEqual(r.delivery.report.diagnostics,bad('a','b','c').diagnostics);assert.deepEqual(g.called,[['final','v1']]);
});
test('unmeasured working version is not rewound: partial and unknown evidence remain attached to it, not the delivered source',async()=>{
 for(const next of [{...bad('seen-in-two-frames'),partial:true},unknown]){
   const g=game({policy:{...p,maxRounds:1},check:id=>id==='base'?bad('a','b'):next});const r=await g.run();
   assert.equal(r.current,'v1');assert.equal(r.report.version,'v1');assert.deepEqual(r.report.diagnostics,next.diagnostics);
   assert.equal(r.delivery.version,'base');assert.equal(r.delivery.status,'best_effort');assert.deepEqual(r.delivery.report.diagnostics,bad('a','b').diagnostics);
 }});
test('confirmed failures and unknowns reach the editor together, but cannot certify a delivery',async()=>{
 const ds=[...unknown.diagnostics,...bad('x').diagnostics];const packets=[];const g=game({check:()=>({verdict:'fail',diagnostics:ds}),propose:(id,r)=>{packets.push(r);return null;}});const r=await g.run();
 assert.deepEqual(packets.map(p=>p.diagnostics),[ds]);assert.equal(r.report.verdict,'fail');assert.equal(r.delivery,null);
});
test('invalid patch has no working snapshot; exact repeat stops on the same source',async()=>{
 const g=game({check:()=>bad('a'),apply:()=>{throw Error('frozen policy');}});const r=await g.run();
 assert.equal(r.current,'base');assert.equal(r.delivery.version,'base');assert.equal(r.stop,'repeated_candidate');assert.equal(r.delivery.status,'best_effort');
 assert.ok(r.trace.some(e=>e.decision==='invalid_edit'));assert.ok(!r.trace.some(e=>e.stage==='candidate_check'));
});
test('budget for final is reserved before another edit starts',async()=>{
 const g=game({policy:{...p,totalMs:430},propose:()=>{throw Error('should not run');}});const r=await g.run();assert.equal(r.stop,'final_reserve');assert.equal(r.rounds,0);assert.deepEqual(g.called,[['final','base']]);assert.equal(r.delivery.status,'best_effort');
});
test('cap is checked again after a stage; final output cannot claim timely delivery after timeout',async()=>{
 const g=game(({tick})=>({render:(_id,kind,cap)=>{tick(kind==='final'?cap+10:1);return {verdict:'pass'};}}));const r=await g.run();assert.equal(r.delivery.status,'failed');
});
test('preview semantic rejection remains best effort, cannot be promoted by metadata success',async()=>{
 const g=game({render:(_i,k)=>k==='final'?finalOK:{verdict:k==='preview'?'unverified':'pass'}});const r=await g.run();assert.equal(r.delivery.status,'best_effort');assert.equal(r.stop,'preview_unverified');
});
test('playable video with a confirmed semantic defect is delivered as best effort, not infra failure or verified',async()=>{
 const g=game({check:()=>bad('x'),propose:()=>null,render:()=>({...finalOK,verdict:'fail',semantic:{verdict:'fail'}})});
 const r=await g.run();assert.equal(r.delivery.status,'best_effort');assert.equal(r.delivery.verdict,'fail');assert.equal(r.report.verdict,'fail');
});
test('final reject and exact no-op do not count as verified',async()=>{
 const g=game({check:()=>bad('a'),render:()=>({verdict:'fail'})});const r=await g.run();assert.equal(r.current,'v1');assert.equal(r.stop,'repeated_candidate');assert.equal(r.delivery.status,'failed');
 const noop=await game({apply:id=>id,policy:{...p,maxRounds:1},check:()=>bad('a')}).run();assert.equal(noop.rounds,1);assert.equal(noop.current,'base');assert.ok(noop.trace.some(v=>v.decision==='no_source_change'));assert.ok(!noop.trace.some(v=>v.stage==='candidate_check'));
});
test('low-confidence and blank OCR are unknown, exact words required at sufficient confidence',()=>{
 assert.equal(readVerdict('First Light',' first   LIGHT ',95,60),'pass');assert.equal(readVerdict('First','First light',90,60),'fail');assert.equal(readVerdict('First','',99,60),'unverified');assert.equal(readVerdict('First','First',40,60),'unverified');
});
test('repeated OCR failure refers to the new source and observed text, never the baseline',async()=>{
  const problem={verdict:'fail',semantic:{observations:[{id:'label',verdict:'fail',actual:'Wrong',expected:'Right',frame:5,confidence:95}]}};
  const packets=[];const g=game({check:()=>ok,propose:(id,r)=>{packets.push([id,r.diagnostics[0].actual]);return {edits:[packets.length]};},
    render:(id,stage)=>stage==='preview'&&id!=='v2'?{...problem,semantic:{observations:[{...problem.semantic.observations[0],actual:id==='base'?'Wrong':'Still wrong'}]}}:stage==='final'?finalOK:{verdict:'pass'}});
  const r=await g.run();assert.deepEqual(packets,[['base','Wrong'],['v1','Still wrong']]);assert.equal(r.current,'v2');assert.equal(r.delivery.status,'verified');
});
test('OCR edit only addresses one unambiguous static node',()=>{
 const packet={sources:{'scene.jsx':'const S=()=> <div>  Last light  </div>'},report:{diagnostics:[{check_id:'V01_screen_text',expected:'First light',actual:'Last light'}]},tried:[]};
 const p=offlineProposer(packet);assert.equal(applyProposal(packet.sources,p)['scene.jsx'],'const S=()=> <div>  First light  </div>');
 packet.sources['other.jsx']=packet.sources['scene.jsx'];assert.equal(offlineProposer(packet),null);
});
test('a directed preview can observe a defect on an incomplete timeline, but preview success alone cannot certify it',async()=>{
  const calls=[];const g=game({check:()=>unknown,probeUnknown:true,render:(id,k)=>{calls.push([id,k]);return k==='final'?finalOK:{verdict:'pass',semantic:{observations:[{id:'title',verdict:'pass'}]}};}});
  const r=await g.run();assert.equal(r.report.verdict,'unverified');assert.equal(r.delivery,null);assert.equal(r.rounds,0);assert.deepEqual(calls,[['base','preview']]);
  const q=await game({check:id=>id==='base'?unknown:ok,probeUnknown:true,propose:(id,rep)=>{assert.ok(rep.diagnostics.some(d=>d.check_id==='U03'));assert.ok(rep.diagnostics.some(d=>d.check_id==='V01_screen_text'));return {edits:[1]};},render:(id,k)=>k==='final'?finalOK:id==='base'?{verdict:'fail',semantic:{observations:[{id:'heading',verdict:'fail',expected:'A',actual:'B'}]}}:{verdict:'pass'}}).run();
  assert.equal(q.delivery.status,'verified');assert.equal(q.delivery.version,'v1');
});
test('a DOM pass cannot replace a known semantic failure if the verifying preview is skipped or times out',async()=>{
  const issue={verdict:'fail',semantic:{observations:[{id:'word',verdict:'fail',expected:'READY',actual:'WRONG',frame:1,confidence:99}]}};
  for(const mode of ['skip','timeout']){
    const seen=[];const g=game(({tick})=>({policy:{...p,totalMs:600,reserveMs:100,proxyMs:30,previewMs:150},check:id=>{tick(5);return ok;},
      apply:async()=>{if(mode==='skip')tick(370);return 'v1';},render:(id,k,cap)=>{seen.push([id,k]);if(id==='v1'&&k==='preview'&&mode==='timeout')tick(cap+1);return k==='final'?{...finalOK,verdict:'fail',semantic:{verdict:'fail'}}:k==='preview'&&id==='base'?issue:{verdict:'pass'};}}));
    const r=await g.run();assert.equal(r.current,'v1');assert.equal(r.report.verdict,'unverified');assert.equal(r.delivery.version,'base');assert.equal(r.delivery.status,'best_effort');assert.deepEqual(seen.at(-1),['base','final']);assert.equal(r.delivery.report.diagnostics[0].actual,'WRONG');}
});
test('no actual file, unverified metadata or missing content evidence cannot yield verified delivery',async()=>{
  for(const [out,want] of [[{verdict:'pass'},'failed'],[{...finalOK,file:null},'failed'],[{...finalOK,media:{verdict:'unverified'}},'failed'],[{...finalOK,semantic:{}},'best_effort'],[finalOK,'verified']]){
    const r=await game({check:()=>ok,render:(_id,k)=>k==='final'?out:{verdict:'pass'}}).run();assert.equal(r.delivery.status,want);}
});
test('a missing, duplicated or wrong-channel measurement cannot be replaced by an aggregate pass, in preview OR final',async()=>{
  const checks=['screen:cue','audio:cue'],screen={channel:'screen',id:'cue',verdict:'pass'},audio={...screen,channel:'audio'};
  const both=[screen,audio];
  for(const badStage of ['preview','final'])for(const wrong of [undefined,[],[screen],[screen,screen],[screen,{...audio,channel:'pixel'}]]){
    const r=await game({check:()=>ok,expectedObservations:checks,render:(_id,stage)=>{
      if(stage==='proxy')return {verdict:'pass'};
      return {...(stage==='final'?finalOK:{}),verdict:'pass',semantic:{verdict:'pass',observations:stage===badStage?wrong:both}};}}).run();
    assert.equal(repairVerdict(r),'unverified');
    if(badStage==='preview'){assert.equal(r.delivery,null);assert.ok(r.report.diagnostics.some(d=>d.target==='audio:cue'));}
    else{assert.equal(r.delivery.status,'best_effort');assert.ok(r.delivery.final_evidence.diagnostics.some(d=>d.target==='audio:cue'));}
  }
  const good=await game({check:()=>ok,expectedObservations:checks,render:(_id,s)=>s==='proxy'?{verdict:'pass'}:{...finalOK,semantic:{verdict:'pass',observations:both}}}).run();
  assert.equal(repairVerdict(good),'pass');
});
test('each edit gets same-version DOM and preview diagnostics together, including a missing second observation',async()=>{
  const packets=[];const need=['screen:caption','pixel:mark'];
  const screen={channel:'screen',id:'caption',verdict:'pass'},pixel={channel:'pixel',id:'mark',verdict:'pass'};
  const g=game({check:id=>id==='v2'?ok:bad(id==='base'?'late':'overlap'),expectedObservations:need,
    propose:(id,r)=>{packets.push([id,r.version,r.diagnostics.map(d=>d.target)]);return {edits:[packets.length]};},
    render:(id,s)=>s==='proxy'?{verdict:'pass'}:id==='base'?{verdict:'fail',semantic:{verdict:'fail',observations:[{...screen,verdict:'fail',expected:'Ready',actual:'Rady'}]}}:
      {...finalOK,semantic:{verdict:'pass',observations:[screen,pixel]}}});
  const r=await g.run();assert.deepEqual(packets.map(([id,version,ds])=>[id,version,ds.filter(x=>x!=='preview')]),
    [['base','base',['late','caption','pixel:mark']],['v1','v1',['overlap']]]);assert.equal(r.delivery.version,'v2');assert.equal(repairVerdict(r),'pass');
});
test('a checker exception or a stale report after an applied edit does not certify or rewind that edit',async()=>{
  for(const check of [()=>{throw Error('capture unavailable');},()=>({...ok,version:'base'})]){
    const r=await game({check:id=>id==='base'?bad('late'):check()}).run();assert.equal(r.current,'v1');assert.equal(r.report.version,'v1');
    assert.equal(r.report.verdict,'unverified');assert.equal(r.delivery.version,'base');assert.equal(r.delivery.status,'best_effort');assert.equal(repairVerdict(r),'fail');
  }
});
test('final artifact verdict distinguishes measured defects, unresolved evidence and no file',async()=>{
  for(const [media,semantic,want] of [['pass','fail','fail'],['fail','pass','fail'],['pass','unverified','unverified']]){
    const r=await game({check:()=>ok,render:(_,s)=>s==='final'?{...finalOK,verdict:media==='fail'?'fail':semantic,media:{verdict:media},semantic:{verdict:semantic}}:{verdict:'pass'}}).run();
    assert.equal(repairVerdict(r),want);assert.notEqual(r.delivery.status,'verified');
  }
  assert.equal(repairVerdict({report:unknown,delivery:null}),'unverified');
});
test('editor infrastructure failure after a measured baseline still attempts the reserved final without retry',async()=>{
 let count=0;const r=await game({propose:()=>{count++;throw Error('editor unavailable');}}).run();assert.equal(r.stop,'workflow_error');assert.equal(count,1);assert.equal(r.delivery.status,'best_effort');assert.equal(r.delivery.version,'base');
});
test('bad OCR crop, frame or threshold rejected before spending render time',()=>{
 const c={master_clock:{frames:20},stage:{width:320,height:240}},s={id:'a',frame:1,text:'go',roi:[0,0,20,20],minConfidence:60};validateChecks([s],c);
 for(const q of [{roi:[0,0,321,240]},{frame:20},{minConfidence:101}])assert.throws(()=>validateChecks([{...s,...q}],c));assert.throws(()=>validateChecks([s,s],c));
});
test('source identity is order-independent; changed protected bytes differ',()=>{assert.equal(treeHash({a:'1',b:'2'}),treeHash({b:'2',a:'1'}));assert.notEqual(treeHash({a:'1'}),treeHash({a:'9'}));});
test('real process deadline kills the job and no exit status is silently accepted',async()=>{
 await assert.rejects(boundedChild(process.execPath,['-e','setTimeout(()=>{},20000)'],{ms:100}),/BUDGET/);
 await assert.rejects(boundedChild(process.execPath,['-e','process.exit(7)'],{ms:30000}),/Job failed/);
 assert.equal(await boundedChild(process.execPath,['-e','process.stdin.pipe(process.stdout)'],{input:'done',ms:30000}),'done');
});
