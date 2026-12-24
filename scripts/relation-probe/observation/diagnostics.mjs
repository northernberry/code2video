// Offline diagnostics, not a source of task rules or delivery grades.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { channel, change, check } from '../relations.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');

// Separate the evidence for a drawn node from the independent evidence for its name.
// A digest binds the *review* to these exact views and measurements, not vice versa.
export function attribution({ key, stable, raw }, review) {
  if (!raw) return { state: 'unverified_measurement', target: null };
  if (!stable) return { state: 'review_drift', target: null };
  if (!review) return { state: 'semantic_review', target: null };
  if (review.key !== key || !review.note?.trim()) return { state: 'review_mismatch', target: null };
  if (review.identity === 'different') return { state: 'binding_rejected', target: null };
  if (review.identity !== 'same') return { state: 'semantic_review', target: null };
  return { state: 'reviewed_sample', target: raw };
}

// All evidence must come from the same seekable version and complete interval.
// A skipped intervention (already at baseline) is not a negative observation.
export function measure(samples, q, index) {
  const grid = samples.map(s => s.frame), alerts = [];
  const span = q.window[1] - q.window[0];
  assert.equal(grid.length, span);
  assert(grid.every((f, i) => f === q.window[0] + i));
  const signatures = new Set();
  function value(path, frame) {
    const n = path?.value?.[q.measure];
    if (!Number.isFinite(n) || !path?.node) {
      alerts.push({ frame, why: path?.gap ?? path?.axisGap ?? 'missing_reading' });
      return null;
    }
    signatures.add(sha(JSON.stringify(path.node)));
    return n;
  }
  const response = [], normal = [];
  for (const { frame, observation } of samples) {
    const { input, normal: n, contrast, restored } = observation.record;
    assert(restored, 'unstable comparison');
    assert(Number.isFinite(input));
    const u = value(n[index], frame);
    normal.push(u);
    if (input === q.baseline) { assert.equal(contrast, null); continue; }
    const v = value(contrast?.[index], frame);
    if (u !== null && v !== null) {
      const delta = q.measure === 'axisRatio' ? Math.abs(u / v - 1) : Math.abs(u - v);
      response.push(delta > 1e-5);
    }
  }
  const stop = grid.indexOf(q.at[1]) + 1;
  assert(q.at[0] === grid[0] && stop > 1);
  const [start, end] = q.at.map(f => normal[grid.indexOf(f)]);
  const raw = alerts.length ? null : {
    start, end, delta: end - start, range: [Math.min(...normal), Math.max(...normal)],
    comparisons: response.length, changed: response.filter(Boolean).length,
    skipped: span - response.length,
    ...(q.measure === 'sceneX' ? {
      strictlyRightwardToAnchor: check('all',
        [change(channel(grid.slice(0, stop), normal.slice(0, stop))), 1]).result,
    } : {}),
  };
  return { raw, alerts, stable: signatures.size === 1, signatures: [...signatures] };
}
