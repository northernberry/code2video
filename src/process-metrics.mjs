// From executor receipts only. A skipped stage is not a render; a proposal is not a billed model call.
export function processMetrics(r){
  if(!Array.isArray(r?.trace)||!Number.isSafeInteger(r.elapsed_ms)||r.elapsed_ms<0)throw Error('Missing process evidence');
  const stages={proxy:{attempts:0,completed:0},preview:{attempts:0,completed:0},final:{attempts:0,completed:0}};
  let first=null,full=null,proposals=0;
  for(const row of r.trace){
    if(!['ok','error'].includes(row.status))continue;
    if(row.stage==='propose')proposals++;
    if(!Object.hasOwn(stages,row.stage))continue;
    if(![row.start_ms,row.elapsed_ms].every(t=>Number.isSafeInteger(t)&&t>=0))throw Error('Missing render timing');
    const s=stages[row.stage];s.attempts++;if(row.status!=='ok')continue;s.completed++;
    const at=row.start_ms+row.elapsed_ms;
    if(row.stage!=='final')first=first===null?at:Math.min(first,at);
    if(row.stage==='preview')full=full===null?at:Math.min(full,at);
  }
  return {scope:'repair-controller wall clock, excluding initial authoring',time_to_first_preview_ms:first,
    time_to_first_full_preview_ms:full,stages,render_job_attempts:Object.values(stages).reduce((s,v)=>s+v.attempts,0),
    editor_proposals_attempted:proposals,repair_wall_ms:r.elapsed_ms};
}
