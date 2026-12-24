import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import Ajv from 'ajv';

export const readJSON = path => JSON.parse(readFileSync(path, 'utf8'));
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
// Policy belongs to the test owner, outside the writable scene/repair inputs.
export function lockedContract(bytes,task) {
  if(digest(bytes)!==task.contract_sha256) throw Error('K01: frozen task contract was replaced');
  return assertContract(JSON.parse(bytes));
}
const validate = new Ajv({allErrors: true}).compile(readJSON(new URL('../contracts/schema.json', import.meta.url)));
export const pair = (a,b) => [a,b].sort().join(':');
export const safeAssetPath = p => typeof p==='string' && p.length<=512 && !/[\\:?#%\x00-\x1f\x7f]/.test(p) && p.split('/').every(s=>s && !s.startsWith('.') && s!=='node_modules');
export const ruleObjects = r => r.type==='audio_clip'?[]:r.id?[r.id]:r.before?[r.before,r.after]:[r.a,r.b];
const begin=(v)=>v.intervals?.[0][0]??v.start;
const end=(v)=>v.intervals?.[0][1]??v.end;
// Integer difference constraints over actual shot starts/ends. Reject infeasible chains,
// including a multi-shot cycle, not just individually plausible pairwise requests.
function checkTimelineFeasibility(c){
  const relations=c.constraints.filter(r=>r.type==='event_order'||r.type==='shot_boundary');if(!relations.length)return;
  const nodes=new Map(),edges=[];let size=1;
  const node=(id,edge)=>{const k=id+':'+edge;if(!nodes.has(k))nodes.set(k,size++);return nodes.get(k);};
  const within=(a,b,lo,hi)=>{edges.push([a,b,hi],[b,a,-lo]);};  // lo <= b-a <= hi
  const n=c.master_clock.frames,windows=new Map();
  for(const r of c.constraints.filter(r=>r.type==='visible_interval'||r.type==='visible_windows')){
    windows.set(r.id,r);const a=node(r.id,'start'),b=node(r.id,'end'),t=r.tolerance;
    within(0,a,Math.max(0,begin(r)-t),Math.min(n-1,begin(r)+t));within(0,b,Math.max(1,end(r)-t),Math.min(n,end(r)+t));within(a,b,1,n);
  }
  for(const r of relations){const a=node(r.before,'start'),b=node(r.after,'start');
    if(r.type==='event_order'){within(a,b,r.min_gap,r.max_gap);continue;}
    if([r.before,r.after].some(id=>windows.get(id).intervals?.length>1))throw Error('Adjacent shots require single-window bindings');
    const x=node(r.before,'end'),y=node(r.after,'end');within(a,b,1,n);within(x,y,1,n);within(x,b,r.gap_frames,r.gap_frames);
  }
  const d=Array(size).fill(0);for(let i=0;i<size;i++){let changed=false;for(const [a,b,w] of edges){if(d[b]>d[a]+w){d[b]=d[a]+w;changed=true;}}
    if(!changed)return;}
  throw Error('Temporal relations contradict visibility windows or one another');
}
export function assertContract(c) {
  if (!validate(c)) throw Error('Invalid contract: '+JSON.stringify(validate.errors));
  const ids = new Set(c.objects), covered = new Set(), rules = new Set();
  for (const r of [...c.constraints, ...(c.declared_overlaps ?? [])]) {
    for (const id of ruleObjects(r)) if (!ids.has(id)) throw Error('Unknown binding: '+id);
    if (r.a && r.a === r.b) throw Error('A pair must have distinct objects');
    if ('start' in r && !(r.start < r.end && r.end <= c.master_clock.frames)) throw Error('Invalid half-open interval');
    if (r.type === 'visible_interval' || r.type === 'visible_windows') {
      if(covered.has(r.id)) throw Error('Conflicting visibility rules');
      const ranges=r.intervals??[[r.start,r.end]];
      let previous=-1;
      for(const [a,b] of ranges){
        if(a<=previous||a>=b||b>c.master_clock.frames||r.tolerance>=b-a)throw Error('Invalid/overlapping visibility windows or tolerance');
        previous=b;
      }
      covered.add(r.id);
    }
    if(r.type==='event_order' && (r.before===r.after||r.min_gap>r.max_gap||r.max_gap>=c.master_clock.frames))throw Error('Invalid onset relation');
    if(r.type==='framing_2d' && (r.area[0]>r.area[1]||(r.headroom&&r.headroom[0]>r.headroom[1])))throw Error('Invalid framing range');
    if(r.type==='shot_boundary' && (r.before===r.after || Math.abs(r.gap_frames)>=c.master_clock.frames))throw Error('Invalid shot boundary');
    if(r.type==='audio_clip' && (!safeAssetPath(r.source)||r.master_in>=r.master_out||r.master_out>c.master_clock.frames||
      ![r.src_in,r.src_out].every(Number.isSafeInteger)||r.src_out-r.src_in!==r.master_out-r.master_in))throw Error('Invalid unit-rate source/master window');
    const key = r.type+':'+(r.source??(r.before?r.before+'>'+r.after:r.type==='framing_2d'?r.id+':'+r.start+':'+r.end:(r.id ?? pair(r.a,r.b))));
    if (r.type && rules.has(key)) throw Error('Duplicate/conflicting rule: '+key);
    if (r.type) rules.add(key);
    if (r.type === 'safe_area' && 2*r.margin >= Math.min(c.stage.width,c.stage.height)) throw Error('Impossible margin');
  }
  if (ids.size !== covered.size) throw Error('Each binding needs an explicit visibility schedule');
  checkTimelineFeasibility(c);
  for (const r of c.declared_overlaps ?? []) if (!rules.has('no_overlap:'+pair(r.a,r.b))) throw Error('Orphan overlap exception');
  return c;
}
