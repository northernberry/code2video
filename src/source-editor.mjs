import {parse} from '@babel/parser';
import {digest} from './contracts.mjs';

// Trusted author projects. A provider returns TEXT edits, not commands or filesystem access.
export function applyProposal(sources,proposal){
  const edits=proposal?.edits;
  if(!Array.isArray(edits)||!edits.length||edits.length>16)throw Error('invalid edit count');
  const grouped=new Map();
  for(const e of edits){
    if(!Object.hasOwn(sources,e?.file)||!Number.isSafeInteger(e.start)||!Number.isSafeInteger(e.end)||
       e.start<0||e.end<=e.start||e.end>sources[e.file].length||typeof e.text!=='string'||e.text.length>32768||
       e.baseSha256!==digest(sources[e.file]))throw Error('invalid, stale or out-of-scope author edit');
    if(!grouped.has(e.file))grouped.set(e.file,[]);grouped.get(e.file).push(e);
  }
  const result={...sources};
  for(const [file,group] of grouped){let right=Infinity;
    for(const e of group.sort((a,b)=>b.start-a.start)){
      if(e.end>right)throw Error('overlapping edits');right=e.start;
      result[file]=result[file].slice(0,e.start)+e.text+result[file].slice(e.end);
    }
  }
  return result;
}
function walk(n,fn,depth=0){
  if(!n?.type)return;fn(n,depth);
  const inside=depth+Number(n.type==='JSXElement'&&n.openingElement.name?.name==='Sequence');
  for(const value of Object.values(n)){
    if(Array.isArray(value))for(const x of value)walk(x,fn,inside);
    else if(value?.type)walk(value,fn,inside);
  }
}
function component(tree,id){
  let found;
  walk(tree,n=>{if(n.type!=='JSXOpeningElement'||n.name?.name!=='Composition')return;
    const a=name=>n.attributes.find(x=>x.name?.name===name)?.value;
    if(a('id')?.value===id)found=a('component')?.expression?.name;
  });return found;
}
// Offline reference editor: scope is JSX Sequence integer offsets inside the registered
// component, not arbitrary JavaScript. No clean source, case table or expected literal.
export function sequenceProposer({sources,composition,report,tried,captionOnly=false}){
  const ds=report.diagnostics;
  if(!ds.length||ds.some(d=>d.check_id!=='T03_visible_interval'||!d.delta_frames?.[0]||
      ![0,d.delta_frames[0]].includes(d.delta_frames[1])))return null;
  const delta=ds[0].delta_frames[0];if(!ds.every(d=>d.delta_frames[0]===delta))return null;
  const options=[];
  for(const [file,text] of Object.entries(sources)){
    let tree;try{tree=parse(text,{sourceType:'module',plugins:['jsx','typescript']});}catch{continue;}
    const name=component(tree,composition)??Object.values(sources).map(s=>{try{return component(parse(s,{sourceType:'module',plugins:['jsx','typescript']}),composition);}catch{return null;}}).find(Boolean);if(!name)continue;
    let body;walk(tree,n=>{if(n.type==='FunctionDeclaration'&&n.id?.name===name)body=n.body;
      if(n.type==='VariableDeclarator'&&n.id?.name===name&&['ArrowFunctionExpression','FunctionExpression'].includes(n.init?.type))body=n.init.body;});
    walk(body,(n,depth)=>{if(n.type!=='JSXElement'||n.openingElement.name?.name!=='Sequence')return;
      let hasTarget=false,media=false,visual=false;
      walk(n,child=>{if(child.type==='JSXOpeningElement'){
        const tag=child.name?.name;if(['Audio','Html5Audio','OffthreadVideo','Video','Html5Video'].includes(tag))media=true;
        else if(tag && !['Sequence','Series'].includes(tag))visual=true;
        if(child.attributes.some(a=>a.name?.name==='data-c2v-id'&&ds.some(d=>d.target===a.value?.value)))hasTarget=true;
      }});
      if(captionOnly&&media&&!visual)return;
      const v=n.openingElement.attributes.find(a=>a.name?.name==='from')?.value?.expression;
      const lit=v?.type==='NumericLiteral'?v:v?.type==='BinaryExpression'&&v.operator==='+'&&v.left.type==='NumericLiteral'?v.left:null;
      if(!lit||!Number.isSafeInteger(lit.value)||!Number.isSafeInteger(lit.value-delta)||lit.value-delta<0)return;
      options.push({depth,hasTarget,edit:{file,baseSha256:digest(text),start:lit.start,end:lit.end,text:String(lit.value-delta)}});
    });
  }
  for(const {edit} of options.sort((a,b)=>Number(b.hasTarget)-Number(a.hasTarget)||b.depth-a.depth||a.edit.start-b.edit.start)){
    const p={edits:[edit],reason:'Correct the measured signed onset error in a nested Sequence.'};
    if(!tried.includes(digest(JSON.stringify(p.edits))))return p;
  }return null;
}

// Read the OBSERVED text from OCR, not from the DOM binding. Operate on a unique
// static JSX text node only; ambiguity, computed expressions and weak evidence defer.
export function offlineProposer(packet){
  const ds=packet.report.diagnostics;
  if(ds.length===1&&ds[0].check_id==='T03_word_sync'){
    const shift=ds[0].delta_frames;if(!Number.isSafeInteger(shift)||shift===0)return null;
    return sequenceProposer({...packet,captionOnly:true,report:{diagnostics:[{check_id:'T03_visible_interval',target:ds[0].target,delta_frames:[shift,shift]}]}});
  }
  if(ds.length!==1||ds[0].check_id!=='V01_screen_text')return sequenceProposer(packet);
  const {actual,expected}=ds[0];if(typeof actual!=='string'||typeof expected!=='string'||!actual.trim()||!expected.trim()||/[<>{}&]/.test(expected))return null;
  const norm=s=>s.trim().replace(/\s+/g,' ').toLowerCase();const options=[];
  for(const [file,source] of Object.entries(packet.sources)){
    let tree;try{tree=parse(source,{sourceType:'module',plugins:['jsx','typescript']});}catch{continue;}
    walk(tree,n=>{if(n.type!=='JSXText')return;const raw=source.slice(n.start,n.end);if(norm(raw)!==norm(actual))return;
      options.push({file,baseSha256:digest(source),start:n.start+raw.length-raw.trimStart().length,end:n.end-raw.length+raw.trimEnd().length,text:expected});});
  }
  if(options.length!==1||packet.tried.includes(digest(JSON.stringify(options))))return null;
  return {edits:options,reason:'Correct the one static JSX text node matching the observed screen text.'};
}
