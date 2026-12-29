// Deterministic Three.js WebGL2 stage wrapper for Code2Video Engine A (`engine: 'three'`).
// Bundled into packaged projects as `rig-three.js`.
// Guarantees:
// 1. Synchronous frame-exact WebGL rendering (`preserveDrawingBuffer: true`) with zero async `useFrame` lag;
// 2. One persistent WebGLRenderer + setup-once/update-per-frame lifecycle (zero GPU memory leaks over 1500+ frames);
// 3. Live 3D THREE.Box3 -> 2D screen projection into transparent `<svg data-c2v-id="scene-root">` proxy rects,
//    making unmodified `scanBindings()`, V1 counterfactual probes, V2 high-res crops/overlays, and V3 repair work natively in 3D!

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { cancelRender, continueRender, delayRender, staticFile } from 'remotion';

export const DEFAULT_WORLD_SCALE = 0.01;
export const DEFAULT_ORIGIN_X = 960;
export const DEFAULT_ORIGIN_Y = 540;
const SVG_NS = 'http://www.w3.org/2000/svg';

// Convert a 2D rig point (origin top-left, Y-down) into Three.js world space (origin stage center, Y-up).
export function rigPointToWorld3D(x, y, { z = 0, scale = DEFAULT_WORLD_SCALE, originX = DEFAULT_ORIGIN_X, originY = DEFAULT_ORIGIN_Y } = {}) {
  const rx = Number.isFinite(x) ? x : originX;
  const ry = Number.isFinite(y) ? y : originY;
  const rz = Number.isFinite(z) ? z : 0;
  return {
    x: (rx - originX) * scale,
    y: (originY - ry) * scale,
    z: rz,
  };
}

// Convert a compiled L2 rig entity snapshot into Three.js world-space center, dimensions, 3D Euler rotation (rad, 'XYZ'), and 3D anchors.
// Supports both legacy 2D entities (z=0, d=0, rotX=0, rotY=0 -> bit-identical with opts.z) and full 3D L2 entities.
export function rigToWorld3D(entity, opts = {}) {
  const scale = Number.isFinite(opts.scale) ? opts.scale : DEFAULT_WORLD_SCALE;
  const originX = Number.isFinite(opts.originX) ? opts.originX : DEFAULT_ORIGIN_X;
  const originY = Number.isFinite(opts.originY) ? opts.originY : DEFAULT_ORIGIN_Y;
  const zOffset = Number.isFinite(opts.z) ? opts.z : 0;

  if (!entity) {
    return {
      x: 0, y: 0, z: zOffset, cx: 0, cy: 0, cz: zOffset, w: 0, h: 0, d: 0,
      rotX: 0, rotY: 0, rotZ: 0, scaleX: 1, scaleY: 1, scaleZ: 1, visible: false, state: 'hidden', anchors3D: {},
    };
  }

  const rw = Number.isFinite(entity.w) ? entity.w : 0;
  const rh = Number.isFinite(entity.h) ? entity.h : 0;
  const rd = Number.isFinite(entity.d) ? entity.d : 0;
  const rx = Number.isFinite(entity.x) ? entity.x : originX;
  const ry = Number.isFinite(entity.y) ? entity.y : originY;
  const rz = Number.isFinite(entity.z) ? entity.z : 0;

  const w = rw * scale;
  const h = rh * scale;
  const d = Number.isFinite(opts.depth)
    ? opts.depth
    : (rd > 0 ? rd * scale : (Math.min(w || 0.2, h || 0.2) || 0.2));
  const cx = (rx + rw * 0.5 - originX) * scale;
  const cy = (originY - (ry + rh * 0.5)) * scale;
  const cz = (rz + rd * 0.5) * scale + zOffset;
  const topLeft = rigPointToWorld3D(rx, ry, { z: rz * scale + zOffset, scale, originX, originY });
  const rotX = ((Number.isFinite(entity.rotX) ? entity.rotX : 0) * Math.PI) / 180;
  const rotY = ((Number.isFinite(entity.rotY) ? entity.rotY : 0) * Math.PI) / 180;
  const rotZ = -((Number.isFinite(entity.rotation) ? entity.rotation : 0) * Math.PI) / 180;

  const anchors3D = {};
  if (entity.anchors && typeof entity.anchors === 'object') {
    for (const [k, pt] of Object.entries(entity.anchors)) {
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        const ptZ = (Number.isFinite(pt.z) ? pt.z : 0) * scale + zOffset;
        anchors3D[k] = rigPointToWorld3D(pt.x, pt.y, { z: ptZ, scale, originX, originY });
      }
    }
  }

  return {
    x: cx,
    y: cy,
    z: cz,
    cx,
    cy,
    cz,
    topLeftX: topLeft.x,
    topLeftY: topLeft.y,
    w,
    h,
    d,
    rotX,
    rotY,
    rotZ,
    scaleX: Number.isFinite(entity.scaleX) ? entity.scaleX : 1,
    scaleY: Number.isFinite(entity.scaleY) ? entity.scaleY : 1,
    scaleZ: Number.isFinite(entity.scaleZ) ? entity.scaleZ : 1,
    visible: entity.visible !== false,
    state: entity.state ?? 'idle',
    anchors3D,
  };
}

// Convert a compiled L2 declarative camera snapshot into Three.js world-space position, target, and fov.
export function rigCameraToWorld3D(cam, opts = {}) {
  if (!cam || !cam.position || !cam.target) return null;
  const scale = Number.isFinite(opts.scale) ? opts.scale : DEFAULT_WORLD_SCALE;
  const originX = Number.isFinite(opts.originX) ? opts.originX : DEFAULT_ORIGIN_X;
  const originY = Number.isFinite(opts.originY) ? opts.originY : DEFAULT_ORIGIN_Y;
  const position = rigPointToWorld3D(cam.position.x, cam.position.y, {
    z: (Number.isFinite(cam.position.z) ? cam.position.z : 1600) * scale,
    scale, originX, originY,
  });
  const target = rigPointToWorld3D(cam.target.x, cam.target.y, {
    z: (Number.isFinite(cam.target.z) ? cam.target.z : 0) * scale,
    scale, originX, originY,
  });
  return {
    position,
    target,
    fov: Number.isFinite(cam.fov) ? cam.fov : 38,
    keepInFrame: Array.isArray(cam.keepInFrame) ? cam.keepInFrame : [],
  };
}

// Map a live rendered Three.js world-space Box3 back into rig coordinate units [x, y, w, h] for 2D-compat checks.
export function world3DBoxToRigBox(box3, { scale = DEFAULT_WORLD_SCALE, originX = DEFAULT_ORIGIN_X, originY = DEFAULT_ORIGIN_Y } = {}) {
  if (!box3 || box3.isEmpty()) return null;
  const inv = 1 / scale;
  const x = originX + box3.min.x * inv;
  const y = originY - box3.max.y * inv;
  const w = (box3.max.x - box3.min.x) * inv;
  const h = (box3.max.y - box3.min.y) * inv;
  if (![x, y, w, h].every(Number.isFinite)) return null;
  return [x, y, w, h];
}

// Map a live rendered Three.js world-space Box3 back into full 3D rig coordinate units [x, y, z, w, h, d].
export function world3DBoxToRigBox3(box3, { scale = DEFAULT_WORLD_SCALE, originX = DEFAULT_ORIGIN_X, originY = DEFAULT_ORIGIN_Y } = {}) {
  if (!box3 || box3.isEmpty()) return null;
  const inv = 1 / scale;
  const x = originX + box3.min.x * inv;
  const y = originY - box3.max.y * inv;
  const z = box3.min.z * inv;
  const w = (box3.max.x - box3.min.x) * inv;
  const h = (box3.max.y - box3.min.y) * inv;
  const d = (box3.max.z - box3.min.z) * inv;
  if (![x, y, z, w, h, d].every(Number.isFinite)) return null;
  return [x, y, z, w, h, d];
}

function isObjectEffectivelyVisible(obj) {
  let cur = obj;
  while (cur) {
    if (cur.visible === false) return false;
    cur = cur.parent;
  }
  return true;
}

const BOX_EDGES = [
  [0, 1], [0, 2], [0, 4],
  [1, 3], [1, 5],
  [2, 3], [2, 6],
  [3, 7],
  [4, 5], [4, 6],
  [5, 7],
  [6, 7],
];

function projectObject3DToStage(obj, camera, width, height, coordOpts) {
  if (!obj || !isObjectEffectivelyVisible(obj)) return null;
  const box3 = new THREE.Box3().setFromObject(obj);
  if (box3.isEmpty()) return null;

  const min = box3.min;
  const max = box3.max;
  const worldCorners = [
    new THREE.Vector3(min.x, min.y, min.z),
    new THREE.Vector3(min.x, min.y, max.z),
    new THREE.Vector3(min.x, max.y, min.z),
    new THREE.Vector3(min.x, max.y, max.z),
    new THREE.Vector3(max.x, min.y, min.z),
    new THREE.Vector3(max.x, min.y, max.z),
    new THREE.Vector3(max.x, max.y, min.z),
    new THREE.Vector3(max.x, max.y, max.z),
  ];

  // Transform into camera view space and clip the 12 Box3 edges against the near plane (z <= -near)
  // so vertices behind the camera never suffer negative-w perspective sign-flip!
  const nearZ = -Math.max(1e-3, Number.isFinite(camera.near) ? camera.near : 0.1);
  const viewCorners = worldCorners.map(c => c.applyMatrix4(camera.matrixWorldInverse));
  let behindNearCount = 0;
  for (const vc of viewCorners) {
    if (vc.z > nearZ) behindNearCount++;
  }
  if (behindNearCount === viewCorners.length) return null;

  const clippedViewPts = [];
  if (behindNearCount === 0) {
    clippedViewPts.push(...viewCorners);
  } else {
    for (const [i, j] of BOX_EDGES) {
      const a = viewCorners[i];
      const b = viewCorners[j];
      const aIn = a.z <= nearZ;
      const bIn = b.z <= nearZ;
      if (aIn && bIn) {
        clippedViewPts.push(a, b);
      } else if (aIn !== bIn) {
        const dz = b.z - a.z;
        const t = Math.abs(dz) > 1e-9 ? (nearZ - a.z) / dz : 0;
        const hit = new THREE.Vector3(
          a.x + (b.x - a.x) * t,
          a.y + (b.y - a.y) * t,
          nearZ
        );
        clippedViewPts.push(aIn ? a : b, hit);
      }
    }
  }
  if (clippedViewPts.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const vp of clippedViewPts) {
    const ndc = vp.clone().applyMatrix4(camera.projectionMatrix);
    if (![ndc.x, ndc.y, ndc.z].every(Number.isFinite)) continue;
    const sx = (ndc.x * 0.5 + 0.5) * width;
    const sy = (-ndc.y * 0.5 + 0.5) * height;
    if (sx < minX) minX = sx;
    if (sx > maxX) maxX = sx;
    if (sy < minY) minY = sy;
    if (sy > maxY) maxY = sy;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null;

  const rawStageBox = [minX, minY, Math.max(0, maxX - minX), Math.max(0, maxY - minY)];

  // Clamp proxy SVG rect to stage bounds so V2 crops stay in-bounds, while rawStageBox preserves true unclamped extent for frustum gating!
  const cx0 = Math.max(0, Math.min(width, minX));
  const cy0 = Math.max(0, Math.min(height, minY));
  const cx1 = Math.max(0, Math.min(width, maxX));
  const cy1 = Math.max(0, Math.min(height, maxY));
  const sw = cx1 - cx0;
  const sh = cy1 - cy0;
  if (sw <= 0.5 || sh <= 0.5) return null;

  const sceneBox = world3DBoxToRigBox(box3, coordOpts);
  const sceneBox3 = world3DBoxToRigBox3(box3, coordOpts);
  if (!sceneBox || !sceneBox3) return null;

  return {
    stageBox: [cx0, cy0, sw, sh],
    rawStageBox,
    nearClipped: behindNearCount > 0,
    sceneBox,
    sceneBox3,
    worldBox: [min.x, min.y, min.z, max.x, max.y, max.z],
  };
}

function disposeObjectTree(root) {
  if (!root || typeof root.traverse !== 'function') return;
  const disposedGeos = new Set();
  const disposedMats = new Set();
  const disposedTex = new Set();
  root.traverse(node => {
    if (node.geometry && !disposedGeos.has(node.geometry)) {
      disposedGeos.add(node.geometry);
      node.geometry.dispose?.();
    }
    const mats = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
    for (const m of mats) {
      if (!m || disposedMats.has(m)) continue;
      disposedMats.add(m);
      for (const val of Object.values(m)) {
        if (val && typeof val === 'object' && val.isTexture && !disposedTex.has(val)) {
          disposedTex.add(val);
          val.dispose?.();
        }
      }
      m.dispose?.();
    }
  });
}

function makeProxyRect(doc, stageBox, sceneBox, worldBox, extraAttrs = {}, sceneBox3 = null, rawStageBox = null, nearClipped = false) {
  const rect = doc.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('x', stageBox[0].toFixed(2));
  rect.setAttribute('y', stageBox[1].toFixed(2));
  rect.setAttribute('width', stageBox[2].toFixed(2));
  rect.setAttribute('height', stageBox[3].toFixed(2));
  rect.setAttribute('fill', 'transparent');
  rect.setAttribute('stroke', 'none');
  rect.setAttribute('data-c2v-scene-box', sceneBox.map(v => v.toFixed(4)).join(','));
  if (sceneBox3) {
    rect.setAttribute('data-c2v-scene-box3', sceneBox3.map(v => v.toFixed(4)).join(','));
  }
  if (rawStageBox) {
    rect.setAttribute('data-c2v-raw-stage-box', rawStageBox.map(v => v.toFixed(2)).join(','));
  }
  if (nearClipped) {
    rect.setAttribute('data-c2v-near-clipped', '1');
  }
  rect.setAttribute('data-c2v-world-box', worldBox.map(v => v.toFixed(4)).join(','));
  for (const [k, v] of Object.entries(extraAttrs)) {
    rect.setAttribute(k, String(v));
  }
  return rect;
}

// Project all onstage L2 rig entity anchors synchronously into 2D stage coordinates
// so `renderHud` can draw crisp world-locked callout leader lines on the very first React pass.
export function projectRigAnchorsToStage(rig, width, height, coordOpts = {}, camFallback = {}) {
  const out = {};
  if (!rig || !rig.entities || rig?.editorial?.hudOnly) return out;
  const fov = Number.isFinite(camFallback.fov) ? camFallback.fov : 38;
  const near = Number.isFinite(camFallback.near) ? camFallback.near : 0.1;
  const far = Number.isFinite(camFallback.far) ? camFallback.far : 500;
  const cam = new THREE.PerspectiveCamera(fov, width / height, near, far);
  if (rig.camera) {
    const cam3D = rigCameraToWorld3D(rig.camera, coordOpts);
    if (cam3D) {
      cam.fov = cam3D.fov;
      cam.updateProjectionMatrix();
      cam.position.set(cam3D.position.x, cam3D.position.y, cam3D.position.z);
      cam.lookAt(cam3D.target.x, cam3D.target.y, cam3D.target.z);
    } else {
      cam.position.set(0, 0, 16);
      cam.lookAt(0, 0, 0);
    }
  } else {
    cam.position.set(0, 0, 16);
    cam.lookAt(0, 0, 0);
  }
  cam.updateMatrixWorld(true);

  const v = new THREE.Vector3();
  const projectPt = (pt) => {
    v.set(pt.x, pt.y, pt.z).applyMatrix4(cam.matrixWorldInverse);
    const inFront = v.z <= -Math.max(1e-3, cam.near);
    if (!inFront) return { x: 0, y: 0, ndcZ: 2, inFrustum: false, visible: false };
    v.applyMatrix4(cam.projectionMatrix);
    if (![v.x, v.y, v.z].every(Number.isFinite)) {
      return { x: 0, y: 0, ndcZ: 2, inFrustum: false, visible: false };
    }
    const sx = (v.x * 0.5 + 0.5) * width;
    const sy = (-v.y * 0.5 + 0.5) * height;
    const inFrustum = sx >= 0 && sx <= width && sy >= 0 && sy <= height && v.z >= -1 && v.z <= 1;
    return { x: +sx.toFixed(2), y: +sy.toFixed(2), ndcZ: +v.z.toFixed(4), inFrustum, visible: true };
  };

  for (const [id, ent] of Object.entries(rig.entities)) {
    if (!ent || ent.visible === false) continue;
    const p = rigToWorld3D(ent, coordOpts);
    const entry = {
      center: projectPt({ x: p.cx, y: p.cy, z: p.cz }),
    };
    for (const [ak, apt] of Object.entries(p.anchors3D ?? {})) {
      entry[ak] = projectPt(apt);
    }
    out[id] = entry;
  }
  return out;
}

// Bake a procedural softbox studio IBL environment map ONCE via PMREMGenerator (zero external HDR fetch, ~0ms/frame).
export function createStudioEnvironment(renderer, preset = 'studio') {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader?.();
  const envScene = new THREE.Scene();
  const mode = String(preset || 'studio').toLowerCase();
  const isBright = mode === 'bright';
  const isIndustrial = mode === 'industrial';

  const wallColor = isBright ? 0x263244 : isIndustrial ? 0x0b1019 : 0x111827;
  const room = new THREE.Mesh(
    new THREE.BoxGeometry(28, 18, 28),
    new THREE.MeshBasicMaterial({ color: wallColor, side: THREE.BackSide })
  );
  envScene.add(room);

  const addPanel = (colorHex, intensity, w, h, pos, lookTarget = [0, 0, 0]) => {
    const col = new THREE.Color(colorHex).multiplyScalar(intensity);
    const mat = new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.lookAt(lookTarget[0], lookTarget[1], lookTarget[2]);
    envScene.add(mesh);
  };

  // Overhead softbox key + warm side fill + crisp cool rim strips + subtle floor bounce
  addPanel(0xf8fbff, isBright ? 4.4 : isIndustrial ? 3.2 : 3.6, 12, 8, [0, 8.2, 2.5]);
  addPanel(0xfff1dc, isBright ? 2.6 : 2.1, 7, 6, [-11.5, 3.2, 6.5]);
  addPanel(0x9bd0ff, isBright ? 2.4 : isIndustrial ? 2.8 : 2.3, 8, 5, [11.5, 4.2, -5.5]);
  addPanel(0xe2ecff, isBright ? 2.0 : 1.5, 10, 2.2, [0, 5.5, -11.5]);
  addPanel(isIndustrial ? 0x1e293b : 0x253042, 0.9, 18, 18, [0, -8.2, 0]);

  const rt = pmrem.fromScene(envScene, 0.04);
  disposeObjectTree(envScene);
  pmrem.dispose();
  return rt;
}

// Compact parametric CAD & optical helper kit attached to ctx.cad (zero external dependencies).
export function createCadHelpers(renderer) {
  return {
    chamferBox(w, h, d, bevel = 0.04, bevelSegments = 2) {
      const b = Math.max(0, Math.min(bevel, Math.min(w, h, d) * 0.24));
      if (b <= 1e-5) return new THREE.BoxGeometry(w, h, d);
      const iw = Math.max(1e-4, w - 2 * b);
      const ih = Math.max(1e-4, h - 2 * b);
      const id = Math.max(1e-4, d - 2 * b);
      const s = new THREE.Shape();
      const hw = iw * 0.5;
      const hh = ih * 0.5;
      s.moveTo(-hw, -hh);
      s.lineTo(hw, -hh);
      s.lineTo(hw, hh);
      s.lineTo(-hw, hh);
      s.closePath();
      const geo = new THREE.ExtrudeGeometry(s, {
        depth: id,
        bevelEnabled: true,
        bevelThickness: b,
        bevelSize: b,
        bevelOffset: 0,
        bevelSegments,
        curveSegments: 8,
      });
      geo.center();
      return geo;
    },
    chamferRing(outerR, innerR, depth, bevel = 0.02, curveSegments = 48) {
      const b = Math.max(0, Math.min(bevel, (outerR - innerR) * 0.24, depth * 0.24));
      const shape = new THREE.Shape();
      shape.absarc(0, 0, Math.max(1e-4, outerR - b), 0, Math.PI * 2, false);
      if (innerR > 1e-4) {
        const hole = new THREE.Path();
        hole.absarc(0, 0, innerR + b, 0, Math.PI * 2, true);
        shape.holes.push(hole);
      }
      const geo = new THREE.ExtrudeGeometry(shape, {
        depth: Math.max(1e-4, depth - 2 * b),
        bevelEnabled: b > 1e-5,
        bevelThickness: b,
        bevelSize: b,
        bevelSegments: 2,
        curveSegments,
      });
      geo.center();
      return geo;
    },
    softContactShadow(w, d, { opacity = 0.42, color = '#020617' } = {}) {
      const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
      let tex = null;
      if (canvas) {
        canvas.width = 128;
        canvas.height = 128;
        const c2d = canvas.getContext('2d');
        const g = c2d.createRadialGradient(64, 64, 6, 64, 64, 62);
        g.addColorStop(0, 'rgba(0,0,0,1)');
        g.addColorStop(0.55, 'rgba(0,0,0,0.45)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        c2d.fillStyle = g;
        c2d.fillRect(0, 0, 128, 128);
        tex = new THREE.CanvasTexture(canvas);
      }
      const mat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(color),
        alphaMap: tex,
        transparent: true,
        opacity,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, d), mat);
      mesh.rotation.x = -Math.PI * 0.5;
      return mesh;
    },
    cutawayPlane(normal, constant = 0) {
      if (renderer) renderer.localClippingEnabled = true;
      const n = Array.isArray(normal)
        ? new THREE.Vector3(normal[0], normal[1], normal[2]).normalize()
        : normal.clone().normalize();
      return new THREE.Plane(n, constant);
    },
  };
}

// Crisp world-anchored 2D vector callout leader line for renderHud({ hudAnchors }).
export function RigCallout({
  anchor,
  dx = 96,
  dy = -68,
  shelfWidth = 176,
  label = '',
  value = '',
  accent = '#22D3EE',
  opacity = 1,
}) {
  if (!anchor || !anchor.visible || !(opacity > 0.01)) return null;
  const ax = anchor.x;
  const ay = anchor.y;
  const ex = ax + dx;
  const ey = ay + dy;
  const dir = dx >= 0 ? 1 : -1;
  const sx = ex + dir * shelfWidth;
  const textAnchor = dir >= 0 ? 'start' : 'end';
  const tx = ex + dir * 10;
  return React.createElement(
    'g',
    { opacity: opacity.toFixed(3), 'data-c2v-callout': label || 'callout' },
    React.createElement('circle', { cx: ax, cy: ay, r: 7, fill: accent, opacity: 0.22 }),
    React.createElement('circle', { cx: ax, cy: ay, r: 3.5, fill: accent, stroke: '#0B111C', strokeWidth: 1.5 }),
    React.createElement('polyline', {
      points: `${ax},${ay} ${ex},${ey} ${sx},${ey}`,
      fill: 'none',
      stroke: accent,
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      opacity: 0.9,
    }),
    label
      ? React.createElement(
          'text',
          {
            x: tx,
            y: ey - 8,
            textAnchor,
            fill: '#CBD5E1',
            fontSize: 12,
            fontWeight: 700,
            letterSpacing: '1.2',
            style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
          },
          label
        )
      : null,
    value
      ? React.createElement(
          'text',
          {
            x: tx,
            y: ey + 18,
            textAnchor,
            fill: '#F8FAFC',
            fontSize: 17,
            fontWeight: 700,
            style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
          },
          value
        )
      : null
  );
}

// ============================================================================
// Phase 2B: Lightweight Single-Pass Screen-Space Velocity Motion Blur Pipeline
// ============================================================================
const VEL_VERT = `
uniform mat4 uPrevViewProj;
uniform mat4 uDeltaInv;
varying vec4 vCurrClip;
varying vec4 vPrevClip;
void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vCurrClip = projectionMatrix * viewMatrix * worldPos;
  vec4 prevWorldPos = uDeltaInv * worldPos;
  vPrevClip = uPrevViewProj * prevWorldPos;
  gl_Position = vCurrClip;
}
`;

const VEL_FRAG = `
uniform float uMaxVel;
uniform float uVelZero;
uniform float uVelScale;
varying vec4 vCurrClip;
varying vec4 vPrevClip;
void main() {
  vec2 currUv = (vCurrClip.xy / max(abs(vCurrClip.w), 1e-5)) * 0.5 + 0.5;
  vec2 prevUv = (vPrevClip.xy / max(abs(vPrevClip.w), 1e-5)) * 0.5 + 0.5;
  vec2 vel = currUv - prevUv;
  vec2 enc = clamp(vel / max(uMaxVel, 1e-5), -1.0, 1.0) * uVelScale + uVelZero;
  gl_FragColor = vec4(enc.x, enc.y, 0.0, 1.0);
}
`;

const BLUR_VERT = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const BLUR_FRAG = `
uniform sampler2D tColor;
uniform sampler2D tVelocity;
uniform vec2 uResolution;
uniform vec3 uBgLinear;
uniform float uHasBg;
uniform float uMaxVel;
uniform float uShutter;
uniform float uVelZero;
uniform float uVelScale;
uniform int uSamples;
varying vec2 vUv;

vec2 decodeVel(vec2 uv) {
  vec2 enc = texture2D(tVelocity, clamp(uv, 0.001, 0.999)).rg;
  return ((enc - vec2(uVelZero)) / max(uVelScale, 1e-5)) * uMaxVel * uShutter;
}

void main() {
  vec2 vel = decodeVel(vUv);
  float centerPx = length(vel * uResolution);

  // Selective neighborhood dilation: only feather genuinely fast silhouettes (>1.8 px/frame)
  // so slow camera drifts & static edges never inherit half-res velocity jitter from neighbors
  vec2 px = 3.0 / uResolution;
  vec2 v1 = decodeVel(vUv + vec2(px.x, 0.0));
  vec2 v2 = decodeVel(vUv - vec2(px.x, 0.0));
  vec2 v3 = decodeVel(vUv + vec2(0.0, px.y));
  vec2 v4 = decodeVel(vUv - vec2(0.0, px.y));
  vec2 maxNb = v1;
  if (dot(v2, v2) > dot(maxNb, maxNb)) maxNb = v2;
  if (dot(v3, v3) > dot(maxNb, maxNb)) maxNb = v3;
  if (dot(v4, v4) > dot(maxNb, maxNb)) maxNb = v4;
  float nbPx = length(maxNb * uResolution);
  if (nbPx > 1.8 && nbPx > centerPx) {
    vel = maxNb;
  }

  float velPx = length(vel * uResolution);
  // Continuous smooth ramp eliminates the discontinuous velPx >= 0.5 shimmer cliff on slow dollies
  float blurWeight = smoothstep(0.75, 2.0, velPx);

  // With uHasBg > 0.5 (alpha=0 clear + WebGL2 MSAA resolve), tColor holds premultiplied linear (rgb*a, a)
  vec4 baseRaw = texture2D(tColor, vUv);
  vec4 baseColor = vec4(baseRaw.rgb, clamp(baseRaw.a, 0.0, 1.0));
  vec4 accum = baseColor;
  if (blurWeight > 0.001 && uSamples > 1) {
    float maxFrac = 26.0 / max(velPx, 26.0);
    vec2 effVel = vel * (maxFrac * blurWeight);
    vec4 sum = vec4(0.0);
    float totalW = 0.0;
    for (int i = 0; i < 13; i++) {
      if (i >= uSamples) break;
      float t = (float(i) / float(uSamples - 1)) - 0.5;
      float w = 1.0 - abs(t) * 0.45;
      vec2 suv = clamp(vUv + effVel * t, 0.001, 0.999);
      vec4 s = texture2D(tColor, suv);
      sum += vec4(s.rgb, clamp(s.a, 0.0, 1.0)) * w;
      totalW += w;
    }
    vec4 blurred = sum / max(totalW, 1e-4);
    accum = mix(baseColor, blurred, blurWeight);
  }

  // Un-premultiply MSAA-resolved linear RGB, apply identical ACES tone-mapping, then composite over un-crushed background
  if (uHasBg > 0.5) {
    float a = clamp(accum.a, 0.0, 1.0);
    vec3 meshLinear = a > 1e-4 ? (accum.rgb / a) : vec3(0.0);
    gl_FragColor = vec4(meshLinear, 1.0);
    #include <tonemapping_fragment>
    vec3 meshTm = gl_FragColor.rgb;
    gl_FragColor = vec4(mix(uBgLinear, meshTm, a), 1.0);
  } else {
    gl_FragColor = accum;
    #include <tonemapping_fragment>
  }
  #include <colorspace_fragment>
}
`;

function createMotionBlurPipeline(renderer, width, height, opts = {}) {
  const shutter = Number.isFinite(opts.shutter) ? Math.max(0.05, Math.min(1.5, opts.shutter)) : 0.55;
  const samples = Number.isInteger(opts.samples) ? Math.max(3, Math.min(13, opts.samples)) : 9;
  const maxVel = Number.isFinite(opts.maxVel) ? opts.maxVel : 0.06;
  const isWebGL2 = Boolean(renderer.capabilities?.isWebGL2);
  const hasFloatColorBuf = Boolean(isWebGL2 && renderer.extensions?.has?.('EXT_color_buffer_float'));
  const hasHalfFloatColorBuf = Boolean(
    hasFloatColorBuf || (isWebGL2 && renderer.extensions?.has?.('EXT_color_buffer_half_float'))
  );
  const maxSamples = isWebGL2 ? Number(renderer.capabilities?.maxSamples ?? 0) : 0;
  const requestedMsaa = Number.isInteger(opts.msaaSamples) ? opts.msaaSamples : 4;
  const msaaSamples = isWebGL2 && maxSamples > 0 ? Math.min(maxSamples, Math.max(0, requestedMsaa)) : 0;
  // WebGL2 requires EXT_color_buffer_float for multisampled RGBA16F renderbuffers; preserve MSAA if absent
  const colorType = hasFloatColorBuf || (hasHalfFloatColorBuf && msaaSamples === 0)
    ? THREE.HalfFloatType
    : THREE.UnsignedByteType;
  const velType = hasHalfFloatColorBuf ? THREE.HalfFloatType : THREE.UnsignedByteType;
  // Exact zero representation: 0.5 is bit-exact in IEEE 754 HalfFloat; 128/255 is exact in 8-bit fallback
  const velZero = velType === THREE.HalfFloatType ? 0.5 : 128.0 / 255.0;
  const velScale = velType === THREE.HalfFloatType ? 0.5 : 127.0 / 255.0;

  const colorRT = new THREE.WebGLRenderTarget(width, height, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    type: colorType,
    samples: msaaSamples,
    depthBuffer: true,
    stencilBuffer: false,
  });
  const velocityRT = new THREE.WebGLRenderTarget(
    Math.max(64, Math.floor(width * 0.5)),
    Math.max(64, Math.floor(height * 0.5)),
    {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: velType,
      depthBuffer: true,
      stencilBuffer: false,
    }
  );
  const staticVelMat = new THREE.ShaderMaterial({
    vertexShader: VEL_VERT,
    fragmentShader: VEL_FRAG,
    uniforms: {
      uPrevViewProj: { value: new THREE.Matrix4() },
      uDeltaInv: { value: new THREE.Matrix4() },
      uMaxVel: { value: maxVel },
      uVelZero: { value: velZero },
      uVelScale: { value: velScale },
    },
  });
  const entityVelMats = new Map();
  const getEntityVelMat = (eid) => {
    let m = entityVelMats.get(eid);
    if (!m) {
      m = staticVelMat.clone();
      m.uniforms = {
        uPrevViewProj: { value: new THREE.Matrix4() },
        uDeltaInv: { value: new THREE.Matrix4() },
        uMaxVel: { value: maxVel },
        uVelZero: { value: velZero },
        uVelScale: { value: velScale },
      };
      entityVelMats.set(eid, m);
    }
    return m;
  };

  const quadScene = new THREE.Scene();
  const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const blurMat = new THREE.ShaderMaterial({
    vertexShader: BLUR_VERT,
    fragmentShader: BLUR_FRAG,
    toneMapped: true,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tColor: { value: colorRT.texture },
      tVelocity: { value: velocityRT.texture },
      uResolution: { value: new THREE.Vector2(width, height) },
      uBgLinear: { value: new THREE.Color(0x090e1a) },
      uHasBg: { value: 1.0 },
      uMaxVel: { value: maxVel },
      uShutter: { value: shutter },
      uVelZero: { value: velZero },
      uVelScale: { value: velScale },
      uSamples: { value: samples },
    },
  });
  const quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blurMat);
  quadScene.add(quadMesh);

  const prevCam = new THREE.PerspectiveCamera(38, width / height, 0.1, 500);
  const prevViewProj = new THREE.Matrix4();
  const tToOrigin = new THREE.Matrix4();
  const tBackPrev = new THREE.Matrix4();
  const rInv = new THREE.Matrix4();
  const eInv = new THREE.Euler(0, 0, 0, 'XYZ');
  const prevClearColor = new THREE.Color();
  const velClearColor = new THREE.Color().setRGB(velZero, velZero, 0, THREE.LinearSRGBColorSpace);

  return {
    colorRT,
    velocityRT,
    render(ctx, rig, coordOpts) {
      const { renderer: r, scene, camera } = ctx;
      // Pass 0: Render 3D meshes into linear colorRT with alpha=0 clear when scene.background is a flat Color
      const isColorBg = Boolean(scene.background && scene.background.isColor);
      const savedSceneBg = scene.background;
      if (isColorBg) {
        blurMat.uniforms.uBgLinear.value.copy(scene.background);
        blurMat.uniforms.uHasBg.value = 1.0;
        r.getClearColor(prevClearColor);
        const prevClearAlpha = r.getClearAlpha();
        scene.background = null;
        r.setRenderTarget(colorRT);
        r.setClearColor(0x000000, 0);
        r.clear(true, true, true);
        try {
          r.render(scene, camera);
        } finally {
          scene.background = savedSceneBg;
          r.setClearColor(prevClearColor, prevClearAlpha);
        }
      } else {
        blurMat.uniforms.uHasBg.value = 0.0;
        r.setRenderTarget(colorRT);
        r.clear(true, true, true);
        r.render(scene, camera);
      }

      // Compute shutter-previous ViewProjection matrix (clamped to current on cuts / static camera)
      const camSnap = rig?.prevCamera ?? rig?.camera;
      prevCam.near = camera.near;
      prevCam.far = camera.far;
      prevCam.aspect = camera.aspect;
      if (camSnap && !rig?.editorial?.isCutFrame) {
        const c3 = rigCameraToWorld3D(camSnap, coordOpts);
        if (c3) {
          prevCam.fov = c3.fov;
          prevCam.position.set(c3.position.x, c3.position.y, c3.position.z);
          prevCam.lookAt(c3.target.x, c3.target.y, c3.target.z);
        } else {
          prevCam.fov = camera.fov;
          prevCam.position.copy(camera.position);
          prevCam.quaternion.copy(camera.quaternion);
        }
      } else {
        prevCam.fov = camera.fov;
        prevCam.position.copy(camera.position);
        prevCam.quaternion.copy(camera.quaternion);
      }
      prevCam.updateProjectionMatrix();
      prevCam.updateMatrixWorld(true);
      prevViewProj.multiplyMatrices(prevCam.projectionMatrix, prevCam.matrixWorldInverse);
      staticVelMat.uniforms.uPrevViewProj.value.copy(prevViewProj);
      staticVelMat.uniforms.uDeltaInv.value.identity();

      // Map bound objects -> entity velocity material when motionDelta is non-zero
      const objToMat = new Map();
      const scale = coordOpts.scale ?? DEFAULT_WORLD_SCALE;
      const zeroCut = Boolean(rig?.editorial?.isCutFrame || rig?.editorial?.speed === 0);
      if (!zeroCut && rig?.entities) {
        for (const [eid, obj3D] of ctx._entityBindings.entries()) {
          const ent = rig.entities[eid];
          const md = ent?.motionDelta;
          if (!md) continue;
          const hasTrans = Math.abs(md.dx) > 1e-4 || Math.abs(md.dy) > 1e-4 || Math.abs(md.dz) > 1e-4;
          const hasRot = Math.abs(md.drotX) > 1e-4 || Math.abs(md.drotY) > 1e-4 || Math.abs(md.drotZ) > 1e-4;
          if (!hasTrans && !hasRot) continue;
          const p = rigToWorld3D(ent, coordOpts);
          const vMat = getEntityVelMat(eid);
          vMat.uniforms.uPrevViewProj.value.copy(prevViewProj);
          const wx = md.dx * scale;
          const wy = -md.dy * scale;
          const wz = md.dz * scale;
          tToOrigin.makeTranslation(-p.cx, -p.cy, -p.cz);
          eInv.set(
            -(md.drotX * Math.PI) / 180,
            -(md.drotY * Math.PI) / 180,
            (md.drotZ * Math.PI) / 180,
            'XYZ'
          );
          rInv.makeRotationFromEuler(eInv);
          tBackPrev.makeTranslation(p.cx - wx, p.cy - wy, p.cz - wz);
          vMat.uniforms.uDeltaInv.value.copy(tBackPrev).multiply(rInv).multiply(tToOrigin);
          obj3D.traverse(node => {
            if (node.isMesh) objToMat.set(node, vMat);
          });
        }
      }

      // Pass 1: Render half-res screen-space velocity buffer (explicit linear clear at exact velZero)
      const savedMats = [];
      const savedBg = scene.background;
      r.getClearColor(prevClearColor);
      const prevClearAlpha = r.getClearAlpha();
      scene.background = null;
      scene.traverse(node => {
        if (!node.isMesh || !node.visible) return;
        const origMat = node.material;
        const firstMat = Array.isArray(origMat) ? origMat[0] : origMat;
        if (firstMat?.transparent && (firstMat.opacity ?? 1) < 0.25) return;
        savedMats.push([node, origMat]);
        node.material = objToMat.get(node) ?? staticVelMat;
      });
      try {
        r.setRenderTarget(velocityRT);
        r.setClearColor(velClearColor, 1.0);
        r.clear(true, true, true);
        r.render(scene, camera);
      } finally {
        scene.background = savedBg;
        r.setClearColor(prevClearColor, prevClearAlpha);
        for (const [node, origMat] of savedMats) node.material = origMat;
      }

      // Pass 2: Fullscreen directional velocity gather -> screen
      r.setRenderTarget(null);
      r.render(quadScene, quadCamera);
    },
    dispose() {
      colorRT.dispose();
      velocityRT.dispose();
      staticVelMat.dispose();
      for (const m of entityVelMats.values()) m.dispose();
      entityVelMats.clear();
      quadMesh.geometry.dispose();
      blurMat.dispose();
    },
  };
}

// ============================================================================
// Phase 2C: Trusted GLB Asset Registry + Socket Mount & Mesh Occlusion Check
// ============================================================================
function createAssetRegistry(loadedMap) {
  const map = loadedMap ?? new Map();
  return {
    list() {
      return [...map.keys()];
    },
    has(id) {
      return map.has(id);
    },
    instantiate(id, opts = {}) {
      const rec = map.get(id);
      if (!rec) {
        throw new Error(`RigThreeStage.assets.instantiate: unknown preloaded GLB asset "${id}"`);
      }
      const wrapper = new THREE.Group();
      wrapper.name = `asset_${id}`;
      const clone = rec.scene.clone(true);
      clone.traverse(node => {
        if (!node.isMesh) return;
        if (opts.materialOverride) {
          node.material = opts.materialOverride;
        } else if (node.material) {
          node.material = Array.isArray(node.material) ? node.material.map(m => m.clone()) : node.material.clone();
        }
        if (opts.castShadow !== false) node.castShadow = true;
        if (opts.receiveShadow !== false) node.receiveShadow = true;
      });
      const box = new THREE.Box3().setFromObject(clone);
      if (!box.isEmpty()) {
        const size = new THREE.Vector3();
        const center = new THREE.Vector3();
        box.getSize(size);
        box.getCenter(center);
        const normH = Number.isFinite(opts.normalizeHeight) ? opts.normalizeHeight : rec.meta?.normalizeHeight;
        if (Array.isArray(opts.fitSize) && opts.fitSize.length === 3) {
          const sx = size.x > 1e-5 ? opts.fitSize[0] / size.x : 1;
          const sy = size.y > 1e-5 ? opts.fitSize[1] / size.y : 1;
          const sz = size.z > 1e-5 ? opts.fitSize[2] / size.z : 1;
          clone.scale.multiply(new THREE.Vector3(sx, sy, sz));
        } else if (Number.isFinite(normH) && size.y > 1e-5) {
          const s = normH / size.y;
          clone.scale.multiplyScalar(s);
        }
        if (Number.isFinite(opts.scale)) clone.scale.multiplyScalar(opts.scale);
        clone.position.set(-center.x * clone.scale.x, -center.y * clone.scale.y, -center.z * clone.scale.z);
      } else if (Number.isFinite(opts.scale)) {
        clone.scale.multiplyScalar(opts.scale);
      }
      wrapper.add(clone);
      wrapper.userData.assetId = id;
      wrapper.userData.sockets = rec.meta?.sockets ? { ...rec.meta.sockets } : {};
      return wrapper;
    },
    mountToSocket(parentObj, socketName, childObj, opts = {}) {
      if (!parentObj || !childObj || typeof socketName !== 'string' || !socketName) {
        throw new Error('RigThreeStage.assets.mountToSocket expects (parentObj, socketName, childObj)');
      }
      const off = Array.isArray(opts.offset) ? opts.offset : [0, 0, 0];
      const rot = Array.isArray(opts.rotation) ? opts.rotation : [0, 0, 0];
      const node = parentObj.getObjectByName?.(socketName);
      if (node) {
        childObj.position.set(off[0], off[1], off[2]);
        childObj.rotation.set(rot[0], rot[1], rot[2]);
        node.add(childObj);
        return node;
      }
      const coord = parentObj.userData?.sockets?.[socketName];
      if (Array.isArray(coord) && coord.length === 3) {
        childObj.position.set(coord[0] + off[0], coord[1] + off[1], coord[2] + off[2]);
        childObj.rotation.set(rot[0], rot[1], rot[2]);
        parentObj.add(childObj);
        return parentObj;
      }
      throw new Error(`RigThreeStage.assets.mountToSocket: socket "${socketName}" not found on "${parentObj.name || 'object'}"`);
    },
  };
}

function isDescendantOf(child, ancestor) {
  let cur = child;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

function checkEntityMeshOcclusion(ctx, entityId, targetObj, ownerByMesh, allMeshes) {
  if (!targetObj || !isObjectEffectivelyVisible(targetObj)) return null;
  const box = new THREE.Box3().setFromObject(targetObj);
  if (box.isEmpty()) return null;
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(size);

  const pts = [
    center,
    new THREE.Vector3(center.x - size.x * 0.25, center.y, center.z),
    new THREE.Vector3(center.x + size.x * 0.25, center.y, center.z),
    new THREE.Vector3(center.x, center.y - size.y * 0.25, center.z),
    new THREE.Vector3(center.x, center.y + size.y * 0.25, center.z),
  ];

  const camPos = ctx.camera.position;
  const raycaster = new THREE.Raycaster();
  const dir = new THREE.Vector3();
  const localClipEnabled = Boolean(ctx.renderer.localClippingEnabled);
  let blocked = 0;
  const blockerCounts = new Map();

  for (const pt of pts) {
    dir.subVectors(pt, camPos);
    const dist = dir.length();
    if (dist <= 1e-4) continue;
    dir.divideScalar(dist);
    raycaster.set(camPos, dir);
    raycaster.far = dist - 0.05;
    const hits = raycaster.intersectObjects(allMeshes, false);
    for (const h of hits) {
      if (h.distance >= dist - 0.05) break;
      if (isDescendantOf(h.object, targetObj)) continue;
      if (h.object.userData?.c2vIgnoreOcclusion === true) continue;
      const mat = Array.isArray(h.object.material) ? h.object.material[0] : h.object.material;
      if (!mat) continue;
      // Transparent / glass / non-depth-writing meshes do NOT occlude line-of-sight!
      if ((mat.transparent && (mat.opacity ?? 1) < 0.65) || mat.depthWrite === false) continue;
      // Cutaway clipping-plane awareness: hits on the sliced-away side of any plane are ignored!
      if (localClipEnabled && Array.isArray(mat.clippingPlanes) && mat.clippingPlanes.length > 0) {
        const clippedAway = mat.clippingPlanes.some(pl => pl.distanceToPoint(h.point) < -1e-4);
        if (clippedAway) continue;
      }
      blocked++;
      const blockerName = ownerByMesh.get(h.object) || h.object.name || 'opaque_mesh';
      blockerCounts.set(blockerName, (blockerCounts.get(blockerName) ?? 0) + 1);
      break;
    }
  }

  const ratio = blocked / pts.length;
  if (ratio < 0.8) return null;
  let dominant = 'opaque_mesh';
  let bestCount = -1;
  for (const [name, cnt] of blockerCounts.entries()) {
    if (cnt > bestCount) {
      bestCount = cnt;
      dominant = name;
    }
  }
  return { occludedBy: dominant, ratio: +ratio.toFixed(2) };
}

export function RigThreeStage({
  width = 1920,
  height = 1080,
  frame,
  beat,
  style,
  rig,
  audio,
  worldScale = DEFAULT_WORLD_SCALE,
  originX = width / 2,
  originY = height / 2,
  background = '#090e1a',
  fov = 38,
  near = 0.1,
  far = 500,
  studioEnvironment = false,
  environmentIntensity = 1.0,
  motionBlur = false,
  glbAssets = null,
  setup,
  update,
  renderHud,
}) {
  const effectiveAssets = Array.isArray(glbAssets) && glbAssets.length > 0
    ? glbAssets
    : (Array.isArray(rig?.assets) && rig.assets.length > 0 ? rig.assets : null);
  const assetsSig = effectiveAssets ? effectiveAssets.map(a => `${a.id}:${a.path}`).join('|') : '';
  const hasGlbAssets = Boolean(assetsSig);

  const [glbReady, setGlbReady] = useState(!hasGlbAssets);
  const loadedGlbRef = useRef(new Map());
  const delayHandleRef = useRef(null);
  if (hasGlbAssets && !glbReady && delayHandleRef.current === null && typeof delayRender === 'function') {
    delayHandleRef.current = delayRender('c2v-glb-preload');
  }

  const canvasRef = useRef(null);
  const proxyGroupRef = useRef(null);
  const ctxRef = useRef(null);
  const setupRef = useRef(setup);
  const updateRef = useRef(update);
  setupRef.current = setup;
  updateRef.current = update;

  // Preload declared .glb assets once before first render frame completes
  useEffect(() => {
    if (!hasGlbAssets || !effectiveAssets) return undefined;
    let cancelled = false;
    const loader = new GLTFLoader();
    Promise.all(
      effectiveAssets.map(
        meta =>
          new Promise((resolveLoad, rejectLoad) => {
            const url = /^(https?:|data:|blob:|\/)/.test(meta.path) ? meta.path : staticFile(meta.path);
            loader.load(
              url,
              gltf => resolveLoad({ meta, scene: gltf.scene }),
              undefined,
              err => rejectLoad(new Error(`Failed to preload GLB asset "${meta.id}" (${meta.path}): ${err?.message ?? err}`))
            );
          })
      )
    )
      .then(results => {
        if (cancelled) return;
        const map = new Map();
        for (const r of results) map.set(r.meta.id, r);
        loadedGlbRef.current = map;
        setGlbReady(true);
      })
      .catch(err => {
        if (cancelled) return;
        if (delayHandleRef.current !== null && typeof cancelRender === 'function') {
          cancelRender(err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [assetsSig]);

  // Cleanup persistent WebGL renderer & GPU resources on unmount
  useEffect(() => {
    return () => {
      const ctx = ctxRef.current;
      if (!ctx) return;
      try {
        ctx._motionBlur?.dispose?.();
        ctx._envRT?.dispose?.();
        disposeObjectTree(ctx.scene);
        for (const rec of loadedGlbRef.current.values()) disposeObjectTree(rec.scene);
        loadedGlbRef.current.clear();
        ctx.renderer?.dispose?.();
      } finally {
        ctxRef.current = null;
      }
    };
  }, []);

  const hudOnly = Boolean(rig?.editorial?.hudOnly);

  // Synchronous per-frame 3D update, WebGL render, optional velocity blur & PiP, and live 3D->2D proxy projection
  useLayoutEffect(() => {
    if (hasGlbAssets && !glbReady) return;
    const canvas = canvasRef.current;
    const proxyGroup = proxyGroupRef.current;
    if (!canvas || !proxyGroup) return;

    const coordOpts = { scale: worldScale, originX, originY };
    let ctx = ctxRef.current;

    if (!ctx) {
      const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.1;
      renderer.outputColorSpace = THREE.SRGBColorSpace;

      const scene = new THREE.Scene();
      if (background) {
        scene.background = new THREE.Color(background);
      }

      let envRT = null;
      if (studioEnvironment) {
        envRT = createStudioEnvironment(renderer, typeof studioEnvironment === 'string' ? studioEnvironment : 'studio');
        scene.environment = envRT.texture;
        if ('environmentIntensity' in scene && Number.isFinite(environmentIntensity)) {
          scene.environmentIntensity = environmentIntensity;
        }
      }

      const camera = new THREE.PerspectiveCamera(fov, width / height, near, far);
      camera.position.set(0, 0, 16);
      camera.lookAt(0, 0, 0);

      const entityBindings = new Map();
      const partBindings = new Map(); // key: "entity.part" -> { entityId, partName, object }
      const blurPipeline = motionBlur
        ? createMotionBlurPipeline(renderer, width, height, typeof motionBlur === 'object' ? motionBlur : {})
        : null;

      ctx = {
        THREE,
        renderer,
        scene,
        camera,
        width,
        height,
        worldScale,
        originX,
        originY,
        userData: {},
        cad: createCadHelpers(renderer),
        assets: createAssetRegistry(loadedGlbRef.current),
        _envRT: envRT,
        _motionBlur: blurPipeline,
        _pipCamera: new THREE.PerspectiveCamera(fov, width / height, near, far),
        rigPointToWorld3D: (x, y, extra = {}) => rigPointToWorld3D(x, y, { ...coordOpts, ...extra }),
        rigToWorld3D: (ent, extra = {}) => rigToWorld3D(ent, { ...coordOpts, ...extra }),
        rigCameraToWorld3D: (cam, extra = {}) => rigCameraToWorld3D(cam, { ...coordOpts, ...extra }),
        bind: (object3D, entityId) => {
          if (typeof entityId !== 'string' || !entityId || entityId.includes('.')) {
            throw new Error(`RigThreeStage.bind expects a top-level entity ID, got "${entityId}"`);
          }
          if (!object3D) {
            entityBindings.delete(entityId);
            return;
          }
          entityBindings.set(entityId, object3D);
        },
        bindPart: (object3D, entityId, partName) => {
          if (typeof entityId !== 'string' || !entityId || typeof partName !== 'string' || !partName) {
            throw new Error(`RigThreeStage.bindPart expects (object3D, entityId, partName)`);
          }
          const key = `${entityId}.${partName}`;
          if (!object3D) {
            partBindings.delete(key);
            return;
          }
          partBindings.set(key, { entityId, partName, object: object3D });
        },
        unbind: key => {
          entityBindings.delete(key);
          partBindings.delete(key);
        },
        _entityBindings: entityBindings,
        _partBindings: partBindings,
      };
      ctxRef.current = ctx;

      if (typeof setupRef.current === 'function') {
        setupRef.current(ctx);
      }
    }

    const doc = proxyGroup.ownerDocument;

    // Editorial hudOnly shot: skip WebGL render & clear 3D proxies so 1920x1080 2D SVG diagram/card renders cleanly!
    if (hudOnly) {
      while (proxyGroup.firstChild) proxyGroup.removeChild(proxyGroup.firstChild);
      if (delayHandleRef.current !== null && typeof continueRender === 'function') {
        const h = delayHandleRef.current;
        delayHandleRef.current = null;
        continueRender(h);
      }
      return;
    }

    // Auto-apply declarative L2 rig.camera if provided (L3 update() can still refine if desired)
    if (rig?.camera) {
      const cam3D = rigCameraToWorld3D(rig.camera, coordOpts);
      if (cam3D) {
        if (Math.abs(ctx.camera.fov - cam3D.fov) > 1e-4) {
          ctx.camera.fov = cam3D.fov;
          ctx.camera.updateProjectionMatrix();
        }
        ctx.camera.position.set(cam3D.position.x, cam3D.position.y, cam3D.position.z);
        ctx.camera.lookAt(cam3D.target.x, cam3D.target.y, cam3D.target.z);
      }
    }

    // Run deterministic per-frame scene update
    if (typeof updateRef.current === 'function') {
      updateRef.current(ctx, { frame, beat, style, rig, audio });
    }

    // Synchronously update matrices & paint WebGL frame (with optional single-pass velocity motion blur)
    ctx.scene.updateMatrixWorld(true);
    ctx.camera.updateMatrixWorld(true);
    ctx.renderer.setScissorTest(false);
    ctx.renderer.setViewport(0, 0, width, height);
    if (ctx._motionBlur) {
      ctx._motionBlur.render(ctx, rig, coordOpts);
    } else {
      ctx.renderer.render(ctx.scene, ctx.camera);
    }

    // Optional Editorial Picture-in-Picture (PiP) secondary camera viewport pass
    const pip = rig?.editorial?.pip;
    if (pip?.resolvedCamera && Array.isArray(pip.rect) && pip.rect.length === 4) {
      const [px, py, pw, ph] = pip.rect;
      const pipCam3D = rigCameraToWorld3D(pip.resolvedCamera, coordOpts);
      if (pipCam3D && pw > 4 && ph > 4) {
        const pipCam = ctx._pipCamera;
        pipCam.fov = pipCam3D.fov;
        pipCam.aspect = pw / ph;
        pipCam.updateProjectionMatrix();
        pipCam.position.set(pipCam3D.position.x, pipCam3D.position.y, pipCam3D.position.z);
        pipCam.lookAt(pipCam3D.target.x, pipCam3D.target.y, pipCam3D.target.z);
        pipCam.updateMatrixWorld(true);

        const glY = Math.max(0, height - py - ph);
        const prevAutoClear = ctx.renderer.autoClear;
        ctx.renderer.autoClear = false;
        ctx.renderer.setScissorTest(true);
        ctx.renderer.setScissor(px, glY, pw, ph);
        ctx.renderer.setViewport(px, glY, pw, ph);
        ctx.renderer.clear(true, true, true);
        ctx.renderer.render(ctx.scene, pipCam);
        ctx.renderer.setScissorTest(false);
        ctx.renderer.setViewport(0, 0, width, height);
        ctx.renderer.autoClear = prevAutoClear;
      }
    }

    // Optional transparent/cutaway-aware mesh-level line-of-sight occlusion check
    const occlusionByEntity = new Map();
    const checkOccList = rig?.camera?.checkOcclusion;
    if (Array.isArray(checkOccList) && checkOccList.length > 0) {
      const ownerByMesh = new Map();
      for (const [eid, obj3D] of ctx._entityBindings.entries()) {
        obj3D.traverse(node => {
          if (node.isMesh) ownerByMesh.set(node, eid);
        });
      }
      const allMeshes = [];
      ctx.scene.traverse(node => {
        if (node.isMesh && isObjectEffectivelyVisible(node)) allMeshes.push(node);
      });
      for (const eid of checkOccList) {
        const obj3D = ctx._entityBindings.get(eid);
        if (!obj3D) continue;
        const occ = checkEntityMeshOcclusion(ctx, eid, obj3D, ownerByMesh, allMeshes);
        if (occ) occlusionByEntity.set(eid, occ);
      }
    }

    // Synchronously refresh transparent 2D SVG proxy nodes from live rendered THREE.Box3 geometry
    while (proxyGroup.firstChild) proxyGroup.removeChild(proxyGroup.firstChild);

    // Group part projections by owner entity ID so scanBindings() sees one unique owner [data-c2v-id]
    const partsByOwner = new Map();
    for (const entry of ctx._partBindings.values()) {
      const proj = projectObject3DToStage(entry.object, ctx.camera, width, height, coordOpts);
      if (!proj) continue;
      if (!partsByOwner.has(entry.entityId)) partsByOwner.set(entry.entityId, []);
      partsByOwner.get(entry.entityId).push({ partName: entry.partName, proj });
    }

    const renderedOwners = new Set();
    for (const [entityId, obj3D] of ctx._entityBindings.entries()) {
      const proj = projectObject3DToStage(obj3D, ctx.camera, width, height, coordOpts);
      const childParts = partsByOwner.get(entityId) ?? [];
      if (!proj && childParts.length === 0) continue;

      const g = doc.createElementNS(SVG_NS, 'g');
      g.setAttribute('data-c2v-id', entityId);
      const occ = occlusionByEntity.get(entityId);
      if (occ) {
        g.setAttribute('data-c2v-occluded-by', occ.occludedBy);
        g.setAttribute('data-c2v-occlusion-ratio', String(occ.ratio));
      }
      if (proj) {
        g.setAttribute('data-c2v-scene-box', proj.sceneBox.map(v => v.toFixed(4)).join(','));
        g.setAttribute('data-c2v-scene-box3', proj.sceneBox3.map(v => v.toFixed(4)).join(','));
        g.setAttribute('data-c2v-raw-stage-box', proj.rawStageBox.map(v => v.toFixed(2)).join(','));
        if (proj.nearClipped) g.setAttribute('data-c2v-near-clipped', '1');
        g.setAttribute('data-c2v-world-box', proj.worldBox.map(v => v.toFixed(4)).join(','));
        g.appendChild(
          makeProxyRect(doc, proj.stageBox, proj.sceneBox, proj.worldBox, {}, proj.sceneBox3, proj.rawStageBox, proj.nearClipped)
        );
      }
      for (const cp of childParts) {
        g.appendChild(
          makeProxyRect(doc, cp.proj.stageBox, cp.proj.sceneBox, cp.proj.worldBox, {
            'data-c2v-part': cp.partName,
          }, cp.proj.sceneBox3, cp.proj.rawStageBox, cp.proj.nearClipped)
        );
      }
      proxyGroup.appendChild(g);
      renderedOwners.add(entityId);
    }

    // Also emit owner wrapper if parts were bound without a separate top-level bind(owner), merging child 3D bounds
    for (const [entityId, childParts] of partsByOwner.entries()) {
      if (renderedOwners.has(entityId) || childParts.length === 0) continue;
      const g = doc.createElementNS(SVG_NS, 'g');
      g.setAttribute('data-c2v-id', entityId);
      let sx0 = Infinity, sy0 = Infinity, sz0 = Infinity, sx1 = -Infinity, sy1 = -Infinity, sz1 = -Infinity;
      let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity;
      let wx0 = Infinity, wy0 = Infinity, wz0 = Infinity, wx1 = -Infinity, wy1 = -Infinity, wz1 = -Infinity;
      let anyNearClipped = false;
      for (const cp of childParts) {
        const b3 = cp.proj.sceneBox3;
        sx0 = Math.min(sx0, b3[0]); sy0 = Math.min(sy0, b3[1]); sz0 = Math.min(sz0, b3[2]);
        sx1 = Math.max(sx1, b3[0] + b3[3]); sy1 = Math.max(sy1, b3[1] + b3[4]); sz1 = Math.max(sz1, b3[2] + b3[5]);
        const rb = cp.proj.rawStageBox;
        rx0 = Math.min(rx0, rb[0]); ry0 = Math.min(ry0, rb[1]);
        rx1 = Math.max(rx1, rb[0] + rb[2]); ry1 = Math.max(ry1, rb[1] + rb[3]);
        const wb = cp.proj.worldBox;
        wx0 = Math.min(wx0, wb[0]); wy0 = Math.min(wy0, wb[1]); wz0 = Math.min(wz0, wb[2]);
        wx1 = Math.max(wx1, wb[3]); wy1 = Math.max(wy1, wb[4]); wz1 = Math.max(wz1, wb[5]);
        if (cp.proj.nearClipped) anyNearClipped = true;
        g.appendChild(
          makeProxyRect(doc, cp.proj.stageBox, cp.proj.sceneBox, cp.proj.worldBox, {
            'data-c2v-part': cp.partName,
          }, cp.proj.sceneBox3, cp.proj.rawStageBox, cp.proj.nearClipped)
        );
      }
      g.setAttribute('data-c2v-scene-box', [sx0, sy0, sx1 - sx0, sy1 - sy0].map(v => v.toFixed(4)).join(','));
      g.setAttribute('data-c2v-scene-box3', [sx0, sy0, sz0, sx1 - sx0, sy1 - sy0, sz1 - sz0].map(v => v.toFixed(4)).join(','));
      g.setAttribute('data-c2v-raw-stage-box', [rx0, ry0, rx1 - rx0, ry1 - ry0].map(v => v.toFixed(2)).join(','));
      g.setAttribute('data-c2v-world-box', [wx0, wy0, wz0, wx1, wy1, wz1].map(v => v.toFixed(4)).join(','));
      if (anyNearClipped) g.setAttribute('data-c2v-near-clipped', '1');
      proxyGroup.appendChild(g);
    }

    // Release Remotion delayRender handle strictly AFTER first frame & SVG proxies have painted synchronously!
    if (delayHandleRef.current !== null && typeof continueRender === 'function') {
      const h = delayHandleRef.current;
      delayHandleRef.current = null;
      continueRender(h);
    }
  }, [glbReady, hasGlbAssets, hudOnly, frame, beat, style, rig, audio, width, height, worldScale, originX, originY, background, fov, near, far, studioEnvironment, environmentIntensity, motionBlur]);

  const hudAnchors =
    typeof renderHud === 'function' && !hudOnly
      ? projectRigAnchorsToStage(rig, width, height, { scale: worldScale, originX, originY }, { fov, near, far })
      : {};

  const pip = !hudOnly ? rig?.editorial?.pip : null;
  const trans = rig?.editorial?.transition;
  const showFadeOverlay = Boolean(
    trans && (trans.type === 'dip_black' || trans.type === 'fade') && trans.durationFrames > 0 && trans.progress < 0.999
  );
  const fadeOpacity = showFadeOverlay ? Math.max(0, Math.min(1, 1 - trans.progress)) : 0;

  return (
    <div style={{ position: 'relative', width, height, overflow: 'hidden', background }}>
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        style={{ display: 'block', width, height, visibility: hudOnly ? 'hidden' : 'visible' }}
      />
      <svg
        data-c2v-id="scene-root"
        data-c2v-engine="three"
        data-c2v-hud-only={hudOnly ? '1' : undefined}
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width,
          height,
          pointerEvents: 'none',
          display: 'block',
        }}
      >
        <g ref={proxyGroupRef} data-c2v-role="three-projection-proxies" />
        {pip?.rect ? (
          <g data-c2v-editorial-pip="1">
            <rect
              x={pip.rect[0]}
              y={pip.rect[1]}
              width={pip.rect[2]}
              height={pip.rect[3]}
              rx="6"
              fill="none"
              stroke={pip.borderColor || '#38BDF8'}
              strokeWidth="2.5"
              opacity="0.92"
            />
            {pip.label ? (
              <g transform={`translate(${pip.rect[0] + 10}, ${pip.rect[1] + 10})`}>
                <rect x="0" y="0" width={Math.max(88, pip.label.length * 8.5 + 18)} height="22" rx="4" fill="rgba(9,14,26,0.78)" />
                <text
                  x="9"
                  y="15"
                  fill="#E2E8F0"
                  fontSize="11"
                  fontWeight="700"
                  letterSpacing="0.8"
                  style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
                >
                  {pip.label}
                </text>
              </g>
            ) : null}
          </g>
        ) : null}
        {showFadeOverlay ? (
          <rect
            data-c2v-editorial-transition="1"
            x="0"
            y="0"
            width={width}
            height={height}
            fill={trans.type === 'dip_black' ? '#020617' : (background || '#020617')}
            opacity={fadeOpacity.toFixed(3)}
          />
        ) : null}
        {typeof renderHud === 'function'
          ? renderHud({ frame, beat, style, rig, audio, width, height, hudAnchors })
          : null}
      </svg>
    </div>
  );
}
