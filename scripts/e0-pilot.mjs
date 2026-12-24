// No inference/network. This produces a balanced calibration set, *not* a prevalence sample.
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';import {join,resolve} from 'node:path';
import {digest,readJSON} from '../src/contracts.mjs';import {scoreE0} from '../src/e0.mjs';
const [root,base]=process.argv.slice(2);if(!root||!base)throw Error('Usage: node scripts/e0-pilot.mjs QUALIFIED_BLIND_PACK OUT');
const ids=['lower','chart','counter']; // programmatically fixed, includes two teams, no model results inspected
const labels=readJSON(join(root,'private/labels.json'));if(labels.length!==30||readJSON(join(root,'summary.json')).independent_pixel_checks!==30)throw Error('Complete independent pixel qualification required');
mkdirSync(base,{recursive:true});const out=mkdtempSync(join(resolve(base),'pilot6-')),pub=join(out,'public'),priv=join(out,'private');mkdirSync(pub);mkdirSync(priv,{mode:0o700});
const selected=labels.filter(r=>ids.includes(r.task)&&[r.task+'-clean',r.task+'-signature'].includes(r.id)).sort((a,b)=>a.token.localeCompare(b.token));
if(selected.length!==6||selected.filter(c=>c.pixel_review.observed.verdict==='fail').length!==3)throw Error('Expected three independent clean/defect pairs');
const save=(p,v)=>writeFileSync(p,JSON.stringify(v,null,2)+'\n',{flag:'wx'});for(const c of selected){const src=join(root,'public',c.token),dst=join(pub,c.token);mkdirSync(dst);
 for(const [name,hash] of [['final.mp4',c.mp4_sha256],['brief.json',c.brief_sha256]]){
   if(digest(readFileSync(join(src,name)))!==hash)throw Error('Changed public input');copyFileSync(join(src,name),join(dst,name));}}
save(join(pub,'index.json'),selected.map(({token,mp4_sha256,brief_sha256})=>({token,mp4_sha256,brief_sha256})));save(join(priv,'labels.json'),selected);
save(join(priv,'design.json'),{scope:'E0 calibration only; corner signature',pairs:ids,unit:'one independent context per video; do not expose pairings or private files',model_calls:0});
save(join(priv,'empty-receipt.json'),scoreE0(selected,[]));console.log(JSON.stringify({out,clips:selected.length,paid_calls:0}));
