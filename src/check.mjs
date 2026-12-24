import {assertContract, pair, ruleObjects} from './contracts.mjs';
import {checkAudioClip} from './audio-clock.mjs';

// All intervals use composition frames [start,end), never child-local time.
function intervals(values) {
  const out = [];
  for (const f of values) {
    if (out.length && out.at(-1)[1] === f) out.at(-1)[1]++;
    else out.push([f,f+1]);
  }
  return out;
}
export function checkScene(contract, state) {
  const {master_clock: clock, stage, objects, constraints} = assertContract(contract);
  const diagnostics = [];
  const add = (check_id, target, fields={}) => diagnostics.push({check_id,target,...fields});
  const result = (verdict) => ({scope:'bound-dom-geometry-and-timing', verdict, diagnostics});
  if(state?.evidenceIssues?.length) {
    add('U04_incomplete_project','capture',{issues:state.evidenceIssues});return result('unverified');
  }
  if(![state?.clock?.fps,state?.clock?.frames,state?.stage?.width,state?.stage?.height].every(n=>typeof n==='number'&&Number.isFinite(n)&&n>0) ||
     ![state.clock.frames,state.stage.width,state.stage.height].every(Number.isSafeInteger)){
    add('U01_incomplete_evidence','composition',{reason:'missing or invalid measured clock/stage'});return result('unverified');
  }
  if (state?.clock?.fps !== clock.fps || state?.clock?.frames !== clock.frames ||
      state?.stage?.width !== stage.width || state?.stage?.height !== stage.height) {
    add('T01_clock_or_stage','composition',{expected:{clock,stage},actual:{clock:state?.clock,stage:state?.stage}});
    return result('fail');
  }
  if (!Array.isArray(state.samples) || state.samples.length !== clock.frames ||
      state.samples.some((s,i) => s?.frame !== i || !Array.isArray(s.items))) {
    add('U01_incomplete_evidence','capture'); return result('unverified');
  }
  const seen = new Set(), rows = [];
  for (const s of state.samples) {
    const row = new Map();
    for (const ob of s.items) {
      if (!objects.includes(ob?.id)) continue;
      if (row.has(ob.id) || ob.bindingIssue || typeof ob.visible !== 'boolean' || !Array.isArray(ob.box) || ob.box.length !== 4 ||
          !ob.box.every(Number.isFinite) || ob.box[2]<0 || ob.box[3]<0 ||
          (ob.visible && (ob.box[2] === 0 || ob.box[3] === 0))) {
        add('U02_invalid_binding',ob.id,{frame:s.frame,...(ob.bindingIssue?{reason:ob.bindingIssue}:{})}); return result('unverified');
      }
      row.set(ob.id,ob); seen.add(ob.id);
    }
    rows.push(row);
  }
  const missing = objects.filter(id=>!seen.has(id));
  for (const id of missing) add('U03_binding_never_observed',id);
  for (const [i,r] of constraints.entries()) {
    const ids = ruleObjects(r);
    if (ids.some(id=>!seen.has(id))) continue;
    const target = ids.join(':'), ref = '#/constraints/'+i;
    if(r.type==='audio_clip'){const d=checkAudioClip(r,state,ref);if(d)diagnostics.push(d);continue;}
    if(r.type==='shot_boundary'){
      const [a,b]=ids.map(id=>intervals(rows.flatMap((row,f)=>row.get(id)?.visible?[f]:[])));
      if(a.length!==1||b.length!==1){add('T02_shot_boundary',target,{contract_ref:ref,expected:r.gap_frames,actual:null,windows:[a,b]});continue;}
      const gap=b[0][0]-a[0][1];if(gap!==r.gap_frames||a[0][0]>=b[0][0]||a[0][1]>=b[0][1])
        add('T02_shot_boundary',target,{contract_ref:ref,expected:r.gap_frames,actual:gap,delta_frames:gap-r.gap_frames,windows:[a,b]});continue;
    }
    if(r.type==='event_order'){
      const t=ids.map(id=>rows.findIndex(row=>row.get(id)?.visible));
      const gap=t.includes(-1)?null:t[1]-t[0];if(gap===null||gap<r.min_gap||gap>r.max_gap)add('T02_event_order',target,{contract_ref:ref,expected:[r.min_gap,r.max_gap],actual:gap,onsets:t});continue;
    }
    if(r.type==='framing_2d'){
      const bad=[];let first=null;
      for(let f=r.start;f<r.end;f++){const obj=rows[f].get(r.id);let area=null,headroom=null;
        if(obj?.visible){const [x,y,w,h]=obj.box;area=Math.max(0,Math.min(stage.width,x+w)-Math.max(0,x))*Math.max(0,Math.min(stage.height,y+h)-Math.max(0,y))/(stage.width*stage.height);headroom=y/stage.height;}
        if(area===null||area<r.area[0]||area>r.area[1]||(r.headroom&&(headroom<r.headroom[0]||headroom>r.headroom[1]))){bad.push(f);first??={frame:f,area,headroom};}
      }if(bad.length)add('C02_screen_framing',target,{contract_ref:ref,expected:{area:r.area,headroom:r.headroom},first_actual:first,frame_ranges:intervals(bad)});continue;
    }
    if (r.type === 'visible_windows') {
      const actual=intervals(rows.flatMap((row,f)=>row.get(r.id)?.visible?[f]:[]));
      if(actual.length!==r.intervals.length || actual.some((win,j)=>win.some((v,k)=>Math.abs(v-r.intervals[j][k])>r.tolerance)))
        add('T03_visible_windows',target,{contract_ref:ref,expected:r.intervals,actual});
      continue;
    }
    if (r.type === 'visible_interval') {
      const actual = intervals(rows.flatMap((row,f)=>row.get(r.id)?.visible ? [f] : []));
      const expected = [r.start,r.end];
      const delta = actual.length === 1 ? actual[0].map((v,k)=>v-expected[k]) : null;
      if (!delta || delta.some(v=>Math.abs(v)>r.tolerance)) add('T03_visible_interval',target,{
        contract_ref:ref, expected,actual,delta_frames:delta,delta_seconds:delta?.map(f=>f/clock.fps) ?? null});
      continue;
    }
    const bad = []; let worst = 0;
    for (const [f,row] of rows.entries()) {
      const a = row.get(ids[0]); if (!a?.visible) continue;
      const [x,y,w,h] = a.box;
      if (r.type === 'safe_area') {
        const overflow = Math.max(r.margin-x,r.margin-y,x+w+r.margin-stage.width,y+h+r.margin-stage.height);
        if (overflow>0) {bad.push(f); worst=Math.max(worst,overflow);}
      } else {
        const b = row.get(r.b); if (!b?.visible) continue;
        if ((contract.declared_overlaps ?? []).some(o=>pair(o.a,o.b)===pair(r.a,r.b) && o.start<=f && f<o.end)) continue;
        const [xx,yy,ww,hh] = b.box;
        const area = Math.max(0,Math.min(x+w,xx+ww)-Math.max(x,xx))*Math.max(0,Math.min(y+h,yy+hh)-Math.max(y,yy));
        const ratio = area/Math.min(w*h,ww*hh);
        if (ratio>r.max_ratio) {bad.push(f); worst=Math.max(worst,ratio);}
      }
    }
    if (bad.length) add(r.type==='safe_area'?'S02_safe_area':'S01_overlap',target,{
      contract_ref:ref,frame_ranges:intervals(bad),[r.type==='safe_area'?'max_overflow_px':'max_overlap_ratio']:worst});
  }
  return result(diagnostics.some(d=>!d.check_id.startsWith('U')) ? 'fail' : diagnostics.length ? 'unverified' : 'pass');
}

// Early REJECTION only. One observed failing frame is sufficient for these universal
// in-window rules; a subset of frames never proves whole-scene correctness.
export function witnessOnly(contract,state,range=[0,contract.master_clock.frames]){
  assertContract(contract);
  if(state.evidenceIssues?.length||state.clock?.frames!==contract.master_clock.frames||state.clock?.fps!==contract.master_clock.fps||
    state.stage?.width!==contract.stage.width||state.stage?.height!==contract.stage.height)return null;
  if(!Array.isArray(range)||range.length!==2||!range.every(Number.isSafeInteger)||range[0]<0||range[0]>=range[1]||range[1]>state.clock.frames||!Array.isArray(state.samples))return null;
  for(const s of state.samples){
    if(!s||!Number.isSafeInteger(s.frame)||s.frame<range[0]||s.frame>=range[1]||!Array.isArray(s.items))continue;
    const {frame,items}=s;
    const by=new Map();let unsupported=false;for(const obj of items){if(!obj||by.has(obj.id)||obj.bindingIssue||typeof obj.visible!=='boolean'||!Array.isArray(obj.box)||obj.box.length!==4||!obj.box.every(Number.isFinite)||obj.box[2]<0||obj.box[3]<0||(obj.visible&&!(obj.box[2]>0&&obj.box[3]>0))){unsupported=true;break;}by.set(obj.id,obj);}
    if(unsupported)continue;
    for(const [i,r] of contract.constraints.entries()){
      if(r.type!=='safe_area' && r.type!=='framing_2d')continue;const obj=by.get(r.id);if(!obj?.visible)continue;
      const [x,y,w,h]=obj.box,s=state.stage;let id=null;
      if(r.type==='safe_area'&&(x<r.margin||y<r.margin||x+w>s.width-r.margin||y+h>s.height-r.margin))id='S02_safe_area';
      if(r.type==='framing_2d'&&r.start<=frame&&frame<r.end){const a=Math.max(0,Math.min(s.width,x+w)-Math.max(x,0))*Math.max(0,Math.min(s.height,y+h)-Math.max(y,0))/(s.width*s.height),head=y/s.height;
        if(a<r.area[0]||a>r.area[1]||r.headroom&&(head<r.headroom[0]||head>r.headroom[1]))id='C02_screen_framing';}
      if(id)return {scope:'partial-negative-witness',verdict:'fail',partial:true,diagnostics:[{check_id:id,target:r.id,contract_ref:'#/constraints/'+i,frame,box:obj.box}]};
    }
  }return null;
}
