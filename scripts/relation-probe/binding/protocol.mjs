// Optional developer trial. Keep the frozen generator interface and the other writer arms untouched.
import {directorRequest,writerRequest,isReferenceId} from '../../../generation/plan.mjs';

export const model='deepseek-v4.1-flash-1017';
export const guidance={
  director:'只在 beats[].action 原有动作文字中就地给关键参与者起名：在称谓后用 @id，需要单独指认的部位用 @id.part。标记两侧留空格；每个名字以英文字母起头，只含英文字母、数字、下划线、连字符，最多 64 字符。同一对象跨镜头沿用同一个名字，同时需要区分的对象分别命名。只标动作、连续性或验收需要的对象，别列装饰清单。不要另加字段，不把名字填进 channels，不预定具体绘制节点。',
  writer:'读取各段 action 的 @id 和 @id.part。实体用 data-c2v-id="id" 标在实际绘制它的节点，必要部位在最近所属实体内用 data-c2v-part="part" 标在实际描绘该部位的图形或组上。引号内换成分镜里的原名，不含 @ 或点号。一个节点可以兼任实体和部位。每帧同一身份只标一处，跨段沿用。不要新增不可见代理、辅助读数图或自报轨迹，不把标记画成文字。'
};

export function packet(brief,plan) {
  const directing=plan===undefined;
  const {instructions,...data}=directing?directorRequest(brief):writerRequest(brief,plan);
  const base=directing ? instructions+'\nknown.quote 逐字引自 input.brief。按 form 所给 JSON Schema 只交付计划实例；如果确实缺不可代填的信息，按上文的 missing 协议暂停。' : instructions;
  if(directing && brief.assets?.length)throw Error('This pilot has no attachments');
  const extra=directing?guidance.director:guidance.writer;
  return {model,messages:[{role:'system',content:base+'\n\n'+extra},
    {role:'user',content:JSON.stringify(directing?{...data,attachments:{}}:data)}],
    stream:false,enable_thinking:false,...(directing?{response_format:{type:'json_object'}}:{}),max_tokens:32768};
}

// Record malformed mentions, never silently turn @a.b.c into @a or fabricate a link.
export function mentions(beats){
  const result=[],unparsed=[];
  for(const {id,action,start,end} of beats){
    const seen=new Set();
    for(const m of action.matchAll(/@[^\s，。；：、！？,;:!?（）()【】“”]*/gu)){
      const name=m[0].slice(1), pieces=name.split('.');
      if(pieces.length>2||!pieces.every(isReferenceId)||m.index>0&&/[A-Za-z0-9_]/.test(action[m.index-1])){
        unparsed.push({beat:id,offset:m.index,token:m[0]});continue;
      }
      // Referencing a part also identifies its parent, but not vice versa.
      for(const key of new Set([pieces[0],name])){
        if(seen.has(key))continue;
        seen.add(key);
        result.push({beat:id,start,end,key});
      }
    }
  }
  return {result,unparsed};
}
