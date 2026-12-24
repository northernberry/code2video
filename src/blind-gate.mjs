import {execFileSync} from 'node:child_process';import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';import {join,resolve} from 'node:path';
import {digest,readJSON} from './contracts.mjs';import {bankData} from './bank.mjs';import {publicBrief} from './e0.mjs';

// Public object descriptions are common to the clean/defective versions. They describe object
// identity/intent, not what went wrong. Some DOM-visible intervals need independent visual annotation.
const guide={lower:{name:'lower-third presenter name',accent:'blue horizontal accent line'},skills:{react:'the React skill label',marker:'small static registration marker'},
  count:{number:'central countdown digit'},chart:{weekday:'Weekday legend text',weekend:'Weekend legend text',dot:'first small legend color key'},
  ring:{track:'background circular progress track',arc:'foreground circular progress stroke',label:'COMPLETION RATE caption'},
  toggle:{knob:'white switch knob',dark:'Dark Mode setting label'},quote:{quote:'quotation body'},logo:{company:'Company Name heading'},
  counter:{label:'ACTIVE USERS label'},stats:{revenue:'TOTAL REVENUE label'}};

// Read only FINAL RGB frames, independent of React, DOM boxes, the injector, and the case label.
// A lack of usable pixels is unknown. The fixed 24px ROI is valid only for this signed artwork bank.
export function measureSignature(rgb,frames){const size=24*24*3;if(!Number.isSafeInteger(frames)||frames<1||rgb.length!==size*frames)return {verdict:'unverified',reason:'incomplete decoded frames'};
  let min=24,edgeFrames=0,minHits=Infinity;for(let f=0;f<frames;f++){
    let hits=0,edge=0,left=24;for(let y=7;y<=19;y++)for(let x=0;x<23;x++){const i=f*size+(y*24+x)*3,r=rgb[i],g=rgb[i+1],b=rgb[i+2];
      if(r>145&&g>100&&b<175&&r-g>8&&g-b>20){hits++;left=Math.min(left,x);if(x<2)edge++;}}
    if(hits<6)return {verdict:'unverified',frame:f,reason:'no identifiable signature in measured ROI'};
    min=Math.min(min,left);minHits=Math.min(minHits,hits);if(edge>=3)edgeFrames++;
  }return {verdict:edgeFrames?'fail':'pass',frames,edgeFrames,min_x:min,min_hits:minHits,scope:'left edge of corner signature'};
}
export function qualifyBlind(sealed,base){const labels=readJSON(join(sealed,'private/labels.json')),publicIndex=readJSON(join(sealed,'public/index.json')),bank=bankData(),by=new Map(bank.map(c=>[c.id,c]));
  if(labels.length!==bank.length||publicIndex.length!==bank.length||new Set(labels.map(x=>x.token)).size!==bank.length)throw Error('Incomplete sealed bank');
  mkdirSync(base,{recursive:true});const out=mkdtempSync(join(resolve(base),'blind-')),pub=join(out,'public'),priv=join(out,'private');mkdirSync(pub);mkdirSync(priv,{mode:0o700});
  const save=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2)+'\n',{flag:'wx'});const rows=[];
  for(const row of labels){const item=by.get(row.id),c=item?.contract,folder=join(sealed,'public',row.token),file=join(folder,'final.mp4');
    if(!item||!publicIndex.some(p=>p.token===row.token&&p.mp4_sha256===row.mp4_sha256&&p.brief_sha256===row.brief_sha256)||
      row.input_sha256!==item.input_sha256||digest(readFileSync(file))!==row.mp4_sha256||digest(readFileSync(join(folder,'brief.json')))!==row.brief_sha256)throw Error('Sealed identity drift');
    // Use the real stream frame count: a wrong count is a legitimate primary defect, not decoder failure.
    const raw=execFileSync(process.env.C2V_FFMPEG||'ffmpeg',['-v','error','-nostdin','-threads','2','-i',file,'-map','0:v:0','-vf','crop=24:24:0:0','-fps_mode','passthrough','-f','rawvideo','-pix_fmt','rgb24','-threads:v','1','pipe:1'],{maxBuffer:4*1024*1024,timeout:30000});
    const observed=measureSignature(raw,raw.length/(24*24*3)),idx=c.constraints.findIndex(x=>x.type==='safe_area'&&x.id==='signature'),focus='R'+(idx+1);
    if(idx<0||observed.verdict!==(row.labels.includes(focus)?'fail':'pass'))throw Error('Pixel qualification mismatch: '+row.id+' '+JSON.stringify(observed));
    const brief={...publicBrief(c),objects:{...guide[row.task],signature:'small gold square near the upper left; it should not touch the edge'}};
    const dest=join(pub,row.token);mkdirSync(dest);copyFileSync(file,join(dest,'final.mp4'));save(join(dest,'brief.json'),brief);
    rows.push({...row,brief_sha256:digest(readFileSync(join(dest,'brief.json'))),pixel_review:{rule:focus,observed,admitted:'signature-safe-area only; other rules not promoted by this probe'}});
  }save(join(pub,'index.json'),rows.map(({token,mp4_sha256,brief_sha256})=>({token,mp4_sha256,brief_sha256})));save(join(priv,'labels.json'),rows);
  save(join(out,'summary.json'),{status:'prepared_not_model_scored',clips:rows.length,independent_pixel_checks:rows.length,signature_failed:rows.filter(r=>r.pixel_review.observed.verdict==='fail').length,
    paid_calls:0,other_rules:'Engineering labels only; need rule-level visual review before a black-box failure claim.'});return out;}
