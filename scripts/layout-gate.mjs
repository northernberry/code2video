import assert from 'node:assert/strict';import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';import {join,resolve} from 'node:path';import {fileURLToPath} from 'node:url';
import {readJSON} from '../src/contracts.mjs';import {openProject} from '../src/project.mjs';import {checkScene,witnessOnly} from '../src/check.mjs';
const corpus=fileURLToPath(new URL('../corpus/',import.meta.url));const base=resolve(process.argv[2]??'artifacts');mkdirSync(base,{recursive:true});const out=mkdtempSync(join(base,'layout-'));
const cases=[{name:'ring',group:'life',props:{dx:400},extra:{type:'framing_2d',id:'track',start:0,end:72,area:[0.119,0.121],headroom:[0.299,0.301]},check:'C02_screen_framing'},
 {name:'lower',group:'rve',props:{delay:4},extra:{type:'event_order',before:'accent',after:'name',min_gap:16,max_gap:16},check:'T02_event_order'}];
const results=[];for(const c of cases){const contract=readJSON(join(corpus,'contracts',c.name+'.json'));contract.constraints.push(c.extra);
  const p=await openProject(join(corpus,c.group,c.name+'.json'));try{
    const clean=await p.capture(),bad=await p.capture(c.props);assert.equal(checkScene(contract,clean).verdict,'pass');const report=checkScene(contract,bad);
    assert.equal(report.verdict,'fail');let partial=null;if(c.name==='ring'){
      assert.equal(report.diagnostics.find(d=>d.check_id===c.check).first_actual.area,.06);
      const samples=await p.capture(c.props,[35,37]);assert.deepEqual(samples.samples.map(s=>s.frame),[35,36]);partial=witnessOnly(contract,samples);
      assert.equal(partial.verdict,'fail');assert.equal(partial.partial,true);assert.equal(witnessOnly(contract,await p.capture({},[35,37])),null);
    }
    else {assert.ok(!report.diagnostics.some(d=>d.check_id===c.check),'moving both events preserves their relation');const stricter=structuredClone(contract);stricter.constraints.at(-1).min_gap=17;stricter.constraints.at(-1).max_gap=17;
      assert.throws(()=>checkScene(stricter,clean),/contradict/); // exact windows already imply 16; no movie could meet 17
      stricter.constraints.find(r=>r.id==='name').tolerance=1;const measured=checkScene(stricter,clean).diagnostics.find(d=>d.check_id===c.check);assert.equal(measured.actual,16);}
    results.push({name:c.name,clean:'pass',fault:report,extra:c.extra,partial});
  }finally{await p.close();}}
writeFileSync(join(out,'summary.json'),JSON.stringify({ok:true,results},null,2)+'\n',{flag:'wx'});console.log('Layout:',out,results.length);
