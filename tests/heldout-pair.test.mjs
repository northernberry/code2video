import test from 'node:test';import assert from 'node:assert/strict';
import {pixelMark,reviewText,editSource,decision,measureDOM} from '../src/heldout-pair.mjs';
import {frameDiff,preservationMask} from '../src/heldout-guard.mjs';
const render=(left,top=8,w=10,h=10)=>{const rgb=Buffer.alloc(96*96*3);for(let y=Math.max(0,top);y<Math.min(96,top+h);y++)for(let x=Math.max(0,left);x<Math.min(96,left+w);x++)rgb.set([220,184,100],(96*y+x)*3);return rgb;};
test('pixel acceptance requires a visible, intact square; edge/partial/deletion not credited',()=>{
  for(const [x,y,w,h,ok] of [[8,8,10,10,true],[2,8,10,10,true],[1,8,10,10,false],[-8,8,10,10,false],[8,8,30,10,false],[8,8,0,0,false]])assert.equal(pixelMark(render(x,y,w,h),1).pass,ok);
  assert.equal(pixelMark(Buffer.concat([render(8),render(-8)]),2).edge_frames,1);assert.throws(()=>pixelMark(render(8),2));});
test('only measured numbers vary by arm; decision packet has no author code or labels',()=>{const b={rule:'>=2px'},m={observed_min:0};const a=reviewText(b,'video',m),z=reviewText(b,'video_measurement',m);assert.ok(z.startsWith(a+'\n'));assert.ok(!a.includes('observed_min'));assert.ok(z.includes('observed_min'));assert.throws(()=>reviewText(b,'other',m));});
test('signed author position is not the measured screen margin; all frames must be bound',()=>{const row={frame:0,items:[{id:'signature',visible:true,box:[-8,8,10,10]}]};const s={stage:{width:960},clock:{frames:1},samples:[row]};assert.equal(measureDOM(s).observed_min,0);row.items[0].box[0]=-11;assert.throws(()=>measureDOM(s));});
test('locked edit phase: no invented span, ambiguous span, overlapping edits, or keep-as-edit',()=>{
  const src='const x=-8; const y=8';assert.equal(editSource(src,{edits:[{before:'x=-8',after:'x=8'}]}),'const x=8; const y=8');
  for(const edits of [[{before:'8',after:'2'}],[{before:'missing',after:'x'}],[{before:'x=-8',after:'a'},{before:'x=',after:'b'}],[{before:'x=',after:'x='}]])assert.throws(()=>editSource(src,{edits}));
  assert.throws(()=>decision({decision:'pass',reason:'ok'}));assert.equal(decision({decision:'keep',reason:'seen'}).decision,'keep');});
test('preservation gate can mask only marker regions; changing the rest or deleting the mark cannot win',()=>{
  const width=200,height=180,a=Buffer.alloc(width*height*3),b=Buffer.alloc(a.length),mark=pixelMark(render(4),1);
  b[(4+8*width)*3]=255;assert.equal(frameDiff(a,b,width,height,preservationMask(mark)).mean,0);
  assert.ok(frameDiff(a,b,width,height,preservationMask(mark,true)).mean>0);b.fill(24,130*width*3);assert.ok(frameDiff(a,b,width,height,preservationMask(mark)).fraction>.002);
  assert.throws(()=>preservationMask(pixelMark(render(-8),1)));});
