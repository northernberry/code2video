// The controller schedules observations; only the checker judges the current snapshot.
// IO adapters must enforce the supplied wall-clock cap.
import {digest} from './contracts.mjs';
export function budgetOf(p){
  if(!p||!['totalMs','reserveMs','checkMs','proposeMs','proxyMs','previewMs','maxRounds'].every(k=>Number.isSafeInteger(p[k])&&p[k]>0)||
    p.reserveMs>=p.totalMs||p.maxRounds>5)throw Error('Invalid wall-clock budget or round cap (1..5)');return {...p};
}
const gap=(target,reason)=>({check_id:'U05_stage_evidence',target,reason});
const isGap=d=>d.check_id.startsWith('U');
const verdict=ds=>ds.some(d=>!isGap(d))?'fail':ds.length?'unverified':'pass';
const complete=r=>!r.partial && r.verdict!=='unverified' && !r.diagnostics.some(isGap);
const pending=(version,stage,reason)=>({version,scope:stage,verdict:'unverified',diagnostics:[gap(stage,reason)]});

function checkedReport(version,r){
  if((r?.version!==undefined&&r.version!==version)||!Array.isArray(r?.diagnostics)||r.diagnostics.some(d=>typeof d?.check_id!=='string'||!d.check_id)||
     r.verdict!==verdict(r.diagnostics)||(r.partial&&r.verdict!=='fail'))
    return pending(version,'check','missing or inconsistent checker evidence');
  return {...r,version};
}
// Check the per-task evidence inventory, not just a renderer's aggregate 'pass'.
// null is used only by standalone adapters that don't supply a task manifest.
function readSemantic(semantic,expected,stage){
  const reports=semantic?.observations,ds=[],seen=new Map(),required=expected===null?null:new Set(expected);
  if(Array.isArray(reports))for(const o of reports){
    if(!o||typeof o.id!=='string'||!['pass','fail','unverified'].includes(o.verdict)){
      ds.push(gap(stage,'malformed observation'));continue;
    }
    const key=o.channel?o.channel+':'+o.id:o.id;
    if(required&&!required.has(key)){ds.push(gap(key,'unexpected observation: '+stage));continue;}
    seen.set(key,(seen.get(key)??0)+1);
    if(o.verdict==='unverified')ds.push({...gap(o.id,o.reason??'inconclusive '+stage+' observation'),frame:o.frame});
    if(o.verdict==='fail'){
      if(o.diagnostic&&typeof o.diagnostic.check_id==='string'&&!isGap(o.diagnostic))ds.push(o.diagnostic);
      else if(!o.diagnostic&&(!o.channel||o.channel==='screen')&&typeof o.actual==='string'&&typeof o.expected==='string')ds.push({check_id:'V01_screen_text',target:o.id,frame:o.frame,expected:o.expected,actual:o.actual,confidence:o.confidence});
      else ds.push(gap(o.id,'failure without diagnostic evidence'));
    }
  }
  else if(required?.size||reports!==undefined)ds.push(gap(stage,'missing or invalid observation list'));
  for(const id of required??[])if(!seen.has(id))ds.push(gap(id,'missing required observation: '+stage));
  for(const [id,n] of seen)if(n>1)ds.push(gap(id,'duplicate observation: '+stage));
  const measured=verdict(ds);
  if(semantic?.verdict!==undefined&&semantic.verdict!==measured)ds.push(gap(stage,'semantic summary disagrees with observations'));
  return {verdict:verdict(ds),diagnostics:ds,observations:Array.isArray(reports)?reports:[]};
}

export async function driveRepair({policy,initial,check,propose,apply,render,expectedObservations=null,probeUnknown=Boolean(expectedObservations?.length),now=()=>performance.now()}){
  const p=budgetOf(policy),begin=now(),end=begin+p.totalMs,cut=end-p.reserveMs;
  let current=initial, report=pending(initial,'check','not measured'), lastMeasured=null;
  let rounds=0,stop,delivery=null;
  const trace=[],tried=[];
  async function stage(name,ms,limit,fn,version=current){
    const start=now(),cap=Math.floor(Math.min(ms,limit-start));if(cap<1)throw Error('BUDGET:'+name);
    const row={stage:name,version,round:rounds,start_ms:Math.round(start-begin),cap_ms:cap};trace.push(row);
    try{const result=await fn(cap);if(now()>limit||now()-start>cap)throw Error('BUDGET:'+name);row.status='ok';return result;}
    catch(e){row.status='error';row.message=String(e.message).slice(0,600);throw e;}finally{row.elapsed_ms=Math.round(now()-start);}
  }

  // Proxy is a cheap preview. A confirmed white-box failure needs no proxy. When the task
  // has pixel/word/text checks, also collect their diagnostics on this version when affordable.
  async function measure(){
    report=pending(current,'check','check did not finish');
    const white=checkedReport(current,await stage(rounds?'candidate_check':'initial_check',p.checkMs,cut,ms=>check(current,ms)));
    report=white;
    if(white.partial||(!probeUnknown&&white.verdict!=='pass'))return;
    const stages=white.verdict==='pass'?[['proxy',p.proxyMs],['preview',p.previewMs]]:[['preview',p.previewMs]];
    for(const [name,cap] of stages){
      const missing=reason=>{const ds=[...white.diagnostics,gap(name,reason)];return {...white,verdict:verdict(ds),diagnostics:ds};};
      if(now()+cap>cut){trace.push({stage:name,version:current,status:'skipped_for_final_reserve'});
        if(name==='proxy')continue;
        report=missing('not measured before final reserve');return 'final_reserve';}
      report=missing('stage did not finish'); // a thrown timeout/error cannot leave a stale pass
      const out=await stage(name,cap,cut,ms=>render(current,name,ms));
      const measured=readSemantic(out?.semantic,name==='proxy'?[]:expectedObservations,name);
      const ds=[...white.diagnostics,...measured.diagnostics];
      if(measured.verdict!==out?.verdict)ds.push(gap(name,'stage verdict disagrees with observations'));
      report={...white,verdict:verdict(ds),diagnostics:ds,probe_observations:measured.observations};
      if(measured.diagnostics.some(d=>!isGap(d)))trace.push({stage:'semantic_feedback',version:current,diagnostics:ds});
      if(report.verdict==='unverified'&&(measured.verdict!=='pass'||out?.verdict!=='pass'))return 'preview_unverified';
      if(name==='proxy'&&report.verdict!=='pass')return;
    }
  }

  try{
    let needsCheck=true;
    while(true){
      if(needsCheck){
        stop=await measure();
        // A delivery checkpoint, NOT a base for subsequent edits. Order is chronological.
        if(complete(report))lastMeasured=report;
        trace.push({stage:'snapshot',version:current,round:rounds,verdict:report.verdict,complete:complete(report),diagnostics:report.diagnostics});
        if(stop)break;
        if(report.verdict==='pass'){stop='requirements_pass';break;}
        if(report.verdict==='unverified'){stop='insufficient_evidence';break;}
        needsCheck=false;
      }
      if(rounds>=p.maxRounds){stop='round_limit';break;}
      if(now()+p.proposeMs+p.checkMs>cut){stop='final_reserve';break;}
      rounds++;
      const proposal=await stage('propose',p.proposeMs,cut,ms=>propose(current,report,[...tried],ms));
      if(!proposal){stop='no_candidate';break;}
      const id=digest(JSON.stringify(proposal.edits??null));
      if(tried.includes(id)){stop='repeated_candidate';break;}tried.push(id);
      let next;try{next=await apply(current,proposal,rounds);}catch(e){trace.push({stage:'candidate',round:rounds,version:current,decision:'invalid_edit',message:e.message});continue;}
      if(next===current){trace.push({stage:'candidate',round:rounds,version:current,decision:'no_source_change'});continue;}
      trace.push({stage:'candidate',round:rounds,from:current,to:next,decision:'applied'});
      current=next;needsCheck=true;
    }
  }catch(e){stop=String(e.message).startsWith('BUDGET:')?'stage_timeout':'workflow_error';}

  if(lastMeasured){
    const version=lastMeasured.version;
    try{
      const out=await stage('final',end-now(),end,ms=>render(version,'final',ms),version);
      const playable=typeof out?.file==='string'&&Boolean(out.file)&&out.media?.verdict==='pass'&&typeof out.sha256==='string'&&/^[a-f0-9]{64}$/.test(out.sha256);
      const measured=readSemantic(out?.semantic,expectedObservations,'final');
      const verified=playable&&version===current&&lastMeasured.verdict==='pass'&&stop==='requirements_pass'&&out.verdict==='pass'&&out.semantic?.verdict==='pass'&&measured.verdict==='pass';
      delivery={...out,version,report:lastMeasured,final_evidence:measured,status:verified?'verified':playable?'best_effort':'failed'};
    }catch(e){delivery={version,report:lastMeasured,status:'failed',message:e.message};}
  }
  return {policy:p,rounds,stop,current,report,delivery,elapsed_ms:Math.round(now()-begin),trace};
}

// CLI verdict for the attempted delivery. Only a measured violation is a fail;
// a playable best effort, a missing artifact or unknown evidence is not itself a violation.
export function repairVerdict(flow){
  const d=flow.delivery;
  if(d?.status==='verified')return 'pass';
  return [d?.report??flow.report,d,d?.media,d?.semantic,d?.final_evidence].some(r=>r?.verdict==='fail')?'fail':'unverified';
}
