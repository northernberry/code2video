// Deterministic 2D/3D relation compiler & solver (R^3 x SO(3), exact R^2 x SO(2) subspace when z=d=rotX=rotY=0).
// Compiles entities, optional declarative camera, drivers, events, and 5 orthogonal relations (attach, align, span, couple, reach)
// in a deterministic forward pass (with same-frame event fixed-point convergence) into an O(1) seekable frame table.

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})?$/;
const TRACE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TIME_EXPR_RE = /^([A-Za-z][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})?)(?:\+(\d+))?$/;
const STD_ANCHORS = {
  topLeft: [0, 0, 0.5], top: [0.5, 0, 0.5], topRight: [1, 0, 0.5],
  left: [0, 0.5, 0.5], center: [0.5, 0.5, 0.5], right: [1, 0.5, 0.5],
  bottomLeft: [0, 1, 0.5], bottom: [0.5, 1, 0.5], bottomRight: [1, 1, 0.5],
  front: [0.5, 0.5, 1], back: [0.5, 0.5, 0],
};
const PROPS = new Set(['x', 'y', 'z', 'w', 'h', 'd', 'rotation', 'rotX', 'rotY']);
const CAM_PROPS = new Set(['position.x', 'position.y', 'position.z', 'target.x', 'target.y', 'target.z', 'fov']);
const ATTACH_MODES = new Set(['rigid', 'pin']);
const ATTACH_LAYERS = new Set(['front', 'behind']);
const ALIGN_MODES = new Set(['exact', 'min', 'max']);
const ALIGN_AXES = new Set(['x', 'y', 'z', 'xy', 'xz', 'yz', 'xyz']);
const SPAN_MODES = new Set(['exact', 'compress', 'stretch']);
const SPAN_AXES = new Set(['x', 'y', 'z']);
const SPAN_SIDES = new Set(['start', 'end']);
const SPAN_CROSS = new Set(['center', 'start', 'end']);
const REACH_BENDS = new Set(['cw', 'ccw', 'down', 'up']);
const REACH_PLANES = new Set(['xy', 'xz', 'yz', 'vertical3d']);
const CONTACT_AXES = new Set(['x', 'y', 'z', 'xy', 'xz', 'yz', 'xyz']);
const EASINGS = new Set(['linear', 'easeIn', 'easeOut', 'easeInOut']);
const EPS = 1e-6;

function rigError(code, message, detail = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.detail = detail;
  return err;
}

function parseRef(ref, entities) {
  if (typeof ref !== 'string') throw rigError('C2V_RIG_SCHEMA', `Invalid reference: ${ref}`);
  const idx = ref.lastIndexOf('.');
  if (idx <= 0 || idx === ref.length - 1) throw rigError('C2V_RIG_SCHEMA', `Expected entity.anchor or entity.prop: ${ref}`);
  const entity = ref.slice(0, idx);
  const member = ref.slice(idx + 1);
  if (!entities.has(entity)) throw rigError('C2V_RIG_SCHEMA', `Unknown entity in reference: ${ref}`);
  return { entity, member };
}

function localAnchor(entSpec, name, w, h, d = 0) {
  if (Object.hasOwn(STD_ANCHORS, name)) {
    const [u, v, wn] = STD_ANCHORS[name];
    return { lx: u * w, ly: v * h, lz: wn * d };
  }
  const custom = entSpec.anchors?.[name];
  if (!custom) throw rigError('C2V_RIG_SCHEMA', `Unknown anchor ${entSpec.id}.${name}`);
  if (Number.isFinite(custom.u) && Number.isFinite(custom.v)) {
    const wn = Number.isFinite(custom.w) ? custom.w : 0.5;
    return { lx: custom.u * w, ly: custom.v * h, lz: wn * d };
  }
  if (Number.isFinite(custom.dx) && Number.isFinite(custom.dy)) {
    const sx = entSpec.rest.w > 0 ? w / entSpec.rest.w : 1;
    const sy = entSpec.rest.h > 0 ? h / entSpec.rest.h : 1;
    const sz = entSpec.rest.d > 0 ? d / entSpec.rest.d : 1;
    const dz = Number.isFinite(custom.dz) ? custom.dz : 0;
    return custom.rigid
      ? { lx: custom.dx, ly: custom.dy, lz: dz }
      : { lx: custom.dx * sx, ly: custom.dy * sy, lz: dz * sz };
  }
  throw rigError('C2V_RIG_SCHEMA', `Anchor ${entSpec.id}.${name} must define {u,v[,w]} or {dx,dy[,dz]}`);
}

// Unified SO(3) rotation matching Three.js default intrinsic Euler('XYZ') (= matrix R_x * R_y * R_z, so R_z -> R_y -> R_x on column vector).
// Degenerates bit-identically to exact 2D rotation when rotX === 0 && rotY === 0.
function eulerXYZToMat3(rotXDeg = 0, rotYDeg = 0, rotZDeg = 0) {
  const rx = (rotXDeg * Math.PI) / 180;
  const ry = (rotYDeg * Math.PI) / 180;
  const rz = (-rotZDeg * Math.PI) / 180;
  const c1 = Math.cos(rx), s1 = Math.sin(rx);
  const c2 = Math.cos(ry), s2 = Math.sin(ry);
  const c3 = Math.cos(rz), s3 = Math.sin(rz);
  return [
    c2 * c3, -c2 * s3, s2,
    c1 * s3 + s1 * s2 * c3, c1 * c3 - s1 * s2 * s3, -s1 * c2,
    s1 * s3 - c1 * s2 * c3, s1 * c3 + c1 * s2 * s3, c1 * c2,
  ];
}

function mat3Mul(a, b) {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function mat3ToEulerXYZDeg(m) {
  const m02 = Math.max(-1, Math.min(1, m[2]));
  const ry = Math.asin(m02);
  let rx, rz;
  if (Math.abs(m02) < 0.9999999) {
    rx = Math.atan2(-m[5], m[8]);
    rz = Math.atan2(-m[1], m[0]);
  } else {
    rx = Math.atan2(m[7], m[4]);
    rz = 0;
  }
  const toDeg = 180 / Math.PI;
  const z0 = v => (Math.abs(v) < 1e-12 ? 0 : v);
  return {
    rotX: z0(rx * toDeg),
    rotY: z0(ry * toDeg),
    rotation: z0(-rz * toDeg),
  };
}

function composeEulerXYZ(rx1 = 0, ry1 = 0, rz1 = 0, rx2 = 0, ry2 = 0, rz2 = 0) {
  if (!rx1 && !ry1 && !rx2 && !ry2) {
    return { rotX: 0, rotY: 0, rotation: rz1 + rz2 };
  }
  if (!rx2 && !ry2 && !rz2) return { rotX: rx1, rotY: ry1, rotation: rz1 };
  if (!rx1 && !ry1 && !rz1) return { rotX: rx2, rotY: ry2, rotation: rz2 };
  return mat3ToEulerXYZDeg(mat3Mul(eulerXYZToMat3(rx1, ry1, rz1), eulerXYZToMat3(rx2, ry2, rz2)));
}

function rotateOffset3D(dx, dy, dz, rotXDeg = 0, rotYDeg = 0, rotZDeg = 0) {
  if (!rotXDeg && !rotYDeg) {
    if (!rotZDeg) return { dx, dy, dz };
    const rad = (rotZDeg * Math.PI) / 180;
    const c = Math.cos(rad), s = Math.sin(rad);
    return { dx: dx * c - dy * s, dy: dx * s + dy * c, dz };
  }
  const m = eulerXYZToMat3(rotXDeg, rotYDeg, rotZDeg);
  const X = dx, Y = -dy, Z = dz;
  const X3 = m[0] * X + m[1] * Y + m[2] * Z;
  const Y3 = m[3] * X + m[4] * Y + m[5] * Z;
  const Z3 = m[6] * X + m[7] * Y + m[8] * Z;
  return { dx: X3, dy: -Y3, dz: Z3 };
}

function rotateOffset3DInverse(dx, dy, dz, rotXDeg = 0, rotYDeg = 0, rotZDeg = 0) {
  if (!rotXDeg && !rotYDeg) {
    if (!rotZDeg) return { dx, dy, dz };
    const rad = (-rotZDeg * Math.PI) / 180;
    const c = Math.cos(rad), s = Math.sin(rad);
    return { dx: dx * c - dy * s, dy: dx * s + dy * c, dz };
  }
  const m = eulerXYZToMat3(rotXDeg, rotYDeg, rotZDeg);
  const X = dx, Y = -dy, Z = dz;
  // Orthogonal transpose R^T
  const X3 = m[0] * X + m[3] * Y + m[6] * Z;
  const Y3 = m[1] * X + m[4] * Y + m[7] * Z;
  const Z3 = m[2] * X + m[5] * Y + m[8] * Z;
  return { dx: X3, dy: -Y3, dz: Z3 };
}

function worldAnchor(entSpec, pose, name) {
  const pz = pose.z ?? 0;
  const pd = pose.d ?? 0;
  const rx = pose.rotX ?? 0;
  const ry = pose.rotY ?? 0;
  const rz = pose.rotation ?? 0;
  const { lx, ly, lz } = localAnchor(entSpec, name, pose.w, pose.h, pd);
  if (!rz && !rx && !ry) return { x: pose.x + lx, y: pose.y + ly, z: pz + lz };
  const pivotName = entSpec.pivot ?? 'center';
  const { lx: px, ly: py, lz: pzLoc } = localAnchor(entSpec, pivotName, pose.w, pose.h, pd);
  const r = rotateOffset3D(lx - px, ly - py, lz - pzLoc, rx, ry, rz);
  return {
    x: pose.x + px + r.dx,
    y: pose.y + py + r.dy,
    z: pz + pzLoc + r.dz,
  };
}

function poseBounds(entSpec, pose) {
  const pz = pose.z ?? 0;
  const pd = pose.d ?? 0;
  const rx = pose.rotX ?? 0;
  const ry = pose.rotY ?? 0;
  const rz = pose.rotation ?? 0;
  if (!rz && !rx && !ry) {
    return { x0: pose.x, x1: pose.x + pose.w, y0: pose.y, y1: pose.y + pose.h, z0: pz, z1: pz + pd };
  }
  if (!rx && !ry) {
    const corners = [
      worldAnchor(entSpec, pose, 'topLeft'),
      worldAnchor(entSpec, pose, 'topRight'),
      worldAnchor(entSpec, pose, 'bottomLeft'),
      worldAnchor(entSpec, pose, 'bottomRight'),
    ];
    return {
      x0: Math.min(corners[0].x, corners[1].x, corners[2].x, corners[3].x),
      x1: Math.max(corners[0].x, corners[1].x, corners[2].x, corners[3].x),
      y0: Math.min(corners[0].y, corners[1].y, corners[2].y, corners[3].y),
      y1: Math.max(corners[0].y, corners[1].y, corners[2].y, corners[3].y),
      z0: pz,
      z1: pz + pd,
    };
  }
  const pivotName = entSpec.pivot ?? 'center';
  const { lx: px, ly: py, lz: pzLoc } = localAnchor(entSpec, pivotName, pose.w, pose.h, pd);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const cx of [0, pose.w]) {
    for (const cy of [0, pose.h]) {
      for (const cz of [0, pd]) {
        const r = rotateOffset3D(cx - px, cy - py, cz - pzLoc, rx, ry, rz);
        const wx = pose.x + px + r.dx;
        const wy = pose.y + py + r.dy;
        const wz = pz + pzLoc + r.dz;
        if (wx < x0) x0 = wx; if (wx > x1) x1 = wx;
        if (wy < y0) y0 = wy; if (wy > y1) y1 = wy;
        if (wz < z0) z0 = wz; if (wz > z1) z1 = wz;
      }
    }
  }
  return { x0, x1, y0, y1, z0, z1 };
}

function boundsOverlapOnAxis(ba, bb, ax, margin = EPS) {
  if (ax === 'x') return Math.min(ba.x1, bb.x1) - Math.max(ba.x0, bb.x0) >= -margin;
  if (ax === 'y') return Math.min(ba.y1, bb.y1) - Math.max(ba.y0, bb.y0) >= -margin;
  return Math.min(ba.z1, bb.z1) - Math.max(ba.z0, bb.z0) >= -margin;
}

function applyEasing(u, mode = 'linear') {
  if (mode === 'easeIn') return u * u;
  if (mode === 'easeOut') return 1 - (1 - u) * (1 - u);
  if (mode === 'easeInOut') return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
  return u;
}

function evalKeys(keys, t, easing = 'linear') {
  if (t <= keys[0][0]) return keys[0][1];
  if (t >= keys.at(-1)[0]) return keys.at(-1)[1];
  const j = keys.findIndex(([k]) => k >= t);
  const [a, x] = keys[j - 1], [b, y, segEase] = keys[j];
  const u = applyEasing((t - a) / (b - a), segEase ?? easing);
  return x + (y - x) * u;
}

function validateAnchorExists(entSpec, anchorName, refDesc) {
  if (Object.hasOwn(STD_ANCHORS, anchorName)) return;
  if (entSpec.anchors && Object.hasOwn(entSpec.anchors, anchorName)) return;
  throw rigError('C2V_RIG_SCHEMA', `Unknown anchor ${entSpec.id}.${anchorName} in ${refDesc}`);
}

function validateRealizes(realizes, ownerDesc) {
  if (realizes === undefined) return;
  if (!Array.isArray(realizes)) {
    throw rigError('C2V_RIG_SCHEMA', `Invalid realizes on ${ownerDesc}: expected array of event IDs`);
  }
  const seen = new Set();
  for (const evId of realizes) {
    if (typeof evId !== 'string' || !TRACE_ID_RE.test(evId)) {
      throw rigError('C2V_RIG_SCHEMA', `Invalid event ID "${evId}" in ${ownerDesc}.realizes`);
    }
    if (seen.has(evId)) {
      throw rigError('C2V_RIG_SCHEMA', `Duplicate event ID "${evId}" in ${ownerDesc}.realizes`);
    }
    seen.add(evId);
  }
}

function parseTimeExpr(expr, events, frames, ownerDesc, allowEndFrames = false) {
  if (Number.isInteger(expr)) {
    const maxF = allowEndFrames ? frames : frames - 1;
    if (expr < 0 || expr > maxF) throw rigError('C2V_RIG_SCHEMA', `Out-of-range frame (${expr}) on ${ownerDesc}`);
    return { frame: expr, event: null, offset: 0 };
  }
  if (typeof expr === 'string') {
    const m = expr.match(TIME_EXPR_RE);
    if (!m || !events.has(m[1])) {
      throw rigError('C2V_RIG_SCHEMA', `Unknown event or invalid time expression "${expr}" on ${ownerDesc}`);
    }
    const offset = m[2] !== undefined ? Number(m[2]) : 0;
    return { frame: null, event: m[1], offset };
  }
  throw rigError('C2V_RIG_SCHEMA', `Invalid time bound on ${ownerDesc}: ${expr}`);
}

function validateWhen(when, events, frames, ownerDesc) {
  if (when === undefined || when === null) return;
  if (!Array.isArray(when) || when.length !== 2) {
    throw rigError('C2V_RIG_SCHEMA', `Invalid when window on ${ownerDesc}: expected [start, end]`);
  }
  const [s, e] = when;
  if (s !== undefined && s !== null) parseTimeExpr(s, events, frames, `${ownerDesc}.when[0]`, true);
  if (e !== undefined && e !== null) parseTimeExpr(e, events, frames, `${ownerDesc}.when[1]`, true);
  if (Number.isInteger(s) && Number.isInteger(e) && s >= e) {
    throw rigError('C2V_RIG_SCHEMA', `Inverted or empty when window [${s}, ${e}) on ${ownerDesc}`);
  }
}

function resolveBound(bound, events, frames, isEnd) {
  if (bound === undefined || bound === null) return isEnd ? frames : 0;
  if (Number.isInteger(bound)) return bound;
  if (typeof bound === 'string') {
    const m = bound.match(TIME_EXPR_RE);
    if (!m || !events.has(m[1])) throw rigError('C2V_RIG_SCHEMA', `Unknown event: ${bound}`);
    const base = events.get(m[1]).resolved;
    if (base === null) return null;
    const val = base + (m[2] !== undefined ? Number(m[2]) : 0);
    return isEnd ? Math.min(frames, val) : val;
  }
  throw rigError('C2V_RIG_SCHEMA', `Invalid time bound: ${bound}`);
}

function resolveKeyVal(v, keyIdx, drv, eSpec, pose, curAttach, entities, poses) {
  if (typeof v === 'number') return v;
  if (v === 'current') {
    if (!drv._currentSnap.has(keyIdx)) drv._currentSnap.set(keyIdx, pose[drv._prop]);
    return drv._currentSnap.get(keyIdx);
  }
  const refSpec = entities.get(v._to.entity);
  const refPose = poses.get(v._to.entity);
  const refPt = worldAnchor(refSpec, refPose, v._to.member);
  const ax = drv._prop;
  const zeroOriginPose = {
    x: 0, y: 0, z: 0,
    w: pose.w, h: pose.h, d: pose.d ?? 0,
    rotation: pose.rotation, rotX: pose.rotX ?? 0, rotY: pose.rotY ?? 0,
  };
  const selfOff = worldAnchor(eSpec, zeroOriginPose, v.selfAnchor ?? 'topLeft')[ax];
  const desiredAnchorPos = refPt[ax] + (v.offset ?? 0);
  if (curAttach?.localMotion) {
    const pSpec = entities.get(curAttach.parent);
    const pPose = poses.get(curAttach.parent);
    const mode = curAttach.mode ?? 'rigid';
    const inheritRot = mode === 'rigid' && curAttach.inheritRotation !== false;
    let effRot = { rotX: pose.rotX ?? 0, rotY: pose.rotY ?? 0, rotation: pose.rotation ?? 0 };
    if (inheritRot) {
      const pPlusOff = composeEulerXYZ(
        pPose.rotX ?? 0, pPose.rotY ?? 0, pPose.rotation ?? 0,
        curAttach.rotXOffset ?? 0, curAttach.rotYOffset ?? 0, curAttach.rotationOffset ?? 0
      );
      effRot = composeEulerXYZ(pPlusOff.rotX, pPlusOff.rotY, pPlusOff.rotation, pose.rotX ?? 0, pose.rotY ?? 0, pose.rotation ?? 0);
    }
    const worldZeroPose = {
      x: 0, y: 0, z: 0,
      w: pose.w, h: pose.h, d: pose.d ?? 0,
      rotation: effRot.rotation, rotX: effRot.rotX, rotY: effRot.rotY,
    };
    const pAnchor = worldAnchor(pSpec, pPose, curAttach.parentAnchor ?? 'center');
    const selfOffVec = worldAnchor(eSpec, worldZeroPose, v.selfAnchor ?? 'topLeft');
    const cAttachOffVec = worldAnchor(eSpec, worldZeroPose, curAttach.childAnchor ?? 'center');
    const dxW = (refPt.x + (ax === 'x' ? (v.offset ?? 0) : 0)) + (cAttachOffVec.x - selfOffVec.x) - pAnchor.x;
    const dyW = (refPt.y + (ax === 'y' ? (v.offset ?? 0) : 0)) + (cAttachOffVec.y - selfOffVec.y) - pAnchor.y;
    const dzW = ((refPt.z ?? 0) + (ax === 'z' ? (v.offset ?? 0) : 0)) + ((cAttachOffVec.z ?? 0) - (selfOffVec.z ?? 0)) - (pAnchor.z ?? 0);
    const localVec = mode === 'rigid'
      ? rotateOffset3DInverse(dxW, dyW, dzW, pPose.rotX ?? 0, pPose.rotY ?? 0, pPose.rotation ?? 0)
      : { dx: dxW, dy: dyW, dz: dzW };
    const axIdx = ax === 'x' ? 0 : ax === 'y' ? 1 : 2;
    const off0 = curAttach.offset?.[axIdx] ?? 0;
    const localCoord = ax === 'x' ? localVec.dx : ax === 'y' ? localVec.dy : localVec.dz;
    return localCoord - off0;
  }
  return desiredAnchorPos - selfOff;
}

function evalDriverKeys(drv, t, eSpec, pose, curAttach, entities, poses) {
  const keys = drv.keys;
  if (t <= keys[0][0]) return resolveKeyVal(keys[0][1], 0, drv, eSpec, pose, curAttach, entities, poses);
  if (t >= keys.at(-1)[0]) return resolveKeyVal(keys.at(-1)[1], keys.length - 1, drv, eSpec, pose, curAttach, entities, poses);
  const j = keys.findIndex(([k]) => k >= t);
  const [a, va] = keys[j - 1], [b, vb, segEase] = keys[j];
  const x = resolveKeyVal(va, j - 1, drv, eSpec, pose, curAttach, entities, poses);
  const y = resolveKeyVal(vb, j, drv, eSpec, pose, curAttach, entities, poses);
  if (j === 1 && Number.isFinite(drv._initVel)) {
    const dt = b - a;
    const u = (t - a) / dt;
    const u2 = u * u;
    const u3 = u2 * u;
    const m0 = drv._initVel * dt;
    let m1 = 0;
    if (keys.length > 2 && segEase !== 'easeOut' && segEase !== 'easeInOut') {
      const [c, vc] = keys[2];
      const z = resolveKeyVal(vc, 2, drv, eSpec, pose, curAttach, entities, poses);
      m1 = ((z - y) / (c - b)) * dt;
    }
    return (2 * u3 - 3 * u2 + 1) * x + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * y + (u3 - u2) * m1;
  }
  const u = applyEasing((t - a) / (b - a), segEase ?? drv.easing ?? 'linear');
  return x + (y - x) * u;
}

function topoSortActive(entityIds, activeDeps, f) {
  const order = [], visiting = new Set(), visited = new Set();
  function visit(id, stack) {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw rigError('C2V_CYCLE', `Relation cycle at frame ${f}: ${[...stack, id].join(' -> ')}`,
        { frame: f, cycle: [...stack, id] });
    }
    visiting.add(id);
    for (const d of activeDeps.get(id)) visit(d, [...stack, id]);
    visiting.delete(id);
    visited.add(id);
    order.push(id);
  }
  for (const id of entityIds) visit(id, []);
  return order;
}

function isWindowActive(when, f, events, frames) {
  const start = resolveBound(when?.[0], events, frames, false);
  const end = resolveBound(when?.[1], events, frames, true);
  if (start === null) return false;
  if (f < start) return false;
  if (end !== null && f >= end) return false;
  return true;
}

function solveAttachPose(childSpec, childPose, rel, parentSpec, parentPose) {
  const mode = rel.mode ?? 'rigid';
  const pAnchor = worldAnchor(parentSpec, parentPose, rel.parentAnchor ?? 'center');
  const [ox0 = 0, oy0 = 0, oz0 = 0] = rel.offset ?? [0, 0, 0];
  // When localMotion is true, childPose.x/y/z act as animated local offset relative to parentAnchor
  const ox = rel.localMotion ? ox0 + childPose.x : ox0;
  const oy = rel.localMotion ? oy0 + childPose.y : oy0;
  const oz = rel.localMotion ? oz0 + (childPose.z ?? 0) : oz0;
  const r = mode === 'rigid'
    ? rotateOffset3D(ox, oy, oz, parentPose.rotX ?? 0, parentPose.rotY ?? 0, parentPose.rotation ?? 0)
    : { dx: ox, dy: oy, dz: oz };
  const targetWorld = { x: pAnchor.x + r.dx, y: pAnchor.y + r.dy, z: pAnchor.z + r.dz };
  const inheritRot = mode === 'rigid' && rel.inheritRotation !== false;
  let rot = childPose.rotation ?? 0;
  let rotX = childPose.rotX ?? 0;
  let rotY = childPose.rotY ?? 0;
  if (inheritRot) {
    const pPlusOff = composeEulerXYZ(
      parentPose.rotX ?? 0, parentPose.rotY ?? 0, parentPose.rotation ?? 0,
      rel.rotXOffset ?? 0, rel.rotYOffset ?? 0, rel.rotationOffset ?? 0
    );
    const finalRot = rel.localMotion
      ? composeEulerXYZ(pPlusOff.rotX, pPlusOff.rotY, pPlusOff.rotation, childPose.rotX ?? 0, childPose.rotY ?? 0, childPose.rotation ?? 0)
      : pPlusOff;
    rot = finalRot.rotation;
    rotX = finalRot.rotX;
    rotY = finalRot.rotY;
  }
  const basePose = rel.localMotion
    ? { ...childPose, x: 0, y: 0, z: 0, rotation: rot, rotX, rotY }
    : { ...childPose, rotation: rot, rotX, rotY };
  const cAnchor = worldAnchor(childSpec, basePose, rel.childAnchor ?? 'center');
  basePose.x += targetWorld.x - cAnchor.x;
  basePose.y += targetWorld.y - cAnchor.y;
  basePose.z = (basePose.z ?? 0) + (targetWorld.z - cAnchor.z);
  return basePose;
}

function solveReach(limbId, rel, f, rootPt, targetPt, onUnreachable = null, prevState = null) {
  const L1 = rel.L1, L2 = rel.L2;
  const plane = rel.plane ?? 'xy';
  const rz0 = rootPt.z ?? 0, tz0 = targetPt.z ?? 0;
  const bend = rel.bend ?? 'cw';
  const maxReach = L1 + L2, minReach = Math.abs(L1 - L2);

  if (plane === 'vertical3d') {
    const dx = targetPt.x - rootPt.x;
    const dy = targetPt.y - rootPt.y;
    const dz = tz0 - rz0;
    const horiz = Math.hypot(dx, dz);
    const dist = Math.hypot(horiz, dy);
    if (dist > maxReach + 1e-3 || dist < minReach - 1e-3) {
      const err = rigError('C2V_UNREACHABLE',
        `Limb ${limbId} unreachable (vertical3d) at frame ${f}: dist=${dist.toFixed(2)}px not in [${minReach.toFixed(2)}, ${maxReach.toFixed(2)}]`,
        { frame: f, limb: limbId, relation: rel.id, plane, dist, minReach, maxReach });
      if (!onUnreachable) throw err;
      onUnreachable(err, Math.max(0, dist - maxReach, minReach - dist));
    }
    const atZenith = horiz <= 1e-6;
    const uxH = atZenith ? (prevState?.uxH ?? 1) : dx / horiz;
    const uzH = atZenith ? (prevState?.uzH ?? 0) : dz / horiz;
    const yawDeg = (Math.atan2(uzH, uxH) * 180) / Math.PI;
    let jr, jy;
    if (dist < 1e-6) {
      const sign = (bend === 'ccw' || bend === 'up') ? -1 : 1;
      jr = 0;
      jy = rootPt.y + sign * L1;
    } else {
      const d = Math.min(maxReach, Math.max(minReach, dist));
      const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d);
      const h = Math.sqrt(Math.max(0, L1 * L1 - a * a));
      const ur = horiz / dist, uy = dy / dist;
      const mr = a * ur, my = rootPt.y + a * uy;
      const nr = -uy, ny = ur;
      const jA = { r: mr + nr * h, y: my + ny * h };
      const jB = { r: mr - nr * h, y: my - ny * h };
      let preferred, alt;
      if (bend === 'up') {
        const pickA = Math.abs(jA.y - jB.y) > 1e-6 ? jA.y < jB.y : dy > 0;
        preferred = pickA ? jA : jB;
        alt = pickA ? jB : jA;
      } else if (bend === 'down') {
        const pickA = Math.abs(jA.y - jB.y) > 1e-6 ? jA.y > jB.y : dy <= 0;
        preferred = pickA ? jA : jB;
        alt = pickA ? jB : jA;
      } else if (bend === 'ccw') {
        preferred = jB;
        alt = jA;
      } else {
        preferred = jA;
        alt = jB;
      }
      // Continuous IK branch tracking across zenith/nadir singularities (prevents 180-deg elbow teleport)
      let chosen = preferred;
      if (prevState?.joint) {
        const ptPref = { x: rootPt.x + preferred.r * uxH, y: preferred.y, z: rz0 + preferred.r * uzH };
        const ptAlt = { x: rootPt.x + alt.r * uxH, y: alt.y, z: rz0 + alt.r * uzH };
        const dPref = Math.hypot(ptPref.x - prevState.joint.x, ptPref.y - prevState.joint.y, ptPref.z - prevState.joint.z);
        const dAlt = Math.hypot(ptAlt.x - prevState.joint.x, ptAlt.y - prevState.joint.y, ptAlt.z - prevState.joint.z);
        const endStep = prevState.end
          ? Math.hypot(targetPt.x - prevState.end.x, targetPt.y - prevState.end.y, tz0 - prevState.end.z)
          : 0;
        if (atZenith) {
          chosen = dAlt < dPref ? alt : preferred;
        } else if (dPref > Math.max(40, 4 * endStep) && dAlt < dPref * 0.35 && dAlt <= Math.max(24, 3 * endStep + 8)) {
          chosen = alt;
        }
      }
      jr = chosen.r;
      jy = chosen.y;
    }
    const joint = { x: rootPt.x + jr * uxH, y: jy, z: rz0 + jr * uzH };
    const angle1 = (Math.atan2(jy - rootPt.y, jr) * 180) / Math.PI;
    const angle2 = (Math.atan2(targetPt.y - jy, horiz - jr) * 180) / Math.PI;
    return Object.freeze({
      id: limbId,
      plane,
      root: Object.freeze({ x: rootPt.x, y: rootPt.y, z: rz0 }),
      joint: Object.freeze(joint),
      end: Object.freeze({ x: targetPt.x, y: targetPt.y, z: tz0 }),
      L1, L2, angle1, angle2, yawDeg,
      visible: true,
    });
  }

  const [ax1, ax2, ax3] = plane === 'xz' ? ['x', 'z', 'y'] : plane === 'yz' ? ['y', 'z', 'x'] : ['x', 'y', 'z'];
  const r1 = ax1 === 'z' ? rz0 : rootPt[ax1], r2 = ax2 === 'z' ? rz0 : rootPt[ax2], r3 = ax3 === 'z' ? rz0 : rootPt[ax3];
  const t1 = ax1 === 'z' ? tz0 : targetPt[ax1], t2 = ax2 === 'z' ? tz0 : targetPt[ax2], t3 = ax3 === 'z' ? tz0 : targetPt[ax3];
  const d1 = t1 - r1, d2 = t2 - r2;
  const dist = Math.hypot(d1, d2);
  if (dist > maxReach + 1e-3 || dist < minReach - 1e-3) {
    const err = rigError('C2V_UNREACHABLE',
      `Limb ${limbId} unreachable at frame ${f}: dist=${dist.toFixed(2)}px not in [${minReach.toFixed(2)}, ${maxReach.toFixed(2)}]`,
      { frame: f, limb: limbId, relation: rel.id, plane, dist, minReach, maxReach });
    if (!onUnreachable) throw err;
    onUnreachable(err, Math.max(0, dist - maxReach, minReach - dist));
  }
  let j1, j2, j3;
  if (dist < 1e-6) {
    const sign = (bend === 'ccw' || bend === 'up') ? -1 : 1;
    j1 = r1;
    j2 = r2 + sign * L1;
    j3 = 0.5 * (r3 + t3);
  } else {
    const d = Math.min(maxReach, Math.max(minReach, dist));
    const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, L1 * L1 - a * a));
    const u1 = d1 / dist, u2 = d2 / dist;
    const m1 = r1 + a * u1;
    const m2 = r2 + a * u2;
    const n1 = -u2, n2 = u1;
    const jCw = [m1 + n1 * h, m2 + n2 * h];
    const jCcw = [m1 - n1 * h, m2 - n2 * h];
    let chosen;
    if (bend === 'ccw') chosen = jCcw;
    else if (bend === 'down') chosen = jCw[1] >= jCcw[1] ? jCw : jCcw;
    else if (bend === 'up') chosen = jCw[1] <= jCcw[1] ? jCw : jCcw;
    else chosen = jCw;
    [j1, j2] = chosen;
    j3 = r3 + Math.max(0, Math.min(1, a / dist)) * (t3 - r3);
  }
  const joint = { [ax1]: j1, [ax2]: j2, [ax3]: j3 };
  const angle1 = (Math.atan2(j2 - r2, j1 - r1) * 180) / Math.PI;
  const angle2 = (Math.atan2(t2 - j2, t1 - j1) * 180) / Math.PI;
  return Object.freeze({
    id: limbId,
    plane,
    root: Object.freeze({ x: rootPt.x, y: rootPt.y, z: rz0 }),
    joint: Object.freeze({ x: joint.x, y: joint.y, z: joint.z }),
    end: Object.freeze({ x: targetPt.x, y: targetPt.y, z: tz0 }),
    L1, L2, angle1, angle2,
    visible: true,
  });
}

function freezeEntityFrame(spec, pose, state, visible, managedSet, layer = null) {
  const anchors = Object.create(null);
  for (const name of Object.keys(STD_ANCHORS)) anchors[name] = Object.freeze(worldAnchor(spec, pose, name));
  for (const name of Object.keys(spec.anchors ?? {})) anchors[name] = Object.freeze(worldAnchor(spec, pose, name));
  const pivotName = spec.pivot ?? 'center';
  const pd = pose.d ?? 0;
  const pz = pose.z ?? 0;
  const pivotLocal = localAnchor(spec, pivotName, pose.w, pose.h, pd);
  const pivotWorld = { x: pose.x + pivotLocal.lx, y: pose.y + pivotLocal.ly, z: pz + pivotLocal.lz };
  const cleanRot = v => (Math.abs(v ?? 0) < 1e-6 ? 0 : v);
  const rotation = cleanRot(pose.rotation);
  const rotX = cleanRot(pose.rotX);
  const rotY = cleanRot(pose.rotY);
  const restObj = spec.rest.d > 0
    ? Object.freeze({ w: spec.rest.w, h: spec.rest.h, d: spec.rest.d })
    : Object.freeze({ w: spec.rest.w, h: spec.rest.h });
  return Object.freeze({
    x: pose.x, y: pose.y, z: pz,
    w: pose.w, h: pose.h, d: pd,
    rest: restObj,
    point: spec.point,
    scaleX: spec.rest.w > 0 ? pose.w / spec.rest.w : 1,
    scaleY: spec.rest.h > 0 ? pose.h / spec.rest.h : 1,
    scaleZ: spec.rest.d > 0 ? pd / spec.rest.d : 1,
    rotation,
    rotX,
    rotY,
    pivotLocal: Object.freeze(pivotLocal),
    pivotWorld: Object.freeze(pivotWorld),
    anchors: Object.freeze(anchors),
    state,
    visible,
    layer,
    managed: Object.freeze([...managedSet].sort()),
  });
}

function createDiagCollector() {
  const map = new Map();
  const add = (key, err, frame = null, severity = 0) => {
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        code: err.code ?? 'C2V_RIG_ERROR',
        message: err.message,
        firstFrame: frame,
        lastFrame: frame,
        peakFrame: frame,
        count: 1,
        detail: err.detail ?? {},
        _peakSeverity: severity,
      });
    } else {
      existing.count += 1;
      if (frame !== null && (existing.lastFrame === null || frame > existing.lastFrame)) {
        existing.lastFrame = frame;
      }
      if (severity > existing._peakSeverity) {
        existing._peakSeverity = severity;
        existing.peakFrame = frame;
        existing.message = err.message;
        existing.detail = err.detail ?? {};
      }
    }
  };
  const toArray = () => [...map.values()].map(({ _peakSeverity, ...d }) => d);
  return { add, has: key => map.has(key), size: () => map.size, toArray };
}

function compileRigCore(spec, { collectDiagnostics = false, diag = null } = {}) {
  const recordDiag = (key, err, frame = null, severity = 0) => {
    if (!collectDiagnostics) throw err;
    diag.add(key, err, frame, severity);
  };
  if (!spec || typeof spec !== 'object') throw rigError('C2V_RIG_SCHEMA', 'Rig spec must be an object');
  const frames = spec.frames;
  const fps = spec.fps ?? 30;
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > 14400) throw rigError('C2V_RIG_SCHEMA', 'Invalid frames');
  if (!Number.isFinite(fps) || fps <= 0) throw rigError('C2V_RIG_SCHEMA', 'Invalid fps');

  // Optional top-level L1->L2 traceability metadata: unmanaged events (does not alter solver physics/math)
  if (spec.unmanaged !== undefined) {
    if (!Array.isArray(spec.unmanaged)) {
      throw rigError('C2V_RIG_SCHEMA', 'spec.unmanaged must be an array of { event, reason }');
    }
    const seenUnmanaged = new Set();
    for (let i = 0; i < spec.unmanaged.length; i++) {
      const item = spec.unmanaged[i];
      if (!item || typeof item !== 'object' || typeof item.event !== 'string' || !TRACE_ID_RE.test(item.event) ||
          typeof item.reason !== 'string' || !item.reason.trim()) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid unmanaged entry at index ${i}: expected { event, reason }`);
      }
      if (seenUnmanaged.has(item.event)) {
        throw rigError('C2V_RIG_SCHEMA', `Duplicate unmanaged event declaration: ${item.event}`);
      }
      seenUnmanaged.add(item.event);
    }
  }

  // 1. Entities
  const entities = new Map();
  for (const e of spec.entities ?? []) {
    if (!e || !ID_RE.test(e.id ?? '') || entities.has(e.id)) throw rigError('C2V_RIG_SCHEMA', `Invalid or duplicate entity: ${e?.id}`);
    if (e.point !== undefined && typeof e.point !== 'boolean') {
      throw rigError('C2V_RIG_SCHEMA', `Invalid point flag on entity ${e.id}: expected boolean`);
    }
    const w = e.rest?.w ?? 0, h = e.rest?.h ?? 0, d = e.rest?.d ?? 0;
    if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(d) || w < 0 || h < 0 || d < 0) {
      throw rigError('C2V_RIG_SCHEMA', `Invalid rest size: ${e.id}`);
    }
    if (e.point === true && (w > 0 || h > 0 || d > 0)) {
      throw rigError('C2V_RIG_SCHEMA', `Point entity ${e.id} must have zero rest size (got {w:${w}, h:${h}, d:${d}})`);
    }
    const isPoint = Boolean(e.point || (w === 0 && h === 0 && d === 0));
    entities.set(e.id, {
      id: e.id,
      rest: { w, h, d },
      point: isPoint,
      x: Number.isFinite(e.x) ? e.x : 0,
      y: Number.isFinite(e.y) ? e.y : 0,
      z: Number.isFinite(e.z) ? e.z : 0,
      rotation: Number.isFinite(e.rotation) ? e.rotation : 0,
      rotX: Number.isFinite(e.rotX) ? e.rotX : 0,
      rotY: Number.isFinite(e.rotY) ? e.rotY : 0,
      pivot: e.pivot ?? 'center',
      anchors: e.anchors ?? {},
      state: e.state ?? null,
      visible: e.visible !== false,
    });
  }

  // 2. Events (at, on_contact, on_release, after)
  const events = new Map();
  for (const ev of spec.events ?? []) {
    if (!ev || !ID_RE.test(ev.id ?? '') || events.has(ev.id)) throw rigError('C2V_RIG_SCHEMA', `Invalid or duplicate event: ${ev?.id}`);
    validateRealizes(ev.realizes, `event ${ev.id}`);
    const kinds = ['at', 'on_contact', 'on_release', 'after'].filter(k => ev[k] !== undefined);
    if (kinds.length !== 1) throw rigError('C2V_RIG_SCHEMA', `Event ${ev.id} must define exactly one of at, on_contact, on_release, after`);
    if (ev.at !== undefined && (!Number.isInteger(ev.at) || ev.at < 0 || ev.at >= frames)) {
      throw rigError('C2V_RIG_SCHEMA', `Event ${ev.id} frame outside [0, ${frames})`);
    }
    if (ev.on_contact) {
      parseRef(ev.on_contact.a, entities);
      parseRef(ev.on_contact.b, entities);
      if (ev.on_contact.axis !== undefined && !CONTACT_AXES.has(ev.on_contact.axis)) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid on_contact axis "${ev.on_contact.axis}" in event ${ev.id}`);
      }
    }
    if (ev.after !== undefined) {
      if (!ev.after || typeof ev.after !== 'object' || typeof ev.after.event !== 'string' ||
          !Number.isInteger(ev.after.frames) || ev.after.frames < 0) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid after spec in event ${ev.id}: expected { event, frames >= 0 }`);
      }
    }
    events.set(ev.id, { spec: ev, resolved: ev.at ?? null, initialSign: null, contactClamp: null });
  }
  for (const ev of events.values()) {
    if (ev.spec.on_contact?.when !== undefined) validateWhen(ev.spec.on_contact.when, events, frames, `event ${ev.spec.id}`);
    if (ev.spec.after && !events.has(ev.spec.after.event)) {
      throw rigError('C2V_RIG_SCHEMA', `Unknown source event "${ev.spec.after.event}" in after event ${ev.spec.id}`);
    }
  }
  // Check cycles across after-event chains
  const evVisited = new Set(), evVisiting = new Set();
  function checkEventCycle(eid, stack) {
    if (evVisited.has(eid)) return;
    if (evVisiting.has(eid)) throw rigError('C2V_CYCLE', `Event after cycle: ${[...stack, eid].join(' -> ')}`, { cycle: [...stack, eid] });
    evVisiting.add(eid);
    const src = events.get(eid).spec.after?.event;
    if (src) checkEventCycle(src, [...stack, eid]);
    evVisiting.delete(eid);
    evVisited.add(eid);
  }
  for (const eid of events.keys()) checkEventCycle(eid, []);

  function propagateAfterEvents() {
    let changed = false;
    let more = true;
    while (more) {
      more = false;
      for (const ev of events.values()) {
        if (ev.resolved !== null || !ev.spec.after) continue;
        const src = events.get(ev.spec.after.event);
        if (src.resolved !== null) {
          const t = src.resolved + ev.spec.after.frames;
          if (t >= 0 && t < frames) {
            ev.resolved = t;
            changed = true;
            more = true;
          }
        }
      }
    }
    return changed;
  }
  propagateAfterEvents();

  // 3. Relations (window-aware DAG validated per frame so non-overlapping directional handoffs work cleanly)
  const entityIds = [...entities.keys()];
  const relations = [];
  const reachRels = [];
  const limbIds = [];
  const limbSet = new Set();
  const relById = new Map();

  for (const r of spec.relations ?? []) {
    if (!r || !ID_RE.test(r.id ?? '') || relById.has(r.id)) throw rigError('C2V_RIG_SCHEMA', `Invalid or duplicate relation: ${r?.id}`);
    validateRealizes(r.realizes, `relation ${r.id}`);
    validateWhen(r.when, events, frames, `relation ${r.id}`);
    const rel = { ...r };
    if (rel.type === 'attach') {
      if (!entities.has(rel.child) || !entities.has(rel.parent)) throw rigError('C2V_RIG_SCHEMA', `Unknown entity in attach ${rel.id}`);
      if (rel.child === rel.parent) throw rigError('C2V_CYCLE', `Self-dependency on ${rel.child} via ${rel.id}`, { entity: rel.child, relation: rel.id });
      if (rel.mode !== undefined && !ATTACH_MODES.has(rel.mode)) throw rigError('C2V_RIG_SCHEMA', `Invalid attach mode "${rel.mode}" in ${rel.id}`);
      if (rel.layer !== undefined && !ATTACH_LAYERS.has(rel.layer)) throw rigError('C2V_RIG_SCHEMA', `Invalid attach layer "${rel.layer}" in ${rel.id}`);
      rel._targetEntity = rel.child;
      rel._deps = [rel.parent];
    } else if (rel.type === 'align') {
      const t = parseRef(rel.target, entities);
      const ref = parseRef(rel.ref, entities);
      if (t.entity === ref.entity) throw rigError('C2V_CYCLE', `Self-dependency on ${t.entity} via ${rel.id}`, { entity: t.entity, relation: rel.id });
      if (rel.mode !== undefined && !ALIGN_MODES.has(rel.mode)) throw rigError('C2V_RIG_SCHEMA', `Invalid align mode "${rel.mode}" in ${rel.id}`);
      if (rel.axes !== undefined && !ALIGN_AXES.has(rel.axes)) throw rigError('C2V_RIG_SCHEMA', `Invalid align axes "${rel.axes}" in ${rel.id}`);
      rel._target = t; rel._ref = ref; rel._targetEntity = t.entity;
      rel._deps = [ref.entity];
    } else if (rel.type === 'span') {
      if (!entities.has(rel.entity)) throw rigError('C2V_RIG_SCHEMA', `Unknown entity in span ${rel.id}`);
      if (!SPAN_AXES.has(rel.axis)) throw rigError('C2V_RIG_SCHEMA', `Invalid axis in span ${rel.id}`);
      const spanEnt = entities.get(rel.entity);
      const mainDim = rel.axis === 'y' ? 'h' : rel.axis === 'z' ? 'd' : 'w';
      if (!(spanEnt.rest[mainDim] > 0)) {
        throw rigError('C2V_RIG_SCHEMA',
          `Span ${rel.id} requires entity ${rel.entity} to have positive rest.${mainDim} (got ${spanEnt.rest[mainDim]})`,
          { relation: rel.id, entity: rel.entity, axis: rel.axis, rest: spanEnt.rest });
      }
      if (rel.mode !== undefined && !SPAN_MODES.has(rel.mode)) throw rigError('C2V_RIG_SCHEMA', `Invalid span mode "${rel.mode}" in ${rel.id}`);
      if (rel.anchorSide !== undefined && !SPAN_SIDES.has(rel.anchorSide)) throw rigError('C2V_RIG_SCHEMA', `Invalid anchorSide "${rel.anchorSide}" in ${rel.id}`);
      if (rel.crossAnchor !== undefined && !SPAN_CROSS.has(rel.crossAnchor)) throw rigError('C2V_RIG_SCHEMA', `Invalid crossAnchor "${rel.crossAnchor}" in ${rel.id}`);
      const parseSpanEnd = (refStr) => {
        if (typeof refStr === 'string' && refStr.startsWith('self.')) {
          const member = refStr.slice(5);
          validateAnchorExists(entities.get(rel.entity), member, `span ${rel.id}`);
          return { entity: rel.entity, member, isSelf: true };
        }
        const p = parseRef(refStr, entities);
        validateAnchorExists(entities.get(p.entity), p.member, `span ${rel.id}`);
        return { ...p, isSelf: p.entity === rel.entity };
      };
      const s = parseSpanEnd(rel.startAnchor);
      const e = parseSpanEnd(rel.endAnchor);
      if (s.isSelf && e.isSelf) {
        throw rigError('C2V_RIG_SCHEMA', `Span ${rel.id} cannot self-anchor both startAnchor and endAnchor`);
      }
      rel._start = s; rel._end = e; rel._targetEntity = rel.entity;
      rel._deps = [s, e].filter(x => !x.isSelf).map(x => x.entity);
    } else if (rel.type === 'couple') {
      const t = parseRef(rel.target, entities);
      const s = parseRef(rel.source, entities);
      if (t.entity === s.entity) throw rigError('C2V_CYCLE', `Self-dependency on ${t.entity} via ${rel.id}`, { entity: t.entity, relation: rel.id });
      if (!PROPS.has(t.member) || !PROPS.has(s.member)) throw rigError('C2V_RIG_SCHEMA', `Invalid couple property in ${rel.id}`);
      if (!Number.isFinite(rel.gain) || rel.gain === 0) throw rigError('C2V_RIG_SCHEMA', `Invalid gain in couple ${rel.id}`);
      if (rel.refFrame !== undefined) {
        parseTimeExpr(rel.refFrame, events, frames, `couple ${rel.id}.refFrame`, false);
      }
      rel._target = t; rel._source = s; rel._targetEntity = t.entity;
      rel._deps = [s.entity];
    } else if (rel.type === 'reach') {
      if (!ID_RE.test(rel.limb ?? '')) throw rigError('C2V_RIG_SCHEMA', `Invalid limb id in reach ${rel.id}`);
      if (!Number.isFinite(rel.L1) || !Number.isFinite(rel.L2) || rel.L1 <= 0 || rel.L2 <= 0) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid segment lengths L1/L2 in reach ${rel.id}`);
      }
      if (rel.bend !== undefined && !REACH_BENDS.has(rel.bend)) throw rigError('C2V_RIG_SCHEMA', `Invalid reach bend "${rel.bend}" in ${rel.id}`);
      if (rel.plane !== undefined && !REACH_PLANES.has(rel.plane)) throw rigError('C2V_RIG_SCHEMA', `Invalid reach plane "${rel.plane}" in ${rel.id}`);
      rel._root = parseRef(rel.rootAnchor, entities);
      rel._target = parseRef(rel.targetAnchor, entities);
      reachRels.push(rel);
      if (!limbSet.has(rel.limb)) { limbSet.add(rel.limb); limbIds.push(rel.limb); }
      relById.set(rel.id, rel);
      continue;
    } else {
      throw rigError('C2V_RIG_SCHEMA', `Unsupported relation type: ${rel.type}`);
    }
    relations.push(rel);
    relById.set(rel.id, rel);
  }

  // Validate on_release references
  for (const ev of events.values()) {
    if (ev.spec.on_release !== undefined && !relById.has(ev.spec.on_release)) {
      throw rigError('C2V_RIG_SCHEMA', `on_release references unknown relation: ${ev.spec.on_release}`);
    }
  }

  // 4. Drivers (supports literal numbers or anchor-referenced targets { to, selfAnchor?, offset? } on x/y)
  const driversByEntity = new Map(entityIds.map(id => [id, []]));
  const allDrivers = [];
  const driverIds = new Set();
  for (const d of spec.drivers ?? []) {
    if (!d || !ID_RE.test(d.id ?? '') || driverIds.has(d.id)) throw rigError('C2V_RIG_SCHEMA', `Invalid or duplicate driver: ${d?.id}`);
    driverIds.add(d.id);
    validateRealizes(d.realizes, `driver ${d.id}`);
    validateWhen(d.when, events, frames, `driver ${d.id}`);
    const { entity, member } = parseRef(d.target, entities);
    if (!PROPS.has(member)) throw rigError('C2V_RIG_SCHEMA', `Invalid driver target property: ${d.target}`);
    const kind = d.kind ?? 'keyframes';
    const targetDeps = new Set();
    let parsedKeys = null;
    if (kind === 'keyframes') {
      if (d.easing !== undefined && !EASINGS.has(d.easing)) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid easing "${d.easing}" in driver ${d.id}`);
      }
      if (d.initialVelocity !== undefined) {
        const validInitVel = d.initialVelocity === 'inherit' || Number.isFinite(d.initialVelocity);
        if (!validInitVel) {
          throw rigError('C2V_RIG_SCHEMA', `Invalid initialVelocity "${d.initialVelocity}" in driver ${d.id}: expected "inherit" or finite number`);
        }
        if (!Array.isArray(d.keys) || d.keys.length < 2) {
          throw rigError('C2V_RIG_SCHEMA', `initialVelocity requires at least 2 keyframes in driver ${d.id}`);
        }
      }
      if (!Array.isArray(d.keys) || !d.keys.length) throw rigError('C2V_RIG_SCHEMA', `Empty keys in driver ${d.id}`);
      parsedKeys = [];
      for (let i = 0; i < d.keys.length; i++) {
        const k = d.keys[i];
        if (!Array.isArray(k) || (k.length !== 2 && k.length !== 3) || !Number.isFinite(k[0])) {
          throw rigError('C2V_RIG_SCHEMA', `Bad keyframe in driver ${d.id}`);
        }
        const segEase = k.length === 3 ? k[2] : undefined;
        if (segEase !== undefined && !EASINGS.has(segEase)) {
          throw rigError('C2V_RIG_SCHEMA', `Invalid segment easing "${segEase}" in driver ${d.id}`);
        }
        if (i > 0 && k[0] <= d.keys[i - 1][0]) throw rigError('C2V_RIG_SCHEMA', `Non-ascending keyframes in driver ${d.id}`);
        if (d.startEvent === undefined && (k[0] < 0 || k[0] > frames)) throw rigError('C2V_RIG_SCHEMA', `Keyframe out of range in driver ${d.id}`);
        const rawV = k[1];
        if (Number.isFinite(rawV)) {
          parsedKeys.push(segEase ? [k[0], rawV, segEase] : [k[0], rawV]);
        } else if (rawV === 'current') {
          if (d.relative) throw rigError('C2V_RIG_SCHEMA', `"current" keyframe cannot be combined with relative: true (${d.id})`);
          parsedKeys.push(segEase ? [k[0], 'current', segEase] : [k[0], 'current']);
        } else if (rawV && typeof rawV === 'object' && typeof rawV.to === 'string') {
          if (member !== 'x' && member !== 'y' && member !== 'z') {
            throw rigError('C2V_RIG_SCHEMA', `Anchor target keyframe only allowed on x/y/z drivers (${d.id})`);
          }
          if (d.relative) {
            throw rigError('C2V_RIG_SCHEMA', `Anchor target keyframe cannot be combined with relative: true (${d.id})`);
          }
          const toRef = parseRef(rawV.to, entities);
          if (toRef.entity === entity) throw rigError('C2V_CYCLE', `Self-dependency in driver ${d.id} targeting ${rawV.to}`);
          validateAnchorExists(entities.get(toRef.entity), toRef.member, `driver ${d.id}`);
          if (rawV.selfAnchor !== undefined) validateAnchorExists(entities.get(entity), rawV.selfAnchor, `driver ${d.id}`);
          if (rawV.offset !== undefined && !Number.isFinite(rawV.offset)) {
            throw rigError('C2V_RIG_SCHEMA', `Non-finite anchor target offset in driver ${d.id}`);
          }
          targetDeps.add(toRef.entity);
          const targetSpec = { _to: toRef, selfAnchor: rawV.selfAnchor, offset: rawV.offset ?? 0 };
          parsedKeys.push(segEase ? [k[0], targetSpec, segEase] : [k[0], targetSpec]);
        } else {
          throw rigError('C2V_RIG_SCHEMA', `Bad keyframe value in driver ${d.id}`);
        }
      }
    } else if (kind === 'damped_spring') {
      const amp = d.amp ?? 0;
      if (!Number.isFinite(amp) || !Number.isFinite(d.freqHz) || !Number.isFinite(d.decay) || d.freqHz <= 0 || d.decay < 0) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid damped_spring parameters in ${d.id}`);
      }
    } else {
      throw rigError('C2V_RIG_SCHEMA', `Unknown driver kind: ${kind}`);
    }
    if (d.startEvent !== undefined) parseTimeExpr(d.startEvent, events, frames, `driver ${d.id}.startEvent`, false);
    if (d.stopEvent !== undefined) parseTimeExpr(d.stopEvent, events, frames, `driver ${d.id}.stopEvent`, true);
    const drvObj = {
      ...d,
      kind,
      amp: d.amp ?? 0,
      keys: parsedKeys ?? d.keys,
      _entity: entity,
      _prop: member,
      _targetDeps: [...targetDeps],
      _prevRelVal: 0,
      _lastEvalVal: null,
      _frozenStopVal: null,
      _releaseDelta: undefined,
      _releaseAnchorSide: undefined,
      _releaseCrossAnchor: undefined,
      _initVel: undefined,
      _currentSnap: new Map(),
    };
    driversByEntity.get(entity).push(drvObj);
    allDrivers.push(drvObj);
  }

  // Map stopEvent base event id -> list of stopping drivers for contact-plane overshoot clamping & target freezing
  // Equivalent zero-offset expressions like "hit+0" register identically to "hit".
  const stopDriversByEvent = new Map();
  const stopEventBaseId = (expr) => {
    if (typeof expr !== 'string') return null;
    const m = expr.match(TIME_EXPR_RE);
    if (m && (m[2] === undefined || Number(m[2]) === 0)) return m[1];
    return null;
  };
  for (const drv of allDrivers) {
    const baseId = stopEventBaseId(drv.stopEvent);
    if (baseId) {
      if (!stopDriversByEvent.has(baseId)) stopDriversByEvent.set(baseId, []);
      stopDriversByEvent.get(baseId).push(drv);
    }
  }

  // Group relations by target entity & reach relations by limb
  const relsByEntity = new Map(entityIds.map(id => [id, []]));
  for (const r of relations) relsByEntity.get(r._targetEntity).push(r);
  const reachByLimb = new Map(limbIds.map(id => [id, []]));
  for (const r of reachRels) reachByLimb.get(r.limb).push(r);

  // State transitions (support absolute frame, eventId, or "eventId+offset")
  const stateChanges = (spec.stateChanges ?? []).map((sc, idx) => {
    if (!entities.has(sc.target)) throw rigError('C2V_RIG_SCHEMA', `Unknown entity in stateChange: ${sc.target}`);
    validateRealizes(sc.realizes, `stateChange[${idx}]`);
    parseTimeExpr(sc.at, events, frames, `stateChange[${idx}]`, false);
    return { ...sc, _idx: idx };
  });

  // Optional declarative first-class 3D camera (rig-3D coordinates, 100% optional & backward-compatible)
  let cameraSpec = null;
  if (spec.camera !== undefined && spec.camera !== null) {
    if (typeof spec.camera !== 'object' || Array.isArray(spec.camera)) {
      throw rigError('C2V_RIG_SCHEMA', 'spec.camera must be an object');
    }
    const cam = spec.camera;
    const fov = cam.fov ?? 38;
    if (!Number.isFinite(fov) || fov <= 5 || fov >= 150) {
      throw rigError('C2V_RIG_SCHEMA', `Invalid camera.fov: ${fov} (expected in (5, 150))`);
    }
    const parseVec3 = (arr, fallback, label) => {
      if (arr === undefined) return [...fallback];
      if (!Array.isArray(arr) || arr.length !== 3 || !arr.every(Number.isFinite)) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid camera.${label}: expected [x, y, z]`);
      }
      return [...arr];
    };
    const position = parseVec3(cam.position, [960, 540, 1600], 'position');
    const target = parseVec3(cam.target, [960, 540, 0], 'target');
    const keepInFrame = [];
    if (cam.keepInFrame !== undefined) {
      if (!Array.isArray(cam.keepInFrame)) {
        throw rigError('C2V_RIG_SCHEMA', 'camera.keepInFrame must be an array of entity IDs');
      }
      for (const eid of cam.keepInFrame) {
        if (typeof eid !== 'string' || (!entities.has(eid) && !reachByLimb.has(eid))) {
          throw rigError('C2V_RIG_SCHEMA', `Unknown entity or limb "${eid}" in camera.keepInFrame`);
        }
        keepInFrame.push(eid);
      }
    }
    const camDrivers = [];
    const camDrvIds = new Set();
    for (const d of cam.drivers ?? []) {
      if (!d || !ID_RE.test(d.id ?? '') || camDrvIds.has(d.id)) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid or duplicate camera driver: ${d?.id}`);
      }
      camDrvIds.add(d.id);
      if (!CAM_PROPS.has(d.target)) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid camera driver target "${d.target}" on ${d.id}`);
      }
      validateWhen(d.when, events, frames, `camera.driver ${d.id}`);
      if (d.easing !== undefined && !EASINGS.has(d.easing)) {
        throw rigError('C2V_RIG_SCHEMA', `Invalid easing "${d.easing}" in camera driver ${d.id}`);
      }
      if (!Array.isArray(d.keys) || !d.keys.length) {
        throw rigError('C2V_RIG_SCHEMA', `Empty keys in camera driver ${d.id}`);
      }
      const parsedCamKeys = [];
      for (let i = 0; i < d.keys.length; i++) {
        const k = d.keys[i];
        if (!Array.isArray(k) || (k.length !== 2 && k.length !== 3) || !Number.isFinite(k[0])) {
          throw rigError('C2V_RIG_SCHEMA', `Bad keyframe in camera driver ${d.id}`);
        }
        const segEase = k.length === 3 ? k[2] : undefined;
        if (segEase !== undefined && !EASINGS.has(segEase)) {
          throw rigError('C2V_RIG_SCHEMA', `Invalid segment easing "${segEase}" in camera driver ${d.id}`);
        }
        if (i > 0 && k[0] <= d.keys[i - 1][0]) {
          throw rigError('C2V_RIG_SCHEMA', `Non-ascending keyframes in camera driver ${d.id}`);
        }
        const rawV = k[1];
        if (Number.isFinite(rawV)) {
          parsedCamKeys.push(segEase ? [k[0], rawV, segEase] : [k[0], rawV]);
        } else if (rawV === 'current') {
          parsedCamKeys.push(segEase ? [k[0], 'current', segEase] : [k[0], 'current']);
        } else if (rawV && typeof rawV === 'object' && typeof rawV.to === 'string' && d.target !== 'fov') {
          const toRef = parseRef(rawV.to, entities);
          validateAnchorExists(entities.get(toRef.entity), toRef.member, `camera driver ${d.id}`);
          const offset = rawV.offset ?? 0;
          if (!Number.isFinite(offset)) throw rigError('C2V_RIG_SCHEMA', `Non-finite offset in camera driver ${d.id}`);
          const targetObj = { _to: toRef, offset };
          parsedCamKeys.push(segEase ? [k[0], targetObj, segEase] : [k[0], targetObj]);
        } else {
          throw rigError('C2V_RIG_SCHEMA', `Bad keyframe value in camera driver ${d.id}`);
        }
      }
      if (d.startEvent !== undefined) parseTimeExpr(d.startEvent, events, frames, `camera driver ${d.id}.startEvent`, false);
      if (d.stopEvent !== undefined) parseTimeExpr(d.stopEvent, events, frames, `camera driver ${d.id}.stopEvent`, true);
      camDrivers.push({ ...d, keys: parsedCamKeys, _currentSnap: new Map() });
    }
    cameraSpec = { fov, position, target, keepInFrame, drivers: camDrivers };
  }

  // 5. Compile-time forward pass: f = 0 .. frames - 1
  const rawFrames = new Array(frames);
  const prevLimbState = new Map();
  let lastCamState = cameraSpec
    ? {
        'position.x': cameraSpec.position[0],
        'position.y': cameraSpec.position[1],
        'position.z': cameraSpec.position[2],
        'target.x': cameraSpec.target[0],
        'target.y': cameraSpec.target[1],
        'target.z': cameraSpec.target[2],
        fov: cameraSpec.fov,
      }
    : null;
  const makeInitialPose = e => ({
    x: e.x, y: e.y, z: e.z,
    w: e.rest.w, h: e.rest.h, d: e.rest.d,
    rotation: e.rotation, rotX: e.rotX, rotY: e.rotY,
  });
  const basePose = new Map([...entities.entries()].map(([id, e]) => [id, makeInitialPose(e)]));
  const lastWorldPose = new Map([...entities.entries()].map(([id, e]) => [id, makeInitialPose(e)]));
  const lastFrameDelta = new Map([...entities.entries()].map(([id]) => [id, {
    x: 0, y: 0, z: 0, w: 0, h: 0, d: 0, rotation: 0, rotX: 0, rotY: 0,
  }]));
  const lastSpanMeta = new Map([...entities.entries()].map(([id]) => [id, Object.create(null)]));
  const prevAttach = new Map();       // entityId -> active attach relation at f-1
  const spanEverActive = new Map();   // relId -> boolean
  const coupleRefSnap = new Map();    // relId -> source value at refFrame
  const prevContactState = new Map(); // eventId -> { crossOk, diff } from f-1
  const contactProbe = new Map();     // eventId -> closest approach stats (used only when collectDiagnostics=true)

  for (let f = 0; f < frames; f++) {
    // Snapshot cross-frame mutable state so same-frame event convergence retries cleanly without double-applying deltas
    const snapBasePose = new Map([...basePose.entries()].map(([id, p]) => [id, { ...p }]));
    const snapLastWorld = new Map([...lastWorldPose.entries()].map(([id, p]) => [id, { ...p }]));
    const snapSpanMeta = new Map([...lastSpanMeta.entries()].map(([id, m]) => [id, { ...m }]));
    const snapPrevAttach = new Map(prevAttach);
    const snapSpanEver = new Map(spanEverActive);
    const snapCoupleRef = new Map(coupleRefSnap);
    const snapPrevRel = allDrivers.map(d => d._prevRelVal);
    const snapSpringInit = allDrivers.map(d => [d._releaseDelta, d._releaseAnchorSide, d._releaseCrossAnchor]);
    const snapInitVel = allDrivers.map(d => d._initVel);
    const snapCurrent = allDrivers.map(d => new Map(d._currentSnap));

    let poses, managedMap, frameOrder = entityIds, pendingHandoffs = [], iterDiags = [];
    const maxIters = events.size + 4;

    for (let iter = 0; iter < maxIters; iter++) {
      iterDiags = [];
      const emitIterDiag = (key, err, severity = 0) => {
        if (!collectDiagnostics) throw err;
        iterDiags.push({ key, err, frame: f, severity });
      };
      // Restore frame-start persistent state on retry
      if (iter > 0) {
        for (const [id, p] of snapBasePose) basePose.set(id, { ...p });
        for (const [id, p] of snapLastWorld) lastWorldPose.set(id, { ...p });
        for (const [id, m] of snapSpanMeta) lastSpanMeta.set(id, { ...m });
        prevAttach.clear(); for (const [k, v] of snapPrevAttach) prevAttach.set(k, v);
        spanEverActive.clear(); for (const [k, v] of snapSpanEver) spanEverActive.set(k, v);
        coupleRefSnap.clear(); for (const [k, v] of snapCoupleRef) coupleRefSnap.set(k, v);
        for (let i = 0; i < allDrivers.length; i++) {
          allDrivers[i]._prevRelVal = snapPrevRel[i];
          [allDrivers[i]._releaseDelta, allDrivers[i]._releaseAnchorSide, allDrivers[i]._releaseCrossAnchor] = snapSpringInit[i];
          allDrivers[i]._initVel = snapInitVel[i];
          allDrivers[i]._currentSnap = new Map(snapCurrent[i]);
        }
      }

      // Compute active DAG order for this frame (allows non-overlapping opposite handoffs across phases; rejects simultaneous cycles!)
      const activeDeps = new Map(entityIds.map(id => [id, new Set()]));
      for (const rel of relations) {
        const active = isWindowActive(rel.when, f, events, frames);
        const isCoupleRef = rel.type === 'couple' && resolveBound(rel.refFrame ?? 0, events, frames, false) === f;
        if (active || isCoupleRef) {
          for (const dep of rel._deps) activeDeps.get(rel._targetEntity).add(dep);
        }
      }
      for (const drv of allDrivers) {
        if (!drv._targetDeps.length) continue;
        const startF = drv.startEvent === undefined ? 0 : resolveBound(drv.startEvent, events, frames, false);
        if (startF === null || f < startF) continue;
        const stopF = drv.stopEvent === undefined ? null : resolveBound(drv.stopEvent, events, frames, true);
        if (stopF !== null && (f > stopF || (f === stopF && drv._frozenStopVal !== null))) continue;
        if (drv.when && !isWindowActive(drv.when, f, events, frames)) continue;
        for (const dep of drv._targetDeps) activeDeps.get(drv._entity).add(dep);
      }
      frameOrder = topoSortActive(entityIds, activeDeps, f);

      poses = new Map();
      managedMap = new Map();
      pendingHandoffs = [];
      let newlyResolvedEvent = false;

      for (const eid of frameOrder) {
        const eSpec = entities.get(eid);
        const bp = basePose.get(eid);
        const allEntityRels = relsByEntity.get(eid);

        // Snapshot couple refFrame values unconditionally (even if couple's when window is inactive at refFrame)
        for (const rel of allEntityRels) {
          if (rel.type !== 'couple') continue;
          const refF = resolveBound(rel.refFrame ?? 0, events, frames, false);
          if (refF !== null && f === refF && !coupleRefSnap.has(rel.id)) {
            coupleRefSnap.set(rel.id, poses.get(rel._source.entity)[rel._source.member]);
          }
        }

        const activeRels = allEntityRels.filter(r => isWindowActive(r.when, f, events, frames));
        const activeAttaches = activeRels.filter(r => r.type === 'attach');
        if (activeAttaches.length > 1) {
          const sources = activeAttaches.map(r => r.id);
          emitIterDiag(
            `C2V_OVERCONSTRAINED:${eid}:attach:${sources.join(',')}`,
            rigError('C2V_OVERCONSTRAINED', `Multiple active attach relations on ${eid} at frame ${f}`,
              { frame: f, entity: eid, dof: 'attach', sources })
          );
        }
        const curAttach = activeAttaches[0] ?? null;
        const oldAttach = prevAttach.get(eid) ?? null;

        // Symmetric localMotion <-> world basePose transitions:
        // - leaving localMotion: restore persisted world pose from lastWorldPose
        // - entering localMotion (at f=0 OR f>0, from world or another parent): reset local delta to (0, 0, 0)
        //   so entities[].x/y ALWAYS remain pure world topLeft coordinates (static local offset uses attach.offset)
        const enteringLocalMotion = Boolean(
          curAttach?.localMotion && (!oldAttach?.localMotion || oldAttach.parent !== curAttach.parent)
        );
        if (oldAttach?.localMotion && !curAttach?.localMotion) {
          const lw = lastWorldPose.get(eid);
          bp.x = lw.x;
          bp.y = lw.y;
          bp.z = lw.z;
          bp.rotation = lw.rotation;
          bp.rotX = lw.rotX;
          bp.rotY = lw.rotY;
        } else if (enteringLocalMotion) {
          bp.x = 0;
          bp.y = 0;
          bp.z = 0;
          bp.rotation = 0;
          bp.rotX = 0;
          bp.rotY = 0;
        }

        const pose = {
          x: bp.x, y: bp.y, z: bp.z,
          w: bp.w, h: bp.h, d: bp.d,
          rotation: bp.rotation, rotX: bp.rotX, rotY: bp.rotY,
        };
        const managed = new Set();
        const drivenProps = new Map();
        const elasticMoved = new Set();
        const elasticOffset = { x: 0, y: 0, z: 0, rotation: 0, rotX: 0, rotY: 0 };

        // 5a. Apply drivers in two passes: non-position (w, h, rotation) FIRST so anchor-target x/y drivers see final size & rotation!
        const springDrivers = [];
        const runKeyframePass = (propsFilter) => {
          const absDrivers = new Map();
          const relDrivers = new Map();
          for (const drv of driversByEntity.get(eid)) {
            if (drv.kind !== 'keyframes' || !propsFilter(drv._prop)) continue;
            const startF = drv.startEvent === undefined ? 0 : resolveBound(drv.startEvent, events, frames, false);
            if (startF === null || f < startF) continue;
            const stopF = drv.stopEvent === undefined ? null : resolveBound(drv.stopEvent, events, frames, true);
            if (stopF !== null && f > stopF) continue;
            const isStopFrame = stopF !== null && f === stopF;
            // Allow stopping driver to commit its exact contact-clamped _frozenStopVal on stopF even when when[1] === stopEvent
            const bypassWhenOnStop = isStopFrame && drv._frozenStopVal !== null;
            if (!bypassWhenOnStop && drv.when && !isWindowActive(drv.when, f, events, frames)) continue;

            const localT = drv.startEvent === undefined ? f : f - startF;
            if (drv.initialVelocity !== undefined && drv._initVel === undefined) {
              drv._initVel = drv.initialVelocity === 'inherit'
                ? (lastFrameDelta.get(eid)?.[drv._prop] ?? 0)
                : drv.initialVelocity;
            }
            let val;
            if (isStopFrame && drv._frozenStopVal !== null) {
              val = drv._frozenStopVal;
            } else {
              val = evalDriverKeys(drv, localT, eSpec, pose, curAttach, entities, poses);
              drv._lastEvalVal = val;
              if (isStopFrame) {
                const baseEvId = stopEventBaseId(drv.stopEvent);
                const cc = baseEvId ? events.get(baseEvId)?.contactClamp : null;
                if (cc && cc.axis === drv._prop && cc.shifts?.has(drv._entity)) {
                  val += cc.shifts.get(drv._entity);
                }
              }
            }

            if (drv.relative) {
              const delta = val - drv._prevRelVal;
              drv._prevRelVal = val;
              if (Math.abs(delta) > EPS) {
                if (!relDrivers.has(drv._prop)) relDrivers.set(drv._prop, []);
                relDrivers.get(drv._prop).push({ drv, delta });
              }
            } else {
              if (!absDrivers.has(drv._prop)) absDrivers.set(drv._prop, []);
              absDrivers.get(drv._prop).push({ drv, val });
            }
          }
          for (const [prop, list] of absDrivers) {
            if (list.length > 1) {
              const sources = list.map(x => x.drv.id);
              emitIterDiag(
                `C2V_OVERCONSTRAINED:${eid}:${prop}:${sources.join(',')}`,
                rigError('C2V_OVERCONSTRAINED', `Multiple active drivers on ${eid}.${prop} at frame ${f}`,
                  { frame: f, entity: eid, dof: prop, sources })
              );
            }
            if (relDrivers.has(prop)) {
              const sources = [list[0].drv.id, ...relDrivers.get(prop).map(x => x.drv.id)];
              emitIterDiag(
                `C2V_OVERCONSTRAINED:${eid}:${prop}:${sources.join(',')}`,
                rigError('C2V_OVERCONSTRAINED', `Conflicting absolute and relative drivers on ${eid}.${prop} at frame ${f}`,
                  { frame: f, entity: eid, dof: prop, sources })
              );
            }
            pose[prop] = list[0].val;
            drivenProps.set(prop, list[0].drv.id);
          }
          for (const [prop, list] of relDrivers) {
            for (const item of list) pose[prop] += item.delta;
            drivenProps.set(prop, list[0].drv.id);
          }
        };

        runKeyframePass(p => p !== 'x' && p !== 'y' && p !== 'z');
        runKeyframePass(p => p === 'x' || p === 'y' || p === 'z');

        // Collect active damped_spring drivers (respecting drv.when!)
        for (const drv of driversByEntity.get(eid)) {
          if (drv.kind !== 'damped_spring') continue;
          const startF = drv.startEvent === undefined ? 0 : resolveBound(drv.startEvent, events, frames, false);
          if (startF === null || f < startF) continue;
          if (drv.when && !isWindowActive(drv.when, f, events, frames)) continue;
          springDrivers.push({ drv, startF });
        }

        // Apply damped_spring drivers with state inheritance from pre-release deformation (zero release discontinuity!)
        for (const { drv, startF } of springDrivers) {
          if (drv._releaseDelta === undefined) {
            if (drv.phase !== undefined || (drv._prop !== 'w' && drv._prop !== 'h' && drv._prop !== 'd')) {
              drv._releaseDelta = 0;
            } else {
              const prevW = snapLastWorld.get(eid);
              drv._releaseDelta = prevW ? prevW[drv._prop] - eSpec.rest[drv._prop] : 0;
            }
            const meta = lastSpanMeta.get(eid)?.[drv._prop];
            drv._releaseAnchorSide = meta?.anchorSide ?? (drv._prop === 'h' ? 'end' : 'start');
            drv._releaseCrossAnchor = meta?.crossAnchor ?? (drv._prop === 'w' ? 'end' : 'center');
          }
          const dt = (f - startF) / fps;
          const omega = 2 * Math.PI * drv.freqHz;
          let osc;
          if (drv.phase !== undefined) {
            osc = drv.amp * Math.exp(-drv.decay * dt) * Math.sin(omega * dt + drv.phase);
          } else {
            const d0 = drv._releaseDelta ?? 0;
            osc = Math.exp(-drv.decay * dt) * (d0 * Math.cos(omega * dt) + ((drv.decay / omega) * d0 + drv.amp) * Math.sin(omega * dt));
          }
          const minScale = drv.minScale ?? 0.25;
          if (drv._prop === 'h' || drv._prop === 'w' || drv._prop === 'd') {
            const restMain = eSpec.rest[drv._prop];
            const prevMain = pose[drv._prop];
            const nextMain = Math.max(restMain * minScale, prevMain + osc);
            pose[drv._prop] = nextMain;
            elasticMoved.add(drv._prop);
            if (drv._releaseAnchorSide === 'end') {
              const mainAxis = drv._prop === 'w' ? 'x' : drv._prop === 'h' ? 'y' : 'z';
              const shift = prevMain - nextMain;
              pose[mainAxis] += shift;
              elasticOffset[mainAxis] += shift;
              elasticMoved.add(mainAxis);
            }
            if (drv.volumePreserve > 0) {
              const cross = drv._prop === 'h' ? 'w' : 'h';
              const crossPos = cross === 'w' ? 'x' : 'y';
              const restCross = eSpec.rest[cross];
              if (restCross > 0 && restMain > 0) {
                const prevCross = pose[cross];
                const nextCross = restCross * Math.pow(restMain / nextMain, drv.volumePreserve);
                if (drv._releaseCrossAnchor === 'end') {
                  const shift = prevCross - nextCross;
                  pose[crossPos] += shift;
                  elasticOffset[crossPos] += shift;
                  elasticMoved.add(crossPos);
                } else if (drv._releaseCrossAnchor === 'start') {
                  // keep pose[crossPos] unchanged
                } else {
                  const shift = (prevCross - nextCross) / 2;
                  pose[crossPos] += shift;
                  elasticOffset[crossPos] += shift;
                  elasticMoved.add(crossPos);
                }
                pose[cross] = nextCross;
                elasticMoved.add(cross);
              }
            }
          } else {
            pose[drv._prop] += osc;
            elasticOffset[drv._prop] += osc;
            elasticMoved.add(drv._prop);
          }
          managed.add(drv._prop);
        }

        if (pose.w < 0 || pose.h < 0 || pose.d < 0) {
          throw rigError('C2V_RIG_SCHEMA', `Negative dimension on ${eid} at frame ${f}: w=${pose.w}, h=${pose.h}, d=${pose.d}`);
        }

        // 5b. Apply relations for this entity
        const writtenDofs = new Map(); // dof -> { relId, value }
        const claimDof = (dof, relId, val, checkDriver = true) => {
          if (checkDriver && drivenProps.has(dof)) {
            const sources = [drivenProps.get(dof), relId];
            emitIterDiag(
              `C2V_OVERCONSTRAINED:${eid}:${dof}:${sources.join(',')}`,
              rigError('C2V_OVERCONSTRAINED', `Relation ${relId} conflicts with driver ${drivenProps.get(dof)} on ${eid}.${dof} at frame ${f}`,
                { frame: f, entity: eid, dof, sources })
            );
          }
          if (writtenDofs.has(dof)) {
            const prev = writtenDofs.get(dof);
            if (Math.abs(prev.value - val) > 1e-3) {
              const sources = [prev.relId, relId];
              emitIterDiag(
                `C2V_OVERCONSTRAINED:${eid}:${dof}:${sources.join(',')}`,
                rigError('C2V_OVERCONSTRAINED', `Conflicting relations ${prev.relId} and ${relId} on ${eid}.${dof} at frame ${f}`,
                  { frame: f, entity: eid, dof, sources, values: [prev.value, val] })
              );
            }
          }
          writtenDofs.set(dof, { relId, value: val });
          managed.add(dof);
        };

        const activeCouples = activeRels.filter(r => r.type === 'couple');
        const applyCouple = (rel) => {
          const sPose = poses.get(rel._source.entity);
          const srcVal = sPose[rel._source.member];
          const baseSrc = coupleRefSnap.has(rel.id) ? coupleRefSnap.get(rel.id) : srcVal;
          const val = (rel.refValue ?? 0) + rel.gain * (srcVal - baseSrc);
          if (!Number.isFinite(val)) throw rigError('C2V_RIG_SCHEMA', `Non-finite couple value in ${rel.id}`);
          if ((rel._target.member === 'w' || rel._target.member === 'h' || rel._target.member === 'd') && val < 0) {
            throw rigError('C2V_RIG_SCHEMA', `Negative coupled dimension ${rel._target.member}=${val} in ${rel.id} at frame ${f}`);
          }
          claimDof(rel._target.member, rel.id, val);
          pose[rel._target.member] = val;
        };

        // First: size/rotation couple BEFORE attach so attach aligns using the final coupled size & 3D rotation!
        const isPosProp = m => m === 'x' || m === 'y' || m === 'z';
        for (const rel of activeCouples) {
          if (!isPosProp(rel._target.member)) applyCouple(rel);
        }

        // Second: attach (defer handoff jump check until AFTER frame convergence so entity declaration order NEVER matters!)
        const preAttachX = pose.x, preAttachY = pose.y, preAttachZ = pose.z;
        const preAttachRot = pose.rotation, preAttachRotX = pose.rotX, preAttachRotY = pose.rotY;
        const preAttachWorldPose = { ...pose };
        if (curAttach) {
          const pSpec = entities.get(curAttach.parent);
          const pPose = poses.get(curAttach.parent);
          const solved = solveAttachPose(eSpec, pose, curAttach, pSpec, pPose);

          const wasVisible = f > 0 ? rawFrames[f - 1]?.entities?.[eid]?.visible !== false : false;
          if (oldAttach && oldAttach.id !== curAttach.id) {
            pendingHandoffs.push({
              kind: 'switch',
              eid,
              oldAttach,
              curAttach,
              preLocalPose: { ...snapBasePose.get(eid) },
            });
          } else if (!oldAttach && f > 0 && (curAttach.maxJump !== undefined || wasVisible)) {
            const preWorldPose = enteringLocalMotion
              ? { ...snapLastWorld.get(eid), w: pose.w, h: pose.h, d: pose.d }
              : preAttachWorldPose;
            pendingHandoffs.push({
              kind: 'enter',
              eid,
              curAttach,
              preWorldPose,
            });
          }

          const allowLocalDriver = Boolean(curAttach.localMotion);
          claimDof('x', curAttach.id, solved.x, !allowLocalDriver);
          claimDof('y', curAttach.id, solved.y, !allowLocalDriver);
          claimDof('z', curAttach.id, solved.z, !allowLocalDriver);
          if ((curAttach.mode ?? 'rigid') === 'rigid' && curAttach.inheritRotation !== false) {
            claimDof('rotation', curAttach.id, solved.rotation, !allowLocalDriver);
            if (solved.rotX !== 0 || pPose.rotX !== 0 || curAttach.rotXOffset) claimDof('rotX', curAttach.id, solved.rotX, !allowLocalDriver);
            if (solved.rotY !== 0 || pPose.rotY !== 0 || curAttach.rotYOffset) claimDof('rotY', curAttach.id, solved.rotY, !allowLocalDriver);
          }
          Object.assign(pose, solved);
        }
        prevAttach.set(eid, curAttach);

        // Third: remaining couple (x, y, z)
        for (const rel of activeCouples) {
          if (isPosProp(rel._target.member)) applyCouple(rel);
        }

        const activeSpans = activeRels.filter(r => r.type === 'span');
        const activeAligns = activeRels.filter(r => r.type === 'align');
        const spanAxes = new Set(activeSpans.map(r => r.axis));
        const applyAlign = (rel, axisFilter) => {
          const refPt = worldAnchor(entities.get(rel._ref.entity), poses.get(rel._ref.entity), rel._ref.member);
          const curPt = worldAnchor(eSpec, pose, rel._target.member);
          const [ox = 0, oy = 0, oz = 0] = rel.offset ?? [0, 0, 0];
          const axes = rel.axes ?? 'xy';
          const mode = rel.mode ?? 'exact';
          for (const [ax, off] of [['x', ox], ['y', oy], ['z', oz]]) {
            if (!axes.includes(ax) || !axisFilter(ax)) continue;
            const desiredAnchor = refPt[ax] + off;
            const delta = desiredAnchor - curPt[ax];
            let nextPos = pose[ax];
            let apply = false;
            if (mode === 'exact') {
              nextPos = pose[ax] + delta;
              apply = true;
            } else if (mode === 'max') {
              if (curPt[ax] > desiredAnchor + EPS) { nextPos = pose[ax] + delta; apply = true; }
            } else if (mode === 'min') {
              if (curPt[ax] < desiredAnchor - EPS) { nextPos = pose[ax] + delta; apply = true; }
            }
            if (apply) {
              claimDof(ax, rel.id, nextPos, mode === 'exact');
              const rigidRefPt = worldAnchor(eSpec, { ...pose, w: bp.w, h: bp.h, d: bp.d }, rel._target.member);
              const rigidNextPos = pose[ax] + (desiredAnchor - rigidRefPt[ax]);
              pose[ax] = nextPos;
              elasticOffset[ax] = nextPos - rigidNextPos;
            }
          }
        };

        // Fourth: cross-axis align BEFORE span so span evaluates its 3D transverse contact domain at the TRUE same-frame position!
        for (const rel of activeAligns) applyAlign(rel, ax => !spanAxes.has(ax));

        // Fifth: span (3D transverse-overlap check + self-anchoring + separate force vs rebound non-penetration barrier + minScale infeasibility check)
        for (const rel of activeSpans) {
          const restRigidPose = {
            x: bp.x, y: bp.y, z: bp.z,
            w: eSpec.rest.w, h: eSpec.rest.h, d: eSpec.rest.d,
            rotation: bp.rotation, rotX: bp.rotX, rotY: bp.rotY,
          };
          const sSpec = entities.get(rel._start.entity);
          const sPose = rel._start.isSelf ? restRigidPose : poses.get(rel._start.entity);
          const eSpecEnd = entities.get(rel._end.entity);
          const ePoseEnd = rel._end.isSelf ? restRigidPose : poses.get(rel._end.entity);
          const aStart = worldAnchor(sSpec, sPose, rel._start.member);
          const aEnd = worldAnchor(eSpecEnd, ePoseEnd, rel._end.member);
          const axis = rel.axis;
          const crossAxes = axis === 'x' ? ['y', 'z'] : axis === 'y' ? ['x', 'z'] : ['x', 'y'];
          const mainDim = axis === 'y' ? 'h' : axis === 'z' ? 'd' : 'w';
          const crossDim = axis === 'y' ? 'w' : 'h';
          const crossPos = axis === 'y' ? 'x' : 'y';
          const restMain = eSpec.rest[mainDim];
          const restCross = eSpec.rest[crossDim];
          const rawSpan = Math.abs(aEnd[axis] - aStart[axis]);
          const mode = rel.mode ?? 'exact';

          const requireOverlap = rel.requireCrossOverlap ?? (mode !== 'exact');
          let crossOverlap = true;
          if (requireOverlap) {
            const bEnt = poseBounds(eSpec, pose);
            const bStart = rel._start.isSelf ? null : poseBounds(sSpec, sPose);
            const bEnd = rel._end.isSelf ? null : poseBounds(eSpecEnd, ePoseEnd);
            const okStart = !bStart || crossAxes.every(cax => boundsOverlapOnAxis(bEnt, bStart, cax));
            const okEnd = !bEnd || crossAxes.every(cax => boundsOverlapOnAxis(bEnt, bEnd, cax));
            crossOverlap = okStart && okEnd;
          }

          let forceEngaged = false;
          let barrierEngaged = false;
          let targetMain = pose[mainDim];
          const signedGap = aEnd[axis] - aStart[axis];

          if (mode === 'exact') {
            if (crossOverlap) {
              forceEngaged = true;
              targetMain = rawSpan;
            }
          } else if (mode === 'compress') {
            if (crossOverlap && signedGap < restMain - EPS) {
              forceEngaged = true;
              targetMain = signedGap;
            } else if (crossOverlap && signedGap < pose[mainDim] - EPS) {
              barrierEngaged = true;
              targetMain = signedGap;
            }
          } else if (mode === 'stretch') {
            if (crossOverlap && signedGap > restMain + EPS) {
              forceEngaged = true;
              targetMain = signedGap;
            }
          }

          if (forceEngaged) spanEverActive.set(rel.id, true);

          if (!forceEngaged && spanEverActive.get(rel.id)) {
            for (const ev of events.values()) {
              if (ev.spec.on_release === rel.id && ev.resolved === null) {
                ev.resolved = f;
                newlyResolvedEvent = true;
              }
            }
          }

          if (forceEngaged || barrierEngaged) {
            const minDim = restMain * (rel.minScale ?? 0.2);
            const maxDim = restMain * (rel.maxScale ?? 4.0);
            if ((mode === 'compress' || mode === 'exact') && targetMain < minDim - EPS && !rel.allowPenetration) {
              emitIterDiag(
                `C2V_INFEASIBLE:${eid}:${rel.id}`,
                rigError('C2V_INFEASIBLE',
                  `Span ${rel.id} requires ${mainDim}=${targetMain.toFixed(2)}px < minScale limit ${minDim.toFixed(2)}px at frame ${f}`,
                  { frame: f, relation: rel.id, entity: eid, gapPx: targetMain, minDim }),
                minDim - targetMain
              );
            }
            targetMain = Math.min(maxDim, Math.max(minDim, targetMain));
            const anchorSide = rel.anchorSide ?? (axis === 'y' ? 'end' : 'start');
            const crossAnchor = rel.crossAnchor ?? 'center';
            const reversedExact = mode === 'exact' && signedGap < -EPS;
            const nextPos = reversedExact
              ? (anchorSide === 'end' ? aEnd[axis] : aStart[axis] - targetMain)
              : (anchorSide === 'end' ? aEnd[axis] - targetMain : aStart[axis]);
            claimDof(mainDim, rel.id, targetMain);
            claimDof(axis, rel.id, nextPos);
            const oldAxisPos = pose[axis];
            pose[mainDim] = targetMain;
            pose[axis] = nextPos;
            elasticOffset[axis] += nextPos - oldAxisPos;
            elasticMoved.add(mainDim);
            elasticMoved.add(axis);
            lastSpanMeta.get(eid)[mainDim] = { anchorSide, crossAnchor };

            const vp = rel.volumePreserve ?? 0;
            if (vp > 0 && restMain > 0 && restCross > 0) {
              const nextCross = restCross * Math.pow(restMain / targetMain, vp);
              const oldCrossDim = pose[crossDim];
              const oldCrossPos = pose[crossPos];
              const crossCenter = oldCrossPos + oldCrossDim / 2;
              const oldCrossEnd = oldCrossPos + oldCrossDim;
              claimDof(crossDim, rel.id, nextCross);
              pose[crossDim] = nextCross;
              elasticMoved.add(crossDim);
              if (crossAnchor === 'end') {
                pose[crossPos] = oldCrossEnd - nextCross;
              } else if (crossAnchor === 'start') {
                // keep pose[crossPos] unchanged
              } else {
                pose[crossPos] = crossCenter - nextCross / 2;
              }
              elasticOffset[crossPos] += pose[crossPos] - oldCrossPos;
              elasticMoved.add(crossPos);
            }
          }
        }

        // Sixth: same-axis align (e.g. floor contact after span/spring height changes)
        for (const rel of activeAligns) applyAlign(rel, ax => spanAxes.has(ax));

        poses.set(eid, pose);
        managedMap.set(eid, managed);
        lastWorldPose.set(eid, {
          x: pose.x, y: pose.y, z: pose.z,
          w: pose.w, h: pose.h, d: pose.d,
          rotation: pose.rotation, rotX: pose.rotX, rotY: pose.rotY,
        });

        // Persist rigid pose (x, y, z, w, h, d, rotation, rotX, rotY) into basePose by subtracting only elasticOffset
        if (curAttach?.localMotion) {
          bp.x = preAttachX;
          bp.y = preAttachY;
          bp.z = preAttachZ;
          if (!elasticMoved.has('w')) bp.w = pose.w;
          if (!elasticMoved.has('h')) bp.h = pose.h;
          if (!elasticMoved.has('d')) bp.d = pose.d;
          bp.rotation = preAttachRot - elasticOffset.rotation;
          bp.rotX = preAttachRotX - elasticOffset.rotX;
          bp.rotY = preAttachRotY - elasticOffset.rotY;
        } else if (curAttach) {
          bp.x = pose.x + (pose.w - eSpec.rest.w) / 2;
          bp.y = pose.y + (pose.h - eSpec.rest.h) / 2;
          bp.z = pose.z + (pose.d - eSpec.rest.d) / 2;
          if (!elasticMoved.has('w')) bp.w = pose.w;
          if (!elasticMoved.has('h')) bp.h = pose.h;
          if (!elasticMoved.has('d')) bp.d = pose.d;
          bp.rotation = pose.rotation - elasticOffset.rotation;
          bp.rotX = pose.rotX - elasticOffset.rotX;
          bp.rotY = pose.rotY - elasticOffset.rotY;
        } else {
          bp.x = pose.x - elasticOffset.x;
          bp.y = pose.y - elasticOffset.y;
          bp.z = pose.z - elasticOffset.z;
          if (!elasticMoved.has('w')) bp.w = pose.w;
          if (!elasticMoved.has('h')) bp.h = pose.h;
          if (!elasticMoved.has('d')) bp.d = pose.d;
          bp.rotation = pose.rotation - elasticOffset.rotation;
          bp.rotX = pose.rotX - elasticOffset.rotX;
          bp.rotY = pose.rotY - elasticOffset.rotY;
        }
      }

      // 5c. Check on_release when a span's time window just ended
      for (const rel of relations) {
        if (rel.type === 'span' && spanEverActive.get(rel.id) && !isWindowActive(rel.when, f, events, frames)) {
          for (const ev of events.values()) {
            if (ev.spec.on_release === rel.id && ev.resolved === null) {
              ev.resolved = f;
              newlyResolvedEvent = true;
            }
          }
        }
      }

      // 5d. Check unresolved on_contact events at frame f:
      // - Single-axis crossing requires prevCrossOk === true on f-1 (prevents bypass fly-by ghost hits!)
      // - Commit ONLY earliest arrival tHit candidate(s) per iteration so an earlier stopEvent blocks phantom downstream hits!
      const contactCandidates = [];
      for (const ev of events.values()) {
        if (ev.resolved !== null || !ev.spec.on_contact) continue;
        const cfg = ev.spec.on_contact;
        if (cfg.when && !isWindowActive(cfg.when, f, events, frames)) continue;
        const ra = parseRef(cfg.a, entities), rb = parseRef(cfg.b, entities);
        const entA = entities.get(ra.entity), poseA = poses.get(ra.entity);
        const entB = entities.get(rb.entity), poseB = poses.get(rb.entity);
        const pa = worldAnchor(entA, poseA, ra.member);
        const pb = worldAnchor(entB, poseB, rb.member);
        const tol = cfg.tolerance ?? 2;
        const axis = cfg.axis ?? 'xy';

        if (axis === 'x' || axis === 'y' || axis === 'z') {
          const crossAxes = axis === 'x' ? ['y', 'z'] : axis === 'y' ? ['x', 'z'] : ['x', 'y'];
          const bA = poseBounds(entA, poseA), bB = poseBounds(entB, poseB);
          const crossOk = cfg.requireCrossOverlap === false
            ? true
            : crossAxes.every(cax => boundsOverlapOnAxis(bA, bB, cax));
          if (!crossOk) continue;
          const diff = pb[axis] - pa[axis];
          const prev = prevContactState.get(ev.spec.id);
          const hadSameLane = prev?.crossOk === true && prev.diff !== null && Math.abs(prev.diff) > EPS;
          const crossed = hadSameLane && (Math.sign(prev.diff) * diff <= tol + EPS);
          const directHit = Math.abs(diff) <= tol + EPS;
          if (directHit || crossed) {
            const passedZero = hadSameLane && (Math.sign(prev.diff) * diff < -EPS);
            const tHit = passedZero
              ? Math.abs(prev.diff) / (Math.abs(prev.diff) + Math.abs(diff))
              : (directHit && hadSameLane && Math.abs(prev.diff - diff) > EPS
                ? Math.max(0, Math.min(1, (Math.abs(prev.diff) - tol) / Math.abs(prev.diff - diff)))
                : 1.0);
            const overshootDiff = passedZero ? diff : 0;
            contactCandidates.push({ ev, ra, rb, axis, tHit, overshootDiff });
          }
        } else {
          const missingAxis = axis === 'xy' ? 'z' : axis === 'xz' ? 'y' : axis === 'yz' ? 'x' : null;
          if (missingAxis && cfg.requireCrossOverlap !== false) {
            if (!boundsOverlapOnAxis(poseBounds(entA, poseA), poseBounds(entB, poseB), missingAxis)) continue;
          }
          const dx = axis.includes('x') ? pb.x - pa.x : 0;
          const dy = axis.includes('y') ? pb.y - pa.y : 0;
          const dz = axis.includes('z') ? (pb.z ?? 0) - (pa.z ?? 0) : 0;
          if (Math.hypot(dx, dy, dz) <= tol + EPS) {
            contactCandidates.push({ ev, ra, rb, axis, tHit: 1.0, overshootDiff: 0 });
          }
        }
      }

      if (contactCandidates.length) {
        const attachAncestors = (eid) => {
          const set = new Set();
          let cur = eid;
          while (cur && !set.has(cur)) {
            set.add(cur);
            cur = prevAttach.get(cur)?.parent ?? null;
          }
          return set;
        };
        const minT = Math.min(...contactCandidates.map(c => c.tHit));
        for (const c of contactCandidates) {
          if (c.tHit > minT + 1e-6) continue;
          const { ev, ra, rb, axis, overshootDiff } = c;
          ev.resolved = f;
          newlyResolvedEvent = true;
          const allStoppers = stopDriversByEvent.get(ev.spec.id) ?? [];
          if (overshootDiff !== 0 && (axis === 'x' || axis === 'y' || axis === 'z')) {
            const stoppers = allStoppers.filter(d => d._prop === axis);
            const chainA = attachAncestors(ra.entity);
            const chainB = attachAncestors(rb.entity);
            const stopA = [...new Set(stoppers.filter(d => chainA.has(d._entity) && !chainB.has(d._entity)).map(d => d._entity))];
            const stopB = [...new Set(stoppers.filter(d => chainB.has(d._entity) && !chainA.has(d._entity)).map(d => d._entity))];
            if (stopA.length || stopB.length) {
              const shifts = new Map();
              const totalA = (stopA.length && stopB.length) ? overshootDiff / 2 : (stopA.length ? overshootDiff : 0);
              const totalB = (stopA.length && stopB.length) ? -overshootDiff / 2 : (stopB.length ? -overshootDiff : 0);
              for (const ent of stopA) shifts.set(ent, totalA / stopA.length);
              for (const ent of stopB) shifts.set(ent, totalB / stopB.length);
              ev.contactClamp = { axis, shifts };
            }
          }
          for (const sd of allStoppers) {
            if (sd._lastEvalVal !== null && sd._frozenStopVal === null) {
              let shift = 0;
              if (ev.contactClamp && ev.contactClamp.axis === sd._prop && ev.contactClamp.shifts?.has(sd._entity)) {
                shift = ev.contactClamp.shifts.get(sd._entity);
              }
              sd._frozenStopVal = sd._lastEvalVal + shift;
            }
          }
        }
      }

      if (propagateAfterEvents()) newlyResolvedEvent = true;
      if (!newlyResolvedEvent) break;
    }

    // Commit per-frame converged iteration diagnostics (never transient pre-convergence iter=0 artifacts)
    for (const d of iterDiags) diag.add(d.key, d.err, d.frame, d.severity);

    // Update converged per-entity base velocity for C¹ initialVelocity inheritance on subsequent frames
    for (const [eid, bp] of basePose) {
      const prevBp = snapBasePose.get(eid);
      const vel = lastFrameDelta.get(eid);
      vel.x = bp.x - prevBp.x;
      vel.y = bp.y - prevBp.y;
      vel.z = bp.z - prevBp.z;
      vel.w = bp.w - prevBp.w;
      vel.h = bp.h - prevBp.h;
      vel.d = bp.d - prevBp.d;
      vel.rotation = bp.rotation - prevBp.rotation;
      vel.rotX = bp.rotX - prevBp.rotX;
      vel.rotY = bp.rotY - prevBp.rotY;
    }

    // Track closest approach telemetry for unresolved on_contact events in diagnostic collection mode
    if (collectDiagnostics) {
      for (const [id, ev] of events) {
        if (ev.resolved !== null || !ev.spec.on_contact) continue;
        const cfg = ev.spec.on_contact;
        if (cfg.when && !isWindowActive(cfg.when, f, events, frames)) continue;
        const ra = parseRef(cfg.a, entities), rb = parseRef(cfg.b, entities);
        const entA = entities.get(ra.entity), poseA = poses.get(ra.entity);
        const entB = entities.get(rb.entity), poseB = poses.get(rb.entity);
        const pa = worldAnchor(entA, poseA, ra.member);
        const pb = worldAnchor(entB, poseB, rb.member);
        const axis = cfg.axis ?? 'xy';
        const gap = axis === 'x'
          ? Math.abs(pb.x - pa.x)
          : axis === 'y'
            ? Math.abs(pb.y - pa.y)
            : axis === 'z'
              ? Math.abs((pb.z ?? 0) - (pa.z ?? 0))
              : Math.hypot(
                  axis.includes('x') ? pb.x - pa.x : 0,
                  axis.includes('y') ? pb.y - pa.y : 0,
                  axis.includes('z') ? (pb.z ?? 0) - (pa.z ?? 0) : 0
                );
        const crossAxes = axis === 'x' ? ['y', 'z']
          : axis === 'y' ? ['x', 'z']
          : axis === 'z' ? ['x', 'y']
          : axis === 'xy' ? ['z']
          : axis === 'xz' ? ['y']
          : axis === 'yz' ? ['x'] : [];
        const bA = poseBounds(entA, poseA), bB = poseBounds(entB, poseB);
        const crossOk = !crossAxes.length || cfg.requireCrossOverlap === false
          ? true
          : crossAxes.every(cax => boundsOverlapOnAxis(bA, bB, cax));
        let st = contactProbe.get(id);
        if (!st) {
          st = { everCrossOverlap: false, minGapAny: Infinity, minGapAnyFrame: null, minGapCrossOk: Infinity, minGapCrossOkFrame: null, sampleAtMin: null };
          contactProbe.set(id, st);
        }
        if (crossOk) {
          st.everCrossOverlap = true;
          if (gap < st.minGapCrossOk) {
            st.minGapCrossOk = gap;
            st.minGapCrossOkFrame = f;
          }
        }
        if (gap < st.minGapAny) {
          st.minGapAny = gap;
          st.minGapAnyFrame = f;
          st.sampleAtMin = {
            frame: f,
            crossOk,
            a: { x: +pa.x.toFixed(2), y: +pa.y.toFixed(2) },
            b: { x: +pb.x.toFixed(2), y: +pb.y.toFixed(2) },
          };
        }
      }
    }

    // Fail fast (or collect once) if any on_contact event's own search window just expired without triggering
    for (const [id, ev] of events) {
      if (ev.resolved !== null || !ev.spec.on_contact?.when) continue;
      const endF = resolveBound(ev.spec.on_contact.when[1], events, frames, true);
      if (endF !== null && f >= endF - 1) {
        const key = `C2V_UNTRIGGERED_EVENT:${id}`;
        if (!collectDiagnostics || !diag.has(key)) {
          const probe = collectDiagnostics ? contactProbe.get(id) : null;
          const detail = probe
            ? {
                event: id,
                spec: ev.spec,
                everCrossOverlap: probe.everCrossOverlap,
                minAxisGapPx: Number.isFinite(probe.minGapAny) ? +probe.minGapAny.toFixed(2) : null,
                minAxisGapFrame: probe.minGapAnyFrame,
                minGapWithCrossOverlapPx: Number.isFinite(probe.minGapCrossOk) ? +probe.minGapCrossOk.toFixed(2) : null,
                minGapWithCrossOverlapFrame: probe.minGapCrossOkFrame,
                sampleAtMinGap: probe.sampleAtMin,
              }
            : { event: id, spec: ev.spec };
          recordDiag(
            key,
            rigError('C2V_UNTRIGGERED_EVENT', `Event ${id} never triggered within its on_contact window ending at frame ${endF}`, detail),
            f
          );
        }
      }
    }

    // 5d-post. Order-independent handoff continuity checks on the converged frame poses
    for (const h of pendingHandoffs) {
      const eSpec = entities.get(h.eid);
      const solved = poses.get(h.eid);
      const anchorName = h.curAttach.childAnchor ?? 'center';
      const aNew = worldAnchor(eSpec, solved, anchorName);
      const maxJump = h.curAttach.maxJump ?? 4;
      if (h.kind === 'switch') {
        const oldPSpec = entities.get(h.oldAttach.parent);
        const oldPPose = poses.get(h.oldAttach.parent);
        const childForGhost = h.oldAttach.localMotion
          ? { ...h.preLocalPose, w: solved.w, h: solved.h, d: solved.d }
          : { x: 0, y: 0, z: 0, w: solved.w, h: solved.h, d: solved.d, rotation: solved.rotation, rotX: solved.rotX, rotY: solved.rotY };
        const ghost = solveAttachPose(eSpec, childForGhost, h.oldAttach, oldPSpec, oldPPose);
        const aOld = worldAnchor(eSpec, ghost, anchorName);
        const jump = Math.hypot(aNew.x - aOld.x, aNew.y - aOld.y, (aNew.z ?? 0) - (aOld.z ?? 0));
        if (jump > maxJump + EPS) {
          recordDiag(
            `C2V_HANDOFF_JUMP:${h.eid}:${h.curAttach.id}`,
            rigError('C2V_HANDOFF_JUMP',
              `Handoff jump on ${h.eid} from ${h.oldAttach.parent} to ${h.curAttach.parent} at frame ${f}: ${jump.toFixed(2)}px > ${maxJump}px`,
              { frame: f, relation: h.curAttach.id, child: h.eid, fromParent: h.oldAttach.parent, toParent: h.curAttach.parent, jumpPx: jump, maxJump }),
            f,
            jump
          );
        }
      } else if (h.kind === 'enter') {
        const aOld = worldAnchor(eSpec, h.preWorldPose, anchorName);
        const jump = Math.hypot(aNew.x - aOld.x, aNew.y - aOld.y, (aNew.z ?? 0) - (aOld.z ?? 0));
        if (jump > maxJump + EPS) {
          recordDiag(
            `C2V_HANDOFF_JUMP:${h.eid}:${h.curAttach.id}`,
            rigError('C2V_HANDOFF_JUMP',
              `Handoff jump on ${h.eid} entering attach to ${h.curAttach.parent} at frame ${f}: ${jump.toFixed(2)}px > ${maxJump}px`,
              { frame: f, relation: h.curAttach.id, child: h.eid, fromParent: null, toParent: h.curAttach.parent, jumpPx: jump, maxJump }),
            f,
            jump
          );
        }
      }
    }

    // Update previous-frame contact tracking for all still-unresolved single-axis on_contact events
    for (const ev of events.values()) {
      if (ev.resolved !== null || !ev.spec.on_contact) continue;
      const cfg = ev.spec.on_contact;
      const axis = cfg.axis ?? 'xy';
      if (axis !== 'x' && axis !== 'y' && axis !== 'z') continue;
      const ra = parseRef(cfg.a, entities), rb = parseRef(cfg.b, entities);
      const entA = entities.get(ra.entity), poseA = poses.get(ra.entity);
      const entB = entities.get(rb.entity), poseB = poses.get(rb.entity);
      const crossAxes = axis === 'x' ? ['y', 'z'] : axis === 'y' ? ['x', 'z'] : ['x', 'y'];
      const bA = poseBounds(entA, poseA), bB = poseBounds(entB, poseB);
      const crossOk = cfg.requireCrossOverlap === false
        ? true
        : crossAxes.every(cax => boundsOverlapOnAxis(bA, bB, cax));
      const diff = worldAnchor(entB, poseB, rb.member)[axis] - worldAnchor(entA, poseA, ra.member)[axis];
      prevContactState.set(ev.spec.id, { crossOk, diff });
    }

    // 5e. Resolve 2-link analytical IK limbs (grouped by limb so non-overlapping windows never clobber active limb!)
    const frameLimbs = Object.create(null);
    for (const limbId of limbIds) {
      const activeForLimb = reachByLimb.get(limbId).filter(r => isWindowActive(r.when, f, events, frames));
      if (activeForLimb.length > 1) {
        const sources = activeForLimb.map(r => r.id);
        recordDiag(
          `C2V_OVERCONSTRAINED:limb:${limbId}:${sources.join(',')}`,
          rigError('C2V_OVERCONSTRAINED', `Multiple active reach relations on limb ${limbId} at frame ${f}`,
            { frame: f, limb: limbId, sources }),
          f
        );
      }
      if (activeForLimb.length === 0) {
        frameLimbs[limbId] = Object.freeze({ id: limbId, visible: false });
      } else {
        const rel = activeForLimb[0];
        const rootPt = worldAnchor(entities.get(rel._root.entity), poses.get(rel._root.entity), rel._root.member);
        const targetPt = worldAnchor(entities.get(rel._target.entity), poses.get(rel._target.entity), rel._target.member);
        const onUnreachable = collectDiagnostics
          ? (err, excess) => diag.add(`C2V_UNREACHABLE:${limbId}:${rel.id}`, err, f, excess)
          : null;
        const solvedLimb = solveReach(limbId, rel, f, rootPt, targetPt, onUnreachable, prevLimbState.get(limbId) ?? null);
        frameLimbs[limbId] = solvedLimb;
        const dxL = solvedLimb.end.x - solvedLimb.root.x;
        const dzL = (solvedLimb.end.z ?? 0) - (solvedLimb.root.z ?? 0);
        const hL = Math.hypot(dxL, dzL);
        const prevL = prevLimbState.get(limbId);
        prevLimbState.set(limbId, {
          uxH: hL > 1e-6 ? dxL / hL : (prevL?.uxH ?? 1),
          uzH: hL > 1e-6 ? dzL / hL : (prevL?.uzH ?? 0),
          joint: solvedLimb.joint,
          end: solvedLimb.end,
        });
      }
    }

    // 5f. Resolve discrete states & visibility (sorted chronologically by resolved frame), store pre-frozen frame entities/limbs
    const frameEntities = Object.create(null);
    for (const eid of entityIds) {
      let st = entities.get(eid).state;
      let vis = entities.get(eid).visible;
      const triggeredSc = [];
      for (const sc of stateChanges) {
        if (sc.target !== eid) continue;
        const scF = resolveBound(sc.at, events, frames, false);
        if (scF !== null && f >= scF) triggeredSc.push({ scF, sc });
      }
      triggeredSc.sort((a, b) => a.scF - b.scF || a.sc._idx - b.sc._idx);
      for (const { sc } of triggeredSc) {
        if (sc.state !== undefined) st = sc.state;
        if (typeof sc.visible === 'boolean') vis = sc.visible;
      }
      const activeLayer = prevAttach.get(eid)?.layer ?? null;
      frameEntities[eid] = freezeEntityFrame(entities.get(eid), poses.get(eid), st, vis, managedMap.get(eid), activeLayer);
    }

    // 5g. Resolve optional declarative 3D camera pose for frame f
    let frameCamera = null;
    if (cameraSpec) {
      const camState = { ...lastCamState };
      const camWritten = new Map();
      const evalCamKey = (d, keyIdx, v, ax) => {
        if (typeof v === 'number') return v;
        if (v === 'current') {
          if (!d._currentSnap.has(keyIdx)) d._currentSnap.set(keyIdx, camState[d.target]);
          return d._currentSnap.get(keyIdx);
        }
        const pt = worldAnchor(entities.get(v._to.entity), poses.get(v._to.entity), v._to.member);
        return pt[ax] + (v.offset ?? 0);
      };
      for (const d of cameraSpec.drivers) {
        const startF = d.startEvent === undefined ? 0 : resolveBound(d.startEvent, events, frames, false);
        if (startF === null || f < startF) continue;
        const stopF = d.stopEvent === undefined ? null : resolveBound(d.stopEvent, events, frames, true);
        if (stopF !== null && f > stopF) continue;
        if (d.when && !isWindowActive(d.when, f, events, frames)) continue;
        if (camWritten.has(d.target)) {
          const sources = [camWritten.get(d.target), d.id];
          recordDiag(
            `C2V_OVERCONSTRAINED:camera:${d.target}:${sources.join(',')}`,
            rigError('C2V_OVERCONSTRAINED', `Multiple active camera drivers on camera.${d.target} at frame ${f}`,
              { frame: f, entity: 'camera', dof: d.target, sources }),
            f
          );
        }
        const localT = d.startEvent === undefined ? f : f - startF;
        const ax = d.target.includes('.') ? d.target.split('.')[1] : null;
        const keys = d.keys;
        let val;
        if (localT <= keys[0][0]) val = evalCamKey(d, 0, keys[0][1], ax);
        else if (localT >= keys.at(-1)[0]) val = evalCamKey(d, keys.length - 1, keys.at(-1)[1], ax);
        else {
          const j = keys.findIndex(([k]) => k >= localT);
          const [a, va] = keys[j - 1], [b, vb, segEase] = keys[j];
          const u = applyEasing((localT - a) / (b - a), segEase ?? d.easing ?? 'linear');
          val = evalCamKey(d, j - 1, va, ax) + (evalCamKey(d, j, vb, ax) - evalCamKey(d, j - 1, va, ax)) * u;
        }
        camState[d.target] = val;
        camWritten.set(d.target, d.id);
      }
      lastCamState = camState;
      frameCamera = Object.freeze({
        position: Object.freeze({ x: camState['position.x'], y: camState['position.y'], z: camState['position.z'] }),
        target: Object.freeze({ x: camState['target.x'], y: camState['target.y'], z: camState['target.z'] }),
        fov: camState.fov,
        keepInFrame: Object.freeze([...cameraSpec.keepInFrame]),
      });
    }

    rawFrames[f] = {
      entities: Object.freeze(frameEntities),
      limbs: Object.freeze(frameLimbs),
      camera: frameCamera,
    };
  }

  // 6. Verify all declared events actually triggered & no event-bounded when window resolved inverted/empty
  for (const [id, ev] of events) {
    if (ev.resolved === null) {
      const key = `C2V_UNTRIGGERED_EVENT:${id}`;
      if (!collectDiagnostics || !diag.has(key)) {
        const probe = collectDiagnostics ? contactProbe.get(id) : null;
        const detail = probe
          ? {
              event: id,
              spec: ev.spec,
              everCrossOverlap: probe.everCrossOverlap,
              minAxisGapPx: Number.isFinite(probe.minGapAny) ? +probe.minGapAny.toFixed(2) : null,
              minAxisGapFrame: probe.minGapAnyFrame,
              minGapWithCrossOverlapPx: Number.isFinite(probe.minGapCrossOk) ? +probe.minGapCrossOk.toFixed(2) : null,
              minGapWithCrossOverlapFrame: probe.minGapCrossOkFrame,
              sampleAtMinGap: probe.sampleAtMin,
            }
          : { event: id, spec: ev.spec };
        recordDiag(
          key,
          rigError('C2V_UNTRIGGERED_EVENT', `Event ${id} never triggered within [0, ${frames})`, detail),
          frames - 1
        );
      }
    }
  }
  const checkResolvedWhen = (when, ownerDesc, allowEmpty = false) => {
    if (!when || allowEmpty) return;
    const s = resolveBound(when[0], events, frames, false);
    const e = resolveBound(when[1], events, frames, true);
    if (s !== null && e !== null && s >= e) {
      recordDiag(
        `C2V_RIG_SCHEMA:when:${ownerDesc}`,
        rigError('C2V_RIG_SCHEMA', `Resolved when window [${s}, ${e}) is inverted or empty on ${ownerDesc}`,
          { owner: ownerDesc, start: s, end: e }),
        s
      );
    }
  };
  for (const r of relations) checkResolvedWhen(r.when, `relation ${r.id}`, r.allowEmptyWhen);
  for (const r of reachRels) checkResolvedWhen(r.when, `reach ${r.id}`, r.allowEmptyWhen);
  for (const d of allDrivers) checkResolvedWhen(d.when, `driver ${d.id}`, d.allowEmptyWhen);
  for (const ev of events.values()) checkResolvedWhen(ev.spec.on_contact?.when, `event ${ev.spec.id}`, ev.spec.allowEmptyWhen);

  if (collectDiagnostics && diag.size() > 0) {
    return null;
  }

  // 7. Attach 1st-order derived kinematics (vx, vy, speed in px/frame), complete resolved event timetable, and triggered flags
  const resolvedEvents = Object.freeze(Object.fromEntries([...events.entries()].map(([id, ev]) => [id, ev.resolved])));
  const table = new Array(frames);
  const cleanZero = (v) => (Math.abs(v) < EPS ? 0 : v);
  for (let f = 0; f < frames; f++) {
    const triggered = Object.create(null);
    for (const [id, ev] of events) triggered[id] = ev.resolved <= f;
    const prevIdx = f > 0 ? f - 1 : 0;
    const nextIdx = f > 0 ? f : Math.min(1, frames - 1);
    const frameEntitiesWithVel = Object.create(null);
    for (const eid of entityIds) {
      const cur = rawFrames[f].entities[eid];
      const p0 = rawFrames[prevIdx].entities[eid].anchors.center;
      const p1 = rawFrames[nextIdx].entities[eid].anchors.center;
      const vx = cleanZero(p1.x - p0.x);
      const vy = cleanZero(p1.y - p0.y);
      const vz = cleanZero((p1.z ?? 0) - (p0.z ?? 0));
      const speed = cleanZero(Math.hypot(vx, vy, vz));
      frameEntitiesWithVel[eid] = Object.freeze({ ...cur, vx, vy, vz, speed });
    }
    table[f] = Object.freeze({
      frame: f,
      frames,
      fps,
      entities: Object.freeze(frameEntitiesWithVel),
      limbs: rawFrames[f].limbs,
      camera: rawFrames[f].camera,
      events: resolvedEvents,
      triggered: Object.freeze(triggered),
    });
  }

  function sample(f) {
    if (!Number.isSafeInteger(f) || f < 0 || f >= frames) throw rigError('C2V_RIG_RANGE', `Frame ${f} outside [0, ${frames})`);
    return table[f];
  }
  sample.frames = frames;
  sample.fps = fps;
  sample.events = resolvedEvents;
  sample.order = Object.freeze([...entityIds]);
  return sample;
}

export function compileRig(spec) {
  return compileRigCore(spec, { collectDiagnostics: false });
}

export function diagnoseRig(spec) {
  const diag = createDiagCollector();
  try {
    const compiledRig = compileRigCore(spec, { collectDiagnostics: true, diag });
    const diagnostics = diag.toArray();
    if (diagnostics.length > 0 || !compiledRig) {
      return { ok: false, compiledRig: null, diagnostics };
    }
    return { ok: true, compiledRig, diagnostics: [] };
  } catch (err) {
    const frame = Number.isInteger(err?.detail?.frame) ? err.detail.frame : null;
    diag.add(`FATAL:${err?.code ?? 'C2V_RIG_ERROR'}:${err?.message ?? ''}`, err, frame, 0);
    return { ok: false, compiledRig: null, diagnostics: diag.toArray() };
  }
}
