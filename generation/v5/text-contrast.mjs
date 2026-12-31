// Code2Video v5.2 — Deterministic Text-vs-Rendered-Background Pixel Luminance Contrast Operator
// Closes the cross-engine legibility blind spot where geometric STL margins rho(t) are green,
// yet Cycles specular glare, bright clouds, deep shadows, or foreground occlusion swallow subtitles/HUD text.
// Measures strictly from ACTUAL rendered MP4 pixels (zero unrendered-DOM bypass!) across localized sub-windows
// using exact WCAG 2.1 relative luminance contrast ratio (zero VLM cost).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { decodePngRgba } from '../v3/v1-monitor.mjs';
import { extractStillPng } from './media-utils.mjs';

function srgbChannelToLinear(c255) {
  const s = Math.max(0, Math.min(1, Number(c255 || 0) / 255));
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/**
 * Exact WCAG 2.1 relative luminance in [0, 1].
 */
export function wcagRelativeLuminance(r, g, b) {
  return 0.2126 * srgbChannelToLinear(r) + 0.7152 * srgbChannelToLinear(g) + 0.0722 * srgbChannelToLinear(b);
}

/**
 * Exact WCAG 2.1 contrast ratio in [1, 21].
 */
export function wcagContrastRatio(l1, l2) {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.round(p * (sorted.length - 1))));
  return sorted[idx];
}

/**
 * Compute rendered pixel stroke-vs-local-background contrast inside a sub-window [sx0..sx1, y0..y1].
 * Uses p04 and p96 (handling thin fonts with 3-7% stroke area) against local median background p50,
 * strictly grounded in rendered pixels so occluded/invisible DOM text can NEVER get a fake 21:1 pass.
 */
function measureSlicePixelContrast(rgba, width, sx0, sy0, sx1, sy1) {
  const sw = sx1 - sx0 + 1;
  const sh = sy1 - sy0 + 1;
  const stepX = sw > 120 ? 2 : 1;
  const stepY = sh > 60 ? 2 : 1;
  const lumas = [];
  for (let y = sy0; y <= sy1; y += stepY) {
    for (let x = sx0; x <= sx1; x += stepX) {
      const o = (y * width + x) * 4;
      lumas.push(wcagRelativeLuminance(rgba[o], rgba[o + 1], rgba[o + 2]));
    }
  }
  if (lumas.length < 12) return null;
  lumas.sort((a, b) => a - b);
  const lP04 = percentile(lumas, 0.04);
  const lMed = percentile(lumas, 0.50);
  const lP96 = percentile(lumas, 0.96);
  const strokeVsBg = Math.max(wcagContrastRatio(lP96, lMed), wcagContrastRatio(lMed, lP04));
  const fullSpread = wcagContrastRatio(lP96, lP04);
  return {
    lP04,
    lMed,
    lP96,
    strokeVsBg,
    fullSpread,
  };
}

/**
 * Evaluate pixel-level WCAG 2.1 legibility contrast for every steady-state text box on a single rendered RGBA frame.
 * Pure function — unit-testable on synthetic RGBA buffers and real MP4 decoded frames alike.
 */
export function evaluateTextContrastOnFrame({
  width,
  height,
  rgba,
  texts = [],
  coordWidth = null,
  coordHeight = null,
  frame = 0,
  timeSec = 0,
  minSteadyOpacity = 0.9,
  briefText = '',
  minRenderedHeightPx = 12,
  majorThresholdNormal = 2.6,
  majorThresholdLarge = 2.2,
  minorThresholdNormal = 3.5,
  minorThresholdLarge = 2.8,
}) {
  const sx = coordWidth && coordWidth > 0 ? width / coordWidth : 1;
  const sy = coordHeight && coordHeight > 0 ? height / coordHeight : 1;
  const briefLower = String(briefText || '').toLowerCase();
  const findings = [];
  let minContrast = Infinity;

  for (const t of texts) {
    if (!t || !Array.isArray(t.box) || t.box.length < 4) continue;
    // Skip fade-in/fade-out and transition-layer texts to eliminate mid-fade false positives
    if ((t.opacity ?? 1) < minSteadyOpacity || t.layerId) continue;
    const rawText = String(t.text || '').trim();
    if (!rawText) continue;

    const x0 = Math.max(0, Math.floor(t.box[0] * sx));
    const y0 = Math.max(0, Math.floor(t.box[1] * sy));
    const x1 = Math.min(width - 1, Math.ceil((t.box[0] + t.box[2]) * sx));
    const y1 = Math.min(height - 1, Math.ceil((t.box[1] + t.box[3]) * sy));
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (bw < 6 || bh < 6) continue;

    // v5.3: filter tiny decorative chrome/micro-glyphs strictly by TRUE rendered screen pixel height (`bh`),
    // NOT unscaled SVG CSS fontSize (which breaks when viewBox scales down!), unless explicitly in brief.
    const explicitlyInBrief = briefLower.length > 0 && rawText.length >= 2 && briefLower.includes(rawText.toLowerCase());
    if (!explicitlyInBrief && (rawText.length < 2 || bh <= minRenderedHeightPx)) continue;

    // For wide subtitle/label boxes, split horizontally into 2..4 localized sub-windows so a dark corner
    // on one end cannot mask glare-swallowed text on the other end.
    const numSlices = bw > Math.max(72, bh * 2.2)
      ? Math.min(4, Math.max(2, Math.round(bw / Math.max(bh * 2.2, 56))))
      : 1;
    const sliceResults = [];
    for (let si = 0; si < numSlices; si++) {
      const subX0 = x0 + Math.floor((bw * si) / numSlices);
      const subX1 = si === numSlices - 1 ? x1 : Math.max(subX0, x0 + Math.floor((bw * (si + 1)) / numSlices) - 1);
      const sr = measureSlicePixelContrast(rgba, width, subX0, y0, subX1, y1);
      if (sr) sliceResults.push(sr);
    }
    if (!sliceResults.length) continue;

    // Worst localized sub-window determines true legibility across the whole line of text
    const worstSlice = sliceResults.reduce((a, b) => (b.strokeVsBg < a.strokeVsBg ? b : a));
    const effectiveContrast = worstSlice.strokeVsBg;
    if (effectiveContrast < minContrast) minContrast = effectiveContrast;

    const isLarge = bh >= 28;
    const majTh = isLarge ? majorThresholdLarge : majorThresholdNormal;
    const minTh = isLarge ? minorThresholdLarge : minorThresholdNormal;

    if (effectiveContrast < minTh) {
      const severity = effectiveContrast < majTh ? 'major' : 'minor';
      const activeTh = severity === 'major' ? majTh : minTh;
      findings.push({
        code: 'STL_TEXT_LOW_CONTRAST',
        severity,
        frame,
        timeSec,
        text: rawText.slice(0, 48),
        box: t.box,
        contrastRatio: Number(effectiveContrast.toFixed(2)),
        sliceCount: sliceResults.length,
        worstSliceSpread: Number(worstSlice.fullSpread.toFixed(2)),
        threshold: activeTh,
        message: `Text "${rawText.slice(0, 36)}" has low rendered pixel legibility contrast (${effectiveContrast.toFixed(2)}:1 < ${activeTh}:1, slices=${sliceResults.length}) at f${frame} (${timeSec}s).`,
      });
    }
  }

  return {
    frame,
    timeSec,
    checkedTexts: texts.length,
    minContrastRatio: Number.isFinite(minContrast) ? Number(minContrast.toFixed(2)) : null,
    findings,
  };
}

/**
 * Scan rendered MP4 frames at sampled steady-state geometry text timestamps to verify pixel-level text legibility.
 */
export function scanVideoTextContrast({ mp4Path, geometry, briefText = '', maxSampledFrames = 12, options = {} }) {
  const samples = geometry?.textSamples || [];
  if (!mp4Path || !samples.length) {
    return {
      status: 'skipped_no_text_samples',
      framesChecked: 0,
      defects: [],
      summary: { defectCount: 0, majorCount: 0, minorCount: 0 },
    };
  }

  const stride = Math.max(1, Math.ceil(samples.length / Math.max(1, maxSampledFrames)));
  const chosen = samples.filter((_, i) => i % stride === 0).slice(0, maxSampledFrames);
  const tmpDir = mkdtempSync(join(tmpdir(), 'c2v-contrast-'));
  const byTextKey = new Map();
  let worstContrast = Infinity;

  try {
    for (const s of chosen) {
      if (!s.texts?.length) continue;
      const pngPath = join(tmpDir, `f_${s.frame}.png`);
      extractStillPng(mp4Path, pngPath, s.timeSec);
      const { width, height, rgba } = decodePngRgba(readFileSync(pngPath));
      const res = evaluateTextContrastOnFrame({
        width,
        height,
        rgba,
        texts: s.texts,
        coordWidth: geometry.width,
        coordHeight: geometry.height,
        frame: s.frame,
        timeSec: s.timeSec,
        briefText,
        ...options,
      });
      if (res.minContrastRatio !== null && res.minContrastRatio < worstContrast) {
        worstContrast = res.minContrastRatio;
      }
      for (const f of res.findings) {
        // Normalize changing numeric timestamps/counters + spatial bucket so one dynamic readout isn't counted 11x
        const normText = String(f.text || '').replace(/[+-]?\d+(?:\.\d+)?/g, '#');
        const bx = Array.isArray(f.box) ? Math.round(f.box[0] / 48) : 0;
        const by = Array.isArray(f.box) ? Math.round(f.box[1] / 48) : 0;
        const key = `${normText}@${bx}_${by}`;
        const prev = byTextKey.get(key);
        if (!prev || f.contrastRatio < prev.contrastRatio) {
          byTextKey.set(key, f);
        }
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const defects = [...byTextKey.values()].sort((a, b) => a.contrastRatio - b.contrastRatio);
  return {
    status: 'completed',
    framesChecked: chosen.length,
    minContrastRatio: Number.isFinite(worstContrast) ? Number(worstContrast.toFixed(2)) : null,
    defects,
    summary: {
      defectCount: defects.length,
      majorCount: defects.filter((d) => d.severity === 'major').length,
      minorCount: defects.filter((d) => d.severity === 'minor').length,
    },
  };
}
