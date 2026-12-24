import {writeFileSync} from 'node:fs';import {join} from 'node:path';import {materializeBank} from '../src/bank.mjs';import {openProject} from '../src/project.mjs';import {checkScene} from '../src/check.mjs';import {readJSON} from '../src/contracts.mjs';import {aggregateMatrix} from '../src/matrix.mjs';
const {out,cases}=materializeBank(process.argv[2]??'artifacts');console.log('Bank:',out);const records=[];
const plan={cases,arms:['pixel_self_check','raw_whitebox','contract_whitebox','contract_preview','budgeted'],budget_id:'matched-budget-not-yet-authorized',provider_id:'real-provider-not-yet-authorized'};
writeFileSync(join(out,'plan.json'),JSON.stringify(plan,null,2)+'\n',{flag:'wx'});writeFileSync(join(out,'rows.json'),'[]\n',{flag:'wx'});
writeFileSync(join(out,'preflight.json'),JSON.stringify(aggregateMatrix(plan,[]),null,2)+'\n',{flag:'wx'});
if(!process.argv.includes('--check')){console.log(cases.length,'materialized (unmeasured)');}else{
 for(const c of cases){const dir=join(out,c.id);const p=await openProject(join(dir,'project/project.json'));let r;
  try{r=checkScene(readJSON(join(dir,'contract.json')),await p.capture());}finally{await p.close();}
  const actual=r.diagnostics.map(d=>d.check_id+':'+d.target).sort();const ok=r.verdict===(c.kind==='clean'?'pass':'fail')&&JSON.stringify(actual)===JSON.stringify([...c.labels].sort());
  records.push({id:c.id,ok,verdict:r.verdict,actual,expected:c.labels});writeFileSync(join(dir,'measured.json'),JSON.stringify(r,null,2)+'\n',{flag:'wx'});
  console.log(c.id,ok?'ok':'MISMATCH');if(!ok){process.exitCode=1;break;}
 }writeFileSync(join(out,'qualification.json'),JSON.stringify({scope:'white-box detector only, no model or repair',ok:records.length===cases.length&&records.every(r=>r.ok),records},null,2)+'\n',{flag:'wx'});
}
