import React from 'react';
import {AbsoluteFill,Composition,Html5Audio,Sequence,registerRoot,staticFile} from 'remotion';
function Card({cut=4,clip=3,trim=2,rate=1,badFont=false}){return <AbsoluteFill>
  {badFont?<><style>{"@font-face{font-family:C2VCorrupt;src:url(data:font/woff2;base64,AQIDBA==) format('woff2')}"}</style><span style={{fontFamily:'C2VCorrupt'}}>Font probe</span></>:null}
  <Sequence from={1} layout="none">
    <Sequence from={0} durationInFrames={3} layout="none"><div data-c2v-id="opening">First</div></Sequence>
    <Sequence from={cut-1} durationInFrames={3} layout="none"><div data-c2v-id="closing">Second</div></Sequence>
    <Sequence from={clip-1} durationInFrames={4} layout="none"><Html5Audio src={staticFile('tone.wav')} trimBefore={trim} playbackRate={rate}/></Sequence>
  </Sequence>
</AbsoluteFill>;}
registerRoot(()=> <Composition id="ClockCard" component={Card} width={320} height={180} fps={10} durationInFrames={10}/>);
