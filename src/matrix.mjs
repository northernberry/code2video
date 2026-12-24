import {digest} from './contracts.mjs';
const names=['pixel_self_check','raw_whitebox','contract_whitebox','contract_preview','budgeted'];
const int=n=>Number.isSafeInteger(n)&&n>=0;
// No reader of a model's own prose can invent accounting. Cell producers supply an
// independently obtained receipt digest and integer CNY billionths, never float-summed invoices.
function telemetry(row){
  const t=row.telemetry;if(t===undefined)return;
  if(!t||typeof t!=='object'||Array.isArray(t)||!['calls','input_tokens','output_tokens','cost_nano_cny','render_jobs','first_preview_ms','author_ms','receipt_sha256'].every(k=>Object.hasOwn(t,k)))throw Error('Incomplete process receipt');
  if(!['calls','input_tokens','output_tokens','cost_nano_cny','render_jobs'].every(k=>int(t[k]))||
     ![t.first_preview_ms,t.author_ms].every(v=>v===null||int(v))||!(/^[a-f0-9]{64}$/).test(t.receipt_sha256)||
     t.input_tokens+t.output_tokens!==row.tokens||(t.calls===0&&(row.tokens||t.cost_nano_cny))||
     (t.first_preview_ms!==null&&(t.first_preview_ms>row.wall_ms||t.render_jobs===0)))throw Error('Inconsistent process receipt');
}
export function aggregateMatrix(plan,rows){
  if(!Array.isArray(rows)||!plan||typeof plan.provider_id!=='string'||!plan.provider_id||typeof plan.budget_id!=='string'||!plan.budget_id)throw Error('Explicit provider/budget and result list required');
  if(!plan||!Array.isArray(plan.cases)||!plan.cases.length||new Set(plan.cases.map(x=>x.id)).size!==plan.cases.length)throw Error('Unique frozen cases required');
  const by=new Map(plan.cases.map(x=>[x.id,x])),arms=plan.arms;
  if(!Array.isArray(arms)||!arms.length||!arms.every(x=>names.includes(x))||new Set(arms).size!==arms.length)throw Error('Unknown or duplicate arm');
  const tests=plan.cases;for(const c of tests)if(!c.task||!c.id||!['clean','defect'].includes(c.kind)||!Array.isArray(c.labels)||new Set(c.labels).size!==c.labels.length||
    (c.kind==='clean')!==(c.labels.length===0)||!/^[a-f0-9]{64}$/.test(c.task_sha256)||!/^[a-f0-9]{64}$/.test(c.input_sha256))throw Error('Invalid case identity/labels');
  if(!tests.some(c=>c.kind==='clean')||!tests.some(c=>c.kind==='defect'))throw Error('Need clean and defective denominators');
  const data=new Map(),pair=(c,a)=>c+'\0'+a;
  for(const r of rows){const c=by.get(r.case_id),k=pair(r.case_id,r.arm);
    if(!c||!arms.includes(r.arm)||data.has(k)||r.task_sha256!==c.task_sha256||r.input_sha256!==c.input_sha256||r.budget_id!==plan.budget_id||r.provider_id!==plan.provider_id)throw Error('Unpaired, duplicate, wrong provider/budget or drifted identity');
    if(!['measured','infra_error','unverified'].includes(r.status))throw Error('Invalid delivery state');
    if(r.status==='measured'){
      telemetry(r);
      if(r.edit_regressions!==undefined&&(!Array.isArray(r.edit_regressions)||r.edit_regressions.length>r.rounds||!r.edit_regressions.every(v=>typeof v==='boolean')))throw Error('Invalid per-edit regression evidence');
      if(!['pass','fail'].includes(r.initial)||!Array.isArray(r.detected)||new Set(r.detected).size!==r.detected.length||
        !['pass','fail','not_delivered'].includes(r.final)||typeof r.regression!=='boolean'||!int(r.rounds)||!int(r.wall_ms)||!int(r.tokens)||
        (r.initial==='pass'&&r.detected.length)|| (r.final==='pass'&&r.regression))throw Error('Invalid measured verdict/accounting');
    }data.set(k,r);
  }
  const paired=tests.filter(c=>arms.every(a=>data.get(pair(c.id,a))?.status==='measured'));
  const metrics=(a,cases)=>{
    let labels=0,hits=0,fp=0,clean=0,defects=0,falsePass=0,fixed=0,detectedCases=0,fixedDetected=0,regressions=0,delivered=0,rounds=0,wall_ms=0,tokens=0;
    for(const c of cases){const r=data.get(pair(c.id,a));if(c.kind==='clean'){clean++;if(r.initial==='fail')fp++;}else{defects++;labels+=c.labels.length;const found=c.labels.filter(l=>r.detected.includes(l)).length;hits+=found;
      if(found)detectedCases++;if(r.initial==='pass')falsePass++;if(r.final==='pass'){fixed++;if(found)fixedDetected++;}}
      if(r.regression)regressions++;if(r.final!=='not_delivered')delivered++;rounds+=r.rounds;wall_ms+=r.wall_ms;tokens+=r.tokens;}
    // Cases with any regression are not the count of regressive edits. Only explicit per-edit evidence supplies the latter.
    const judged=cases.map(c=>data.get(pair(c.id,a))).filter(r=>Array.isArray(r.edit_regressions));
    const ts=cases.map(c=>data.get(pair(c.id,a)).telemetry).filter(Boolean),sum=k=>ts.reduce((n,t)=>n+t[k],0);
    const process={reported:ts.length,missing:cases.length-ts.length,calls:ts.length?sum('calls'):null,input_tokens:ts.length?sum('input_tokens'):null,
      output_tokens:ts.length?sum('output_tokens'):null,cost_nano_cny:ts.length?ts.reduce((n,t)=>n+BigInt(t.cost_nano_cny),0n).toString():null,
      render_jobs:ts.length?sum('render_jobs'):null,first_preview_ms:ts.map(t=>t.first_preview_ms),author_ms:ts.map(t=>t.author_ms)};
    return {measured:cases.length,defect_detection:[hits,labels],false_pass:[falsePass,defects],clean_false_alarm:[fp,clean],final_correct_on_defects:[fixed,defects],
      repaired_among_detected:[fixedDetected,detectedCases],regressions:[regressions,cases.length],regressive_edits:[judged.reduce((n,r)=>n+r.edit_regressions.filter(Boolean).length,0),judged.reduce((n,r)=>n+r.edit_regressions.length,0)],edit_history_missing:cases.length-judged.length,delivery:[delivered,cases.length],rounds,wall_ms,tokens,process};};
  const outputs={};for(const a of arms){const valid=tests.filter(c=>data.get(pair(c.id,a))?.status==='measured');outputs[a]={missing:tests.filter(c=>!data.has(pair(c.id,a))).length,
    infra_error:tests.filter(c=>data.get(pair(c.id,a))?.status==='infra_error').length,unverified:tests.filter(c=>data.get(pair(c.id,a))?.status==='unverified').length,
    available:metrics(a,valid),common_pairs:metrics(a,paired)};}
  return {design_sha256:digest(JSON.stringify(plan)),tasks:new Set(tests.map(c=>c.task)).size,cases:tests.length,expected_cells:tests.length*arms.length,
    rows:rows.length,complete_paired_cases:paired.length,acceptance:paired.length===tests.length?'ready_for_effect_review':'insufficient_evidence',arms:outputs,
    per_case:tests.map(c=>({task:c.task,case_id:c.id,arms:Object.fromEntries(arms.map(a=>{const r=data.get(pair(c.id,a));return [a,r?.status==='measured'?{status:r.status,initial:r.initial,detected:r.detected,final:r.final,regression:r.regression,rounds:r.rounds,wall_ms:r.wall_ms,tokens:r.tokens,telemetry:r.telemetry??null}:{status:r?.status??'missing'}];}))}))};
}
