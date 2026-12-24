// Deterministic protocol example, not a generative model. Only supports one declared title.
import {readFileSync} from 'node:fs';
const b=JSON.parse(readFileSync(0,'utf8')),d=b.delivery,win=b.requirements.find(x=>x.rule.type==='visible_interval')?.rule;
if(!win||b.screenChecks.length!==1||win.start>=win.end)throw Error('Unsupported brief');
const src="import React from 'react'; import {registerRoot,Composition,AbsoluteFill,Sequence} from 'remotion';\n"+
  "function Card(){return <AbsoluteFill style={{background:'#15202c',color:'white',fontFamily:'sans-serif'}}><Sequence from={"+win.start+"} durationInFrames={"+(win.end-win.start)+"} layout='none'><div data-c2v-id={"+JSON.stringify(win.id)+"} style={{position:'absolute',left:80,top:104,fontSize:46}}>{"+JSON.stringify(b.screenChecks[0].text)+"}</div></Sequence></AbsoluteFill>}\n"+
  "registerRoot(()=> <Composition id='Card' component={Card} width={"+d.width+"} height={"+d.height+"} fps={"+d.fps+"} durationInFrames={"+d.frame_count+"}/>);\n";
console.log(JSON.stringify({coverage:Object.fromEntries(b.requirements.map((x,i)=>[x.id,i])),contract:{version:'0.1-frame',master_clock:{fps:d.fps,frames:d.frame_count},stage:{width:d.width,height:d.height},
objects:[win.id],constraints:b.requirements.map(x=>x.rule),declared_overlaps:[]},project:{version:1,entry:'entry.jsx',composition:'Card'},files:{'entry.jsx':src},editable:['entry.jsx']}));
