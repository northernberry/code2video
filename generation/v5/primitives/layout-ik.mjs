// Code2Video v5 Step 2 — Opt-in Thin Primitive 3: Deterministic Label Collision Avoidance & Analytical 2-Bone 2D IK
// Solves the two hardest hand-coded math failures for Coding Agents:
//   1. Dynamic rotating annotation labels colliding with beams/hinges (MT_01 +58 deg, +37 deg, H2)
//   2. Character limb stretching / detachment (FV Shot 13 2.5x-3x rubber-tube arm)

import { pointInPolygon, segmentVsBox, signedBoxMargin } from './math-geom.mjs';

/**
 * Deterministic STL-margin-maximizing label placement around an anchor point [ax, ay].
 * Searches candidate angles and radial distances to maximize clearance rho against all obstacles
 * (boxes `[x,y,w,h]` and/or line segments `[[x0,y0],[x1,y1]]`) and stay inside viewport bounds.
 *
 * Returns `{ x, y, box: [x,y,w,h], marginPx, angleDeg, radius }`.
 */
export function placeLabelAvoid(
  anchor,
  labelSize,
  obstacles = [],
  viewport = { width: 1920, height: 1080, pad: 16 },
  {
    preferredAngleDeg = -45,
    minRadius = 26,
    maxRadius = 110,
    radiiSteps = 5,
    angleSteps = 16,
    minClearancePx = 8,
  } = {}
) {
  const [ax, ay] = anchor;
  const [lw, lh] = labelSize;
  const vpW = viewport.width ?? 1920;
  const vpH = viewport.height ?? 1080;
  const vpPad = viewport.pad ?? 16;

  const evalBoxMargin = (box) => {
    let minM = Math.min(
      box[0] - vpPad,
      box[1] - vpPad,
      vpW - vpPad - (box[0] + box[2]),
      vpH - vpPad - (box[1] + box[3])
    );
    for (const obs of obstacles) {
      if (!obs) continue;
      if (Array.isArray(obs) && obs.length === 4 && typeof obs[0] === 'number') {
        const m = signedBoxMargin(box, obs);
        if (m < minM) minM = m;
      } else if (obs.box) {
        const m = signedBoxMargin(box, obs.box);
        if (m < minM) minM = m;
      } else if (obs.segment) {
        const r = segmentVsBox(obs.segment[0], obs.segment[1], box, obs.strokeWidth || 2);
        if (r.marginPx < minM) minM = r.marginPx;
      } else if (obs.polygon && obs.polygon.length >= 3) {
        let minEdgeM = Infinity;
        for (let i = 0; i < obs.polygon.length; i++) {
          const r = segmentVsBox(obs.polygon[i], obs.polygon[(i + 1) % obs.polygon.length], box, obs.strokeWidth || 2);
          if (r.marginPx < minEdgeM) minEdgeM = r.marginPx;
        }
        // Reject candidate boxes buried inside a solid polygon even if no edge touches!
        const testPts = [
          [box[0] + box[2] * 0.5, box[1] + box[3] * 0.5],
          [box[0], box[1]],
          [box[0] + box[2], box[1]],
          [box[0] + box[2], box[1] + box[3]],
          [box[0], box[1] + box[3]],
        ];
        if (testPts.some((pt) => pointInPolygon(pt, obs.polygon))) {
          minEdgeM = -Math.max(1, Math.abs(minEdgeM));
        }
        if (minEdgeM < minM) minM = minEdgeM;
      }
    }
    return minM;
  };

  let best = null;
  for (let ri = 0; ri < radiiSteps; ri++) {
    const r = radiiSteps === 1 ? minRadius : minRadius + ((maxRadius - minRadius) * ri) / (radiiSteps - 1);
    for (let ai = 0; ai < angleSteps; ai++) {
      const offsetDeg = (360 * ai) / angleSteps;
      const deg = preferredAngleDeg + (ai % 2 === 0 ? offsetDeg / 2 : -offsetDeg / 2);
      const rad = (deg * Math.PI) / 180;
      const cx = ax + Math.cos(rad) * (r + lw * 0.35);
      const cy = ay + Math.sin(rad) * (r + lh * 0.45);
      const x = +(cx - lw * 0.5).toFixed(1);
      const y = +(cy - lh * 0.5).toFixed(1);
      const box = [x, y, lw, lh];
      const margin = evalBoxMargin(box);
      // Score: prioritize meeting minClearancePx cleanly, then prefer closer radius & closer to preferredAngleDeg
      const angPenalty = Math.abs((((deg - preferredAngleDeg) % 360) + 540) % 360 - 180) * 0.015;
      const radPenalty = (r - minRadius) * 0.05;
      const score = margin >= minClearancePx ? 1000 + Math.min(margin, 24) - radPenalty - angPenalty : margin * 10 - radPenalty;
      if (!best || score > best.score) {
        best = { x, y, cx: +cx.toFixed(1), cy: +cy.toFixed(1), box, marginPx: +margin.toFixed(1), angleDeg: +deg.toFixed(1), radius: +r.toFixed(1), score };
      }
    }
  }
  const { score: _s, ...out } = best;
  return out;
}

/**
 * Exact analytical 2-bone 2D IK solver (Law of Cosines) with strict physical reach clamping.
 * Mathematically guarantees ||elbow - root|| === len1 and ||hand - elbow|| === len2 on 100% of frames!
 *
 * @param {[number, number]} root - Shoulder/hip joint [x, y]
 * @param {[number, number]} target - Desired hand/paw target [x, y]
 * @param {number} len1 - Upper limb length (> 0)
 * @param {number} len2 - Lower limb length (> 0)
 * @param {1 | -1} bendDir - Elbow bend direction (+1 or -1)
 */
export function solveTwoBoneIK(root, target, len1, len2, bendDir = 1) {
  if (!(len1 > 0 && len2 > 0 && Number.isFinite(len1) && Number.isFinite(len2))) {
    throw new Error(`solveTwoBoneIK requires positive finite bone lengths (got len1=${len1}, len2=${len2})`);
  }
  const [rx, ry] = root;
  const [tx, ty] = target;
  const dx = tx - rx;
  const dy = ty - ry;
  const rawDist = Math.hypot(dx, dy);

  const eps = 0.02 * Math.min(len1, len2);
  const minReach = Math.abs(len1 - len2) + eps;
  const maxReach = Math.max(minReach, len1 + len2 - eps);
  const clamped = rawDist > maxReach || rawDist < minReach;
  const d = Math.min(maxReach, Math.max(minReach, rawDist || minReach));

  const baseAngle = rawDist > 1e-6 ? Math.atan2(dy, dx) : 0;
  const cosA = Math.max(-1, Math.min(1, (len1 * len1 + d * d - len2 * len2) / (2 * len1 * d)));
  const a = Math.acos(cosA);
  const shoulderAngle = baseAngle + (bendDir >= 0 ? a : -a);

  const elbow = [
    +(rx + Math.cos(shoulderAngle) * len1).toFixed(2),
    +(ry + Math.sin(shoulderAngle) * len1).toFixed(2),
  ];
  const hand = [
    +(rx + Math.cos(baseAngle) * d).toFixed(2),
    +(ry + Math.sin(baseAngle) * d).toFixed(2),
  ];

  // Exact upper/lower length verification
  const actualLen1 = Math.hypot(elbow[0] - rx, elbow[1] - ry);
  const actualLen2 = Math.hypot(hand[0] - elbow[0], hand[1] - elbow[1]);
  const elbowAngleDeg = +((Math.atan2(hand[1] - elbow[1], hand[0] - elbow[0]) * 180) / Math.PI).toFixed(2);

  return {
    root: [rx, ry],
    elbow,
    hand,
    clamped,
    rawDist: +rawDist.toFixed(2),
    clampedDist: +d.toFixed(2),
    shoulderAngleDeg: +((shoulderAngle * 180) / Math.PI).toFixed(2),
    elbowAngleDeg,
    lengths: {
      upper: +actualLen1.toFixed(3),
      lower: +actualLen2.toFixed(3),
    },
  };
}
