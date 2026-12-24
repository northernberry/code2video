#!/usr/bin/env node
import {readFileSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {assertContract,digest,readJSON} from '../src/contracts.mjs';
import {checkScene} from '../src/check.mjs';
import {checkMedia,probeMedia} from '../src/media.mjs';
const [op,...args]=process.argv.slice(2);
try {
  let result;
  if (op==='validate'&&args.length===1) {assertContract(readJSON(args[0]));result={verdict:'pass',scope:'contract-shape-and-references'};}
  else if(op==='media'&&args.length===2) result=checkMedia(readJSON(args[0]),probeMedia(args[1]));
  else if(op==='check'&&args.length===2) result=checkScene(readJSON(args[0]),readJSON(args[1]));
  else if(op==='intro' && args.length===2) {
    const {openProbe}=await import('../src/remotion.mjs'), probe=await openProbe();
    try {result=checkScene(readJSON(args[0]),await probe.capture(args[1]));} finally {await probe.close();}
  } else if(op==='project' && [2,3].includes(args.length)) {
    const c=assertContract(readJSON(args[0]));const {openProject}=await import('../src/project.mjs');const probe=await openProject(args[1]);
    try{result=checkScene(c,await probe.capture(args[2]?readJSON(args[2]):{},null,c.constraints.filter(r=>r.type==='audio_clip').map(r=>r.source)));}finally{await probe.close();}
  } else if(op==='author' && args.length>=3){
    const {admitAuthor,publicAuthorBrief}=await import('../src/author.mjs');const {externalProvider}=await import('../src/campaign.mjs');const brief=readJSON(args[0]);
    const started=performance.now(),editor=externalProvider(args[2],args.slice(3)),response=await editor.propose(publicAuthorBrief(brief),30000),author_ms=Math.round(performance.now()-started);
    const out=admitAuthor(brief,response,args[1],dirname(resolve(args[0])));
    writeFileSync(resolve(out,'author-run.json'),JSON.stringify({provider:editor.name,author_ms,scope:'one external author process; no inference receipt supplied',tokens:null,cost_cny:null},null,2),{flag:'wx'});
    result={verdict:'pass',scope:'structured-brief-to-project-admission-only',out};
  } else if(op==='process' && args.length===1){
    const {processMetrics}=await import('../src/process-metrics.mjs');result={verdict:'pass',...processMetrics(readJSON(args[0]))};
  } else if(op==='matrix' && args.length===2){
    const {aggregateMatrix}=await import('../src/matrix.mjs');const report=aggregateMatrix(readJSON(args[0]),readJSON(args[1]));
    result={...report,verdict:report.acceptance==='ready_for_effect_review'?'pass':'unverified'};
  } else if(op==='repair' && args.length>=2){
    const {campaign,externalProvider}=await import('../src/campaign.mjs');const {repairVerdict}=await import('../src/repair-policy.mjs');
    const {out,result:r}=await campaign(args[0],args[1],args[2]?externalProvider(args[2],args.slice(3)):undefined);
    result={verdict:repairVerdict(r),out,stop:r.stop,rounds:r.rounds,current:r.current,delivered_version:r.delivery?.version??null,delivery:r.delivery?.status??'not_delivered'};
  } else throw Error('Usage: c2v author BRIEF OUTPUT ABSOLUTE_AUTHOR ...ARGS | validate CONTRACT | check CONTRACT STATE | project CONTRACT PROJECT [PROPS] | repair TASK OUTPUT [ABSOLUTE_EDITOR ...ARGS] | process REPORT | matrix PLAN ROWS | intro CONTRACT VARIANT | media TASK MP4');
  result.input_sha256=digest(readFileSync(args[0]));console.log(JSON.stringify(result,null,2));
  process.exitCode={pass:0,fail:1,unverified:2}[result.verdict];
} catch(e) {console.error(JSON.stringify({verdict:'error',message:e.message}));process.exitCode=3;}
