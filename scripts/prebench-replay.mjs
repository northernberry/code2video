// Read-only closeout audit. No renderer, network client, provider or result writer.
import assert from 'node:assert/strict';import {readFileSync,readdirSync} from 'node:fs';import {join,dirname,resolve} from 'node:path';
import {digest,readJSON,assertContract} from '../src/contracts.mjs';import {checkScene} from '../src/check.mjs';import {bankData} from '../src/bank.mjs';
import {processMetrics} from '../src/process-metrics.mjs';import {aggregateMatrix} from '../src/matrix.mjs';
const root=resolve(process.argv[2]??'artifacts'),mirror=join(root,'repair-ecs');const hash=f=>digest(readFileSync(f));
const panel=join(root,'cross-project/m1-Oj1WOOhi/panel-smTOjA'),p=readJSON(join(panel,'summary.json'));assert.equal(p.results.length,6);
for(const r of p.results){const c=assertContract(readJSON(new URL('../corpus/contracts/'+r.name+'.json',import.meta.url)));
  for(const v of ['clean','fault'])assert.deepEqual(checkScene(c,readJSON(join(panel,r.name+'-'+v+'-state.json'))),r[v]);
  assert.ok(r.timing.every(a=>a.ok)&&r.geometry.every(a=>a.ok)&&r.unknowns.every(a=>a.verdict==='unverified'));}
const bank=join(mirror,'repair-M46X5Q6m/bank-iyNNIt'),cases=readJSON(join(bank,'cases.json')),q=readJSON(join(bank,'qualification.json'));
assert.equal(q.ok,true);assert.equal(q.records.length,30);assert.deepEqual(cases,bankData().map(r=>Object.fromEntries(['task','id','kind','labels','task_sha256','input_sha256'].map(k=>[k,r[k]]))));
for(const r of cases){const a=q.records.filter(v=>v.id===r.id);assert.equal(a.length,1);assert.deepEqual(a[0].actual,[...r.labels].sort());assert.equal(a[0].verdict,r.kind==='clean'?'pass':'fail');}
const historical=readJSON(join(mirror,'effect-preflight-QGdDa4o0/empty-ledger.json'));
const formal=aggregateMatrix({cases,arms:['pixel_self_check','raw_whitebox','contract_whitebox','contract_preview','budgeted'],budget_id:'matched-budget-not-yet-authorized',provider_id:'real-provider-not-yet-authorized'},[]);
assert.equal(formal.design_sha256,historical.design_sha256);assert.equal(historical.rows,0);assert.equal(formal.expected_cells,150);assert.equal(formal.acceptance,'insufficient_evidence');
const ecs=join(mirror,'m3-live-SI5CIvrp');const runs=[['author',join(mirror,'m3-live-il1R2vB9/repair-BrVy6b')],['ocr',join(ecs,'semantic-Qh15hf/repair-O9taVy')],['word',join(ecs,'word-cESnGu/repair-7iYRf9')],['reserve',join(ecs,'reserve-6Gt02K/repair-emDTB3')]];
const repairs=Object.fromEntries(runs.map(([name,dir])=>{const r=readJSON(join(dir,'report.json')),f=join(dir,r.delivery.artifact_dir,r.delivery.file);assert.equal(hash(f),r.delivery.sha256);assert.equal(r.delivery.status,name==='reserve'?'best_effort':'verified');
  if(name==='word'){const a=readJSON(join(dirname(dir),'decoded-sync.json'));assert.equal(a.final_sha256,hash(f));assert.equal(a.difference_frames,0);}
  return [name,processMetrics(r)];}));
const bankBlind=readJSON(join(mirror,'e0-ready-HTcaIRlH/blind-gW3irO/summary.json'));assert.equal(bankBlind.clips,30);assert.equal(bankBlind.independent_pixel_checks,30);
const e=readJSON(join(mirror,'deepseek-e0-pilot6-cny15-v1/score.json'));assert.equal(e.physical_attempts,6);assert.deepEqual(e.primary.tally.fail,{pass:2,fail:1,unknown:0});
const h=join(mirror,'heldout-repair-deepseek-cny10-v1'),audit=readJSON(join(h,'audit.json')),rows=readJSON(join(h,'summary.json')).rows;
assert.equal(hash(join(h,'audit.json')),'cec4145c2ce9d87e217cd070016384efb829f824b90aa4e039e0fbb98af255eb');assert.equal(hash(join(h,'summary.json')),'cdffc609f5baf59bc9aeca23b3158efda49ab984e9ba19651fec80917829c5f1');
assert.equal(readdirSync(join(h,'calls')).filter(k=>k.endsWith('-intent.json')).length,14);assert.equal(audit.physical_posts,14);assert.equal(rows.length,8);
const counts={};for(const r of rows){const dir=join(h,'evaluations','pair-'+String(r.pair_index).padStart(2,'0')+'-cell-'+String(r.cell_index).padStart(2,'0')),v=readJSON(join(dir,'evaluation.json'));
  assert.equal(hash(join(dir,'final.mp4')),v.candidate_mp4_sha256);assert.equal(hash(join(dir,'project/entry.tsx')),v.selected_source_sha256);
  assert.equal(v.case_token,r.case_token);assert.equal(v.arm,r.arm);assert.equal(v.decision,r.decision.decision);assert.equal(v.ok,true);assert.equal(v.visual.frames,64);assert.ok(v.visual.pass&&v.preservation.pass);
  const a=counts[r.arm]??={repaired:0,clean_changed:0};if(v.baseline_normal)a.clean_changed+=Number(v.source_changed);else {assert.equal(v.outcome,'repaired');a.repaired++;}}
assert.deepEqual(counts,{video:{repaired:2,clean_changed:2},video_measurement:{repaired:2,clean_changed:0}});
console.log(JSON.stringify({mode:'read-only archived evidence replay',dom_states:12,bank_cases:cases.length,historical_e0_calls:e.physical_attempts,heldout:counts,engineering_process:repairs,formal_rows:formal.rows,expected_formal_cells:formal.expected_cells,new_model_calls:0,new_renders:0},null,2));
