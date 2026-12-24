import test from 'node:test';import assert from 'node:assert/strict';
import {locateReference,validateAnchors} from '../src/audio-anchor.mjs';
import {offlineProposer,applyProposal} from '../src/source-editor.mjs';
import {readFileSync} from 'node:fs';
const ref=Int16Array.from({length:4800},(_,i)=>i<240||i>4120?0:Math.trunc((3000+1700*Math.cos(i/140)+800*Math.sin(i/70))*Math.sin(i/6)));
test('audio reference measured from mixed signal, insensitive to a volume change',()=>{const mix=new Int16Array(16000);mix.set(ref.map(v=>v/2),3200);const hit=locateReference(ref,mix);assert.ok(hit);assert.equal(hit.clip_offset_s,0.2);assert.ok(Math.abs(hit.reference_onset_s-0.015)<=0.005);});
test('acoustic mismatch edits the subtitle-bearing Sequence, not the audio origin',()=>{
 const source=readFileSync(new URL('../fixtures/word-cue/entry.jsx',import.meta.url),'utf8'),packet={sources:{'entry.jsx':source},composition:'Word',tried:[],report:{diagnostics:[{check_id:'T03_word_sync',target:'word',delta_frames:6}]}};
 const after=applyProposal(packet.sources,offlineProposer(packet));assert.equal(after['entry.jsx'],source.replace('from={24}','from={18}'));
});
test('an unidentifiable or repeated acoustic reference is unknown, not a pass',()=>{const mix=new Int16Array(24000);assert.equal(locateReference(ref,mix),null);mix.set(ref,1600);mix.set(ref,12000);assert.equal(locateReference(ref,mix),null);assert.equal(locateReference(new Int16Array(4800),mix),null);});
test('anchors cannot point outside source, to an unknown caption, or use a missing hash',()=>{const c={objects:['w'],master_clock:{fps:30}},a={id:'a',word:'paper',source:'public/w.wav',caption:'w',sha256:'2'.repeat(64),toleranceFrames:1};validateAnchors([a],c);for(const e of [{source:'../w.wav'},{caption:'other'},{sha256:'unfrozen'},{toleranceFrames:20}])assert.throws(()=>validateAnchors([{...a,...e}],c));});
