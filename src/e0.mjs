import {randomBytes} from 'node:crypto';import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,statSync,readdirSync} from 'node:fs';import {join,resolve} from 'node:path';import {fileURLToPath} from 'node:url';
import {digest,readJSON} from './contracts.mjs';import {bankData} from './bank.mjs';import {boundedChild} from './child.mjs';
const worker=fileURLToPath(new URL('../scripts/repair-child.mjs',import.meta.url));
const save=(f,x)=>writeFileSync(f,JSON.stringify(x,null,2)+'\n',{flag:'wx'});
const rubricText=r=>r.type==='visible_interval'?'Object '+r.id+' should appear on absolute frames ['+r.start+', '+r.end+') with tolerance '+r.tolerance+' frames.':
  r.type==='visible_windows'?'Object '+r.id+' should appear in the following frame ranges (end exclusive): '+JSON.stringify(r.intervals)+'.'+(r.tolerance?' Endpoint tolerance: '+r.tolerance+' frames.':''):
  r.type==='event_order'?'The first visible frame of '+r.after+' minus that of '+r.before+' must be in ['+r.min_gap+', '+r.max_gap+'] frames.':
  r.type==='shot_boundary'?'Shot '+r.before+' must precede shot '+r.after+'; next start minus previous exclusive end must equal '+r.gap_frames+' frames (negative means overlap).':
  r.type==='framing_2d'?'During frames ['+r.start+', '+r.end+'), the visible screen-clipped box of '+r.id+' must occupy '+JSON.stringify(r.area)+' of the canvas area.'+(r.headroom?' Its top edge divided by canvas height must be in '+JSON.stringify(r.headroom)+'.':''):
  r.type==='audio_clip'?'Play '+r.source+' at unit speed from source frames ['+r.src_in+', '+r.src_out+') on composition frames ['+r.master_in+', '+r.master_out+').':
  r.type==='safe_area'?'Object '+r.id+' must stay at least '+r.margin+' px inside the canvas whenever visible.':
  r.type==='no_overlap'?'Objects '+r.a+' and '+r.b+' may not overlap more than '+r.max_ratio+' of the smaller box except during explicitly permitted intervals.':null;
export function publicBrief(c){const rules=c.constraints.map((r,i)=>({id:'R'+(i+1),text:rubricText(r)}));if(rules.some(r=>r.text===null))throw Error('Translate all task requirements before exposing a case');
  return {instructions:'Inspect the supplied finished video. For each public requirement return pass, fail or unknown, with an optional frame and reason. A missing observation is not a pass.',
    delivery:{width:c.stage.width,height:c.stage.height,fps:c.master_clock.fps,frames:c.master_clock.frames},
    rules:[{id:'R0',text:'The delivered dimensions, frame rate and number of frames must match the stated delivery specification.'},...rules],allowed_overlaps:c.declared_overlaps??[]};}
const codes={visible_interval:'T03_visible_interval',visible_windows:'T03_visible_windows',safe_area:'S02_safe_area',no_overlap:'S01_overlap',event_order:'T02_event_order',framing_2d:'C02_screen_framing',shot_boundary:'T02_shot_boundary',audio_clip:'T04_audio_clip'};
export function hiddenLabels(c,labels){
  const ids=new Map([['T01_clock_or_stage:composition','R0']]);
  for(const [i,r] of c.constraints.entries()){
    if(!Object.hasOwn(codes,r.type))throw Error('Unmapped rule: '+r.type);
    const key=codes[r.type]+':'+(r.source??r.id??[r.before??r.a,r.after??r.b].join(':'));
    ids.set(key,ids.has(key)?null:'R'+(i+1));ids.set(key+'@#/constraints/'+i,'R'+(i+1));
  }
  return labels.map(l=>{if(!ids.get(l))throw Error('Unmapped or ambiguous label: '+l);return ids.get(l);});
}
export function verifyCaseSources(bank,rows=bankData()){
  function tree(dir){const files=[];for(const f of readdirSync(dir,{withFileTypes:true})){if(f.name.startsWith('._')||f.name==='.DS_Store')continue;
    if(f.isDirectory())files.push(...tree(join(dir,f.name)).map(p=>f.name+'/'+p));else if(f.isFile())files.push(f.name);else throw Error('Unexpected non-file in qualification inputs');}return files.sort();}
  for(const r of rows){const src=join(corpusPath(),r.group),dir=join(bank,r.id),dst=join(dir,'project');
    if(digest(readFileSync(join(dir,'contract.json')))!==r.contract_sha256 || digest(readFileSync(join(dst,'entry.tsx')))!==digest(r.source)||
      JSON.stringify(readJSON(join(dst,'project.json')))!==JSON.stringify(r.descriptor))throw Error('Changed case identity: '+r.id);
    const assets=tree(join(src,'upstream')).map(p=>'upstream/'+p);if(r.group==='rve')assets.push(...tree(join(src,'public')).map(p=>'public/'+p));
    if(JSON.stringify(tree(dst))!==JSON.stringify(['entry.tsx','project.json',...assets].sort()))throw Error('Unexpected case project file set: '+r.id);
    for(const p of assets)if(digest(readFileSync(join(src,p)))!==digest(readFileSync(join(dst,p))))throw Error('Changed case dependency: '+r.id+'/'+p);
  }return rows.length;
}
function corpusPath(){return fileURLToPath(new URL('../corpus/',import.meta.url));}
export async function prepareE0(bank,base){const source=bankData(),cases=readJSON(join(bank,'cases.json')),qual=readJSON(join(bank,'qualification.json'));
  verifyCaseSources(bank,source);
  if(cases.length!==source.length||qual.ok!==true||qual.records.length!==cases.length||new Set(cases.map(r=>r.id)).size!==cases.length)throw Error('Full qualified bank required');
  const truth=new Map(source.map(x=>[x.id,x]));for(const c of cases){const r=truth.get(c.id);if(!r||c.task!==r.task||c.input_sha256!==r.input_sha256||c.task_sha256!==r.task_sha256||JSON.stringify(c.labels)!==JSON.stringify(r.labels)||
      !qual.records.some(q=>q.id===c.id&&q.ok===true&&JSON.stringify(q.actual)===JSON.stringify([...r.labels].sort())))throw Error('Qualified bank drift');}
  mkdirSync(base,{recursive:true});const out=mkdtempSync(join(resolve(base),'e0-')),pub=join(out,'public'),priv=join(out,'private');mkdirSync(pub);mkdirSync(priv,{mode:0o700});
  const order=cases.map(c=>({c,token:randomBytes(12).toString('hex')})).sort((a,b)=>a.token.localeCompare(b.token)),rows=[];console.log('E0:',out);
  for(const {c,token} of order){const r=truth.get(c.id),dir=join(bank,c.id),task=readJSON(join(dir,'task.json')),contract=readJSON(join(dir,'contract.json'));
    if(digest(readFileSync(join(dir,'project/entry.tsx')))!==digest(r.source)||digest(readFileSync(join(dir,'contract.json')))!==r.contract_sha256||
      JSON.stringify(readJSON(join(dir,'project/project.json')))!==JSON.stringify(r.descriptor))throw Error('Scene source or contract drift');
    const dest=join(pub,token);mkdirSync(dest);const evidenceFile=join(priv,token+'.json');const job={kind:'final',project:join(dir,'project/project.json'),out:dest,
      task,contract,checks:[],anchors:[],starts:{}};
    await boundedChild(process.execPath,[worker,evidenceFile],{input:JSON.stringify(job),ms:100000});
    const receipt=readJSON(evidenceFile);if(!['fail','pass'].includes(receipt.media?.verdict)||!statSync(join(dest,'final.mp4')).size)throw Error('No usable evaluation media');
    // A known wrong duration IS a valid negative input, never a failed render.
    if(receipt.media.verdict!==(r.labels.includes('T01_clock_or_stage:composition')?'fail':'pass'))throw Error('Unexpected technical delivery failure for '+c.id);
    const brief=publicBrief(contract);save(join(dest,'brief.json'),brief);
    rows.push({token,id:c.id,task:c.task,labels:hiddenLabels(contract,c.labels),kind:c.kind,rule_ids:brief.rules.map(v=>v.id),input_sha256:c.input_sha256,
      mp4_sha256:receipt.sha256,brief_sha256:digest(readFileSync(join(dest,'brief.json')))});
    console.log('sealed',rows.length+'/'+cases.length);
  }
  // Publish the run list only after every file exists. It contains no task type, variant or verdict.
  save(join(pub,'index.json'),rows.map(({token,mp4_sha256,brief_sha256})=>({token,mp4_sha256,brief_sha256})));
  save(join(priv,'labels.json'),rows);save(join(out,'summary.json'),{tasks:new Set(rows.map(r=>r.task)).size,clips:rows.length,kind:'blind-media-preparation',model_calls:0});return out;}

export function scoreE0(labels,responses){const by=new Map(labels.map(x=>[x.token,x]));if(by.size!==labels.length)throw Error('Duplicate ground truth token');
  const seen=new Set();let measured=0,unknown=0,infra=0,defects=0,clean=0,hits=0,expected=0,fp=0,falsePass=0;
  const pixel={admitted:labels.filter(c=>c.pixel_review).length,measured:0,unknown:0,correct_reject:0,defective:0,false_alarm:0,clean:0};
  for(const r of responses){const c=by.get(r.token);if(!c||seen.has(r.token)||r.mp4_sha256!==c.mp4_sha256||r.brief_sha256!==c.brief_sha256)throw Error('Unknown, duplicate or changed E0 input');seen.add(r.token);
    if(r.status==='infra_error'){infra++;continue;}if(r.status!=='measured'||!Array.isArray(r.rules))throw Error('Invalid response status');
    if(r.rules.length!==c.rule_ids.length||new Set(r.rules.map(x=>x.id)).size!==c.rule_ids.length||r.rules.some(x=>!c.rule_ids.includes(x.id)||!['pass','fail','unknown'].includes(x.verdict)))throw Error('Incomplete or extra rule verdicts');
    if(c.pixel_review){const v=r.rules.find(x=>x.id===c.pixel_review.rule).verdict;if(v==='unknown')pixel.unknown++;else{pixel.measured++;if(c.pixel_review.observed.verdict==='fail'){pixel.defective++;if(v==='fail')pixel.correct_reject++;}else{pixel.clean++;if(v==='fail')pixel.false_alarm++;}}}
    if(r.rules.some(x=>x.verdict==='unknown')){unknown++;continue;}measured++;const fails=new Set(r.rules.filter(x=>x.verdict==='fail').map(x=>x.id));
    if(c.kind==='clean'){clean++;if(fails.size)fp++;}else{defects++;expected+=c.labels.length;hits+=c.labels.filter(x=>fails.has(x)).length;if(!fails.size)falsePass++;}
  }
  return {expected_cases:labels.length,measured,unknown,infra_error:infra,missing:labels.length-seen.size,detected_labels:[hits,expected],false_pass:[falsePass,defects],clean_false_alarm:[fp,clean],
    pixel_calibrated:pixel,scope:'Entire-rule counts are exploratory, not blind-model ability unless independently adjudicated. Pixel-calibrated counts apply only to admitted rules.',complete:measured===labels.length};}
