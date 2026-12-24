import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {directorRequest,writerRequest,checkPlan,packageScene,sceneFiles} from './plan.mjs';
import {compileMotion} from './motion.mjs';
import {judgeMarks} from './gears/observe.mjs';

const read = name => readFileSync(new URL('./gears/'+name,import.meta.url),'utf8');
const brief = JSON.parse(read('brief.json')), plan=JSON.parse(read('plan.json'));
const scene=read('Scene.jsx');

test('decoded direction check rejects a stationary, reversed or missing follower',()=>{
  const rows=[{frame:24,left:0,right:0},{frame:84,left:22.5,right:-36},{frame:155,left:45,right:-72}];
  assert.ok(judgeMarks(rows));
  assert.ok(!judgeMarks(rows.slice(0,2)));
  for(const right of [0,72,undefined,NaN]) assert.ok(!judgeMarks([...rows.slice(0,2),{...rows[2],right}]));
});

test('replay: public brief, source-linked plan and native author boundary',()=>{
  const request=directorRequest({...brief,privateLabel:42});
  assert.equal(request.input.privateLabel,undefined);
  assert.equal(request.briefHash,plan.briefHash);
  assert.match(request.fieldGuide.rules,/driver-on/);
  assert.match(request.fieldGuide.channels,/motion\.tracks\/links/);
  assert.match(request.instructions,/引用字典/);
  const out=packageScene(brief,plan,scene);
  assert.deepEqual(out.contract.constraints,brief.requirements.map(r=>r.rule));
  assert.deepEqual(out.editable,['Scene.jsx']);
  const alternative=structuredClone(plan);
  alternative.analysis.choices[0].decision='先亮角度';
  alternative.style.accent='#000000';
  const other=packageScene(brief,alternative,scene);
  assert.deepEqual(other.contract,out.contract);
  assert.notEqual(other.files['plan.json'],out.files['plan.json']);
});

test('refuse a clipped brief, invented quotes, missing input or author-side extra rule',()=>{
  assert.throws(()=>checkPlan({...brief,brief:brief.brief.slice(0,-5)},plan),/Brief changed/);
  assert.throws(()=>checkPlan(brief,{missing:['Which logo?']}),/Unresolved/);
  for (const change of [p=>p.analysis.known[0].quote='原创粉色标记',p=>p.analysis.missing=['缺图'],
    p=>p.beats[0].rules.push('pink'),p=>p.requirements=[],p=>p.beats[1].techniques=[],
    p=>p.beats[0].end++,p=>p.beats[0].before='   ',p=>p.analysis.assets=[{path:'ghost',use:'none'}],
    p=>p.beats.forEach(b=>b.known=b.known.filter(x=>x!=='ratio'))]) {
    const other=structuredClone(plan);change(other);assert.throws(()=>checkPlan(brief,other));
  }
});

test('reference audit: field, direction and id, not a generic mismatch',()=>{
  const failures=plan=>{
    let caught;
    try{checkPlan(brief,plan);}catch(e){caught=e;}
    assert.ok(caught,'unexpected acceptance');
    assert.equal(caught.code,'C2V_REFERENCE');return caught.problems;
  };
  const soft=structuredClone(plan);soft.beats.forEach(b=>b.choices=b.choices.filter(id=>id!=='guess'));
  assert.deepEqual(failures(soft),[{field:'choices',kind:'unused',id:'guess'}]);
  const moved=structuredClone(plan);moved.beats.forEach(b=>b.channels=b.channels.filter(id=>id!=='follow'));
  assert.deepEqual(failures(moved),[ {field:'channels',kind:'unused',id:'follow'} ]);
  const alias=structuredClone(plan);alias.beats[0].choices=['invented'];
  assert.deepEqual(failures(alias),[{field:'choices',kind:'undeclared',id:'invented'}]);
  const sentence=structuredClone(plan);sentence.beats[0].rules=[brief.brief];
  assert.deepEqual(failures(sentence),[{field:'rules',kind:'invalid',id:brief.brief}]);
  const withoutRules={...brief,requirements:[]};const open=structuredClone(plan);
  open.briefHash=directorRequest(withoutRules).briefHash;
  open.beats.forEach(b=>b.rules=[]);
  assert.equal(typeof checkPlan(withoutRules,open),'function');
  const wrongField=structuredClone(plan);wrongField.beats[0].channels=['guess'];
  assert.deepEqual(failures(wrongField).filter(p=>p.kind==='undeclared'),[{field:'channels',kind:'undeclared',id:'guess'}]);
  const mistake=structuredClone(plan);mistake.analysis.choices[0].id='c/';
  assert.throws(()=>checkPlan(brief,mistake),/Invalid plan/);
});

test('reference audit collects every field and problem kind in one error',()=>{
  const many=structuredClone(plan);
  many.beats.forEach(b=>{
    b.choices=b.choices.filter(id=>id!=='guess');
    b.channels=b.channels.filter(id=>id!=='follow');
  });
  many.beats[0].choices.push('invented');
  many.beats[0].channels.push('ghost');
  many.beats[0].rules.push(brief.brief);
  let caught;
  try{checkPlan(brief,many);}catch(e){caught=e;}
  assert.equal(caught?.code,'C2V_REFERENCE');
  assert.equal(caught.problems.length,5);
  assert.deepEqual(new Set(caught.problems.map(p=>p.field+'.'+p.kind)),new Set([
    'choices.undeclared','choices.unused','rules.invalid','channels.undeclared','channels.unused'
  ]));
  assert.match(caught.message,/C2V_REFERENCE: 5 issue\(s\)/);
});

test('an open brief is plannable but cannot grant itself verifier authority',()=>{
  const open={...brief,requirements:[]};
  const candidate=structuredClone(plan);candidate.briefHash=directorRequest(open).briefHash;
  candidate.beats.forEach(b=>b.rules=[]);
  checkPlan(open,candidate);
  assert.equal(writerRequest(open,candidate).input.brief,brief.brief);
  const raw=sceneFiles(open,candidate,scene);
  assert.ok(raw.files[raw.project.entry]);assert.equal(raw.contract,undefined);
  assert.throws(()=>packageScene(open,candidate,scene),/No approved rules/);
});

test('seek-independent: both marks advance, including after driver edit',()=>{
  const at=checkPlan(brief,plan);
  for (const [f,x,y] of [[155,45,-72],[0,0,0],[76,22.5,-36],[191,45,-72]]) {
    assert.equal(at(f).drive,x); assert.equal(at(f).follow,y);
  }
  const edited=structuredClone(plan);edited.motion.tracks[0].keys.at(-1)[1]=90;
  assert.equal(checkPlan(brief,edited)(155).follow,-144);
  assert.equal(at(155).follow,-72);
  for(let f=0;f<192;f++) assert.ok(Math.abs(at(f).drive*16+at(f).follow*10)<1e-8);
  assert.throws(()=>at(192),/outside/);
});

test('bind once, not every frame; support dependencies in arbitrary declaration order',()=>{
  const tracks=[{id:'x',keys:[[2,10],[6,30]]}];
  const links=[{id:'z',source:'y',gain:2,at:4,value:6},{id:'y',source:'x',gain:-3,at:2,value:3}];
  const at=compileMotion({tracks,links},9);
  assert.deepEqual({...at(4)},{x:20,y:-27,z:6});
  assert.equal(at(8).z,-54);assert.equal(at(0).y,3);
});

test('no cyclic, dangling, duplicate, unspecified or uncomputable state',()=>{
  for(const change of [m=>m.links[0].source='follow',m=>m.links[0].source='missing',
    m=>m.links[0].id='drive',m=>m.links[0].at=192,m=>m.links[0].gain=NaN,
    m=>m.tracks[0].keys.reverse(),m=>m.links[0].gain=0,m=>m.links[0].formula='guess']) {
    const m=structuredClone(plan.motion);change(m);assert.throws(()=>compileMotion(m,192));
  }
});
