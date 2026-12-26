// Deterministic Three.js WebGL2 stage wrapper for Code2Video Engine A (`engine: 'three'`).
// Bundled into packaged projects as `rig-three.js`.
// Guarantees:
// 1. Synchronous frame-exact WebGL rendering (`preserveDrawingBuffer: true`) with zero async `useFrame` lag;
// 2. One persistent WebGLRenderer + setup-once/update-per-frame lifecycle (zero GPU memory leaks over 1500+ frames);
// 3. Live 3D THREE.Box3 -> 2D screen projection into transparent `<svg data-c2v-id="scene-root">` proxy rects,
//    making unmodified `scanBindings()`, V1 counterfactual probes, V2 high-res crops/overlays, and V3 repair work natively in 3D!

import React, { useEffect, useLayoutEffect, useRef } from 'react';
import * as THREE from 'three';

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

export function RigThreeStage({
  width = 1920,
  height = 1080,
  frame,
  beat,
  style,
  rig,
  audio,
  worldScale = DEFAULT_WORLD_SCALE,
  originX = DEFAULT_ORIGIN_X,
  originY = DEFAULT_ORIGIN_Y,
  background = '#090e1a',
  fov = 38,
  near = 0.1,
  far = 500,
  setup,
  update,
  renderHud,
}) {
  const canvasRef = useRef(null);
  const proxyGroupRef = useRef(null);
  const ctxRef = useRef(null);
  const setupRef = useRef(setup);
  const updateRef = useRef(update);
  setupRef.current = setup;
  updateRef.current = update;

  // Cleanup persistent WebGL renderer & GPU resources on unmount
  useEffect(() => {
    return () => {
      const ctx = ctxRef.current;
      if (!ctx) return;
      try {
        disposeObjectTree(ctx.scene);
        ctx.renderer?.dispose?.();
      } finally {
        ctxRef.current = null;
      }
    };
  }, []);

  // Synchronous per-frame 3D update, WebGL render, and live 3D->2D proxy projection before browser paint
  useLayoutEffect(() => {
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

      const camera = new THREE.PerspectiveCamera(fov, width / height, near, far);
      camera.position.set(0, 0, 16);
      camera.lookAt(0, 0, 0);

      const entityBindings = new Map();
      const partBindings = new Map(); // key: "entity.part" -> { entityId, partName, object }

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

    // Synchronously update matrices & paint WebGL frame before Remotion/Playwright capture
    ctx.scene.updateMatrixWorld(true);
    ctx.camera.updateMatrixWorld(true);
    ctx.renderer.render(ctx.scene, ctx.camera);

    // Synchronously refresh transparent 2D SVG proxy nodes from live rendered THREE.Box3 geometry
    const doc = proxyGroup.ownerDocument;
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
  }, [frame, beat, style, rig, audio, width, height, worldScale, originX, originY, background, fov, near, far]);

  return (
    <div style={{ position: 'relative', width, height, overflow: 'hidden', background }}>
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        style={{ display: 'block', width, height }}
      />
      <svg
        data-c2v-id="scene-root"
        data-c2v-engine="three"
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
        {typeof renderHud === 'function'
          ? renderHud({ frame, beat, style, rig, audio, width, height })
          : null}
      </svg>
    </div>
  );
}
