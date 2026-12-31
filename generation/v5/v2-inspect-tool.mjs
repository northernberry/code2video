// Code2Video v5.2 — Bounded 2-Tool Stage-2 Active Video Inspector + Pure-JS Contact-Sheet Composer
// Implements ONLY the two highest-ROI read-only inspection tools recommended by independent architecture reviews:
//   1. inspectFrame(mp4, timeSec, cropBox?, zoom?) — native 1080p still or zoomed crop to eliminate low-res misreads
//   2. inspectBurst(mp4, startSec, endSec, fps?)    — hard-clamped <=2.5s high-fps micro-clip + frame strip
// Enforces a hard session budget (maxTurns=2, maxCalls=3) so Stage-2 never spirals into latency bloat.
// Uses pure-JS RGBA crop/resize/tiling to guarantee zero dependency on optional ffmpeg filter builds.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { decodePngRgba } from '../v3/v1-monitor.mjs';
import { encodePngRgba } from './diffusion-tool.mjs';
import { extractMicroClip, extractStillPng, probeVideo } from './media-utils.mjs';

/**
 * Pure-JS bilinear RGBA crop + resize (works identically across all Remotion/OS builds).
 */
export function cropAndResizeRgba({ width, height, rgba }, { x, y, w, h, outWidth, outHeight }) {
  const cx = Math.max(0, Math.min(width - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(height - 1, Math.round(y)));
  const cw = Math.max(1, Math.min(width - cx, Math.round(w)));
  const ch = Math.max(1, Math.min(height - cy, Math.round(h)));
  const dw = Math.max(1, Math.round(outWidth || cw));
  const dh = Math.max(1, Math.round(outHeight || ch));
  const out = new Uint8Array(dw * dh * 4);

  for (let dy = 0; dy < dh; dy++) {
    const sy = cy + ((dy + 0.5) * ch) / dh - 0.5;
    const y0 = Math.max(cy, Math.min(cy + ch - 1, Math.floor(sy)));
    const y1 = Math.max(cy, Math.min(cy + ch - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));

    for (let dx = 0; dx < dw; dx++) {
      const sx = cx + ((dx + 0.5) * cw) / dw - 0.5;
      const x0 = Math.max(cx, Math.min(cx + cw - 1, Math.floor(sx)));
      const x1 = Math.max(cx, Math.min(cx + cw - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));

      const o00 = (y0 * width + x0) * 4;
      const o10 = (y0 * width + x1) * 4;
      const o01 = (y1 * width + x0) * 4;
      const o11 = (y1 * width + x1) * 4;
      const di = (dy * dw + dx) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      out[di] = Math.round(rgba[o00] * w00 + rgba[o10] * w10 + rgba[o01] * w01 + rgba[o11] * w11);
      out[di + 1] = Math.round(rgba[o00 + 1] * w00 + rgba[o10 + 1] * w10 + rgba[o01 + 1] * w01 + rgba[o11 + 1] * w11);
      out[di + 2] = Math.round(rgba[o00 + 2] * w00 + rgba[o10 + 2] * w10 + rgba[o01 + 2] * w01 + rgba[o11 + 2] * w11);
      out[di + 3] = Math.round(rgba[o00 + 3] * w00 + rgba[o10 + 3] * w10 + rgba[o01 + 3] * w01 + rgba[o11 + 3] * w11);
    }
  }
  return { width: dw, height: dh, rgba: out };
}

/**
 * Pure-JS contact-sheet composer: tiles N PNG files into a crisp grid with subtle borders.
 */
export function buildContactSheetPng(pngPaths, { cols = 2, thumbWidth = 640, gap = 6, outPath }) {
  if (!pngPaths.length) return null;
  const decoded = pngPaths.map((p) => decodePngRgba(readFileSync(p)));
  const aspect = decoded[0].height / Math.max(1, decoded[0].width);
  const tw = Math.max(64, Math.round(thumbWidth));
  const th = Math.max(36, Math.round(tw * aspect));
  const safeCols = Math.max(1, Math.min(cols, decoded.length));
  const rows = Math.ceil(decoded.length / safeCols);

  const sheetW = safeCols * tw + (safeCols + 1) * gap;
  const sheetH = rows * th + (rows + 1) * gap;
  const canvas = new Uint8Array(sheetW * sheetH * 4);
  for (let i = 0; i < sheetW * sheetH; i++) {
    canvas[i * 4] = 18;
    canvas[i * 4 + 1] = 20;
    canvas[i * 4 + 2] = 26;
    canvas[i * 4 + 3] = 255;
  }

  for (let idx = 0; idx < decoded.length; idx++) {
    const col = idx % safeCols;
    const row = Math.floor(idx / safeCols);
    const ox = gap + col * (tw + gap);
    const oy = gap + row * (th + gap);
    const thumb = cropAndResizeRgba(decoded[idx], {
      x: 0,
      y: 0,
      w: decoded[idx].width,
      h: decoded[idx].height,
      outWidth: tw,
      outHeight: th,
    });
    for (let y = 0; y < th; y++) {
      const srcRow = y * tw * 4;
      const dstRow = ((oy + y) * sheetW + ox) * 4;
      canvas.set(thumb.rgba.subarray(srcRow, srcRow + tw * 4), dstRow);
    }
  }

  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  writeFileSync(resolve(outPath), encodePngRgba(sheetW, sheetH, canvas));
  return { outPath: resolve(outPath), width: sheetW, height: sheetH, count: decoded.length, cols: safeCols, rows };
}

/**
 * Tool 1: Extract a native full-resolution frame at `timeSec`, with optional normalized [x0,y0,x1,y1],
 * pixel endpoint [x0,y0,x1,y1], or pixel {x,y,w,h} crop and uniform aspect-preserving upscale (default 2x).
 */
export function inspectFrame({ mp4Path, timeSec, cropBox = null, zoom = 2, outPath, maxOutWidth = 1920, maxOutHeight = 1080 }) {
  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const meta = probeVideo(mp4Path);
  const maxValidSec = Math.max(0, (meta.durationSec || 0) - 0.6 / Math.max(1, meta.fps || 30));
  const clampedTime = Math.max(0, Math.min(maxValidSec, Number(timeSec || 0)));

  const tmpDir = mkdtempSync(join(tmpdir(), 'c2v-inspf-'));
  try {
    const rawStill = join(tmpDir, 'native.png');
    extractStillPng(mp4Path, rawStill, clampedTime);
    const img = decodePngRgba(readFileSync(rawStill));

    if (!cropBox) {
      writeFileSync(absOut, readFileSync(rawStill));
      return {
        tool: 'inspect_frame',
        outPath: absOut,
        timeSec: Number(clampedTime.toFixed(3)),
        width: img.width,
        height: img.height,
        cropped: false,
      };
    }

    let x, y, w, h;
    if (Array.isArray(cropBox) && cropBox.length === 4) {
      const nums = cropBox.map(Number);
      if (!nums.every(Number.isFinite)) {
        throw new Error(`Invalid cropBox: all 4 values must be finite numbers, got ${JSON.stringify(cropBox)}`);
      }
      const [x0, y0, x1, y1] = nums;
      const isNormalized = x0 >= 0 && y0 >= 0 && x1 <= 1.001 && y1 <= 1.001 && x1 > x0 && y1 > y0;
      if (isNormalized) {
        x = x0 * img.width;
        y = y0 * img.height;
        w = (x1 - x0) * img.width;
        h = (y1 - y0) * img.height;
      } else {
        // Consistent [x0, y0, x1, y1] endpoint semantics matching CLI `--crop x0,y0,x1,y1`
        x = x0;
        y = y0;
        w = x1 - x0;
        h = y1 - y0;
      }
    } else if (cropBox && typeof cropBox === 'object') {
      x = Number(cropBox.x ?? 0);
      y = Number(cropBox.y ?? 0);
      w = Number(cropBox.w ?? img.width);
      h = Number(cropBox.h ?? img.height);
      if (![x, y, w, h].every(Number.isFinite)) {
        throw new Error(`Invalid cropBox object: values must be finite numbers, got ${JSON.stringify(cropBox)}`);
      }
    } else {
      throw new Error('Invalid cropBox: expected [x0,y0,x1,y1] or {x,y,w,h}');
    }

    if (w < 2 || h < 2) {
      throw new Error(`Invalid cropBox dimensions (w=${w}, h=${h}): expected positive width/height >= 2px (for arrays use [x0,y0,x1,y1] with x1>x0 and y1>y0)`);
    }

    const reqScale = Math.max(1, Math.min(4, Number.isFinite(Number(zoom)) ? Number(zoom) : 2));
    // Uniform aspect-preserving scale capped to maxOutWidth x maxOutHeight so wide strips never stretch
    const effScale = Math.max(0.1, Math.min(reqScale, maxOutWidth / w, maxOutHeight / h));
    const outWidth = Math.max(2, Math.round(w * effScale));
    const outHeight = Math.max(2, Math.round(h * effScale));
    const zoomed = cropAndResizeRgba(img, { x, y, w, h, outWidth, outHeight });
    writeFileSync(absOut, encodePngRgba(zoomed.width, zoomed.height, zoomed.rgba));

    return {
      tool: 'inspect_frame',
      outPath: absOut,
      timeSec: Number(clampedTime.toFixed(3)),
      width: zoomed.width,
      height: zoomed.height,
      cropped: true,
      cropPixels: [Math.round(x), Math.round(y), Math.round(w), Math.round(h)],
      zoom: Number(effScale.toFixed(3)),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Tool 2: Extract a hard-bounded high-fps burst (<= maxDurationSec, default 2.5s) as BOTH a crisp
 * micro-clip MP4 and a 6-frame visual strip PNG for inspecting motion cadence & transitions.
 */
export function inspectBurst({
  mp4Path,
  startSec,
  endSec,
  fps = 6,
  maxDurationSec = 2.5,
  width = 960,
  stripThumbWidth = 420,
  outDir,
}) {
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  const meta = probeVideo(mp4Path);
  const maxValidSec = Math.max(0, (meta.durationSec || 0) - 0.6 / Math.max(1, meta.fps || 30));
  const rawStart = Number.isFinite(Number(startSec)) ? Number(startSec) : 0;
  const rawEnd = endSec !== undefined && Number.isFinite(Number(endSec)) ? Number(endSec) : rawStart + 1.5;

  const s = Math.max(0, Math.min(Math.max(0, maxValidSec - 0.25), rawStart));
  const targetDur = Math.max(0.25, Math.min(maxDurationSec, Math.max(0.25, rawEnd - s)));
  const e = Math.min(maxValidSec, s + targetDur);
  const effectiveDur = Math.max(0.05, e - s);

  const clipPath = join(absOut, `burst_${s.toFixed(2)}_${e.toFixed(2)}.mp4`);
  extractMicroClip(mp4Path, clipPath, { startSec: s, endSec: Math.max(e, s + 0.5), width, crf: 21 });

  const frameCount = Math.max(2, Math.min(6, Math.round(effectiveDur * Math.max(2, Math.min(12, fps)))));
  const framePaths = [];
  const timestamps = [];
  for (let i = 0; i < frameCount; i++) {
    const t = frameCount === 1 ? s : s + ((e - s) * i) / (frameCount - 1);
    const fp = join(absOut, `burst_f${i + 1}_${t.toFixed(2)}s.png`);
    extractStillPng(mp4Path, fp, t);
    framePaths.push(fp);
    timestamps.push(Number(t.toFixed(3)));
  }

  const stripPath = join(absOut, `burst_strip_${s.toFixed(2)}_${e.toFixed(2)}.png`);
  const strip = buildContactSheetPng(framePaths, { cols: Math.min(3, frameCount), thumbWidth: stripThumbWidth, outPath: stripPath });

  return {
    tool: 'inspect_burst',
    startSec: Number(s.toFixed(3)),
    endSec: Number(e.toFixed(3)),
    clampedDurationSec: Number(effectiveDur.toFixed(3)),
    clipPath,
    stripPath: strip?.outPath || null,
    framePaths,
    timestamps,
  };
}

/**
 * Clamp any PNG on disk to <= maxWidth x maxHeight (preserving aspect ratio) so every witness image
 * stays strictly Iso-Token with standard 1280x720 uniform frames.
 */
export function normalizePngMaxBounds(pngPath, { maxWidth = 1280, maxHeight = 720, outPath = pngPath } = {}) {
  const img = decodePngRgba(readFileSync(pngPath));
  if (img.width <= maxWidth && img.height <= maxHeight && resolve(outPath) === resolve(pngPath)) {
    return { outPath: resolve(outPath), width: img.width, height: img.height, resized: false };
  }
  const scale = Math.min(1, maxWidth / Math.max(1, img.width), maxHeight / Math.max(1, img.height));
  const outWidth = Math.max(2, Math.round(img.width * scale));
  const outHeight = Math.max(2, Math.round(img.height * scale));
  const resized = cropAndResizeRgba(img, { x: 0, y: 0, w: img.width, h: img.height, outWidth, outHeight });
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  writeFileSync(resolve(outPath), encodePngRgba(resized.width, resized.height, resized.rgba));
  return { outPath: resolve(outPath), width: resized.width, height: resized.height, resized: true };
}

/**
 * Pure-JS Turn-1 vs Turn-2 side-by-side + 4x amplified pixel-diff heatmap witness PNG (strictly <= 1280x720).
 */
export function renderTurnDiffHeatmapPng({
  prevMp4Path,
  nextMp4Path,
  prevTimeSec,
  nextTimeSec,
  outPath,
  maxWidth = 1280,
  maxHeight = 720,
}) {
  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const tmpDir = mkdtempSync(join(tmpdir(), 'c2v-diff-'));
  try {
    const p1 = join(tmpDir, 'prev.png');
    const p2 = join(tmpDir, 'next.png');
    extractStillPng(prevMp4Path, p1, Math.max(0, Number(prevTimeSec || 0)));
    extractStillPng(nextMp4Path, p2, Math.max(0, Number(nextTimeSec || 0)));
    const i1 = decodePngRgba(readFileSync(p1));
    const i2 = decodePngRgba(readFileSync(p2));

    const gap = 6;
    const panelW = Math.floor((maxWidth - gap * 2) / 3);
    const aspect = i1.height / Math.max(1, i1.width);
    const panelH = Math.min(maxHeight, Math.max(2, Math.round(panelW * aspect)));
    const r1 = cropAndResizeRgba(i1, { x: 0, y: 0, w: i1.width, h: i1.height, outWidth: panelW, outHeight: panelH });
    const r2 = cropAndResizeRgba(i2, { x: 0, y: 0, w: i2.width, h: i2.height, outWidth: panelW, outHeight: panelH });

    const outW = panelW * 3 + gap * 2;
    const outH = panelH;
    const out = new Uint8Array(outW * outH * 4);
    for (let i = 0; i < out.length; i += 4) {
      out[i] = 18; out[i + 1] = 22; out[i + 2] = 30; out[i + 3] = 255;
    }

    const blit = (src, ox) => {
      for (let y = 0; y < panelH; y++) {
        for (let x = 0; x < panelW; x++) {
          const si = (y * panelW + x) * 4;
          const di = (y * outW + ox + x) * 4;
          out[di] = src.rgba[si];
          out[di + 1] = src.rgba[si + 1];
          out[di + 2] = src.rgba[si + 2];
          out[di + 3] = 255;
        }
      }
    };
    blit(r1, 0);
    blit(r2, panelW + gap);

    // Panel 3: 4x amplified pixel-difference heatmap
    const oxDiff = (panelW + gap) * 2;
    let sumMad = 0;
    for (let y = 0; y < panelH; y++) {
      for (let x = 0; x < panelW; x++) {
        const si = (y * panelW + x) * 4;
        const dr = Math.abs(r1.rgba[si] - r2.rgba[si]);
        const dg = Math.abs(r1.rgba[si + 1] - r2.rgba[si + 1]);
        const db = Math.abs(r1.rgba[si + 2] - r2.rgba[si + 2]);
        const diff = (dr + dg + db) / 3;
        sumMad += diff / 255;
        const amp = Math.min(255, Math.round(diff * 5));
        const di = (y * outW + oxDiff + x) * 4;
        out[di] = amp;
        out[di + 1] = Math.round(amp * 0.32);
        out[di + 2] = Math.min(255, Math.round((r2.rgba[si] + r2.rgba[si + 1] + r2.rgba[si + 2]) / 12));
        out[di + 3] = 255;
      }
    }
    writeFileSync(absOut, encodePngRgba(outW, outH, out));
    return {
      outPath: absOut,
      width: outW,
      height: outH,
      meanMad: Number((sumMad / Math.max(1, panelW * panelH)).toFixed(5)),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Hard budget enforcer for bounded Stage-2 active inspection (default: <=2 turns, <=3 tool calls).
 */
export function createInspectionBudget({ maxTurns = 2, maxCalls = 3 } = {}) {
  let turnsUsed = 0;
  let callsUsed = 0;
  const history = [];

  return {
    beginTurn() {
      if (turnsUsed >= maxTurns) {
        const err = new Error(`INSPECTION_BUDGET_EXCEEDED: maxTurns=${maxTurns} reached.`);
        err.code = 'INSPECTION_BUDGET_EXCEEDED';
        throw err;
      }
      turnsUsed++;
      return turnsUsed;
    },
    runTool(toolName, fn) {
      if (callsUsed >= maxCalls) {
        const err = new Error(`INSPECTION_BUDGET_EXCEEDED: maxCalls=${maxCalls} reached before "${toolName}".`);
        err.code = 'INSPECTION_BUDGET_EXCEEDED';
        throw err;
      }
      callsUsed++;
      const out = fn();
      history.push({ call: callsUsed, turn: turnsUsed, tool: toolName });
      return out;
    },
    status() {
      return { turnsUsed, maxTurns, callsUsed, maxCalls, remainingCalls: maxCalls - callsUsed, history: [...history] };
    },
  };
}

/**
 * Cross-process persistent inspection budget ledger for CLI `inspect-frame` / `inspect-burst` calls.
 */
export function consumePersistentBudget(budgetFile, toolName, { maxCalls = 3 } = {}) {
  const abs = resolve(budgetFile);
  let state = { callsUsed: 0, maxCalls, history: [] };
  if (existsSync(abs)) {
    state = JSON.parse(readFileSync(abs, 'utf8'));
  }
  const limit = Number(state.maxCalls || maxCalls);
  if ((state.callsUsed || 0) >= limit) {
    const err = new Error(`INSPECTION_BUDGET_EXCEEDED: persistent maxCalls=${limit} reached before "${toolName}".`);
    err.code = 'INSPECTION_BUDGET_EXCEEDED';
    throw err;
  }
  state.callsUsed = (state.callsUsed || 0) + 1;
  state.maxCalls = limit;
  state.history = [...(state.history || []), { call: state.callsUsed, tool: toolName, at: new Date().toISOString() }];
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, JSON.stringify(state, null, 2), 'utf8');
  return { callsUsed: state.callsUsed, maxCalls: limit, remainingCalls: limit - state.callsUsed };
}
