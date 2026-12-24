import test from 'node:test';import assert from 'node:assert/strict';import {bankData} from '../src/bank.mjs';
import {aggregateMatrix} from '../src/matrix.mjs';
test('ten different upstream components, two defect inputs and one clean per task; stable shared task hashes',()=>{
 const rows=bankData();assert.equal(rows.length,30);assert.equal(new Set(rows.map(x=>x.input_sha256)).size,30);assert.equal(new Set(rows.map(x=>x.task)).size,10);
 for(const t of new Set(rows.map(x=>x.task))){const set=rows.filter(x=>x.task===t);assert.equal(new Set(set.map(x=>x.task_sha256)).size,1);assert.equal(set.filter(x=>x.kind==='clean').length,1);assert.equal(set.filter(x=>x.kind==='defect').length,2);}
});
test('engineering cases do not populate the five-arm model ledger',()=>{
 const plan={cases:bankData(),arms:['pixel_self_check','raw_whitebox','contract_whitebox','contract_preview','budgeted'],provider_id:'none',budget_id:'none'};
 const r=aggregateMatrix(plan,[]);assert.equal(r.expected_cells,150);assert.equal(r.rows,0);assert.equal(r.complete_paired_cases,0);assert.equal(r.acceptance,'insufficient_evidence');
});
