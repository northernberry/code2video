import React from 'react';
import {AbsoluteFill,Composition,Html5Audio,Sequence,registerRoot,staticFile} from 'remotion';
function WordCard(){return <AbsoluteFill style={{background:'#102333',color:'#faf3dc',fontFamily:'sans-serif'}}>
  <Sequence from={18} layout="none"><Html5Audio src={staticFile('paper.wav')}/></Sequence>
  <Sequence from={24} layout="none"><div data-c2v-id="word" style={{position:'absolute',top:180,left:90,fontSize:34}}>Paper</div></Sequence>
</AbsoluteFill>;}
registerRoot(()=> <Composition id="Word" component={WordCard} durationInFrames={72} fps={30} width={640} height={360}/>);
