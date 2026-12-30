// Code2Video v5.2 — Deterministic Text-vs-Rendered-Background Pixel Luminance Contrast Operator
// Closes the cross-engine legibility blind spot where geometric STL margins rho(t) are green,
// yet Cycles specular glare, bright clouds, or deep shadows swallow subtitles / HUD text on rendered pixels.
// Uses exact WCAG 2.1 relative luminance contrast ratio directly on rendered MP4 pixels (zero VLM cost).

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
 * Evaluate pixel-level WCAG 2.1 legibility contrast for every visible text box on a single rendered RGBA frame.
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
  majorThresholdNormal = 2.6,
  majorThresholdLarge = 2.2,
  minorThresholdNormal = 3.5,
  minorThresholdLarge = 2.8,
}) {
  const sx = coordWidth && coordWidth > 0 ? width / coordWidth : 1;
  const sy = coordHeight && coordHeight > 0 ? height / coordHeight : 1;
  const findings = [];
  let minContrast = Infinity;

  for (const t of texts) {
    if (!t || !Array.isArray(t.box) || t.box.length < 4) continue;
    const rawText = String(t.text || '').trim();
    if (!rawText) continue;

    const x0 = Math.max(0, Math.floor(t.box[0] * sx));
    const y0 = Math.max(0, Math.floor(t.box[1] * sy));
    const x1 = Math.min(width - 1, Math.ceil((t.box[0] + t.box[2]) * sx));
    const y1 = Math.min(height - 1, Math.ceil((t.box[1] + t.box[3]) * sy));
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (bw < 6 || bh < 6) continue;

    // Sample rendered pixel relative luminances inside text bounding box
    const stepX = bw > 160 ? 2 : 1;
    const stepY = bh > 60 ? 2 : 1;
    const innerLumas = [];
    for (let y = y0; y <= y1; y += stepY) {
      for (let x = x0; x <= x1; x += stepX) {
        const o = (y * width + x) * 4;
        innerLumas.push(wcagRelativeLuminance(rgba[o], rgba[o + 1], rgba[o + 2]));
      }
    }
    if (innerLumas.length < 16) continue;
    innerLumas.sort((a, b) => a - b);

    // Typography physics: strokes typically occupy 15-35% of a glyph bounding box while background behind
    // glyphs occupies 65-85%. Therefore:
    //   - L_p08 vs L_p92 captures actual rendered stroke-vs-background (including drop-shadows/outlines/pills)
    //   - L_fg vs L_boxMed checks declared foreground color against true interior background luminance
    const lP08 = percentile(innerLumas, 0.08);
    const lMed = percentile(innerLumas, 0.50);
    const lP92 = percentile(innerLumas, 0.92);
    const intraBoxContrast = wcagContrastRatio(lP92, lP08);

    let fgVsBgContrast = null;
    if (Array.isArray(t.fgRgb) && t.fgRgb.length >= 3) {
      const lFg = wcagRelativeLuminance(t.fgRgb[0], t.fgRgb[1], t.fgRgb[2]);
      fgVsBgContrast = wcagContrastRatio(lFg, lMed);
    }

    // Legible if EITHER rendered pixels inside the box show strong stroke/outline contrast OR declared fg vs inner bg is strong
    const effectiveContrast =
      fgVsBgContrast !== null ? Math.max(intraBoxContrast, fgVsBgContrast) : intraBoxContrast;
    if (effectiveContrast < minContrast) minContrast = effectiveContrast;

    const isLarge = (Number(t.fontSizePx || 0) >= 24) || (t.box[3] >= 28);
    const majTh = isLarge ? majorThresholdLarge : majorThresholdNormal;
    const minTh = isLarge ? minorThresholdLarge : minorThresholdNormal;

    if (effectiveContrast < minTh) {
      findings.push({
        code: 'STL_TEXT_LOW_CONTRAST',
        severity: effectiveContrast < majTh ? 'major' : 'minor',
        frame,
        timeSec,
        text: rawText.slice(0, 48),
        box: t.box,
        contrastRatio: Number(effectiveContrast.toFixed(2)),
        intraBoxContrast: Number(intraBoxContrast.toFixed(2)),
        fgVsBgContrast: fgVsBgContrast !== null ? Number(fgVsBgContrast.toFixed(2)) : null,
        threshold: majTh,
        message: `Text "${rawText.slice(0, 36)}" has low rendered pixel legibility contrast (${effectiveContrast.toFixed(2)}:1 < ${majTh}:1) at f${frame} (${timeSec}s).`,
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
 * Scan rendered MP4 frames at sampled geometry text timestamps to verify pixel-level text legibility.
 */
export function scanVideoTextContrast({ mp4Path, geometry, maxSampledFrames = 12, options = {} }) {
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
        ...options,
      });
      if (res.minContrastRatio !== null && res.minContrastRatio < worstContrast) {
        worstContrast = res.minContrastRatio;
      }
      for (const f of res.findings) {
        const key = f.text;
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
