import React, {useLayoutEffect, useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {Player} from '@remotion/player';
import {Intro, format} from './intro.jsx';

function Preview() {
  const player=useRef(null);
  useLayoutEffect(()=>{window.c2vSeek=(frame)=>player.current.seekTo(frame); return ()=>{delete window.c2vSeek;};},[]);
  return <Player ref={player} component={Intro} durationInFrames={format.durationInFrames}
    compositionWidth={format.width} compositionHeight={format.height} fps={format.fps}
    inputProps={{variant: new URLSearchParams(location.search).get('variant') ?? 'clean',
      captionOffset:Number(new URLSearchParams(location.search).get('offset') ?? 0)}}
    style={{width:format.width,height:format.height}} controls={false} autoPlay={false}/>;
}
createRoot(document.getElementById('root')).render(<Preview/>);
