// Playwright frame reader. Only attributes on real instances; never infer 'is a body'.
export function scanBindings(keys){
  const stage=document.getElementById('remotion-canvas');
  const nodes=[...stage.querySelectorAll('[data-c2v-id],[data-c2v-part]')].filter(n=>
    !n.closest('defs,clipPath,mask,symbol,pattern,marker'));
  const out=[];
  for(const key of keys){
    const [entity,part]=key.split('.');
    const owners=nodes.filter(n=>n.dataset.c2vId===entity);
    const gap=status=>out.push({key,status,box:null});
    if(owners.length!==1){gap(owners.length?'entity_multiple':'entity_missing');continue;}
    const hits=!part?owners:nodes.filter(n=>n.dataset.c2vPart===part && n.closest('[data-c2v-id]')===owners[0]);
    if(owners[0].localName==='use'){gap('unsupported_instance');continue;}
    if(hits.length!==1){gap(hits.length?'part_multiple':'part_missing');continue;}
    const n=hits[0], tag=n.localName;
    if(tag==='use'){gap('unsupported_instance');continue;}
    const {x,y,width,height}=n.getBoundingClientRect();
    const box=[x,y,width,height];
    const measurable=box.every(Number.isFinite)&&width>0&&height>0;
    out.push({key,status:measurable?'located':'no_box',tag,box:measurable?box:null});
  }
  return out;
}

// Count per-frame hits only within the cited beat. A missing frame may be deliberate.
// This is a locator inventory, not proof of continuity, visibility or identity.
export function byBeat(mentions,samples){
  return mentions.map(({beat,start,end,key})=>{
    const frames=samples.filter(s=>s.frame>=start&&s.frame<end);
    if(frames.length!==end-start||frames.some((s,i)=>s.frame!==start+i))throw Error('Incomplete capture');
    const counts={},located=[];
    for(const {frame,observation} of frames){
      const readings=observation.filter(r=>r.key===key);
      if(readings.length!==1)throw Error('Incomplete reading');
      const {status}=readings[0];
      counts[status]=(counts[status]??0)+1;
      if(status==='located')located.push(frame);
    }
    return {beat,key,counts,reviewFrames:located.length?[...new Set([located[0],located.at(-1)])]:[],
      identity:located.length?'semantic_review':'unverified'};
  });
}
