import {test} from 'node:test';
import assert from 'node:assert/strict';
import {before, channel, check, relative, change, phases, weakening} from './relations.mjs';
const sample = (...values) => channel(values.map((_,i) => i), values);

test('shift and rescale the full scene; moving with the wrong object still fails', () => {
  for (const drift of [-15, 0, 4, 30]) for (const scale of [0.5, 1, 4]) {
    const a = sample(5*scale, 5*scale+drift);
    const b = sample(12*scale, 12*scale+drift);
    const wrong = sample(5*scale, 35*scale+drift);
    assert.equal(check('all', [change(relative(a,b)),0]).result, true);
    assert.equal(check('all', [change(relative(wrong,b)),0]).result, false);
  }
});

test('constant relative positions alone allow an entirely static animation', () => {
  const still = sample(4,4,4);
  assert.equal(check('all',[change(relative(still, sample(7,7,7))),0]).result, true);
  assert.equal(check('some',[change(still),1]).result, false);
});

test('unknown is not a zero and does not remove a witnessed violation', () => {
  assert.equal(check('all',[sample(null,1),1]).result, null);
  assert.equal(check('some',[sample(null,0),1]).result, null);
  assert.equal(check('some',[sample(null,1),1]).result, true);
  assert.equal(check('all',[sample(null,0),1]).result, false);
  assert.equal(check('some',[sample(0,null),1],[sample(null,0),1]).result, false);
  assert.equal(phases([change(sample(3,null,5))],[[1]]).result, null);
});

test('unsynchronised intervals cannot prove co-motion even with the same end', () => {
  const a=change(channel([2,4],[0,1])), b=change(channel([3,4],[0,1]));
  assert.throws(() => check('some',[a,1],[b,1]), /intervals/);
  assert.throws(() => relative(a,b), /intervals/);
  assert.throws(() => phases([a,b],[[1,1]]), /intervals/);
  assert.throws(() => relative(sample(1),channel([2],[1])), /times/);
});

test('no empty, duplicate, non-finite or vacuously satisfied input', () => {
  assert.throws(() => channel([],[]));
  assert.throws(() => channel([1,1],[0,0]));
  assert.throws(() => sample(0,Infinity));
  assert.throws(() => check('all'));
  assert.throws(() => change(sample(1)));
  assert.equal(phases([sample(0,0)],[[1]]).result,false);
});

test('simultaneous vs serial, and ambiguous timing', () => {
  const a = change(sample(0,1,1));
  assert.equal(check('some',[a,1],[change(sample(5,4,4)),-1]).result, true);
  assert.equal(check('some',[a,1],[change(sample(5,5,4)),-1]).result, false);
  assert.equal(before([4,6],[9,11]),true);
  assert.equal(before([9,11],[4,6]),false);
  assert.equal(before([4,6],[6,9]),null);
  assert.equal(before([],[6,9]),null);
});

test('magnitude, not just sign reversals: same endpoints, non-decaying returns', () => {
  const checkDecay = (...a) => weakening(sample(...a), 0, 2, 4).weaker;
  assert.equal(checkDecay(100,-72,42,-20,12,-6,0),true);
  assert.equal(checkDecay(100,-72,42,-50,12,-6,0),false);
  assert.equal(checkDecay(100,-72,42,-42,12,-6,0),false);
  assert.equal(checkDecay(100,-72,42,0),false);
  assert.equal(checkDecay(100,null,42,-20,12,-6,0),null);
  assert.equal(checkDecay(0,0,0,0,0),false);
});
