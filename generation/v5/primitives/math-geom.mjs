// Code2Video v5 — Pure Browser-Safe 2D Geometry Math (zero Node.js dependencies)
// Shared by both browser-side primitives (layout-ik.mjs) and Node-side STL verifier (geometry-stl.mjs).

export function signedBoxMargin(a, b) {
  const ax1 = a[0], ay1 = a[1], ax2 = a[0] + a[2], ay2 = a[1] + a[3];
  const bx1 = b[0], by1 = b[1], bx2 = b[0] + b[2], by2 = b[1] + b[3];
  const dx = Math.max(bx1 - ax2, ax1 - bx2);
  const dy = Math.max(by1 - ay2, ay1 - by2);
  if (dx >= 0 || dy >= 0) {
    return Math.hypot(Math.max(0, dx), Math.max(0, dy));
  }
  return Math.max(dx, dy);
}

export function boxOverlapRatio(a, b) {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const minArea = Math.max(1, Math.min(a[2] * a[3], b[2] * b[3]));
  return inter / minArea;
}

export function isEnclosingContainer(outer, inner, tol = 2.0) {
  return (
    outer[0] <= inner[0] + tol &&
    outer[1] <= inner[1] + tol &&
    outer[0] + outer[2] >= inner[0] + inner[2] - tol &&
    outer[1] + outer[3] >= inner[1] + inner[3] - tol
  );
}

export function pointToSegmentDist(pt, p0, p1) {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return Math.hypot(pt[0] - p0[0], pt[1] - p0[1]);
  const t = Math.max(0, Math.min(1, ((pt[0] - p0[0]) * dx + (pt[1] - p0[1]) * dy) / lenSq));
  return Math.hypot(pt[0] - (p0[0] + t * dx), pt[1] - (p0[1] + t * dy));
}

export function pointInPolygon(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const intersect = yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Exact Liang-Barsky segment-to-AABB intersection test + EXACT disjoint Euclidean distance
 * (checks segment endpoints to box AND all 4 expanded box corners to segment — zero 3-point approximation error!).
 */
export function segmentVsBox(p0, p1, box, strokeWidth = 1) {
  const halfSw = Math.max(0.5, strokeWidth * 0.5);
  const xMin = box[0] - halfSw;
  const yMin = box[1] - halfSw;
  const xMax = box[0] + box[2] + halfSw;
  const yMax = box[1] + box[3] + halfSw;

  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];

  let t0 = 0;
  let t1 = 1;
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };

  if (
    clip(-dx, p0[0] - xMin) &&
    clip(dx, xMax - p0[0]) &&
    clip(-dy, p0[1] - yMin) &&
    clip(dy, yMax - p0[1])
  ) {
    const ix0 = p0[0] + t0 * dx;
    const iy0 = p0[1] + t0 * dy;
    const ix1 = p0[0] + t1 * dx;
    const iy1 = p0[1] + t1 * dy;
    const mx = 0.5 * (ix0 + ix1);
    const my = 0.5 * (iy0 + iy1);
    const depth = Math.min(mx - xMin, xMax - mx, my - yMin, yMax - my);
    const span = Math.hypot(ix1 - ix0, iy1 - iy0);
    return {
      intersects: true,
      spanPx: span,
      marginPx: -Math.max(0.5, depth),
    };
  }

  // Exact disjoint Euclidean distance between segment [p0, p1] and expanded AABB [xMin..xMax, yMin..yMax]
  const ptDistToBox = (px, py) => {
    const cx = Math.max(xMin, Math.min(px, xMax));
    const cy = Math.max(yMin, Math.min(py, yMax));
    return Math.hypot(px - cx, py - cy);
  };
  const d = Math.min(
    ptDistToBox(p0[0], p0[1]),
    ptDistToBox(p1[0], p1[1]),
    pointToSegmentDist([xMin, yMin], p0, p1),
    pointToSegmentDist([xMax, yMin], p0, p1),
    pointToSegmentDist([xMax, yMax], p0, p1),
    pointToSegmentDist([xMin, yMax], p0, p1)
  );
  return { intersects: false, spanPx: 0, marginPx: d };
}
