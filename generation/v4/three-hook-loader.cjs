// Webpack post-loader for `three/build/three.module.js` (and `three.cjs`).
// Non-invasively wraps `WebGLRenderer` so `this.render(scene, camera)` captures real engine-level
// white-box telemetry ONLY when `globalThis.__C2V_DIAG_ENABLED__ === true` (zero overhead on final MP4!).
//
// Works identically across vanilla Three.js, Remotion <ThreeCanvas>, Three EffectComposer, and pmndrs/postprocessing.
'use strict';

const HOOK_SNIPPET = `
/* __C2V_V4_THREE_ENGINE_HOOK__ */
function __c2vInstallWebGLHook(OrigWebGLRenderer) {
  if (!OrigWebGLRenderer || OrigWebGLRenderer.__c2vHooked) return OrigWebGLRenderer;

  function __c2vIsFullscreenQuadPass(scene, camera) {
    if (!camera || !camera.isOrthographicCamera) return false;
    if (Math.abs(camera.left + 1) > 0.05 || Math.abs(camera.right - 1) > 0.05 || Math.abs(camera.top - 1) > 0.05 || Math.abs(camera.bottom + 1) > 0.05) {
      return false;
    }
    let meshCount = 0;
    if (typeof scene.traverseVisible === 'function') {
      scene.traverseVisible(o => { if (o.isMesh) meshCount++; });
    } else {
      scene.traverse(o => { if (o.isMesh && o.visible) meshCount++; });
    }
    return meshCount <= 2;
  }

  function __c2vHasCustomVertexShader(obj) {
    const mats = Array.isArray(obj.material) ? obj.material : (obj.material ? [obj.material] : []);
    if (obj.isSkinnedMesh) return true;
    if (obj.morphTargetInfluences && obj.morphTargetInfluences.length > 0) return true;
    for (const m of mats) {
      if (!m) continue;
      if (m.isShaderMaterial || m.isRawShaderMaterial) return true;
      if (typeof m.onBeforeCompile === 'function' && m.onBeforeCompile.toString().replace(/\\s+/g, '') !== 'function(){}') return true;
    }
    return false;
  }

  function __c2vProjectBox3(geomBox, worldMat, vpMat, W, H) {
    const mn = geomBox.min, mx = geomBox.max;
    const wm = worldMat.elements;
    const pm = vpMat.elements;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let minNdcZ = Infinity, maxNdcZ = -Infinity, behindCount = 0;
    let worldMinY = Infinity, worldMaxY = -Infinity;
    for (let i = 0; i < 8; i++) {
      const lx = (i & 1) ? mx.x : mn.x;
      const ly = (i & 2) ? mx.y : mn.y;
      const lz = (i & 4) ? mx.z : mn.z;
      const wx = wm[0] * lx + wm[4] * ly + wm[8] * lz + wm[12];
      const wy = wm[1] * lx + wm[5] * ly + wm[9] * lz + wm[13];
      const wz = wm[2] * lx + wm[6] * ly + wm[10] * lz + wm[14];
      const ww = wm[3] * lx + wm[7] * ly + wm[11] * lz + wm[15] || 1;
      const wyNorm = wy / ww;
      if (wyNorm < worldMinY) worldMinY = wyNorm;
      if (wyNorm > worldMaxY) worldMaxY = wyNorm;
      const cx = pm[0] * wx + pm[4] * wy + pm[8] * wz + pm[12] * ww;
      const cy = pm[1] * wx + pm[5] * wy + pm[9] * wz + pm[13] * ww;
      const cz = pm[2] * wx + pm[6] * wy + pm[10] * wz + pm[14] * ww;
      const cw = pm[3] * wx + pm[7] * wy + pm[11] * wz + pm[15] * ww;
      if (cw <= 1e-5) { behindCount++; continue; }
      const nx = cx / cw, ny = cy / cw, nz = cz / cw;
      const sx = (nx * 0.5 + 0.5) * W;
      const sy = (0.5 - ny * 0.5) * H;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
      if (nz < minNdcZ) minNdcZ = nz;
      if (nz > maxNdcZ) maxNdcZ = nz;
    }
    if (!Number.isFinite(minX)) return null;
    return {
      rawBox: [+minX.toFixed(1), +minY.toFixed(1), +(maxX - minX).toFixed(1), +(maxY - minY).toFixed(1)],
      clampedBox: [
        +Math.max(0, minX).toFixed(1),
        +Math.max(0, minY).toFixed(1),
        +Math.max(0, Math.min(W, maxX) - Math.max(0, minX)).toFixed(1),
        +Math.max(0, Math.min(H, maxY) - Math.max(0, minY)).toFixed(1),
      ],
      margins: {
        left: +minX.toFixed(1),
        right: +(W - maxX).toFixed(1),
        top: +minY.toFixed(1),
        bottom: +(H - maxY).toFixed(1),
      },
      nearClipped: behindCount > 0 && behindCount < 8,
      allBehindCamera: behindCount === 8,
      minNdcZ: +minNdcZ.toFixed(4),
      worldMinY: Number.isFinite(worldMinY) ? +worldMinY.toFixed(4) : null,
      worldMaxY: Number.isFinite(worldMaxY) ? +worldMaxY.toFixed(4) : null,
    };
  }

  function __c2vSampleCanvasRgba(domEl, sw, sh) {
    try {
      const c = document.createElement('canvas');
      c.width = sw;
      c.height = sh;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(domEl, 0, 0, sw, sh);
      return ctx.getImageData(0, 0, sw, sh).data;
    } catch {
      return null;
    }
  }

  function __c2vComputeFgStats(rgba, sw, sh, fgRects) {
    if (!rgba) return null;
    let sum = 0, sumSq = 0, whiteCnt = 0, blackCnt = 0, satSum = 0, cnt = 0;
    const useMask = Array.isArray(fgRects) && fgRects.length > 0;
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        if (useMask) {
          let inside = false;
          for (let k = 0; k < fgRects.length; k++) {
            const r = fgRects[k];
            if (x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]) { inside = true; break; }
          }
          if (!inside) continue;
        }
        const i = (y * sw + x) * 4;
        const R = rgba[i], G = rgba[i + 1], B = rgba[i + 2];
        const lum = 0.2126 * R + 0.7152 * G + 0.0722 * B;
        const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
        sum += lum;
        sumSq += lum * lum;
        satSum += mx > 0 ? (mx - mn) / mx : 0;
        if (lum >= 246) whiteCnt++;
        if (lum <= 8) blackCnt++;
        cnt++;
      }
    }
    if (cnt === 0) return null;
    const mean = sum / cnt;
    const variance = Math.max(0, sumSq / cnt - mean * mean);
    return {
      pixels: cnt,
      meanLum: +mean.toFixed(2),
      stdLum: +Math.sqrt(variance).toFixed(2),
      meanSat: +(satSum / cnt).toFixed(4),
      whiteFrac: +(whiteCnt / cnt).toFixed(4),
      blackFrac: +(blackCnt / cnt).toFixed(4),
    };
  }

  class _C2VWebGLRenderer extends OrigWebGLRenderer {
    constructor(parameters) {
      super(parameters);
      const origRender = this.render;
      const self = this;

      this.render = function(scene, camera) {
        if (typeof globalThis === 'undefined' || !globalThis.__C2V_DIAG_ENABLED__) {
          return origRender.call(self, scene, camera);
        }
        const rtBefore = typeof self.getRenderTarget === 'function' ? self.getRenderTarget() : null;
        const res = origRender.call(self, scene, camera);

        try {
          if (!globalThis.__C2V_THREE_DIAG__) {
            globalThis.__C2V_THREE_DIAG__ = {
              active: true,
              passCount: 0,
              hasOffscreenPostprocess: false,
              primaryRenderedOffscreen: false,
              primaryMeshCount: -1,
              mainPassSeen: false,
              meshes: [],
              canvasSize: [0, 0],
              beautyStats: null,
              finalStats: null,
              postprocess: 'none',
            };
          }
          const diag = globalThis.__C2V_THREE_DIAG__;
          diag.passCount++;

          const domEl = self.domElement;
          const W = domEl?.clientWidth || domEl?.width || 1280;
          const H = domEl?.clientHeight || domEl?.height || 720;
          diag.canvasSize = [W, H];

          const isMain3D = Boolean(
            scene && scene.isScene && camera &&
            (camera.isPerspectiveCamera || camera.isOrthographicCamera) &&
            !__c2vIsFullscreenQuadPass(scene, camera)
          );

          if (isMain3D) {
            scene.updateMatrixWorld(false);
            camera.updateMatrixWorld(false);
            const vpMat = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
            const meshes = [];
            let idx = 0;
            const walk = typeof scene.traverseVisible === 'function' ? scene.traverseVisible.bind(scene) : scene.traverse.bind(scene);
            walk(obj => {
              if (!obj.visible) return;
              if (!obj.isMesh && !obj.isLine && !obj.isPoints) return;
              if (!obj.geometry) return;
              let bb = null;
              let instancedApprox = false;
              if (obj.isInstancedMesh) {
                if (!obj.boundingBox && typeof obj.computeBoundingBox === 'function') {
                  try { obj.computeBoundingBox(); } catch {}
                }
                bb = obj.boundingBox || obj.geometry.boundingBox;
                if (!obj.boundingBox) instancedApprox = true;
              } else {
                if (!obj.geometry.boundingBox && typeof obj.geometry.computeBoundingBox === 'function') {
                  obj.geometry.computeBoundingBox();
                }
                bb = obj.geometry.boundingBox;
              }
              if (!bb || bb.isEmpty()) return;
              const proj = __c2vProjectBox3(bb, obj.matrixWorld, vpMat, W, H);
              if (!proj || proj.allBehindCamera) return;
              const area = proj.clampedBox[2] * proj.clampedBox[3];
              const stageArea = Math.max(1, W * H);
              const isBackdrop = area / stageArea > 0.92;
              const approxBounds = instancedApprox || __c2vHasCustomVertexShader(obj);
              const groupName = obj.parent && obj.parent.name ? obj.parent.name : null;
              const label = obj.name || groupName || ('mesh_' + idx);
              idx++;
              meshes.push({
                name: label,
                uuid: obj.uuid,
                type: obj.type,
                groupName,
                rawBox: proj.rawBox,
                box: proj.clampedBox,
                margins: proj.margins,
                areaRatio: +(area / stageArea).toFixed(4),
                nearClipped: proj.nearClipped,
                worldMinY: proj.worldMinY,
                worldMaxY: proj.worldMaxY,
                frustumClipped: !isBackdrop && !approxBounds && (
                  proj.margins.left < -4 || proj.margins.right < -4 || proj.margins.top < -4 || proj.margins.bottom < -4
                ),
                isBackdrop,
                approxBounds,
              });
            });
            // Keep primary 3D scene pass (prevent smaller secondary gizmo/overlay passes from overwriting!)
            if (!diag.mainPassSeen || meshes.length >= diag.primaryMeshCount) {
              diag.mainPassSeen = true;
              diag.primaryMeshCount = meshes.length;
              diag.primaryRenderedOffscreen = (rtBefore !== null);
              if (rtBefore === null) diag.hasOffscreenPostprocess = false;
              meshes.sort((a, b) => (b.frustumClipped ? 1 : 0) - (a.frustumClipped ? 1 : 0) || b.areaRatio - a.areaRatio);
              diag.meshes = meshes.slice(0, 64);

              globalThis.__C2V_THREE_CTX__ = {
                renderer: self,
                origRender,
                scene,
                camera,
                W,
                H,
              };
            }
          }

          // When a final pass lands on default framebuffer (rtBefore === null), snapshot final canvas thumbnail
          if (rtBefore === null && diag.mainPassSeen && domEl) {
            if (diag.primaryRenderedOffscreen) diag.hasOffscreenPostprocess = true;
            const sw = 128, sh = Math.max(48, Math.round((128 * H) / Math.max(1, W)));
            const finalRgba = __c2vSampleCanvasRgba(domEl, sw, sh);
            globalThis.__C2V_THREE_LAST_FINAL__ = { rgba: finalRgba, sw, sh };
          }
        } catch {
          // Never crash user scene during diagnostic telemetry capture
        }
        return res;
      };
    }
  }

  _C2VWebGLRenderer.__c2vHooked = true;

  // Expose zero-shader-mutation helper: Beauty-vs-Final post-processing diff + targeted counterfactual visible-toggle!
  if (typeof globalThis !== 'undefined') {
    globalThis.__C2V_CAPTURE_THREE_BEAUTY_DIFF__ = function() {
      const ctx = globalThis.__C2V_THREE_CTX__;
      const diag = globalThis.__C2V_THREE_DIAG__;
      const lastFinal = globalThis.__C2V_THREE_LAST_FINAL__;
      if (!ctx || !diag || !diag.mainPassSeen) return { postprocess: 'none' };
      if (!diag.hasOffscreenPostprocess) return { postprocess: 'none' };
      if (!lastFinal || !lastFinal.rgba) return { postprocess: 'unavailable' };

      const { renderer, origRender, scene, camera, W, H } = ctx;
      const { sw, sh, rgba: finalRgba } = lastFinal;
      const fgRects = (diag.meshes || [])
        .filter(m => !m.isBackdrop && m.areaRatio >= 0.002 && m.areaRatio <= 0.85)
        .map(m => [
          Math.floor((m.box[0] / W) * sw),
          Math.floor((m.box[1] / H) * sh),
          Math.ceil(((m.box[0] + m.box[2]) / W) * sw),
          Math.ceil(((m.box[1] + m.box[3]) / H) * sh),
        ]);

      const prevRt = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      const prevScissor = typeof renderer.getScissorTest === 'function' ? renderer.getScissorTest() : false;
      const prevColorSpace = renderer.outputColorSpace;
      let beautyRgba = null;
      try {
        renderer.setRenderTarget(null);
        renderer.autoClear = true;
        if (prevColorSpace === 'srgb-linear') renderer.outputColorSpace = 'srgb';
        if (typeof renderer.setScissorTest === 'function') renderer.setScissorTest(false);
        if (typeof renderer.clear === 'function') renderer.clear();
        origRender.call(renderer, scene, camera);
        beautyRgba = __c2vSampleCanvasRgba(renderer.domElement, sw, sh);
        globalThis.__C2V_THREE_CANVAS_DIRTY__ = true;
      } finally {
        if (prevColorSpace !== undefined) renderer.outputColorSpace = prevColorSpace;
        renderer.autoClear = prevAutoClear;
        if (typeof renderer.setScissorTest === 'function') renderer.setScissorTest(prevScissor);
        renderer.setRenderTarget(prevRt);
      }
      if (!beautyRgba) return { postprocess: 'unavailable' };

      const beautyFg = __c2vComputeFgStats(beautyRgba, sw, sh, fgRects);
      const finalFg = __c2vComputeFgStats(finalRgba, sw, sh, fgRects);
      const beautyAll = __c2vComputeFgStats(beautyRgba, sw, sh, null);
      const finalAll = __c2vComputeFgStats(finalRgba, sw, sh, null);

      const contrastRetention = beautyFg && finalFg && beautyFg.stdLum >= 4
        ? +(finalFg.stdLum / beautyFg.stdLum).toFixed(3)
        : 1.0;
      const allContrastRetention = beautyAll && finalAll && beautyAll.stdLum >= 4
        ? +(finalAll.stdLum / beautyAll.stdLum).toFixed(3)
        : 1.0;
      const whiteBlowoutDelta = beautyFg && finalFg
        ? +(finalFg.whiteFrac - beautyFg.whiteFrac).toFixed(3)
        : 0;
      const allWhiteBlowoutDelta = beautyAll && finalAll
        ? +(finalAll.whiteFrac - beautyAll.whiteFrac).toFixed(3)
        : 0;
      const satRetention = beautyFg && finalFg && beautyFg.meanSat >= 0.05
        ? +(finalFg.meanSat / beautyFg.meanSat).toFixed(3)
        : 1.0;
      const bloomBlowoutSuspect = Boolean(
        (beautyFg && finalFg && (
          (whiteBlowoutDelta >= 0.10 && contrastRetention <= 0.48 && beautyFg.stdLum >= 15) ||
          (whiteBlowoutDelta >= 0.25 && contrastRetention <= 0.65) ||
          (whiteBlowoutDelta >= 0.40) ||
          (beautyFg.stdLum >= 15 && contrastRetention <= 0.40 && finalFg.meanLum - beautyFg.meanLum >= 35 && (finalFg.meanLum >= 180 || whiteBlowoutDelta >= 0.03))
        )) ||
        (beautyAll && finalAll && (
          (allWhiteBlowoutDelta >= 0.20 && beautyAll.stdLum >= 12 && allContrastRetention <= 0.70) ||
          (allWhiteBlowoutDelta >= 0.35)
        ))
      );
      return {
        postprocess: 'offscreen_detected',
        beautyFg,
        finalFg,
        beautyAll,
        finalAll,
        contrastRetention,
        allContrastRetention,
        satRetention,
        whiteBlowoutDelta,
        allWhiteBlowoutDelta,
        bloomBlowoutSuspect,
      };
    };

    globalThis.__C2V_COUNTERFACTUAL_HIDE_THREE_NODE__ = function(targetUuidOrName) {
      const ctx = globalThis.__C2V_THREE_CTX__;
      if (!ctx) return null;
      const { renderer, origRender, scene, camera, W, H } = ctx;
      let target = null;
      scene.traverse(o => {
        if (!target && (o.uuid === targetUuidOrName || o.name === targetUuidOrName)) target = o;
      });
      if (!target) return null;

      const sw = 160, sh = Math.max(60, Math.round((160 * H) / Math.max(1, W)));
      const prevRt = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      const prevScissor = typeof renderer.getScissorTest === 'function' ? renderer.getScissorTest() : false;
      const prevVis = target.visible;
      let withNode = null, withoutNode = null;
      try {
        renderer.setRenderTarget(null);
        renderer.autoClear = true;
        if (typeof renderer.setScissorTest === 'function') renderer.setScissorTest(false);
        if (typeof renderer.clear === 'function') renderer.clear();
        origRender.call(renderer, scene, camera);
        withNode = __c2vSampleCanvasRgba(renderer.domElement, sw, sh);
        target.visible = false;
        if (typeof renderer.clear === 'function') renderer.clear();
        origRender.call(renderer, scene, camera);
        withoutNode = __c2vSampleCanvasRgba(renderer.domElement, sw, sh);
        globalThis.__C2V_THREE_CANVAS_DIRTY__ = true;
      } finally {
        target.visible = prevVis;
        renderer.autoClear = prevAutoClear;
        if (typeof renderer.setScissorTest === 'function') renderer.setScissorTest(prevScissor);
        renderer.setRenderTarget(prevRt);
      }
      if (!withNode || !withoutNode) return null;
      let minX = sw, minY = sh, maxX = -1, maxY = -1, changed = 0, madSum = 0;
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          const i = (y * sw + x) * 4;
          const d = (Math.abs(withNode[i] - withoutNode[i]) + Math.abs(withNode[i + 1] - withoutNode[i + 1]) + Math.abs(withNode[i + 2] - withoutNode[i + 2])) / 3;
          madSum += d;
          if (d >= 6) {
            changed++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      return {
        target: target.name || target.uuid,
        changedPixels: changed,
        coverageFrac: +(changed / (sw * sh)).toFixed(4),
        meanPixelDelta: +(madSum / (sw * sh)).toFixed(2),
        renderedBox: maxX >= minX ? [
          +((minX / sw) * W).toFixed(1),
          +((minY / sh) * H).toFixed(1),
          +(((maxX - minX + 1) / sw) * W).toFixed(1),
          +(((maxY - minY + 1) / sh) * H).toFixed(1),
        ] : null,
      };
    };
  }

  return _C2VWebGLRenderer;
}
`;

module.exports = function threeHookLoader(source) {
  if (!source || typeof source !== 'string' || source.includes('__C2V_V4_THREE_ENGINE_HOOK__')) {
    return source;
  }

  // ESM build: `three.module.js` ends with `export { ..., WebGLRenderer, ... };`
  const esmExportRe = /(export\s*\{[^}]*)\bWebGLRenderer\b([^}]*\}\s*;?\s*)$/;
  if (esmExportRe.test(source)) {
    const replaced = source.replace(esmExportRe, (_, pre, post) => {
      return `${HOOK_SNIPPET}\nconst __C2VHookedWebGLRenderer = __c2vInstallWebGLHook(WebGLRenderer);\n${pre}__C2VHookedWebGLRenderer as WebGLRenderer${post}`;
    });
    return replaced;
  }

  // CJS build: `exports.WebGLRenderer = WebGLRenderer;`
  const cjsExportRe = /exports\.WebGLRenderer\s*=\s*WebGLRenderer\s*;/;
  if (cjsExportRe.test(source)) {
    return source.replace(
      cjsExportRe,
      `${HOOK_SNIPPET}\nexports.WebGLRenderer = __c2vInstallWebGLHook(WebGLRenderer);`
    );
  }

  return source;
};
