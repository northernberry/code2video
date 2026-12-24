import test from 'node:test';import assert from 'node:assert/strict';import {aggregateMatrix} from '../src/matrix.mjs';
const plan={budget_id:'equal',provider_id:'fixture',arms:['pixel_self_check','contract_preview'],cases:[{task:'one',id:'a',kind:'defect',labels:['late'],task_sha256:'1'.repeat(64),input_sha256:'2'.repeat(64)},
 {task:'one',id:'b',kind:'clean',labels:[],task_sha256:'1'.repeat(64),input_sha256:'3'.repeat(64)}]};
const row=(i,a)=>({case_id:plan.cases[i].id,arm:plan.arms[a],task_sha256:plan.cases[i].task_sha256,input_sha256:plan.cases[i].input_sha256,budget_id:'equal',provider_id:'fixture',
 status:'measured',initial:i?'pass':a?'fail':'pass',detected:!i&&a?['late']:[],final:a||i?'pass':'fail',regression:false,rounds:1,wall_ms:80,tokens:8});
test('paired measures use defect labels, tasks and clean variants as different denominators',()=>{let r=aggregateMatrix(plan,[row(0,0),row(0,1),row(1,0),row(1,1)]);assert.equal(r.tasks,1);assert.equal(r.cases,2);assert.equal(r.complete_paired_cases,2);assert.deepEqual(r.arms.pixel_self_check.common_pairs.false_pass,[1,1]);assert.deepEqual(r.arms.contract_preview.common_pairs.defect_detection,[1,1]);});
test('missing/infra stay out of effect denominators, never counted as zero ability or success',()=>{const r=aggregateMatrix(plan,[row(0,0),{...row(0,1),status:'infra_error'},row(1,1)]);assert.equal(r.complete_paired_cases,0);assert.equal(r.acceptance,'insufficient_evidence');assert.equal(r.arms.pixel_self_check.missing,1);assert.equal(r.arms.contract_preview.infra_error,1);assert.deepEqual(r.arms.contract_preview.common_pairs.defect_detection,[0,0]);});
test('mismatched source, provider, budget, contradictory measurements and duplicate pairs are rejected',()=>{for(const e of [{task_sha256:'4'.repeat(64)},{budget_id:'more'},{provider_id:'other'},{initial:'pass',detected:['late']},{tokens:-1}])assert.throws(()=>aggregateMatrix(plan,[{...row(0,0),...e}]));assert.throws(()=>aggregateMatrix(plan,[row(0,0),row(0,0)]));});
test('per-edit regressions use actual edits, not delivered projects or proposal rounds; absent history stays missing',()=>{
 const r1={...row(0,0),rounds:3,edit_regressions:[true,false]},r=aggregateMatrix(plan,[r1,row(1,0)]);
 assert.deepEqual(r.arms.pixel_self_check.available.regressive_edits,[1,2]);assert.equal(r.arms.pixel_self_check.available.edit_history_missing,1);
 assert.equal(r.per_case[0].arms.contract_preview.status,'missing');assert.equal(r.per_case[0].arms.pixel_self_check.final,'fail');
 for(const vals of [[false,false,false,false],['yes'],1])assert.throws(()=>aggregateMatrix(plan,[{...r1,edit_regressions:vals}]));
});
test('availability of per-cell telemetry is explicit; token totals and first preview must agree with the measured run',()=>{
  const t={calls:1,input_tokens:7,output_tokens:1,cost_nano_cny:201,render_jobs:2,first_preview_ms:49,author_ms:null,receipt_sha256:'3'.repeat(64)},r={...row(0,0),telemetry:t};
  const p=aggregateMatrix(plan,[r,row(1,0)]).arms.pixel_self_check.available.process;assert.equal(p.reported,1);assert.equal(p.missing,1);assert.equal(p.cost_nano_cny,'201');assert.deepEqual(p.first_preview_ms,[49]);
  assert.equal(aggregateMatrix(plan,[]).arms.pixel_self_check.available.process.calls,null);for(const patch of [{calls:0},{output_tokens:2},{cost_nano_cny:-1},{first_preview_ms:81},{receipt_sha256:null}])assert.throws(()=>aggregateMatrix(plan,[{...r,telemetry:{...t,...patch}}]));
});
