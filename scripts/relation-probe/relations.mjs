// Exploratory checks on measured, synchronised scalar channels only.
// No access to the generating code, segmentation or story vocabulary.
import assert from 'node:assert/strict';

// Use a common grid. Null is unobserved, zero is an observed zero.
export function channel(grid, values, starts = null) {
  assert(Array.isArray(grid) && Array.isArray(values) && grid.length === values.length && grid.length);
  if (starts !== null) assert(Array.isArray(starts) && starts.length === grid.length);
  for (let i = 0; i < grid.length; i++) {
    assert(Number.isSafeInteger(grid[i]) && grid[i] >= 0 && (!i || grid[i] > grid[i - 1]));
    assert(values[i] === null || Number.isFinite(values[i]));
    if (starts !== null) assert(Number.isSafeInteger(starts[i]) && starts[i] >= 0 && starts[i] < grid[i]);
  }
  return {grid, values, starts};
}

function aligned(a,b) {
  assert.deepEqual(a.grid, b.grid, 'misaligned observation times');
  assert.deepEqual(a.starts, b.starts, 'misaligned observation intervals');
}

const subtract = (v, w) => v === null || w === null ? null : v - w;

export function relative(a, b) {
  aligned(a,b);
  return channel(a.grid, a.values.map((v, i) => subtract(v, b.values[i])), a.starts);
}

// Differences are between supplied samples, not velocities or interpolated frames.
export function change(s) {
  assert(s.grid.length > 1 && s.starts === null);
  return channel(s.grid.slice(1), s.values.slice(1).map((v, i) => subtract(v, s.values[i])), s.grid.slice(0,-1));
}

// Combine signed conditions on one clock. Supported patterns: +, - or 0.
// Evidence at one observed step can refute 'all' or witness 'some'.
export function check(quantifier, ...conditions) {
  assert(['all', 'some'].includes(quantifier) && conditions.length);
  const grid = conditions[0][0].grid;
  for (const [s, sign] of conditions) {
    aligned(s,conditions[0][0]);
    assert([-1, 0, 1].includes(sign));
  }
  const hits = [], misses = [], gaps = [];
  for (let i = 0; i < grid.length; i++) {
    let missing = false, mismatch = false;
    for (const [s, sign] of conditions) {
      const v = s.values[i];
      if (v === null) missing = true;
      else if (Math.sign(v) !== sign) mismatch = true;
    }
    (mismatch ? misses : missing ? gaps : hits).push(grid[i]);
  }
  const witness = quantifier === 'all' ? misses : hits;
  const result = witness.length ? quantifier === 'some' : gaps.length ? null : quantifier === 'all';
  return {result, hits, misses, gaps};
}

// Ordered sign phases, ignoring steady stretches. Coordinates share a grid.
export function phases(channels, expected) {
  assert(channels.length && expected.length);
  const grid = channels[0].grid;
  for (const s of channels) aligned(s,channels[0]);
  for (const target of expected) {
    assert(target.length === channels.length && target.some(v => v !== 0));
    assert(target.every(v => [-1, 0, 1].includes(v)));
  }
  const actual = [];
  for (let i = 0; i < grid.length; i++) {
    const sample = channels.map(s => s.values[i]);
    if (sample.includes(null)) return {result:null, missingAt:grid[i]};
    const state = sample.map(v => Math.sign(v) || 0);
    if (state.some(Boolean) && state.some((v, j) => v !== actual.at(-1)?.[j])) actual.push(state);
  }
  return {result: actual.length === expected.length && actual.every((v, i) =>
    v.every((n, j) => n === expected[i][j])), actual};
}

// Largest signed excursion per side of an explicit reference. This is a
// measurement, not a physical model; it does not diagnose the applied force.
export function excursions(offsets, deadband) {
  assert(Number.isFinite(deadband) && deadband >= 0);
  const peaks = [];
  for (const [i, v] of offsets.values.entries()) {
    if (v === null) return null;
    if (Math.abs(v) <= deadband) continue;
    const last = peaks.at(-1);
    if (!last || Math.sign(v) !== Math.sign(last.offset)) peaks.push({frame:offsets.grid[i], offset:v});
    else if (Math.abs(v) > Math.abs(last.offset)) Object.assign(last, {frame:offsets.grid[i], offset:v});
  }
  return peaks;
}

// For this probe, count only lobes after the initial deformation. We do not
// infer the rest level, minimum count or noise floor from a failure label.
export function weakening(s, rest, deadband, minimumReturns) {
  assert(Number.isInteger(minimumReturns) && minimumReturns >= 2);
  const reference = channel(s.grid,s.grid.map(() => rest));
  const peaks = excursions(relative(s,reference),deadband);
  if (peaks === null) return {rest, returning:null, weaker:null};
  const returning = peaks.slice(1);
  const magnitudes = returning.map(p => Math.abs(p.offset));
  const weaker = returning.length >= minimumReturns && check('all',
    [change(channel(returning.map(p => p.frame),magnitudes)),-1]).result;
  return {rest, returning, weaker};
}

// Conservative order: ties or overlapping intervals do not fix an order.
export function before(a, b) {
  if (!a.length || !b.length || ![...a,...b].every(f => Number.isSafeInteger(f) && f >= 0)) return null;
  if (Math.max(...a) < Math.min(...b)) return true;
  if (Math.max(...b) < Math.min(...a)) return false;
  return null;
}
