import Ajv from 'ajv';
import {digest} from '../src/contracts.mjs';
import {publicAuthorBrief, checkAuthorResponse} from '../src/author.mjs';
import {readFileSync} from 'node:fs';
import {compileMotion} from './motion.mjs';
import {deliveryContract} from '../src/media.mjs';

// Use the same schema for the director's writing form and local validation.
const text = {type:'string', pattern:'\\S'};
const id = {type:'string',pattern:'^[A-Za-z][A-Za-z0-9_-]{0,63}$'};
const frame = {type:'integer',minimum:0};
const number = {type:'number'};
const object = properties => ({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const list = (items,minItems=0) => ({type:'array',items,minItems});
const references = (description,min=0) => ({...list({type:'string',minLength:1},min),uniqueItems:true,description});
export function isReferenceId(value){return typeof value==='string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value);}
const source = object({id, quote:text});
const asset = object({path:text, use:text});
export const form = object({
  briefHash:text,
  analysis:object({known:list(source,1), assets:list(asset), missing:list(text),
    choices:list(object({id,question:text,decision:text,why:text}))}),
  viewer:object({audience:text,assumption:text,intent:text}),
  style:object({principle:text,avoid:text,accent:{type:'string',pattern:'^#[0-9a-fA-F]{6}$'},
    techniques:list(object({id,method:text,effect:text}),1)}),
  concept:text,
  beats:list(object({id,start:frame,end:frame,before:text,focus:text,cue:text,after:text,
    action:text,copy:{type:'string'},
    known:references('本段所依据的 analysis.known 原句 ID；每条原句至少被一段引用。'),
    rules:references('只引用任务方 requirements 的 ID；每条规则至少被一段引用。无对应 ID 的创作承诺写在 action、choices 和 motion，不在这里新增规则。'),
    choices:references('本段采用的 analysis.choices ID；每条创作选择至少被一段引用。'),
    techniques:references('本段采用的 style.techniques ID；每段至少引用一项，每项手法至少被一段引用。',1),
    channels:references('本段读取的 motion.tracks 或 motion.links 的数值通道 ID，不是人物、文字、声音或动作的普通名字；可空。画面动作仍写在 action。')}),1),
  motion:object({tracks:list(object({id,keys:list({type:'array',items:number,minItems:2,maxItems:2},1)})),
    links:list(object({id,source:id,gain:number,at:frame,value:number}))})
});
const validate = new Ajv({allErrors:false}).compile(form);

export function directorRequest(brief) {
  const input = publicAuthorBrief(brief);
  const d=deliveryContract(input);
  if (typeof input.brief !== 'string' || !input.brief.trim() || !d.frame_count || !Number.isInteger(d.fps) ||
      d.frame_count/d.fps<d.duration_s[0] || d.frame_count/d.fps>d.duration_s[1]) throw Error('Need original brief and consistent fixed frames');
  if (input.requirements!==undefined && !Array.isArray(input.requirements)) throw Error('Invalid requirements');
  const fieldGuide={
    known:'analysis.known 的原文条目 ID，代表题面事实；每条原句至少被一段引用。',
    rules:'只引用任务方 requirements 的 ID，不能新增；每条规则至少被一段引用。本次任务方规则 ID：'+JSON.stringify((input.requirements??[]).map(r=>r.id))+'。没有工程硬规则时 rules 留空；可验证的创作承诺写进 action、choices 和 motion。',
    choices:'本段采用的 analysis.choices ID，每条至少有一处。',
    techniques:'本段采用的 style.techniques ID，每项至少有一处。',
    channels:'本段使用 motion.tracks/links 的数值通道 ID，不是动作、道具或声音名称；只引用已声明 ID，每条也至少被一段用到。'
  };
  return {input, briefHash:digest(JSON.stringify(input)), form, fieldGuide,
    instructions:readFileSync(new URL('./director.md',import.meta.url),'utf8')+
      '\n\n引用字典（只填所列字段对应的实际 ID）：\n'+JSON.stringify(fieldGuide,null,2)};
}

export function checkPlan(brief, plan) {
  const req = directorRequest(brief);
  if (Array.isArray(plan?.missing) && plan.missing.length && plan.missing.every(s=>typeof s==='string' && s.trim())) {
    throw Error('Unresolved input: '+plan.missing.join('; '));
  }
  if (!validate(plan)) throw Error('Invalid plan at '+validate.errors[0].instancePath+': '+validate.errors[0].message);
  if (req.briefHash !== plan.briefHash) throw Error('Brief changed; replan');
  const {analysis,beats,style,motion} = plan;
  if (analysis.missing.length) throw Error('Unresolved input: '+analysis.missing.join('; '));
  for (const item of analysis.known) {
    if (!brief.brief.includes(item.quote)) throw Error('Unquoted requirement: '+item.id);
  }
  const assets = (brief.assets??[]).map(a=>a.path);
  const used = new Set(analysis.assets.map(a=>a.path));
  if (used.size!==analysis.assets.length || assets.length!==used.size || assets.some(a=>!used.has(a))) throw Error('Asset inventory mismatch');
  const frames = brief.delivery.frame_count;
  if (beats.at(-1).end !== frames || new Set(beats.map(b=>b.id)).size !== beats.length ||
    beats.some((b,i)=>b.start!== (i?beats[i-1].end:0) || b.start>=b.end)) throw Error('Invalid beat timeline');
  const state = compileMotion(motion,frames);
  const tables = {known:analysis.known, choices:analysis.choices, rules:brief.requirements??[],
    techniques:style.techniques, channels:[...motion.tracks,...motion.links]};
  const problems=[];
  for (const [key,items] of Object.entries(tables)) {
    const declared=items.map(v=>v.id);
    const ids=new Set(declared), found=new Set(beats.flatMap(b=>b[key]));
    for (const id of [...found].sort()) if (!ids.has(id)) problems.push({field:key,kind:isReferenceId(id)?'undeclared':'invalid',id});
    for (const id of [...ids].sort()) if (!found.has(id)) problems.push({field:key,kind:'unused',id});
    if (ids.size!==declared.length) {
      const dup=declared.filter((v,i)=>declared.indexOf(v)!==i);
      throw Error('Duplicate declaration ID in '+key+': '+JSON.stringify(dup));
    }
  }
  if (problems.length) {
    const counts={};
    for (const p of problems) { const k=p.field+'.'+p.kind; counts[k]=(counts[k]??0)+1; }
    const examples=problems.slice(0,4).map(p=>p.field+'.'+p.kind+' '+JSON.stringify(p.id.length>72?p.id.slice(0,69)+'...':p.id));
    const error=new Error('C2V_REFERENCE: '+problems.length+' issue(s) '+JSON.stringify(counts)+'; '+examples.join('; ')+(problems.length>4?'; ...':''));
    error.code='C2V_REFERENCE'; error.problems=problems; throw error;
  }
  return state;
}

export function writerRequest(brief,plan) {
  checkPlan(brief,plan);
  return {input: publicAuthorBrief(brief), plan,
    instructions:readFileSync(new URL('./writer.md',import.meta.url),'utf8')};
}

export function sceneFiles(brief,plan,scene) {
  checkPlan(brief,plan);
  if (typeof scene !== 'string' || !scene.trim()) throw Error('Missing trusted scene');
  const {width,height,fps,frame_count:frames}=brief.delivery;
  const entry = "import React from 'react'; import {registerRoot,Composition,useCurrentFrame} from 'remotion';\n"+
    "import {compileMotion} from './motion.js'; import Scene from './Scene.jsx'; import plan from './plan.json';\n"+
    'const spec='+JSON.stringify({id:'FirstDraft',width,height,fps,durationInFrames:frames})+';\n'+
    'const sample=compileMotion(plan.motion,spec.durationInFrames);\n'+
    'function Draft(){const frame=useCurrentFrame();const beat=plan.beats.find(b=>frame>=b.start && frame<b.end);\n'+
    'return <Scene frame={frame} beat={beat} style={plan.style} state={sample(frame)}/>;}\n'+
    'registerRoot(()=> <Composition {...spec} component={Draft}/>);\n';
  return {
    project:{version:1,entry:'entry.jsx',composition:'FirstDraft',...(brief.assets?.length?{publicDir:'public'}:{})},
    files:{'entry.jsx':entry,'Scene.jsx':scene,'plan.json':JSON.stringify({style:plan.style,beats:plan.beats,motion:plan.motion}),
      'motion.js':readFileSync(new URL('./motion.mjs',import.meta.url),'utf8')},editable:['Scene.jsx']};
}

// Only the owner supplies executable task requirements. Free creative work
// can be rendered without constructing a task or receiving a verdict.
export function packageScene(brief,plan,scene) {
  const {width,height,fps,frame_count:frames}=brief.delivery;
  const rules=brief.requirements??[];
  if (!rules.length) throw Error('No approved rules: cannot issue a contract');
  const objects=rules.filter(r=>['visible_interval','visible_windows'].includes(r.rule.type)).map(r=>r.rule.id);
  const response={...sceneFiles(brief,plan,scene),coverage:Object.fromEntries(rules.map((r,i)=>[r.id,i])),
    contract:{version:'0.1-frame', master_clock:{fps,frames},stage:{width,height},objects,
      constraints:rules.map(r=>r.rule),declared_overlaps:brief.declared_overlaps??[]}};
  checkAuthorResponse(brief,response);
  return response;
}
