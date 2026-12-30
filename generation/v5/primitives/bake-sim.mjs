// Code2Video v5.2 Primitive — Deterministic Trajectory Pre-Baker for Stateful Physics / Particle / Boids ODEs
// Allows Coding Agents to use ANY standard library (matter-js, rapier, d3-force, simplex-noise) or custom
// stateful integrator inside Remotion's out-of-order parallel frame renderer with O(1) random frame access
// and 100% bit-reproducible output across worker tabs.

/**
 * Hash numeric or string seeds deterministically into a non-zero uint32 (FNV-1a for strings).
 */
function normalizeSeedUint32(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) return (seed >>> 0) || 1;
  const s = String(seed ?? '42');
  if (/^-?\d+$/.test(s)) return (Number(s) >>> 0) || 1;
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

/**
 * Deterministic Mulberry32 PRNG in [0, 1). Accepts numeric or string seeds.
 */
export function createSeededRng(seed = 42) {
  let a = normalizeSeedUint32(seed);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Pre-bake a stateful time-stepped simulation from frame 0 to totalFrames-1 into a frozen array.
 *
 * @param {object} cfg
 * @param {number} cfg.totalFrames   Total video frames to pre-bake (>= 1).
 * @param {number} [cfg.fps=30]      Frames per second (used to compute fixed dt = 1 / (fps * substeps)).
 * @param {number} [cfg.substeps=1]  Fixed physics substeps per rendered frame for numerical stability.
 * @param {number} [cfg.seed=42]     Seed for deterministic Mulberry32 RNG passed to init/step.
 * @param {function} cfg.init        (rng) => initialState
 * @param {function} cfg.step        (state, dt, { frame, substep, timeSec, rng }) => nextState | void
 * @param {function} [cfg.snapshot]  (state, frame, timeSec) => immutable frame snapshot (defaults to structuredClone)
 */
export function bakeSimulation({
  totalFrames,
  fps = 30,
  substeps = 1,
  seed = 42,
  init,
  step,
  snapshot = null,
}) {
  const n = Math.max(1, Math.floor(Number(totalFrames) || 1));
  const safeFps = Math.max(1, Number(fps) || 30);
  const safeSub = Math.max(1, Math.floor(Number(substeps) || 1));
  if (typeof init !== 'function') throw new Error('bakeSimulation requires an `init(rng)` function');
  if (typeof step !== 'function') throw new Error('bakeSimulation requires a `step(state, dt, ctx)` function');

  const rng = createSeededRng(seed);
  const dt = 1 / (safeFps * safeSub);
  let state = init(rng);
  const frames = new Array(n);

  const capture = (s, f) => {
    const t = f / safeFps;
    if (typeof snapshot === 'function') return Object.freeze(snapshot(s, f, t));
    return Object.freeze(typeof structuredClone === 'function' ? structuredClone(s) : JSON.parse(JSON.stringify(s)));
  };

  frames[0] = capture(state, 0);
  for (let f = 1; f < n; f++) {
    for (let s = 0; s < safeSub; s++) {
      const timeSec = (f - 1 + (s + 1) / safeSub) / safeFps;
      const next = step(state, dt, { frame: f, substep: s, timeSec, rng });
      if (next !== undefined) state = next;
    }
    frames[f] = capture(state, f);
  }

  Object.freeze(frames);
  return Object.freeze({
    totalFrames: n,
    fps: safeFps,
    substeps: safeSub,
    seed,
    frames,
    at(frame) {
      const idx = Math.max(0, Math.min(n - 1, Math.round(Number(frame) || 0)));
      return frames[idx];
    },
  });
}

const _MEMO_BAKES = new Map();

/**
 * Memoize a baked simulation by explicit cache key so React components never re-run ODE integration on re-renders.
 */
export function createMemoizedBake(cacheKey, bakeConfigOrFactory) {
  const key = String(cacheKey);
  if (_MEMO_BAKES.has(key)) return _MEMO_BAKES.get(key);
  const baked =
    typeof bakeConfigOrFactory === 'function'
      ? bakeConfigOrFactory()
      : bakeSimulation(bakeConfigOrFactory);
  _MEMO_BAKES.set(key, baked);
  return baked;
}

export function clearMemoizedBakes() {
  _MEMO_BAKES.clear();
}
