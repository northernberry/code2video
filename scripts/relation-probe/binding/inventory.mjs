// Local analyst inventory: NOT sent to the generator and NOT new hard requirements.
// Roles are selected from the public prompt. A whole node can implement a part.
export const inventory=[
  ['E1','栗色水豚','chestnut brown'],['E2','奶油色水豚','cream'],
  ['E3','灰褐色水豚','gray-brown'],['E4','浅橙色水豚','light orange'],
  ['E5','软夹','soft clamp'],['E6','压盘','a disk'],['E7','短斜台','short inclined platform'],
  ['P1','栗色受拉的前爪','one forepaw','E1'],['P2','栗色受拉的躯干','stretching its body','E1'],
  ['P3','奶油色受压的躯干','pressed into a flat cake','E2']
].map(([id,role,anchor,parent])=>({id,role,anchor,parent:parent??null}));

// Semantic mapping is made on the untouched plan before looking at its implementation.
// Missing and uncertain are explicit; never require the director to use our role names.
export function linkRoles(mentions,mapping){
  const rows=inventory.map(({id,role,parent})=>{
    const item=mapping[id];
    if(!item)return {id,role,state:'pending'};
    if(!item.note?.trim())throw Error('No mapping evidence for '+id);
    if(['omitted','unnamed','unclear'].includes(item.state))return {id,role,state:item.state};
    const {key,beat}=item;
    const cited=mentions.find(m=>m.key===key&&m.beat===beat);
    if(!cited)throw Error('Not a declared reference: '+id);
    if(!parent&&key.includes('.'))throw Error('Entity needs a top-level name');
    return {id,role,state:'declared',key,beat};
  });
  for(const r of rows){
    if(r.state!=='declared')continue;
    const parent=inventory.find(x=>x.id===r.id).parent;
    if(parent){
      const p=rows.find(x=>x.id===parent);
      if(p.key!==r.key.split('.')[0])r.state='parent_unresolved';
      else if(r.key===p.key)r.state='whole_only';
    }
  }
  const names=rows.filter(r=>r.state==='declared').map(r=>r.key);
  for(const r of rows)if(r.state==='declared'&&names.filter(n=>n===r.key).length>1)r.state='name_collision';
  return rows;
}
