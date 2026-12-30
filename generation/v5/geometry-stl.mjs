// Code2Video v5 — Operator 1: Full-Frame Browser STL Geometry & Kinematics Scanner
// Reuses openV4Session (Remotion bundler + headless Chrome).
// Zero-instrumentation for DOM/SVG text, lines, shapes, viewport clipping, and hooked Three.js meshes;
// optional opt-in IR hooks for opaque <canvas>/GLSL subject bounds (window.__C2V_SCENE_IR__)
// and explicit skeleton bone-length invariants (data-c2v-bone / __C2V_SCENE_IR__.bones).
// Computes exact screen-space signed STL safety margins rho(t):
//   - Text-vs-Text signed box margin
//   - Text-vs-Foreground-Stroke/Line exact polyline-to-box distance
//   - Text-vs-Foreground-Non-Container-Shape collision
//   - Viewport safe-edge text clipping & subject frustum clipping
//   - Optional bone/limb length ratio invariant
//   - SVG NaN/Infinity integrity + Three.js 3D telemetry (if Three.js active)

import { openV4Session } from '../v4/hot-inspector.mjs';
import { boxOverlapRatio, isEnclosingContainer, segmentVsBox, signedBoxMargin } from './primitives/math-geom.mjs';
export { boxOverlapRatio, isEnclosingContainer, segmentVsBox, signedBoxMargin };

/**
 * Evaluate exact STL geometric margins on a single extracted frame snapshot (pure function — unit-testable!).
 */
export function evaluateFrameGeometryStl(frameSnap, options = {}) {
  const {
    frame,
    timeSec,
    width,
    height,
    texts = [],
    lines = [],
    shapes = [],
    bones = [],
    svgNans = [],
    subjects = [],
    hudPanels = [],
  } = frameSnap;
  const textOverlapThreshold = options.textOverlapRatio ?? 0.14;
  const minPenetrationPx = options.minPenetrationPx ?? 2.5;
  const subjectClipTolPx = options.subjectClipTolerancePx ?? 4.0;
  const hudOverlapRatio = options.hudOverlapRatio ?? 0.14;
  const groundPenetrationTol = options.groundPenetrationTol ?? 0.015;
  const findings = [];
  let minMarginPx = Infinity;

  // 1. Viewport safe-edge text clipping
  for (const t of texts) {
    const mLeft = t.box[0];
    const mTop = t.box[1];
    const mRight = width - (t.box[0] + t.box[2]);
    const mBottom = height - (t.box[1] + t.box[3]);
    const edgeMargin = Math.min(mLeft, mTop, mRight, mBottom);
    if (edgeMargin < minMarginPx) minMarginPx = edgeMargin;
    if (edgeMargin < -2.0) {
      findings.push({
        code: 'STL_VIEWPORT_CLIP',
        severity: 'major',
        frame,
        timeSec,
        marginPx: Number(edgeMargin.toFixed(1)),
        entityA: `text:"${t.text}"`,
        entityB: 'viewport',
        boxA: t.box,
        message: `Text "${t.text}" clips outside viewport by ${Math.abs(edgeMargin).toFixed(1)}px at f${frame} (${timeSec}s).`,
      });
    }
  }

  // Helper: Painter's Algorithm opaque pill check — if an opaque filled container sits between
  // an earlier line/shape and the text (obsZ < pillZ < textZ), the obstacle is completely painted over!
  const isOccludedByOpaquePill = (obsZ, textObj) => {
    if (obsZ >= textObj.zIndex) return false;
    for (const pill of shapes) {
      if (pill.isBackground || (pill.fillAlpha ?? 1) < 0.82) continue;
      if (pill.zIndex > obsZ && pill.zIndex < textObj.zIndex && isEnclosingContainer(pill.box, textObj.box, 3.0)) {
        return true;
      }
    }
    return false;
  };

  const isCrossTransitionLayer = (a, b) =>
    Boolean((a.layerId || b.layerId) && a.layerId !== b.layerId);

  // 2. Text-vs-Text STL margin
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i];
      const b = texts[j];
      if (a.groupId && b.groupId && a.groupId === b.groupId) continue; // same multi-line paragraph block
      if (isCrossTransitionLayer(a, b)) continue;
      const margin = signedBoxMargin(a.box, b.box);
      if (margin < minMarginPx) minMarginPx = margin;
      if (margin <= -minPenetrationPx) {
        const ratio = boxOverlapRatio(a.box, b.box);
        if (ratio >= textOverlapThreshold) {
          findings.push({
            code: 'STL_TEXT_TEXT_COLLISION',
            severity: ratio >= 0.3 ? 'major' : 'minor',
            frame,
            timeSec,
            marginPx: Number(margin.toFixed(1)),
            overlapRatio: Number(ratio.toFixed(3)),
            entityA: `text:"${a.text}"`,
            entityB: `text:"${b.text}"`,
            boxA: a.box,
            boxB: b.box,
            message: `Text "${a.text}" collides with "${b.text}" (rho=${margin.toFixed(1)}px, overlap=${(ratio * 100).toFixed(0)}%) at f${frame} (${timeSec}s).`,
          });
        }
      }
    }
  }

  // 3. Text-vs-Foreground-Line/Stroke exact polyline intersection
  for (const t of texts) {
    // Shrink text box by 1.5px interior margin so border-touching decorative underlines don't false-fire
    const innerBox = [
      t.box[0] + 1.5,
      t.box[1] + 1.5,
      Math.max(1, t.box[2] - 3),
      Math.max(1, t.box[3] - 3),
    ];
    for (const ln of lines) {
      if (ln.isBackgroundGrid) continue;
      if (isCrossTransitionLayer(t, ln)) continue;
      if (isOccludedByOpaquePill(ln.zIndex ?? 0, t)) continue;
      // Skip small decorative underline/leader ticks strictly outside text center
      let worstLineMargin = Infinity;
      let hitSpan = 0;
      for (const seg of ln.segments) {
        const r = segmentVsBox(seg[0], seg[1], innerBox, ln.strokeWidth);
        if (r.marginPx < worstLineMargin) worstLineMargin = r.marginPx;
        if (r.intersects) hitSpan += r.spanPx;
      }
      if (worstLineMargin < minMarginPx) minMarginPx = worstLineMargin;
      // Must actually cut meaningfully across the text interior (not a 1px corner graze)
      const minCutSpan = Math.max(6, Math.min(t.box[2], t.box[3]) * 0.45);
      if (hitSpan >= minCutSpan && worstLineMargin <= -2.0) {
        findings.push({
          code: 'STL_TEXT_LINE_COLLISION',
          severity: hitSpan >= Math.min(t.box[2], t.box[3]) * 0.75 ? 'major' : 'minor',
          frame,
          timeSec,
          marginPx: Number(worstLineMargin.toFixed(1)),
          hitSpanPx: Number(hitSpan.toFixed(1)),
          entityA: `text:"${t.text}"`,
          entityB: ln.label || `svg:${ln.tag}`,
          boxA: t.box,
          message: `Foreground ${ln.label || ln.tag} slices through text "${t.text}" (span=${hitSpan.toFixed(1)}px, rho=${worstLineMargin.toFixed(1)}px) at f${frame} (${timeSec}s).`,
        });
      }
    }
  }

  // 4. Text-vs-Foreground-Non-Container-Shape collision (e.g. rotating beam/bar straddling an annotation label)
  for (const t of texts) {
    for (const sh of shapes) {
      if (sh.isBackground) continue;
      if (isCrossTransitionLayer(t, sh)) continue;
      if (isOccludedByOpaquePill(sh.zIndex ?? 0, t)) continue;

      // General diagram node/badge label rule: a compact label centered strictly inside a filled
      // shape rendered behind it (e.g. flowchart node, bar label, state badge) is intentional.
      if (
        (sh.tag === 'rect' || sh.tag === 'path' || sh.tag === 'polygon') &&
        sh.zIndex < t.zIndex &&
        (sh.fillAlpha ?? 1) >= 0.35 &&
        t.text.length <= 6 &&
        t.box[2] <= sh.box[2] + 6 &&
        t.box[3] <= sh.box[3] + 10
      ) {
        const tcx = t.box[0] + t.box[2] * 0.5;
        const tcy = t.box[1] + t.box[3] * 0.5;
        const scx = sh.box[0] + sh.box[2] * 0.5;
        const scy = sh.box[1] + sh.box[3] * 0.5;
        if (Math.abs(tcx - scx) <= 10 && Math.abs(tcy - scy) <= 10) continue;
      }

      let collides = false;
      let margin = signedBoxMargin(t.box, sh.box);
      let overlap = boxOverlapRatio(t.box, sh.box);
      const isOpaqueForegroundCover = sh.zIndex > t.zIndex && (sh.fillAlpha ?? 1) >= 0.25;

      if (sh.polygon && sh.polygon.length >= 3) {
        const corners = [
          [t.box[0] + 1.5, t.box[1] + 1.5],
          [t.box[0] + t.box[2] - 1.5, t.box[1] + 1.5],
          [t.box[0] + t.box[2] - 1.5, t.box[1] + t.box[3] - 1.5],
          [t.box[0] + 1.5, t.box[1] + t.box[3] - 1.5],
          [t.box[0] + t.box[2] * 0.5, t.box[1] + t.box[3] * 0.5],
        ];
        const pip = (pt, poly) => {
          let inside = false;
          for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const xi = poly[i][0], yi = poly[i][1];
            const xj = poly[j][0], yj = poly[j][1];
            const intersect = yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi + 1e-9) + xi;
            if (intersect) inside = !inside;
          }
          return inside;
        };
        const insideCount = corners.filter((c) => pip(c, sh.polygon)).length;
        let edgeCut = false;
        let edgeWorstMargin = Infinity;
        for (let i = 0; i < sh.polygon.length; i++) {
          const p0 = sh.polygon[i];
          const p1 = sh.polygon[(i + 1) % sh.polygon.length];
          const r = segmentVsBox(p0, p1, t.box, sh.strokeWidth || 1);
          if (r.intersects && r.spanPx >= 6) {
            edgeCut = true;
            if (r.marginPx < edgeWorstMargin) edgeWorstMargin = r.marginPx;
          }
        }
        // Only excuse enclosing container when shape is painted BEHIND the text (never excuse opaque foreground cover!)
        if (insideCount === 5 && !edgeCut) {
          if (!isOpaqueForegroundCover) continue;
          collides = true;
          overlap = 1.0;
          margin = -Math.min(t.box[2], t.box[3]) * 0.5;
        } else {
          collides = edgeCut || (insideCount >= 1 && insideCount <= 4);
          // Compute true polygon-based overlap & penetration (not bloated diagonal AABB!)
          overlap = insideCount / 5;
          if (edgeCut) margin = edgeWorstMargin;
          else if (insideCount > 0) margin = Math.max(-Math.min(t.box[2], t.box[3]) * 0.5, margin);
        }
      } else {
        if (isEnclosingContainer(sh.box, t.box, 0.5)) {
          if (!isOpaqueForegroundCover) continue;
          collides = true;
          overlap = 1.0;
          margin = -Math.min(t.box[2], t.box[3]) * 0.5;
        } else {
          collides = margin <= -4.0 && overlap >= 0.22;
        }
      }

      if (collides && margin <= -2.5) {
        if (margin < minMarginPx) minMarginPx = margin;
        findings.push({
          code: isOpaqueForegroundCover && overlap >= 0.8 ? 'STL_TEXT_OCCLUDED' : 'STL_TEXT_GEOMETRY_COLLISION',
          severity: overlap >= 0.35 || isOpaqueForegroundCover ? 'major' : 'minor',
          frame,
          timeSec,
          marginPx: Number(margin.toFixed(1)),
          overlapRatio: Number(overlap.toFixed(3)),
          entityA: `text:"${t.text}"`,
          entityB: sh.label || `svg:${sh.tag}`,
          boxA: t.box,
          boxB: sh.box,
          message: `Text "${t.text}" ${isOpaqueForegroundCover && overlap >= 0.8 ? 'is occluded by foreground' : 'overlaps non-container foreground'} ${sh.label || sh.tag} (rho=${margin.toFixed(1)}px) at f${frame} (${timeSec}s).`,
        });
      }
    }
  }

  // 5. SVG NaN/Infinity integrity
  for (const nan of svgNans) {
    findings.push({
      code: 'SVG_NAN_ATTRIBUTE',
      severity: 'critical',
      frame,
      timeSec,
      entityA: `${nan.tag}[${nan.attr}]`,
      entityB: nan.value,
      message: `Invalid SVG attribute ${nan.tag}[${nan.attr}="${nan.value}"] at f${frame} (${timeSec}s).`,
    });
  }

  // 6. Universal Engine-Agnostic SceneGeometryIR Checks (SVG / Canvas+GLSL / Three.js / Blender)
  for (const subj of subjects) {
    if (!subj || subj.isEnvironment || subj.role === 'environment') continue;
    const rawBox = subj.rawBox || subj.box;
    if (!Array.isArray(rawBox) || rawBox.length < 4) continue;
    const m = subj.margins || {
      left: rawBox[0],
      top: rawBox[1],
      right: width - (rawBox[0] + rawBox[2]),
      bottom: height - (rawBox[1] + rawBox[3]),
    };
    const worstEdge = Math.min(m.left, m.top, m.right, m.bottom);
    if (worstEdge < minMarginPx) minMarginPx = worstEdge;

    // 6a. Foreground subject clipped past viewport edges or camera near plane
    if (subj.nearClipped || worstEdge < -subjectClipTolPx) {
      const clippedEdges = [];
      if (m.top < -subjectClipTolPx) clippedEdges.push(`top(${Math.abs(m.top).toFixed(0)}px)`);
      if (m.bottom < -subjectClipTolPx) clippedEdges.push(`bottom(${Math.abs(m.bottom).toFixed(0)}px)`);
      if (m.left < -subjectClipTolPx) clippedEdges.push(`left(${Math.abs(m.left).toFixed(0)}px)`);
      if (m.right < -subjectClipTolPx) clippedEdges.push(`right(${Math.abs(m.right).toFixed(0)}px)`);
      if (subj.nearClipped) clippedEdges.push('near-plane');
      const subjSpan = Math.max(1, Math.min(rawBox[2], rawBox[3]));
      const clipRatio = Math.abs(Math.min(0, worstEdge)) / subjSpan;
      const severity = (subj.nearClipped || Math.abs(worstEdge) >= 28 || clipRatio >= 0.2) ? 'critical' : 'major';
      findings.push({
        code: 'STL_SUBJECT_CLIPPED_VIEWPORT',
        severity,
        frame,
        timeSec,
        marginPx: Number(worstEdge.toFixed(1)),
        entityA: `subject:${subj.id || subj.name || 'unnamed'}`,
        entityB: 'viewport',
        boxA: rawBox,
        message: `Subject "${subj.id || subj.name}" clips outside viewport [${clippedEdges.join(', ')}] at f${frame} (${timeSec}s).`,
      });
    }

    // 6b. 3D ground / bench penetration check (when world vertical bounds & floor plane are known)
    const floorY = subj.floorY ?? options.floorY ?? null;
    if (typeof subj.worldMinY === 'number' && typeof floorY === 'number') {
      const pen = floorY - subj.worldMinY;
      if (pen > groundPenetrationTol) {
        findings.push({
          code: 'STL_GROUND_PENETRATION',
          severity: pen >= 0.06 ? 'critical' : 'major',
          frame,
          timeSec,
          marginPx: Number((-pen * 100).toFixed(1)),
          penetrationWorld: Number(pen.toFixed(4)),
          entityA: `subject:${subj.id || subj.name || 'unnamed'}`,
          entityB: `ground(y=${floorY})`,
          boxA: rawBox,
          message: `3D subject "${subj.id || subj.name}" penetrates below ground plane y=${floorY} by ${pen.toFixed(3)} units (minY=${subj.worldMinY.toFixed(3)}) at f${frame} (${timeSec}s).`,
        });
      }
    }

    // 6c. Foreground HUD panel occluding primary scene subject
    const clampedBox = subj.box || rawBox;
    for (const hud of hudPanels) {
      if (!hud?.box) continue;
      const margin = signedBoxMargin(hud.box, clampedBox);
      if (margin <= -minPenetrationPx) {
        const ratio = boxOverlapRatio(hud.box, clampedBox);
        if (ratio >= hudOverlapRatio) {
          findings.push({
            code: 'STL_HUD_OCCLUDES_SUBJECT',
            severity: ratio >= 0.28 ? 'major' : 'minor',
            frame,
            timeSec,
            marginPx: Number(margin.toFixed(1)),
            overlapRatio: Number(ratio.toFixed(3)),
            entityA: `hud:${hud.label || 'panel'}`,
            entityB: `subject:${subj.id || subj.name || 'unnamed'}`,
            boxA: hud.box,
            boxB: clampedBox,
            message: `HUD "${hud.label || 'panel'}" overlaps subject "${subj.id || subj.name}" (${(ratio * 100).toFixed(0)}%) at f${frame} (${timeSec}s).`,
          });
        }
      }
    }
  }

  return {
    frame,
    timeSec,
    minMarginPx: Number.isFinite(minMarginPx) ? Number(minMarginPx.toFixed(1)) : null,
    bones,
    findings,
    subjectCount: subjects.filter((s) => !s?.isEnvironment && s?.role !== 'environment').length,
  };
}

/**
 * Extract live DOM/SVG geometry snapshot in headless Chromium (zero scene instrumentation required).
 */
async function extractBrowserGeometryFrame(page, frame, fps, width, height) {
  return page.evaluate(({ frame, fps, W, H }) => {
    const root = document.getElementById('c2v-stage-root') || document.getElementById('remotion-canvas') || document.body;
    const rootRect = root.getBoundingClientRect();
    const toRelBox = (r) => [
      +(r.left - rootRect.left).toFixed(1),
      +(r.top - rootRect.top).toFixed(1),
      +r.width.toFixed(1),
      +r.height.toFixed(1),
    ];

    const opCache = new Map();
    const cumOpacity = (el) => {
      if (!el || el === document.documentElement) return 1;
      if (opCache.has(el)) return opCache.get(el);
      const cs = getComputedStyle(el);
      let v = 0;
      if (cs.display !== 'none' && cs.visibility !== 'hidden') {
        v = parseFloat(cs.opacity || '1') * cumOpacity(el.parentElement);
      }
      opCache.set(el, v);
      return v;
    };

    const parseAlpha = (colorStr) => {
      if (!colorStr || colorStr === 'none' || colorStr === 'transparent') return 0;
      const m = colorStr.match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/i);
      if (!m) return 1;
      return m[1] !== undefined ? parseFloat(m[1]) : 1;
    };

    const transformPt = (svgEl, x, y) => {
      const ctm = svgEl.getScreenCTM();
      if (!ctm) return [x, y];
      return [
        +(ctm.a * x + ctm.c * y + ctm.e - rootRect.left).toFixed(1),
        +(ctm.b * x + ctm.d * y + ctm.f - rootRect.top).toFixed(1),
      ];
    };

    // True painter's order across ALL DOM/SVG elements (so zIndex reflects real visual stacking order!)
    const domOrder = new WeakMap();
    let orderSeq = 0;
    for (const el of root.querySelectorAll('*')) domOrder.set(el, orderSeq++);
    const getZ = (el) => domOrder.get(el) ?? 0;

    const layerIdMap = new WeakMap();
    let nextLayerSeq = 1;
    const getTransitionLayerId = (el) => {
      let cur = el;
      while (cur && cur !== root && cur !== document.documentElement) {
        const cs = getComputedStyle(cur);
        const op = parseFloat(cs.opacity || '1');
        const cp = cs.clipPath || 'none';
        if ((op > 0.02 && op < 0.94) || (cp !== 'none' && cp.startsWith('inset('))) {
          if (!layerIdMap.has(cur)) layerIdMap.set(cur, `layer_${nextLayerSeq++}`);
          return layerIdMap.get(cur);
        }
        cur = cur.parentElement;
      }
      return null;
    };

    const isClippedOut = (el, box) => {
      let x0 = box[0], y0 = box[1], x1 = box[0] + box[2], y1 = box[1] + box[3];
      const origArea = Math.max(1, box[2] * box[3]);
      let cur = el.parentElement;
      while (cur && cur !== document.documentElement) {
        const cs = getComputedStyle(cur);
        const cp = cs.clipPath || 'none';
        if (cp.startsWith('inset(')) {
          const m = cp.match(/inset\(([^)]+)\)/);
          if (m) {
            const parts = m[1].trim().split(/\s+/);
            const ar = cur.getBoundingClientRect();
            const aw = ar.width, ah = ar.height;
            const parseVal = (tok, dim) => {
              if (!tok) return 0;
              const v = parseFloat(tok);
              return tok.endsWith('%') ? (v / 100) * dim : v;
            };
            const top = parseVal(parts[0], ah);
            const right = parseVal(parts[1] ?? parts[0], aw);
            const bottom = parseVal(parts[2] ?? parts[0], ah);
            const left = parseVal(parts[3] ?? parts[1] ?? parts[0], aw);
            x0 = Math.max(x0, ar.left - rootRect.left + left);
            y0 = Math.max(y0, ar.top - rootRect.top + top);
            x1 = Math.min(x1, ar.left - rootRect.left + aw - right);
            y1 = Math.min(y1, ar.top - rootRect.top + ah - bottom);
          }
        } else if (cs.overflow === 'hidden' || cs.overflow === 'clip') {
          const ar = cur.getBoundingClientRect();
          if (ar.width > 0 && ar.height > 0) {
            x0 = Math.max(x0, ar.left - rootRect.left);
            y0 = Math.max(y0, ar.top - rootRect.top);
            x1 = Math.min(x1, ar.right - rootRect.left);
            y1 = Math.min(y1, ar.bottom - rootRect.top);
          }
        }
        cur = cur.parentElement;
      }
      return (Math.max(0, x1 - x0) * Math.max(0, y1 - y0)) / origArea < 0.25;
    };

    const parseRgb = (colorStr) => {
      if (!colorStr || colorStr === 'none' || colorStr === 'transparent' || String(colorStr).startsWith('url(')) return null;
      const m = String(colorStr).match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
      if (!m) return null;
      if (m[4] !== undefined && parseFloat(m[4]) < 0.25) return null;
      return [Math.round(parseFloat(m[1])), Math.round(parseFloat(m[2])), Math.round(parseFloat(m[3]))];
    };

    const texts = [];
    const seenTextNodes = new Set();

    // 1A. SVG <text> nodes
    for (const el of root.querySelectorAll('svg text')) {
      const op = cumOpacity(el);
      if (op < 0.25) continue;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const box = toRelBox(r);
      if (isClippedOut(el, box)) continue;
      const cs = getComputedStyle(el);
      const fillRgb = parseRgb(cs.fill);
      const strokeRgb = parseAlpha(cs.stroke) >= 0.25 ? parseRgb(cs.stroke) : null;
      texts.push({
        text: txt.slice(0, 60),
        box,
        fgRgb: fillRgb || strokeRgb,
        opacity: +op.toFixed(2),
        fontSizePx: +(parseFloat(cs.fontSize || '16') || 16).toFixed(1),
        zIndex: getZ(el),
        layerId: getTransitionLayerId(el),
        groupId: el.parentElement?.getAttribute('data-c2v-text-group') || null,
      });
      seenTextNodes.add(el);
    }

    // 1B. HTML text line rects via TreeWalker + Range.getClientRects()
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.closest('svg')) continue;
      const txt = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const pop = cumOpacity(parent);
      if (pop < 0.25) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width >= 2 && r.height >= 2);
      const grpId = `html_${parent.tagName}_${Math.round(parent.getBoundingClientRect().top)}_${Math.round(parent.getBoundingClientRect().left)}`;
      const layerId = getTransitionLayerId(parent);
      const pZ = getZ(parent);
      const pcs = getComputedStyle(parent);
      const fgRgb = parseRgb(pcs.color);
      const fontSizePx = +(parseFloat(pcs.fontSize || '16') || 16).toFixed(1);
      for (const r of rects) {
        const box = toRelBox(r);
        if (isClippedOut(parent, box)) continue;
        texts.push({
          text: txt.slice(0, 60),
          box,
          fgRgb,
          opacity: +pop.toFixed(2),
          fontSizePx,
          zIndex: pZ,
          layerId,
          groupId: grpId,
        });
      }
    }

    // 2. Foreground SVG strokes/lines and non-background shapes
    const lines = [];
    const shapes = [];
    const bones = [];
    const svgNans = [];

    for (const el of root.querySelectorAll('svg *')) {
      const tag = el.tagName.toLowerCase();
      for (const attr of el.attributes) {
        if (/\b(NaN|Infinity|undefined)\b/.test(attr.value)) {
          svgNans.push({ tag, attr: attr.name, value: attr.value.slice(0, 50) });
        }
      }
      if (tag === 'defs' || el.closest('defs') || tag === 'text' || tag === 'tspan' || tag === 'g') continue;
      const op = cumOpacity(el);
      if (op < 0.2) continue;

      const cs = getComputedStyle(el);
      const fillAlpha = parseAlpha(cs.fill) * parseFloat(cs.fillOpacity || '1') * op;
      const strokeAlpha = parseAlpha(cs.stroke) * parseFloat(cs.strokeOpacity || '1') * op;
      const strokeWidth = parseFloat(cs.strokeWidth || '0') || 0;
      const r = el.getBoundingClientRect();
      if (r.width < 1 && r.height < 1) continue;
      const box = toRelBox(r);
      if (isClippedOut(el, box)) continue;
      const areaRatio = (box[2] * box[3]) / Math.max(1, W * H);
      const zIdx = getZ(el);
      const layerId = getTransitionLayerId(el);

      // Optional explicit bone kinematics tracking
      const boneId = el.getAttribute('data-c2v-bone') || el.getAttribute('data-bone-id');
      if (boneId && typeof el.getTotalLength === 'function') {
        try {
          const len = el.getTotalLength();
          const pStart = el.getPointAtLength(0);
          const pEnd = el.getPointAtLength(len);
          const s0 = transformPt(el, pStart.x, pStart.y);
          const s1 = transformPt(el, pEnd.x, pEnd.y);
          bones.push({
            id: boneId,
            lengthPx: +Math.hypot(s1[0] - s0[0], s1[1] - s0[1]).toFixed(2),
            p0: s0,
            p1: s1,
          });
        } catch {}
      }

      const label = el.getAttribute('data-c2v-id') || el.getAttribute('id') || el.getAttribute('data-c2v-src') || `${tag}`;

      // Pure stroked line/path/polyline
      if (tag === 'line' && strokeAlpha >= 0.25 && strokeWidth >= 0.8) {
        const x1 = parseFloat(el.getAttribute('x1') || '0');
        const y1 = parseFloat(el.getAttribute('y1') || '0');
        const x2 = parseFloat(el.getAttribute('x2') || '0');
        const y2 = parseFloat(el.getAttribute('y2') || '0');
        const p0 = transformPt(el, x1, y1);
        const p1 = transformPt(el, x2, y2);
        const segLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
        const isAxisAligned = Math.abs(p1[0] - p0[0]) < 1.5 || Math.abs(p1[1] - p0[1]) < 1.5;
        const isBackgroundGrid = strokeAlpha < 0.35 && strokeWidth <= 1.5 && segLen > Math.min(W, H) * 0.35;
        lines.push({
          tag,
          label,
          strokeWidth,
          strokeColor: cs.stroke,
          segLen,
          isAxisAligned,
          isDashed: Boolean(cs.strokeDasharray && cs.strokeDasharray !== 'none'),
          isBackgroundGrid,
          segments: [[p0, p1]],
          zIndex: zIdx,
          layerId,
        });
        continue;
      }

      if ((tag === 'path' || tag === 'polyline') && fillAlpha < 0.1 && strokeAlpha >= 0.3 && strokeWidth >= 1.2) {
        if (typeof el.getTotalLength === 'function') {
          try {
            const total = el.getTotalLength();
            if (total >= 8 && total <= 6000) {
              const steps = Math.min(24, Math.max(4, Math.ceil(total / 24)));
              const pts = [];
              for (let k = 0; k <= steps; k++) {
                const pt = el.getPointAtLength((total * k) / steps);
                pts.push(transformPt(el, pt.x, pt.y));
              }
              const segs = [];
              for (let k = 0; k < pts.length - 1; k++) segs.push([pts[k], pts[k + 1]]);
              const isBackgroundGrid = strokeAlpha < 0.32 && strokeWidth <= 1.5 && areaRatio > 0.35;
              lines.push({ tag, label, strokeWidth, isBackgroundGrid, segments: segs, zIndex: zIdx, layerId });
            }
          } catch {}
        }
        continue;
      }

      // Filled foreground shapes (e.g. rotating mechanical beams, bars, badges, polygons, circles)
      if ((tag === 'rect' || tag === 'polygon' || tag === 'path' || tag === 'circle' || tag === 'ellipse') && (fillAlpha >= 0.25 || (strokeAlpha >= 0.45 && strokeWidth >= 2))) {
        const isBackground = areaRatio > 0.45 || (box[2] > W * 0.7 && box[3] > H * 0.7);
        if (isBackground) continue;
        let polygon = null;
        if (tag === 'rect') {
          const rx = parseFloat(el.getAttribute('x') || '0');
          const ry = parseFloat(el.getAttribute('y') || '0');
          const rw = parseFloat(el.getAttribute('width') || '0');
          const rh = parseFloat(el.getAttribute('height') || '0');
          if (rw > 0 && rh > 0) {
            polygon = [
              transformPt(el, rx, ry),
              transformPt(el, rx + rw, ry),
              transformPt(el, rx + rw, ry + rh),
              transformPt(el, rx, ry + rh),
            ];
          }
        } else if (tag === 'polygon') {
          const ptsAttr = (el.getAttribute('points') || '').trim();
          const nums = ptsAttr.split(/[\s,]+/).map(Number).filter(Number.isFinite);
          if (nums.length >= 6) {
            polygon = [];
            for (let k = 0; k + 1 < nums.length; k += 2) {
              polygon.push(transformPt(el, nums[k], nums[k + 1]));
            }
          }
        }
        shapes.push({ tag, label, box, polygon, strokeWidth, fillAlpha, zIndex: zIdx, layerId, isBackground: false });
      }
    }

    // Mark parallel grid families (>=4 axis-aligned thin non-dashed lines sharing strokeColor spanning >=30% viewport)
    const gridGroups = new Map();
    for (const ln of lines) {
      if (ln.tag === 'line' && ln.isAxisAligned && !ln.isDashed && ln.strokeWidth <= 1.8 && ln.segLen > Math.min(W, H) * 0.3) {
        const orient = Math.abs(ln.segments[0][1][0] - ln.segments[0][0][0]) < 1.5 ? 'V' : 'H';
        const gk = `${orient}|${ln.strokeColor}|${Math.round(ln.strokeWidth * 10)}`;
        if (!gridGroups.has(gk)) gridGroups.set(gk, []);
        gridGroups.get(gk).push(ln);
      }
    }
    for (const grp of gridGroups.values()) {
      if (grp.length >= 4) {
        for (const ln of grp) ln.isBackgroundGrid = true;
      }
    }

    const td = globalThis.__C2V_THREE_DIAG__;
    const three = td && td.active
      ? { active: true, passCount: td.passCount, meshCount: td.meshes?.length || 0, meshes: td.meshes || [] }
      : null;

    // Detect explicit HUD overlay cards (semi-opaque positioned containers holding text)
    const hudPanels = [];
    for (const el of document.querySelectorAll('div, section, aside, header, footer')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.15) continue;
      const bgAlpha = parseAlpha(cs.backgroundColor);
      const borderAlpha = parseAlpha(cs.borderColor);
      if (bgAlpha < 0.45 && borderAlpha < 0.35) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 60 || r.height < 26) continue;
      const areaR = (r.width * r.height) / Math.max(1, W * H);
      if (areaR > 0.32) continue;
      const txt = (el.innerText || '').trim();
      if (!txt) continue;
      hudPanels.push({
        label: txt.split('\n')[0].slice(0, 32),
        box: [+r.left.toFixed(1), +r.top.toFixed(1), +r.width.toFixed(1), +r.height.toFixed(1)],
      });
    }

    // Build unified engine-agnostic subjects[] from Three.js hook or Canvas/GLSL IR hook
    const subjects = [];
    const envNameRe = /(^|[\W_])(floor|ground|backdrop|sky|skydome|cyclorama|env|environment|bg|background|grid|studio_bg)([\W_]|$)/i;

    if (three && Array.isArray(three.meshes)) {
      for (const m of three.meshes) {
        const raw = m.rawBox || m.box;
        if (!raw) continue;
        const spansViewport = raw[2] >= W * 0.85 || raw[3] >= H * 0.85;
        const isEnvironment = Boolean(m.isBackdrop || spansViewport || m.areaRatio > 0.42 || envNameRe.test(m.name || ''));
        subjects.push({
          id: m.name || m.uuid,
          role: isEnvironment ? 'environment' : 'subject',
          isEnvironment,
          rawBox: raw,
          box: m.box || raw,
          margins: m.margins,
          nearClipped: Boolean(m.nearClipped),
          worldMinY: m.worldMinY ?? null,
          worldMaxY: m.worldMaxY ?? null,
          sourceEngine: 'three',
        });
      }
    }

    const canvasIr = globalThis.__C2V_SCENE_IR__;
    let canvasIrReported = false;
    if (canvasIr && typeof canvasIr === 'object') {
      canvasIrReported = true;
      for (const s of canvasIr.subjects || []) {
        subjects.push({
          id: s.id || s.name || 'canvas_subject',
          role: s.isEnvironment ? 'environment' : (s.role || 'subject'),
          isEnvironment: Boolean(s.isEnvironment),
          rawBox: s.rawBox || s.box,
          box: s.box || s.rawBox,
          margins: s.margins || null,
          nearClipped: Boolean(s.nearClipped),
          worldMinY: s.worldMinY ?? null,
          worldMaxY: s.worldMaxY ?? null,
          floorY: s.floorY ?? canvasIr.floorY ?? null,
          sourceEngine: canvasIr.engine || 'canvas_glsl',
        });
      }
      for (const b of canvasIr.bones || []) {
        bones.push(b);
      }
    }

    const canvasCount = document.querySelectorAll('canvas').length;

    return {
      frame,
      timeSec: +(frame / fps).toFixed(3),
      width: W,
      height: H,
      texts,
      lines,
      shapes,
      bones,
      svgNans,
      three,
      subjects,
      hudPanels,
      canvasIrReported,
      canvasCount,
    };
  }, { frame, fps, W: width, H: height });
}

/**
 * Aggregate per-frame STL evaluations (from either live browser scan OR offline Blender/Canvas IR JSONL)
 * into persistent defect intervals and bone-length invariants.
 */
export function aggregateGeometryTimeline(ordered, options = {}) {
  const coarseStride = options.coarseStride ?? 1;
  const boneHistory = new Map();
  for (const r of ordered) {
    for (const b of r.bones || []) {
      if (!boneHistory.has(b.id)) boneHistory.set(b.id, []);
      boneHistory.get(b.id).push({ frame: r.frame, timeSec: r.timeSec, len: b.lengthPx });
    }
  }
  const boneDefects = [];
  for (const [boneId, hist] of boneHistory.entries()) {
    const valid = hist.filter((h) => h.len > 2);
    if (valid.length < 2) continue;
    const sortedLens = valid.map((h) => h.len).sort((a, b) => a - b);
    const refLen = sortedLens[Math.floor(sortedLens.length / 2)];
    let worstRatio = 0;
    let worstSample = valid[0];
    for (const h of valid) {
      const dev = Math.abs(h.len / refLen - 1);
      if (dev > worstRatio) {
        worstRatio = dev;
        worstSample = h;
      }
    }
    if (worstRatio > (options.maxBoneStretchRatio ?? 0.35)) {
      boneDefects.push({
        code: 'STL_BONE_STRETCH',
        severity: worstRatio > 0.6 ? 'critical' : 'major',
        worstFrame: worstSample.frame,
        worstTimeSec: worstSample.timeSec,
        boneId,
        nominalLengthPx: Number(refLen.toFixed(1)),
        worstLengthPx: Number(worstSample.len.toFixed(1)),
        stretchRatio: Number(worstRatio.toFixed(3)),
        message: `Bone "${boneId}" deformed by ${(worstRatio * 100).toFixed(0)}% (nominal=${refLen.toFixed(1)}px, worst=${worstSample.len.toFixed(1)}px) at f${worstSample.frame} (${worstSample.timeSec}s).`,
      });
    }
  }

  const normEnt = (s) =>
    String(s || '').replace(/^text:"([\s\S]*)"$/, (_, t) => `text:"${t.replace(/[+-]?\d+(?:\.\d+)?/g, '#')}"`);
  const grouped = new Map();
  for (const r of ordered) {
    for (const fn of r.findings) {
      const key = `${fn.code}|${normEnt(fn.entityA)}|${normEnt(fn.entityB)}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(fn);
    }
  }

  const defects = [...boneDefects];
  const sevRank = { critical: 3, major: 2, minor: 1 };
  for (const list of grouped.values()) {
    list.sort((a, b) => a.frame - b.frame);
    let seg = [];
    const flushSeg = () => {
      if (!seg.length) return;
      const worst = seg.reduce((a, b) => ((b.marginPx ?? 0) < (a.marginPx ?? 0) ? b : a));
      const maxSev = seg.reduce((a, b) => (sevRank[b.severity] > sevRank[a.severity] ? b : a)).severity;
      const durationFrames = seg[seg.length - 1].frame - seg[0].frame + 1;
      const minPersist = worst.code === 'STL_VIEWPORT_CLIP' ? 6 : 2;
      if (
        durationFrames >= minPersist ||
        maxSev === 'critical' ||
        (worst.code !== 'STL_VIEWPORT_CLIP' && (worst.marginPx ?? 0) <= -8)
      ) {
        defects.push({
          code: worst.code,
          severity: maxSev,
          worstFrame: worst.frame,
          worstTimeSec: worst.timeSec,
          frameRange: [seg[0].frame, seg[seg.length - 1].frame],
          durationFrames,
          minMarginPx: worst.marginPx ?? null,
          entityA: worst.entityA,
          entityB: worst.entityB,
          message: `${worst.message} [persists f${seg[0].frame}..f${seg[seg.length - 1].frame}]`,
        });
      }
      seg = [];
    };
    for (const item of list) {
      if (seg.length && item.frame - seg[seg.length - 1].frame > Math.max(12, coarseStride * 6)) {
        flushSeg();
      }
      seg.push(item);
    }
    flushSeg();
  }

  defects.sort((a, b) => (sevRank[b.severity] - sevRank[a.severity]) || ((a.worstFrame ?? 0) - (b.worstFrame ?? 0)));
  return {
    defects,
    summary: {
      defectCount: defects.length,
      criticalCount: defects.filter((d) => d.severity === 'critical').length,
      majorCount: defects.filter((d) => d.severity === 'major').length,
      minorCount: defects.filter((d) => d.severity === 'minor').length,
    },
  };
}

/**
 * Pure offline SceneGeometryIR timeline evaluator (e.g. Blender 0.5s pre-render dry-run JSON/JSONL or Canvas IR dump).
 */
export function evaluateGeometryIrTimeline(irPayload, options = {}) {
  const frames = Array.isArray(irPayload) ? irPayload : (irPayload?.frames || []);
  const width = irPayload?.width ?? options.width ?? 1280;
  const height = irPayload?.height ?? options.height ?? 720;
  const fps = irPayload?.fps ?? options.fps ?? 30;
  const ordered = frames
    .map((fSnap) =>
      evaluateFrameGeometryStl(
        {
          width,
          height,
          timeSec: fSnap.timeSec ?? Number((fSnap.frame / fps).toFixed(3)),
          ...fSnap,
        },
        options
      )
    )
    .sort((a, b) => a.frame - b.frame);

  const agg = aggregateGeometryTimeline(ordered, { ...options, coarseStride: 1 });
  return {
    source: 'offline_geometry_ir',
    engine: irPayload?.engine || options.engine || 'unknown',
    width,
    height,
    fps,
    totalFrames: frames.length,
    framesEvaluated: ordered.length,
    defects: agg.defects,
    summary: agg.summary,
  };
}

/**
 * Run zero-intrusion full-frame (with dense 1-frame refinement) STL geometry & kinematics scan on a Remotion project.
 */
export async function scanProjectGeometryStl(projectDir, options = {}) {
  const session = await openV4Session(projectDir, {
    entryRel: options.entryRel,
    compositionId: options.compositionId,
    cacheDir: options.cacheDir,
    injectProvenance: false,
    hookThree: options.hookThree ?? true,
    diagEnabled: true,
  });

  try {
    const { totalFrames, fps, width, height, page, seekFrame } = session;
    const coarseStride = options.stride ?? (totalFrames <= 300 ? 1 : 2);
    const evaluatedFrames = new Map();
    const textSamplePool = [];
    const telemetry = {
      threeActiveFrames: 0,
      threeMaxMeshes: 0,
      canvasIrFrames: 0,
      maxCanvasCount: 0,
      maxSubjectCount: 0,
    };

    const evalOne = async (f) => {
      if (evaluatedFrames.has(f)) return evaluatedFrames.get(f);
      await page.evaluate(() => {
        globalThis.__C2V_THREE_DIAG__ = null;
        globalThis.__C2V_SCENE_IR__ = null;
      });
      await seekFrame(f);
      const snap = await extractBrowserGeometryFrame(page, f, fps, width, height);
      const steadyTexts = snap.texts.filter((t) => (t.opacity ?? 1) >= 0.9 && !t.layerId);
      if (steadyTexts.length > 0) {
        textSamplePool.push({ frame: f, timeSec: snap.timeSec, texts: steadyTexts });
      }
      if (snap.three?.active) {
        telemetry.threeActiveFrames++;
        telemetry.threeMaxMeshes = Math.max(telemetry.threeMaxMeshes, snap.three.meshCount || 0);
      }
      if (snap.canvasIrReported) telemetry.canvasIrFrames++;
      telemetry.maxCanvasCount = Math.max(telemetry.maxCanvasCount, snap.canvasCount || 0);

      const res = evaluateFrameGeometryStl(snap, options);
      telemetry.maxSubjectCount = Math.max(telemetry.maxSubjectCount, res.subjectCount || 0);
      evaluatedFrames.set(f, res);
      return res;
    };

    for (let f = 0; f < totalFrames; f += coarseStride) {
      await evalOne(f);
    }
    if (totalFrames > 0 && !evaluatedFrames.has(totalFrames - 1)) {
      await evalOne(totalFrames - 1);
    }

    if (coarseStride > 1) {
      const refineSet = new Set();
      for (const [f, res] of evaluatedFrames.entries()) {
        if (res.findings.length > 0 || (res.minMarginPx !== null && res.minMarginPx < 5.0)) {
          for (let d = -coarseStride; d <= coarseStride; d++) {
            const rf = f + d;
            if (rf >= 0 && rf < totalFrames && !evaluatedFrames.has(rf)) refineSet.add(rf);
          }
        }
      }
      for (const rf of [...refineSet].sort((a, b) => a - b)) {
        await evalOne(rf);
      }
    }

    const ordered = [...evaluatedFrames.values()].sort((a, b) => a.frame - b.frame);
    const agg = aggregateGeometryTimeline(ordered, { ...options, coarseStride });

    // Retain up to 16 evenly spaced frames carrying DOM/SVG texts for pixel-level WCAG contrast audit
    textSamplePool.sort((a, b) => a.frame - b.frame);
    const sampleStride = Math.max(1, Math.ceil(textSamplePool.length / 16));
    const textSamples = textSamplePool.filter((_, idx) => idx % sampleStride === 0).slice(0, 16);

    return {
      projectDir: session.projectDir,
      compositionId: session.compositionId,
      width,
      height,
      fps,
      totalFrames,
      framesEvaluated: evaluatedFrames.size,
      pageErrors: session.pageErrors,
      telemetry,
      textSamples,
      defects: agg.defects,
      summary: agg.summary,
    };
  } finally {
    await session.close();
  }
}
