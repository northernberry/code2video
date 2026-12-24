import React from 'react';
import {AbsoluteFill} from 'remotion';

const ink = '#192F39', teal = '#007A71', paper = '#F7F1E3';
const polar = (r,a) => [r*Math.sin(a*Math.PI/180),-r*Math.cos(a*Math.PI/180)];
// A schematic tooth profile. This lesson explains angular displacement, not tooth design.
function outline(n,r,offset) {
  const pts = [];
  for(let i=0;i<n;i++) {
    for(const [k,h] of [[-.5,-10],[-.31,-10],[-.18,10],[.18,10],[.31,-10]]) {
      pts.push(polar(r+h,offset+(i+k)*360/n).join(','));
    }
  }
  return pts.join(' ');
}
function Wheel({id,x,n,color,angle,offset}) {
  const r = n*9.5, [u,v] = polar(r-29,angle);
  return <g transform={'translate('+x+' 285)'} data-c2v-id={id}>
    <circle r={r+22} stroke={ink} opacity={.22} strokeDasharray="2 5" fill="none"/>
    <g transform={'rotate('+angle+')'}>
      <polygon points={outline(n,r,offset)} fill={paper} stroke={ink} strokeWidth={2.6} strokeLinejoin="round"/>
      <circle r={r-20} fill="none" stroke={ink} strokeWidth="1"/>
      {Array.from({length:n},(_,i)=><path key={i} d={'M0 -'+(r-19)+'v7'} transform={'rotate('+i*360/n+')'} stroke={ink}/>)}
      <path d={'M0 0V-'+(r-29)} stroke={color} strokeWidth="5" strokeLinecap="round"/>
      <circle cy={29-r} r="7" fill={color}/>
    </g>
    <path d={'M0 0V-'+(r-25)} stroke={ink} strokeDasharray="3 5" opacity=".48"/>
    {angle!==0 && <path d={'M0 '+(29-r)+'A'+(r-29)+' '+(r-29)+' 0 0 '+(angle>0?1:0)+' '+u+' '+v} strokeWidth="5" stroke={color} fill="none"/>}
    <circle r="12" fill={ink}/><circle r="4.5" fill={paper}/>
    <text y={r*.49} fontSize="21" fill={ink} textAnchor="middle" fontWeight="600">{n} 齿</text>
  </g>;
}
export default function Scene({frame,beat,style,state}) {
  const [accent,second] = [style.accent,teal];
  const show = beat.id!=='predict';
  return <AbsoluteFill style={{backgroundColor:paper,fontFamily:'PingFang SC, Noto Sans CJK SC, sans-serif'}}>
    <svg viewBox="0 0 960 540" fill={ink}>
      <defs><pattern id="grid" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" stroke={ink} strokeWidth=".5" opacity=".12" fill="none"/></pattern></defs>
      <rect x="0" y="0" width="960" height="540" fill="url(#grid)"/>
      <g fontFamily="monospace" fontSize="14" letterSpacing="2">
        <text x="42" y="36" fill={accent}>MOTION STUDIES   /   01</text>
        <text x="918" y="36" textAnchor="end">16 : 10</text>
      </g>
      <text x="40" y="85" fontSize="34" fontWeight="700">{beat.copy}</text>
      <path d="M42 102H918M42 474H918M654 124V451" stroke={ink} opacity={.45}/>
      <Wheel id="driver" x={249} n={16} color={accent} angle={state.drive} offset={0}/>
      <Wheel id="follower" x={496} n={10} color={second} angle={state.follow} offset={0}/>
      {[[accent,'主动轮',state.drive],[second,'从动轮',state.follow]].map(([color,title,value],i)=>
        <g key={title} transform={'translate(694 '+(161+i*153)+')'}>
          <circle cx="5" cy="-6" r="5" fill={color}/>
          <text x="21" fontSize="19">{title}</text>
          <text y="82" fill={color} fontSize="62" fontWeight="700" style={{fontVariantNumeric:'tabular-nums'}}>{show?(value>0?'+':'')+Number(value.toFixed(1))+'°':'?'}</text>
        </g>)}
      <text x="42" y="510" fontSize="17">{beat.id==='reveal'?'16 × 45° = 10 × 72°':'外啮合传动　 /　顺时针为正'}</text>
      <path d="M680 505H918" stroke={ink} opacity=".2" strokeWidth="3"/>
      <path d={'M680 505h'+(238*frame/191)} stroke={accent} strokeWidth="3"/>
    </svg>
  </AbsoluteFill>;
}
