// Isolated host for separate upstream scenes; source common/fonts.ts is the documented offline adapter.
import React from 'react';
import {Composition, Sequence, registerRoot} from 'remotion';
import {DataBarChart} from './upstream/src/scenes/DataAnimations/DataBarChart';
import {ShapeCircularProgress} from './upstream/src/scenes/ShapeAnimations/ShapeCircularProgress';
import {UIToggle} from './upstream/src/scenes/UIAnimations/UIToggle';

const Ring=({dx=0})=><div style={{position:'absolute',inset:0,transform:'translateX('+dx+'px)'}}><ShapeCircularProgress/></div>;
const Settings=({shift=0})=><Sequence from={4} layout="none"><Sequence from={6+shift} layout="none"><UIToggle/></Sequence></Sequence>;
registerRoot(()=> <>
  <Composition id="BarChart" component={DataBarChart} durationInFrames={70} fps={30} width={960} height={720}/>
  <Composition id="Ring" component={Ring} durationInFrames={72} fps={24} width={800} height={600}/>
  <Composition id="Settings" component={Settings} durationInFrames={55} fps={25} width={800} height={600}/>
</>);
