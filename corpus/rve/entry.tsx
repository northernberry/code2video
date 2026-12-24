// Registration and controlled defects are ours; the three imported scene files are unmodified.
import React from 'react';
import {Composition, Sequence, registerRoot, staticFile} from 'remotion';
import LowerThird from './upstream/templates/lower-third';
import ProgressBars from './upstream/templates/progress-bars';
import Countdown from './upstream/templates/countdown-timer';

function Lower({delay=0}) {return <Sequence from={3} layout="none"><Sequence from={4+delay} layout="none"><LowerThird/></Sequence></Sequence>;}
function Skills({dx=0,asset='calibration.svg'}) {return <div style={{position:'absolute',inset:0,transform:'translateX('+dx+'px)'}}>
  <ProgressBars/><img alt="registration marker" src={staticFile(asset)} width={8} height={8} style={{position:'absolute',left:10,top:10}}/>
</div>;}
const metadata=({props})=>({durationInFrames:props.length,width:props.canvasWidth,height:360,fps:30});
function Root(){return <>
  <Composition id="LowerThird" component={Lower} durationInFrames={58} fps={30} width={960} height={540}/>
  <Composition id="Skills" component={Skills} durationInFrames={50} fps={30} width={960} height={540}/>
  <Composition id="Count" component={Countdown} defaultProps={{length:58,canvasWidth:640}} calculateMetadata={metadata}/>
</>;}
registerRoot(Root);
