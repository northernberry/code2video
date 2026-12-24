import React from 'react';
import {AbsoluteFill, Html5Audio, Sequence, useCurrentFrame, useVideoConfig} from 'remotion';

// The scene and the contract are separate inputs. No drawing code reads a contract.
export const format = {width:640,height:360,fps:30,durationInFrames:60};
export const variants = ['clean','late','overlap','outside','unbound'];
// Self-authored offline PCM cue: silent for 0.5s, then a short audible marker.
// No word timestamps or TTS/ASR claims are made by this fixture.
function toneURL() {
  const rate=16000, count=rate*2, bytes=new Uint8Array(44+count*2), v=new DataView(bytes.buffer);
  const tag=(at,s)=>[...s].forEach((ch,i)=>v.setUint8(at+i,ch.charCodeAt(0)));
  tag(0,'RIFF');v.setUint32(4,36+count*2,true);tag(8,'WAVE');tag(12,'fmt ');v.setUint32(16,16,true);
  v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);
  v.setUint16(32,2,true);v.setUint16(34,16,true);tag(36,'data');v.setUint32(40,count*2,true);
  for(let i=rate/2;i<rate*0.65;i++) v.setInt16(44+2*i,Math.round(15000*Math.sin(2*Math.PI*440*(i-rate/2)/rate)),true);
  let s=''; for(let i=0;i<bytes.length;i+=4096) s+=String.fromCharCode(...bytes.subarray(i,i+4096));
  return 'data:audio/wav;base64,'+btoa(s);
}
const cue=toneURL();
export function Intro({variant='clean',captionOffset=0}) {
  if (!variants.includes(variant)) throw Error('Unknown intro variant');
  const frame = useCurrentFrame(); // composition root, never inside a Sequence
  const {width,height,fps,durationInFrames} = useVideoConfig();
  const captionAt = (variant === 'late' ? 21 : 15)+captionOffset;
  return <AbsoluteFill data-c2v-stage="true" data-frame={frame} data-fps={fps}
    data-frames={durationInFrames} data-width={width} data-height={height}
    style={{background:'#182a36',fontFamily:'sans-serif',color:'#f6efd9'}}>
    <Html5Audio src={cue}/>
    <div data-c2v-id="brand" style={{position:'absolute',left:460,top:30,width:140,height:40,
      background:'#416367',textAlign:'center',lineHeight:'40px'}}>FIELD NOTES</div>
    <Sequence from={captionAt} durationInFrames={30} layout="none">
      <div data-c2v-id={variant === 'unbound' ? undefined : 'caption'} style={{position:'absolute',
        left:variant==='overlap'?380:variant==='outside'?-10:48,top:variant==='overlap'?32:218,
        width:240,height:56,background:'#f5ad65',color:'#182a36',textAlign:'center',
        lineHeight:'56px',fontSize:28}}>First light</div>
    </Sequence>
    <div style={{position:'absolute',left:48,top:300,height:3,width:544*(frame+1)/durationInFrames,background:'#95bcac'}}/>
  </AbsoluteFill>;
}
