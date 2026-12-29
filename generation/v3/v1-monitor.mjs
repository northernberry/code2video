// Code2Video v3.0: Pre-Render Whitebox Runtime Monitor (`V1-Monitor`).
// Implements Specification-Guided Counterexample-Driven Runtime Monitoring over:
//   - 3 atoms { visible / not_visible, separated, value } x { G, F } with explicit clock ('edit' | 'world')
//   - Counterfactual text-ablation pixel ink-mask WCAG contrast (eliminates DOM-opacity lies & CSS blacklists)
//   - Unified Visual Box Tree (HTML Range text + SVG text/rect + Three.js projected boxes + c2v.text() + HTML overflow)
//   - Mutation-Kill anti-vacuity gate (every whitebox clause must kill its synthetic mutant)
//   - True seamless loop check: virtual frame(N) === frame(0) AND MAD(N-1 -> 0) within adjacent-frame distribution
//   - World-time physics & optional metamorphic relation checks + acoustic Foley family policy guard
//   - Empirical per-frame timing telemetry (never guesses latency).

import { bundle } from '@remotion/bundler';
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { repoWebpackOverride, resolveChromePath } from '../rig/verify/v1-whitebox.mjs';
import { decodeWavPcm16, getPresetFamily, measureCanonicalWav } from '../rig/audio-assets.mjs';
import { resolveTimeExpr } from './contract.mjs';
import { auditModularAstFirewall } from './package.mjs';

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.glb': 'model/gltf-binary',
};

// ============================================================================
// Pure-Node RFC-2083 PNG RGBA Decoder (8-bit RGB/RGBA/Grayscale, all 5 filters)
// ============================================================================
export function decodePngRgba(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error('Invalid PNG signature');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    off = dataStart + len + 4;
  }
  if (bitDepth !== 8 || ![0, 2, 4, 6].includes(colorType)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const recon = new Uint8Array(height * stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const f = raw[srcRow + x];
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const b = y > 0 ? recon[dstRow - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstRow - stride + x - bpp] : 0;
      let val = f;
      if (filter === 1) val = (f + a) & 0xff;
      else if (filter === 2) val = (f + b) & 0xff;
      else if (filter === 3) val = (f + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (f + paeth(a, b, c)) & 0xff;
      recon[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const s = i * bpp;
    if (colorType === 6) {
      rgba[p] = recon[s]; rgba[p + 1] = recon[s + 1]; rgba[p + 2] = recon[s + 2]; rgba[p + 3] = recon[s + 3];
    } else if (colorType === 2) {
      rgba[p] = recon[s]; rgba[p + 1] = recon[s + 1]; rgba[p + 2] = recon[s + 2]; rgba[p + 3] = 255;
    } else if (colorType === 4) {
      rgba[p] = recon[s]; rgba[p + 1] = recon[s]; rgba[p + 2] = recon[s]; rgba[p + 3] = recon[s + 1];
    } else {
      rgba[p] = recon[s]; rgba[p + 1] = recon[s]; rgba[p + 2] = recon[s]; rgba[p + 3] = 255;
    }
  }
  return { width, height, rgba };
}

// ============================================================================
// WCAG 2.1 Relative Luminance & Counterfactual Text-Ablation Contrast
// ============================================================================
function srgbChannelToLin(c8) {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(r, g, b) {
  return 0.2126 * srgbChannelToLin(r) + 0.7152 * srgbChannelToLin(g) + 0.0722 * srgbChannelToLin(b);
}

export function wcagContrastRatio(rgbA, rgbB) {
  const la = relativeLuminance(rgbA[0], rgbA[1], rgbA[2]);
  const lb = relativeLuminance(rgbB[0], rgbB[1], rgbB[2]);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Measure exact rendered text ink contrast by subtracting `noTextImg` from `normalImg` inside `box`.
 * - Works on gradients, shadows, strokes, antialiasing, and catches blank rendered boxes even when DOM opacity=1!
 */
export function measureAblationContrast(normalImg, noTextImg, box, { diffThresh = 18 } = {}) {
  const W = normalImg.width;
  const H = normalImg.height;
  const x0 = Math.max(0, Math.floor(box[0]));
  const y0 = Math.max(0, Math.floor(box[1]));
  const x1 = Math.min(W, Math.ceil(box[0] + box[2]));
  const y1 = Math.min(H, Math.ceil(box[1] + box[3]));
  if (x1 <= x0 || y1 <= y0) {
    return { inkPixels: 0, contrastRatio: 1.0, visible: false };
  }

  const samples = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * W + x) * 4;
      const r1 = normalImg.rgba[idx], g1 = normalImg.rgba[idx + 1], b1 = normalImg.rgba[idx + 2];
      const r0 = noTextImg.rgba[idx], g0 = noTextImg.rgba[idx + 1], b0 = noTextImg.rgba[idx + 2];
      const d = Math.abs(r1 - r0) + Math.abs(g1 - g0) + Math.abs(b1 - b0);
      if (d >= diffThresh) {
        samples.push({ d, ratio: wcagContrastRatio([r1, g1, b1], [r0, g0, b0]) });
      }
    }
  }

  if (samples.length < 4) {
    return { inkPixels: samples.length, contrastRatio: 1.0, visible: false };
  }

  // Core ink pixels: top 50% strongest ablation diffs (excludes soft antialiasing fringe)
  samples.sort((a, b) => b.d - a.d);
  const coreCount = Math.max(2, Math.ceil(samples.length * 0.5));
  const coreRatios = samples.slice(0, coreCount).map(s => s.ratio).sort((a, b) => a - b);
  // Use 75th percentile of core ink pixels for robust glyph stroke contrast
  const repRatio = coreRatios[Math.min(coreRatios.length - 1, Math.floor(coreRatios.length * 0.75))];
  return {
    inkPixels: samples.length,
    coreInkPixels: coreCount,
    contrastRatio: +repRatio.toFixed(3),
    visible: repRatio >= 2.0,
  };
}

/**
 * Mean Absolute Difference (0..1) between two decoded RGBA images of identical size.
 */
export function computeImageMad(imgA, imgB) {
  if (imgA.width !== imgB.width || imgA.height !== imgB.height) return 1.0;
  const n = imgA.width * imgA.height;
  if (!n) return 0;
  let sum = 0;
  const a = imgA.rgba;
  const b = imgB.rgba;
  for (let i = 0; i < n * 4; i += 4) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  }
  return sum / (n * 3 * 255);
}

/**
 * Normalize math symbols and whitespace for robust textContains / forbiddenText matching.
 */
export function normalizeTextForMatch(s) {
  return String(s ?? '')
    .replace(/[\u2212\u2013\u2014]/g, '-')
    .replace(/\u2032/g, "'")
    .replace(/\u00b2/g, '^2')
    .replace(/\u00b3/g, '^3')
    .replace(/\u00d7/g, '*')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function boxOverlapArea(a, b, pad = 0) {
  const x0 = Math.max(a[0] + pad, b[0] + pad);
  const y0 = Math.max(a[1] + pad, b[1] + pad);
  const x1 = Math.min(a[0] + a[2] - pad, b[0] + b[2] - pad);
  const y1 = Math.min(a[1] + a[3] - pad, b[1] + b[3] - pad);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

function signedClearancePx(a, b) {
  const dx = Math.max(a[0] - (b[0] + b[2]), b[0] - (a[0] + a[2]));
  const dy = Math.max(a[1] - (b[1] + b[3]), b[1] - (a[1] + a[3]));
  if (dx >= 0 || dy >= 0) return Math.max(dx, dy);
  // Overlapping: negative penetration depth
  return -Math.min(
    Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]),
    Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1])
  );
}

// ============================================================================
// Pure Trace Evaluator for 3-Atom x {G, F} STL Clauses + Mutation-Kill Gate
// ============================================================================
/**
 * Evaluate a single edit-time STL clause against collected per-frame observations.
 * Each clause returns its own normalized robustness rho in [-1, +inf) and worst witness frame t*.
 */
export function evaluateEditStlClause(clause, frameObsMap, timeline, contract) {
  const fps = timeline.fps;
  const rawStart = resolveTimeExpr(clause.window[0], timeline);
  const rawEnd = resolveTimeExpr(clause.window[1], timeline);
  if (rawEnd <= rawStart) {
    return {
      clauseId: clause.id,
      obligationId: clause.obligationId ?? null,
      temporal: clause.temporal,
      atomKind: clause.atom?.kind ?? null,
      window: [rawStart, rawEnd],
      ok: false,
      robustness: -1.0,
      witnessFrame: Math.max(0, rawStart),
      witnessSec: +(Math.max(0, rawStart) / fps).toFixed(3),
      detail: `Inverted or empty STL window [${rawStart}, ${rawEnd})`,
    };
  }
  const padIn = Math.max(0, Math.round(clause.transitionPad?.inFrames ?? 0));
  const padOut = Math.max(0, Math.round(clause.transitionPad?.outFrames ?? 0));
  const winStart = rawStart + padIn;
  const winEnd = rawEnd - padOut;
  if (winEnd <= winStart) {
    return {
      clauseId: clause.id,
      obligationId: clause.obligationId ?? null,
      temporal: clause.temporal,
      atomKind: clause.atom?.kind ?? null,
      window: [winStart, winEnd],
      ok: false,
      robustness: -1.0,
      witnessFrame: Math.max(0, rawStart),
      witnessSec: +(Math.max(0, rawStart) / fps).toFixed(3),
      detail: `transitionPad (${padIn}, ${padOut}) collapsed window [${rawStart}, ${rawEnd})`,
    };
  }

  const sampledFrames = [...frameObsMap.keys()]
    .filter(f => f >= winStart && f < winEnd)
    .sort((a, b) => a - b);

  if (sampledFrames.length === 0) {
    return {
      clauseId: clause.id,
      obligationId: clause.obligationId ?? null,
      ok: false,
      robustness: -1.0,
      witnessFrame: winStart,
      reason: `No sampled frames in window [${winStart}, ${winEnd})`,
    };
  }

  const atom = clause.atom;
  const perFrame = [];

  for (const f of sampledFrames) {
    const obs = frameObsMap.get(f);
    let rho = -1.0;
    let detail = '';

    if (atom.kind === 'visible') {
      const target = obs.targets[atom.target];
      if (!target || !target.inViewport) {
        rho = -1.0;
        detail = `target "${atom.target}" not found in viewport (not found != pass)`;
      } else {
        const isLarge = (target.fontSize ?? 18) >= 24 || ((target.fontWeight ?? 400) >= 700 && (target.fontSize ?? 18) >= 18.5);
        const minWcag = Number.isFinite(atom.minContrast) ? atom.minContrast : (isLarge ? 3.0 : 4.5);
        const textOk = atom.textContains
          ? normalizeTextForMatch(target.text).includes(normalizeTextForMatch(atom.textContains))
          : true;
        const isTextTarget = Boolean(atom.textContains || target.text || (target.textBoxes && target.textBoxes.length > 0));
        if (!textOk) {
          rho = -1.0;
          detail = `target "${atom.target}" missing expected text "${atom.textContains}"`;
        } else if (target.ablation) {
          // Pixel-ablation ground truth! (Catches DOM opacity=1 blank text!)
          const ratio = target.ablation.contrastRatio;
          if (target.ablation.inkPixels < 4) {
            rho = -1.0;
            detail = `target "${atom.target}" rendered 0 ink pixels under counterfactual text ablation (blank render!)`;
          } else {
            rho = (ratio - minWcag) / minWcag;
            detail = `contrast=${ratio.toFixed(2)} vs WCAG ${minWcag}`;
          }
        } else if (isTextTarget) {
          // P0-4 fix: NEVER grant a fake positive DOM-opacity pass to a text target on a non-ablation frame!
          continue;
        } else {
          // Non-text graphical target fallback: require positive rendered area & opacity >= 0.80
          const op = target.opacity ?? 0;
          rho = (op - 0.8) / 0.8;
          detail = `graphical opacity=${op.toFixed(2)}`;
        }
      }
    } else if (atom.kind === 'not_visible') {
      let violated = false;
      let maxOp = 0;
      let why = '';
      if (atom.target && obs.targets[atom.target]) {
        const t = obs.targets[atom.target];
        const hasInk = t.ablation ? t.ablation.inkPixels >= 4 : (t.opacity ?? 0) > 0.02;
        if (hasInk && (t.opacity ?? 0) > 0.02) {
          violated = true;
          maxOp = Math.max(maxOp, t.opacity ?? 1);
          why = `target "${atom.target}" visible early at f${f}`;
        }
      }
      if (!violated && atom.forbiddenText) {
        const needle = normalizeTextForMatch(atom.forbiddenText);
        if (needle && normalizeTextForMatch(obs.allVisibleText).includes(needle)) {
          violated = true;
          maxOp = 1.0;
          why = `forbidden text "${atom.forbiddenText}" leaked on screen at f${f}`;
        }
        // Also scan contract narration text active before winEnd (Opus 5.5 §3!)
        if (!violated && atom.checkNarration !== false) {
          for (const b of timeline.beats ?? []) {
            if (b.narration && f >= b.narration.onsetFrame && f <= b.narration.endFrame) {
              if (normalizeTextForMatch(b.narration.text).includes(needle)) {
                violated = true;
                maxOp = 1.0;
                why = `forbidden text "${atom.forbiddenText}" leaked in narration "${b.narration.id}" at f${f}`;
                break;
              }
            }
          }
        }
      }
      rho = violated ? -Math.max(0.1, maxOp) : 1.0;
      detail = violated ? why : 'absent';
    } else if (atom.kind === 'separated') {
      const explicitTargets = Array.isArray(atom.targets) && atom.targets.length >= 2;
      const ids = explicitTargets ? atom.targets : Object.keys(obs.targets);
      // Note: Global V1_MISSING_DECLARED_TARGET already guarantees explicit targets appear somewhere in the video.
      // Per-frame separation checks all pairs simultaneously visible on frame f; sequential non-overlapping
      // targets or cross-dissolve / parent-child exempt pairs cannot collide on frame f -> rho = +1.0!
      let activeCount = 0;
      let checkedPairs = 0;
      let worstPx = 1e6;
      let worstPair = '';
      for (let i = 0; i < ids.length; i++) {
        const a = obs.targets[ids[i]];
        if (!a || !a.inViewport || (a.opacity ?? 0) <= 0.05) continue;
        activeCount++;
        for (let j = i + 1; j < ids.length; j++) {
          const b = obs.targets[ids[j]];
          if (!b || !b.inViewport || (b.opacity ?? 0) <= 0.05) continue;
          // Exempt cross-dissolve transitions (alpha_A + alpha_B <= 1.15 && min < 0.5)
          const opA = a.opacity ?? 1, opB = b.opacity ?? 1;
          if (opA + opB <= 1.15 && Math.min(opA, opB) < 0.5) continue;
          // Skip ancestor-descendant containment pairs unless explicitly requested
          if (a.parentId === ids[j] || b.parentId === ids[i]) continue;
          checkedPairs++;
          const clr = signedClearancePx(a.box, b.box);
          if (clr < worstPx) {
            worstPx = clr;
            worstPair = `${ids[i]} vs ${ids[j]}`;
          }
        }
      }
      if (checkedPairs === 0) {
        rho = 1.0;
        detail = activeCount < 2
          ? 'fewer than 2 simultaneous visible targets (no collision possible)'
          : 'all simultaneous pairs exempt (cross-dissolve or parent-child)';
      } else {
        rho = worstPx / 20;
        detail = `minClearance=${worstPx.toFixed(1)}px (${worstPair})`;
      }
    }

    perFrame.push({ frame: f, rho, detail });
  }

  if (perFrame.length === 0) {
    return {
      clauseId: clause.id,
      obligationId: clause.obligationId ?? null,
      temporal: clause.temporal,
      atomKind: atom.kind,
      window: [winStart, winEnd],
      ok: false,
      robustness: -1.0,
      witnessFrame: winStart,
      witnessSec: +(winStart / fps).toFixed(3),
      detail: `No ablation-verified frames available in window [${winStart}, ${winEnd})`,
    };
  }

  // Temporal quantifier: G -> min over frames; F -> max over frames
  let agg;
  if (clause.temporal === 'G') {
    agg = perFrame.reduce((best, cur) => (cur.rho < best.rho ? cur : best), perFrame[0]);
  } else {
    agg = perFrame.reduce((best, cur) => (cur.rho > best.rho ? cur : best), perFrame[0]);
  }

  return {
    clauseId: clause.id,
    obligationId: clause.obligationId ?? null,
    temporal: clause.temporal,
    atomKind: atom.kind,
    window: [winStart, winEnd],
    ok: agg.rho >= 0,
    robustness: +agg.rho.toFixed(4),
    witnessFrame: agg.frame,
    witnessSec: +(agg.frame / fps).toFixed(3),
    detail: agg.detail,
  };
}

/**
 * Mutation-Kill Anti-Vacuity Gate (Opus 5.5 §3 & §5):
 * For every whitebox STL clause, synthesize a minimal trace mutant violating its intent and assert
 * that evaluateEditStlClause returns robustness < 0! Rejects vacuous/degenerate clauses 100%.
 */
export function runMutationKillCheck(clauses, frameObsMap, timeline, contract) {
  const results = [];
  for (const cl of clauses) {
    if ((cl.clock ?? 'edit') !== 'edit' || cl.atom?.kind === 'value') continue;
    const rawStart = resolveTimeExpr(cl.window[0], timeline);
    const rawEnd = resolveTimeExpr(cl.window[1], timeline);
    const padIn = Math.max(0, Math.round(cl.transitionPad?.inFrames ?? 0));
    const padOut = Math.max(0, Math.round(cl.transitionPad?.outFrames ?? 0));
    const winStart = Math.min(rawEnd, rawStart + padIn);
    const winEnd = Math.max(winStart + 1, rawEnd - padOut);

    // Clone frame observations map shallowly with mutated entries inside [winStart, winEnd)
    const mutatedMap = new Map();
    const activeFrames = [...frameObsMap.keys()].filter(f => f >= winStart && f < winEnd).sort((a, b) => a - b);
    const midFrame = activeFrames[Math.floor(activeFrames.length / 2)] ?? winStart;

    for (const [f, obs] of frameObsMap.entries()) {
      const shouldMutate = cl.temporal === 'F' ? (f >= winStart && f < winEnd) : f === midFrame;
      if (!shouldMutate) {
        mutatedMap.set(f, obs);
        continue;
      }
      const clonedTargets = {};
      for (const [k, v] of Object.entries(obs.targets)) clonedTargets[k] = { ...v, box: [...v.box] };
      let allVisibleText = obs.allVisibleText;

      if (cl.atom.kind === 'visible') {
        // Mutant: hide target completely (0 ink pixels, opacity 0)
        clonedTargets[cl.atom.target] = {
          ...(clonedTargets[cl.atom.target] ?? { box: [0, 0, 100, 30], fontSize: 18 }),
          inViewport: true,
          opacity: 0,
          text: '',
          ablation: { inkPixels: 0, contrastRatio: 1.0, visible: false },
        };
      } else if (cl.atom.kind === 'not_visible') {
        // Mutant: expose forbidden target / text early inside [winStart, winEnd)
        if (cl.atom.target) {
          clonedTargets[cl.atom.target] = {
            box: [100, 100, 200, 40],
            inViewport: true,
            opacity: 1,
            text: cl.atom.forbiddenText ?? 'LEAKED',
            ablation: { inkPixels: 120, contrastRatio: 10.0, visible: true },
          };
        }
        if (cl.atom.forbiddenText) {
          allVisibleText = `${allVisibleText} ${cl.atom.forbiddenText}`;
        }
      } else if (cl.atom.kind === 'separated') {
        const ids = Array.isArray(cl.atom.targets) && cl.atom.targets.length >= 2
          ? cl.atom.targets
          : (Object.keys(clonedTargets).length >= 2 ? Object.keys(clonedTargets) : ['__mut_sep_a', '__mut_sep_b']);
        clonedTargets[ids[0]] = { box: [100, 100, 160, 50], inViewport: true, opacity: 1, text: 'A' };
        clonedTargets[ids[1]] = { box: [110, 110, 160, 50], inViewport: true, opacity: 1, text: 'B' };
      }
      mutatedMap.set(f, { ...obs, targets: clonedTargets, allVisibleText });
    }

    const res = evaluateEditStlClause(cl, mutatedMap, timeline, contract);
    const killed = res.robustness < 0;
    results.push({
      clauseId: cl.id,
      killed,
      mutantRobustness: res.robustness,
      code: killed ? 'OK' : 'V1_VACUOUS_CLAUSE',
      message: killed
        ? `Clause "${cl.id}" killed synthetic mutant (rho=${res.robustness})`
        : `Clause "${cl.id}" failed to kill synthetic mutant (rho=${res.robustness} >= 0) — degenerate/vacuous clause!`,
    });
  }
  return {
    ok: results.every(r => r.killed),
    results,
  };
}

// ============================================================================
// Acoustic Policy Guard & World-Time Physics / Metamorphic Value Evaluator
// ============================================================================
export function evaluateAcousticPolicy(contract, audioManifest, timeline = null, wavPath = null) {
  const diags = [];
  const policy = contract.audioPolicy ?? {};
  const mode = policy.mode ?? (contract.delivery?.audio_required ? 'narration_and_sfx' : 'silent');

  if (mode === 'silent') {
    if (audioManifest?.active) {
      diags.push({ code: 'V1_AUDIO_UNEXPECTED_ACTIVE', severity: 'major', message: 'Audio is active despite audioPolicy.mode="silent"' });
    }
    return { ok: diags.length === 0, diagnostics: diags };
  }

  if (!audioManifest?.active || !audioManifest.mixMetrics) {
    diags.push({ code: 'V1_AUDIO_MIX_MISSING', severity: 'critical', message: 'Audio required by policy but mix.wav is missing' });
    return { ok: false, diagnostics: diags };
  }

  const mm = audioManifest.mixMetrics;
  if (mm.peakDbfs > -0.3) {
    diags.push({ code: 'V1_AUDIO_CLIPPING', severity: 'critical', message: `Mix peak ${mm.peakDbfs} dBFS exceeds -0.3 dBFS headroom` });
  }
  if (mm.activeRmsDbfs < -40) {
    diags.push({ code: 'V1_AUDIO_TOO_QUIET', severity: 'major', message: `Mix active RMS ${mm.activeRmsDbfs} dBFS is nearly silent` });
  }

  if (Array.isArray(policy.allowedSfxFamilies) && policy.allowedSfxFamilies.length > 0) {
    const allowed = new Set(policy.allowedSfxFamilies);
    for (const s of audioManifest.sfx ?? []) {
      const fam = s.family || getPresetFamily(s.preset);
      if (!allowed.has(fam)) {
        diags.push({
          code: 'V1_AUDIO_DISALLOWED_SFX_FAMILY',
          severity: 'major',
          cueId: s.id,
          preset: s.preset,
          family: fam,
          message: `SFX cue "${s.id}" uses preset "${s.preset}" (family "${fam}") outside allowedSfxFamilies=[${[...allowed].join(', ')}]`,
        });
      }
    }
    for (const bgm of audioManifest.bgm ?? []) {
      const fam = bgm.family || getPresetFamily(bgm.preset);
      if (!allowed.has(fam) && !allowed.has('ambient')) {
        diags.push({
          code: 'V1_AUDIO_DISALLOWED_BGM_FAMILY',
          severity: 'major',
          preset: bgm.preset,
          family: fam,
          message: `BGM preset "${bgm.preset}" (family "${fam}") violates allowedSfxFamilies=[${[...allowed].join(', ')}]`,
        });
      }
    }
  }

  for (const sw of policy.silentSfxWindows ?? []) {
    const ws = timeline ? resolveTimeExpr(sw[0], timeline) : Number(sw[0]);
    const we = timeline ? resolveTimeExpr(sw[1], timeline) : Number(sw[1]);
    for (const s of audioManifest.sfx ?? []) {
      if (s.startFrame < we && s.endFrame > ws) {
        diags.push({
          code: 'V1_AUDIO_SFX_IN_SILENT_WINDOW',
          severity: 'major',
          cueId: s.id,
          message: `SFX cue "${s.id}" overlaps forbidden silentSfxWindow [${ws}, ${we})`,
        });
      }
    }
  }

  // P0-7 fix: Seamless loop audio tail-to-head continuity check on mix.wav!
  if (contract.delivery?.seamlessLoop && wavPath && existsSync(wavPath)) {
    const pcm = decodeWavPcm16(readFileSync(wavPath));
    if (pcm.frames > 16) {
      const edgeJump = Math.max(
        Math.abs(pcm.left[pcm.frames - 1] - pcm.left[0]),
        Math.abs(pcm.right[pcm.frames - 1] - pcm.right[0])
      );
      if (edgeJump > 0.08) {
        diags.push({
          code: 'V1_AUDIO_LOOP_SEAM_CLICK',
          severity: 'major',
          edgeJump: +edgeJump.toFixed(4),
          message: `Seamless loop mix.wav has discontinuous sample jump ${edgeJump.toFixed(4)} across N-1 -> 0 boundary`,
        });
      }
    }
  }

  return { ok: diags.length === 0, diagnostics: diags };
}

/**
 * Evaluate world-time physics invariants and optional metamorphic relations directly on the
 * scene's exported math/physics module (zero render overhead, zero sampling aliasing!).
 */
export async function evaluateWorldValueClauses(projectDir, clauses, timeline) {
  const results = [];
  for (const cl of clauses) {
    if (cl.atom?.kind !== 'value') continue;
    const sub = cl.atom.subtype;
    if (sub !== 'physics_world' && sub !== 'metamorphic') continue;

    const modRel = cl.atom.module;
    const modAbs = resolve(projectDir, modRel);
    if (!existsSync(modAbs)) {
      results.push({
        clauseId: cl.id,
        ok: false,
        robustness: -1.0,
        message: `World-time module not found: ${modRel}`,
      });
      continue;
    }

    const mod = await import(`${pathToFileURL(modAbs).href}?v=${Date.now()}`);
    if (sub === 'physics_world') {
      const fn = mod[cl.atom.exportFn ?? 'checkInvariants'];
      if (typeof fn !== 'function') {
        results.push({ clauseId: cl.id, ok: false, robustness: -1.0, message: `Missing function export "${cl.atom.exportFn}" in ${modRel}` });
        continue;
      }
      const nSamples = Math.max(10, cl.atom.sampleCount ?? 60);
      const tol = Number.isFinite(cl.atom.maxResidual) ? cl.atom.maxResidual : 1e-4;
      let maxRes = 0;
      let worstF = 0;
      const stateSignature = new Set();
      for (let i = 0; i <= nSamples; i++) {
        const wf = (i / nSamples) * timeline.totalFrames;
        const out = fn(wf, timeline.fps);
        const res = typeof out === 'number' ? Math.abs(out) : Math.abs(Number(out?.residual ?? NaN));
        if (!Number.isFinite(res)) {
          maxRes = Infinity;
          worstF = Math.round(wf);
          break;
        }
        if (out && typeof out === 'object' && out.stateSample !== undefined) {
          stateSignature.add(JSON.stringify(out.stateSample));
        }
        if (res > maxRes) {
          maxRes = res;
          worstF = Math.round(wf);
        }
      }
      const trivialStub = stateSignature.size === 1 && nSamples >= 10;
      const rho = !Number.isFinite(maxRes) || trivialStub ? -1.0 : (tol - maxRes) / Math.max(1e-9, tol);
      results.push({
        clauseId: cl.id,
        clock: 'world',
        ok: rho >= 0,
        robustness: +Math.max(-1, rho).toFixed(4),
        maxResidual: maxRes,
        tolerance: tol,
        witnessFrame: worstF,
        message: trivialStub
          ? `Physics invariant "${cl.id}" returned constant stateSample across all samples (suspected dummy stub)`
          : `maxResidual=${maxRes.toExponential(2)} vs tol=${tol}`,
      });
    } else if (sub === 'metamorphic') {
      // Optional metamorphic monotonicity check (e.g. counterweightMass up => launchRange up)
      const fn = mod[cl.atom.exportFn ?? 'evaluateMetamorphic'];
      if (typeof fn !== 'function') {
        results.push({ clauseId: cl.id, ok: false, robustness: -1.0, message: `Missing metamorphic function "${cl.atom.exportFn}" in ${modRel}` });
        continue;
      }
      const { param, low, high, direction = 'increasing' } = cl.atom;
      const vLow = Number(fn({ [param]: low }));
      const vHigh = Number(fn({ [param]: high }));
      const diff = direction === 'decreasing' ? vLow - vHigh : vHigh - vLow;
      const ok = Number.isFinite(vLow) && Number.isFinite(vHigh) && diff > 0;
      results.push({
        clauseId: cl.id,
        clock: 'world',
        ok,
        robustness: ok ? +(diff / Math.max(1e-6, Math.abs(vLow) + Math.abs(vHigh))).toFixed(4) : -1.0,
        observed: { [param]: { low, vLow, high, vHigh }, direction },
        message: ok ? `Metamorphic ${param} (${low}->${high}) ${direction}: ${vLow} -> ${vHigh}` : `Metamorphic violation on ${param}: ${vLow} -> ${vHigh} (expected ${direction})`,
      });
    }
  }
  return results;
}

// ============================================================================
// Headless Chromium Local Static Server + Full V1-Monitor Execution
// ============================================================================
function startStaticServer(rootDir) {
  return new Promise((resolveSrv) => {
    const server = createServer((req, res) => {
      const reqPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const target = resolve(rootDir, '.' + (reqPath === '/' ? '/index.html' : reqPath));
      const rel = relative(rootDir, target);
      if (isAbsolute(rel) || rel.startsWith('..') || !existsSync(target) || !statSync(target).isFile()) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[extname(target)] || 'application/octet-stream' });
      createReadStream(target).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveSrv({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

/**
 * Run complete pre-render V1-Monitor on a packaged v3.0 project directory.
 * Measures real per-frame DOM & pixel-ablation timing (zero guessed numbers!).
 */
export async function runV1Monitor(projectDir, options = {}) {
  const tStart = Date.now();
  const dirPath = join(projectDir, 'v3-direction.json');
  const isV3Mode = existsSync(dirPath);
  const mode = isV3Mode ? 'v3_contract' : 'standalone';

  let direction = null;
  let contract = null;
  let timeline = null;
  let audioManifest = null;
  let entryRel = options.entryRel ?? null;
  let compositionId = options.compositionId ?? null;

  if (isV3Mode) {
    direction = JSON.parse(readFileSync(dirPath, 'utf8'));
    contract = direction.contract;
    timeline = direction.timeline;
    audioManifest = direction.audioManifest;
    entryRel = entryRel || 'entry.jsx';
    compositionId = compositionId || 'Main';
  } else {
    // P0-1 fix: Standalone Remotion mode (powers `naive_v1` attribution baseline with ZERO v3-direction.json!)
    const projJsonPath = join(projectDir, 'project.json');
    const pj = existsSync(projJsonPath) ? JSON.parse(readFileSync(projJsonPath, 'utf8')) : {};
    entryRel =
      entryRel ||
      pj.entry ||
      ['entry.jsx', 'entry.tsx', 'entry.js', 'src/index.jsx', 'src/index.tsx', 'src/index.ts', 'src/index.js', 'index.jsx', 'index.ts', 'index.js'].find(f =>
        existsSync(join(projectDir, f))
      ) ||
      'entry.jsx';
    compositionId = compositionId || pj.compositionId || pj.composition || null;
    contract = {
      version: 'standalone',
      engine: pj.engine || 'svg',
      delivery: {
        width: pj.width || 1920,
        height: pj.height || 1080,
        fps: pj.fps || 30,
        audio_required: false,
        seamlessLoop: Boolean(options.seamlessLoop),
      },
      audioPolicy: { mode: 'silent' },
      beats: [],
      obligations: [],
    };
    const standaloneMix = join(projectDir, 'public', 'audio', 'mix.wav');
    if (existsSync(standaloneMix)) {
      try {
        const mm = measureCanonicalWav(readFileSync(standaloneMix), pj.fps || 30);
        contract.audioPolicy = { mode: 'narration_and_sfx' };
        audioManifest = { active: true, mode: 'narration_and_sfx', mixPath: 'public/audio/mix.wav', mixMetrics: mm, sfx: [], bgm: [] };
      } catch (err) {
        contract.audioPolicy = { mode: 'narration_and_sfx' };
        audioManifest = { active: true, mode: 'narration_and_sfx', mixPath: 'public/audio/mix.wav', mixMetrics: null, sfx: [], bgm: [], standaloneAudioError: String(err?.message || err) };
      }
    } else {
      audioManifest = { active: false, mode: 'silent' };
    }
  }

  // 1. Multi-file AST determinism firewall (standalone naive_v1 allows its own <Audio> tag)
  const astAudit = auditModularAstFirewall(projectDir, {
    allowMediaTags: !isV3Mode,
    disallowRawUseCurrentFrame: isV3Mode && Boolean(contract?.delivery?.seamlessLoop),
  });
  if (!astAudit.ok) {
    return { ok: false, mode, stage: 'ast_firewall', astAudit, diagnostics: astAudit.diagnostics, timing: { totalMonitorMs: Date.now() - tStart } };
  }

  // 2. Collect P0 hard clauses ONLY (P1 is advisory to V2 by default!) + P2 built-in axioms
  const p0Clauses = [];
  for (const ob of contract.obligations ?? []) {
    if (ob.priority !== 'P0') continue;
    for (const cl of ob.clauses ?? []) {
      p0Clauses.push({ ...cl, obligationId: ob.id, priority: 'P0' });
    }
  }
  const p1MetamorphicClauses = [];
  for (const ob of contract.obligations ?? []) {
    if (ob.priority === 'P1' && ob.metamorphic) {
      p1MetamorphicClauses.push({
        id: `${ob.id}_metamorphic`,
        obligationId: ob.id,
        priority: 'P1',
        clock: 'world',
        temporal: 'G',
        window: [0, timeline?.totalFrames ?? 1],
        atom: { kind: 'value', subtype: 'metamorphic', ...ob.metamorphic },
      });
    }
  }

  // 3. Bundle & open ONE headless Chromium session (detects real composition dims/fps/frames in standalone mode!)
  const bundleDir = mkdtempSync(join(tmpdir(), 'c2v-v3-mon-'));
  const tBundle0 = Date.now();
  const serveDir = await bundle({
    entryPoint: join(projectDir, entryRel),
    rootDir: projectDir,
    publicDir: existsSync(join(projectDir, 'public')) ? join(projectDir, 'public') : null,
    outDir: bundleDir,
    enableCaching: false,
    gitSource: null,
    webpackOverride: repoWebpackOverride,
  });
  const bundleMs = Date.now() - tBundle0;

  const { server, baseUrl } = await startStaticServer(serveDir);
  const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });

  const frameObsMap = new Map();
  const p2Diagnostics = [];
  if (audioManifest?.standaloneAudioError) {
    p2Diagnostics.push({
      code: 'V1_AUDIO_FORMAT_INVALID',
      severity: 'major',
      message: `Standalone mix.wav failed canonical 48kHz stereo validation: ${audioManifest.standaloneAudioError}`,
    });
  }
  const externalNetworkBlocked = [];
  let totalDomMs = 0;
  let totalAblationMs = 0;
  let ablationCount = 0;
  let collectedMinDur = {};
  let loopResult = null;
  let width = Number(contract.delivery.width);
  let height = Number(contract.delivery.height);
  let fps = Number(timeline?.fps ?? contract.delivery.fps ?? 30);
  let totalFrames = Number(timeline?.totalFrames ?? 1);
  let sampledFrames = [];
  let editClauses = [];

  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(String(err)));

    // P0-6 fix: Block ALL non-local network requests in headless Chromium (prevents <img src="https://..."> leaks!)
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(baseUrl) || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) {
        return route.continue();
      }
      externalNetworkBlocked.push(url);
      return route.abort('blockedbyclient');
    });

    await page.addInitScript(() => {
      window.process ??= {};
      window.process.env ??= {};
      window.process.env.NODE_ENV = 'production';
      Object.assign(window, {
        remotion_puppeteerTimeout: 8000,
        remotion_inputProps: '{}',
        remotion_initialFrame: 0,
        remotion_isMainTab: true,
        remotion_attempt: 1,
        remotion_audioEnabled: true,
        remotion_videoEnabled: true,
        remotion_sampleRate: 48000,
      });
    });

    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => typeof window.remotion_setBundleMode === 'function', { timeout: 20000 });
    await page.evaluate(() => window.remotion_setBundleMode({ type: 'evaluation' }));
    await page.waitForFunction(() => typeof window.remotion_calculateComposition === 'function', { timeout: 15000 });

    // Resolve composition ID automatically in standalone mode!
    if (!compositionId) {
      compositionId = await page.evaluate(async () => {
        if (typeof window.remotion_getCompositionNames === 'function') {
          const names = window.remotion_getCompositionNames();
          if (Array.isArray(names) && names.length > 0) return names[0];
        }
        if (typeof window.remotion_getCompositions === 'function') {
          const list = await window.remotion_getCompositions();
          if (Array.isArray(list) && list.length > 0) return list[0].id;
        }
        return 'Main';
      });
    }
    const compMeta = await page.evaluate((cid) => window.remotion_calculateComposition(cid), compositionId);
    width = compMeta.width;
    height = compMeta.height;
    fps = compMeta.fps;
    totalFrames = compMeta.durationInFrames;

    if (!isV3Mode) {
      contract.delivery.width = width;
      contract.delivery.height = height;
      contract.delivery.fps = fps;
      timeline = {
        fps,
        totalFrames,
        durationSec: +(totalFrames / fps).toFixed(4),
        beats: [{ id: 'standalone', startFrame: 0, endFrame: totalFrames, durationFrames: totalFrames }],
        beatMap: { standalone: { id: 'standalone', startFrame: 0, endFrame: totalFrames, durationFrames: totalFrames } },
        nodes: { t0: 0, t_end: totalFrames },
      };
    }

    // Build exact sampling frame set & aligned ablation frames
    const stepFrames = Math.max(1, options.gridStepFrames ?? Math.max(1, Math.floor(fps * 0.5)));
    const maxFrames = options.maxFrames ?? 120;
    const frameSet = new Set([0, Math.max(0, totalFrames - 1)]);
    const ablationFrames = new Set();

    for (const b of timeline.beats ?? []) {
      const mid = Math.min(totalFrames - 1, Math.floor((b.startFrame + b.endFrame) / 2));
      frameSet.add(Math.min(totalFrames - 1, b.startFrame));
      frameSet.add(Math.max(0, Math.min(totalFrames - 1, b.endFrame - 1)));
      frameSet.add(mid);
      ablationFrames.add(mid);
      if (b.narration && Number.isFinite(b.narration.onsetFrame) && Number.isFinite(b.narration.endFrame)) {
        frameSet.add(Math.min(totalFrames - 1, Math.max(0, b.narration.onsetFrame)));
        frameSet.add(Math.max(0, Math.min(totalFrames - 1, b.narration.endFrame - 1)));
      }
    }
    editClauses = p0Clauses.filter(c => (c.clock ?? 'edit') === 'edit' && c.atom?.kind !== 'value');
    for (const cl of editClauses) {
      const a = resolveTimeExpr(cl.window[0], timeline);
      const b = resolveTimeExpr(cl.window[1], timeline);
      const padIn = Math.max(0, Math.round(cl.transitionPad?.inFrames ?? 0));
      const padOut = Math.max(0, Math.round(cl.transitionPad?.outFrames ?? 0));
      const ws = Math.max(0, Math.min(totalFrames - 1, a + padIn));
      const we = Math.max(ws, Math.min(totalFrames - 1, b - padOut - 1));
      const mid = Math.floor((ws + we) / 2);
      frameSet.add(ws);
      frameSet.add(Math.min(totalFrames - 1, ws + 1));
      frameSet.add(mid);
      frameSet.add(we);
      // P0-4 fix: Every boundary/key frame of a `visible` clause (both G and F) gets real pixel ablation!
      if (cl.atom?.kind === 'visible') {
        ablationFrames.add(ws);
        ablationFrames.add(mid);
        ablationFrames.add(we);
      }
    }
    for (let f = 0; f < totalFrames && frameSet.size < maxFrames; f += stepFrames) {
      frameSet.add(f);
    }
    sampledFrames = [...frameSet].sort((a, b) => a - b);

    // For standalone mode, ensure at least 4 evenly-spaced frames get pixel ablation for P2 contrast check
    if (!isV3Mode) {
      for (const frac of [0.1, 0.35, 0.65, 0.9]) {
        const af = Math.min(totalFrames - 1, Math.floor(totalFrames * frac));
        frameSet.add(af);
        ablationFrames.add(af);
      }
      sampledFrames = [...frameSet].sort((a, b) => a - b);
    }

    await page.setViewportSize({ width: compMeta.width, height: compMeta.height });
    await page.evaluate(({ meta, cid }) => {
      window.remotion_setBundleMode({
        type: 'composition',
        compositionName: cid,
        serializedResolvedPropsWithSchema: meta.serializedResolvedPropsWithCustomSchema,
        compositionDurationInFrames: meta.durationInFrames,
        compositionFps: meta.fps,
        compositionHeight: meta.height,
        compositionWidth: meta.width,
        compositionDefaultCodec: meta.defaultCodec,
        compositionDefaultOutName: meta.defaultOutName,
        compositionDefaultPixelFormat: meta.defaultPixelFormat,
        compositionDefaultVideoImageFormat: meta.defaultVideoImageFormat,
        compositionDefaultProResProfile: meta.defaultProResProfile,
        compositionDefaultSampleRate: meta.defaultSampleRate,
      });
    }, { meta: compMeta, cid: compositionId });
    await page.waitForSelector('#c2v-stage-root, #remotion-canvas', { timeout: 15000 });
    await page.evaluate(() => document.fonts.ready.then(() => true));

    // Helper: seek to frame (supports virtual frame N via __C2V_VIRTUAL_FRAME__ + forced re-render)
    async function seekFrame(f, virtualOverride = null) {
      await page.evaluate(({ frameNum, vOver, cid }) => {
        globalThis.__C2V_VIRTUAL_FRAME__ = vOver;
        if (typeof window.remotion_setFrame === 'function') {
          window.remotion_setFrame(Math.max(0, frameNum), cid, 1);
        }
      }, { frameNum: Math.min(totalFrames - 1, f), vOver: virtualOverride, cid: compositionId });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    }

    // Helper: inspect unified HTML + SVG + Three.js + Safe Zones + c2v.text() visual box tree
    async function inspectDom(stageW, stageH) {
      return page.evaluate(({ W, H }) => {
        const root = document.getElementById('c2v-stage-root') || document.getElementById('remotion-canvas') || document.body;
        const rootRect = root.getBoundingClientRect();
        const relBox = (r) => [
          +(r.left - rootRect.left).toFixed(2),
          +(r.top - rootRect.top).toFixed(2),
          +r.width.toFixed(2),
          +r.height.toFixed(2),
        ];
        const cumOpacity = (el) => {
          let op = 1;
          let cur = el;
          while (cur && cur !== document.documentElement) {
            const cs = getComputedStyle(cur);
            if (cs.display === 'none' || cs.visibility === 'hidden') return 0;
            op *= parseFloat(cs.opacity || '1');
            cur = cur.parentElement;
          }
          return op;
        };
        const inVp = (b) => b[2] >= 2 && b[3] >= 2 && b[0] + b[2] > 0 && b[1] + b[3] > 0 && b[0] < W && b[1] < H;

        const targets = {};
        const threeIssues = [];
        const threeBoxes = [];
        const tagged = root.querySelectorAll('[data-c2v-id]');
        for (const el of tagged) {
          const id = el.getAttribute('data-c2v-id');
          if (!id || id === 'scene-root') continue;
          const r = el.getBoundingClientRect();
          const box = relBox(r);
          const op = cumOpacity(el);
          const cs = getComputedStyle(el);
          const parentTagged = el.parentElement?.closest('[data-c2v-id]');
          const parentId = parentTagged ? parentTagged.getAttribute('data-c2v-id') : null;

          // P0-5 fix: Inspect RigThreeStage 3D projection/frustum/near-clip/occlusion attributes!
          const rawStageAttr = el.getAttribute('data-c2v-raw-stage-box');
          const nearClipped = el.getAttribute('data-c2v-near-clipped') === '1';
          const occludedBy = el.getAttribute('data-c2v-occluded-by');
          if (nearClipped) {
            threeIssues.push({ code: 'V1_P2_3D_NEAR_CLIP', severity: 'major', target: id, message: `3D entity "${id}" clipped camera near plane` });
          }
          if (occludedBy) {
            threeIssues.push({ code: 'V1_P2_3D_OCCLUDED', severity: 'major', target: id, occludedBy, message: `3D entity "${id}" occluded by "${occludedBy}"` });
          }
          if (rawStageAttr) {
            const nums = rawStageAttr.split(',').map(Number);
            if (nums.length === 4 && nums.every(Number.isFinite)) {
              threeBoxes.push({ id, box: nums });
              const [rx, ry, rw, rh] = nums;
              if (rx < -4 || ry < -4 || rx + rw > W + 4 || ry + rh > H + 4) {
                threeIssues.push({
                  code: 'V1_P2_3D_FRUSTUM_CLIP',
                  severity: 'major',
                  target: id,
                  rawBox: nums,
                  message: `3D entity "${id}" exceeds stage frustum [${W}x${H}]`,
                });
              }
            }
          }

          const textBoxes = [];
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let tn;
          while ((tn = walker.nextNode())) {
            if (!tn.nodeValue || !tn.nodeValue.trim()) continue;
            const pEl = tn.parentElement;
            if (!pEl || cumOpacity(pEl) <= 0.02) continue;
            const range = document.createRange();
            range.selectNodeContents(tn);
            const tr = range.getBoundingClientRect();
            const tb = relBox(tr);
            if (tb[2] >= 2 && tb[3] >= 2) {
              const tcs = getComputedStyle(pEl);
              textBoxes.push({
                box: tb,
                text: tn.nodeValue.trim(),
                fontSize: parseFloat(tcs.fontSize || '18'),
                fontWeight: parseInt(tcs.fontWeight || '400', 10) || 400,
              });
            }
          }
          targets[id] = {
            box,
            opacity: +op.toFixed(3),
            inViewport: inVp(box),
            text: (el.textContent || '').trim(),
            fontSize: textBoxes[0]?.fontSize ?? parseFloat(cs.fontSize || '18'),
            fontWeight: textBoxes[0]?.fontWeight ?? (parseInt(cs.fontWeight || '400', 10) || 400),
            textBoxes,
            parentId,
            isSafeZone: Boolean(el.closest('[data-c2v-safe-zone]')),
          };
        }

        // P0-5 fix: Collect all [data-c2v-safe-zone] boxes and check 3D-vs-safe-zone collisions!
        const safeZones = [];
        for (const sz of root.querySelectorAll('[data-c2v-safe-zone]')) {
          if (cumOpacity(sz) <= 0.05) continue;
          const b = relBox(sz.getBoundingClientRect());
          if (inVp(b)) safeZones.push({ name: sz.getAttribute('data-c2v-safe-zone') || 'safe_zone', box: b });
        }

        // Merge c2v.text() Canvas/WebGL registrations
        const rt = globalThis.__C2V_RUNTIME__;
        for (const ct of rt?.texts ?? []) {
          if (ct.box) {
            targets[ct.id] = {
              box: ct.box,
              opacity: ct.opacity ?? 1,
              inViewport: inVp(ct.box),
              text: ct.text,
              fontSize: ct.fontSize ?? 18,
              fontWeight: 400,
              textBoxes: [{ box: ct.box, text: ct.text, fontSize: ct.fontSize ?? 18, fontWeight: 400 }],
              parentId: null,
              isCanvasText: true,
            };
          }
        }

        // Collect ALL visible leaf text boxes (HTML + SVG) & HTML container overflows (P2 axioms!)
        const allTextLeaves = [];
        const overflows = [];
        const walkerAll = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walkerAll.nextNode())) {
          const txt = (node.nodeValue || '').trim();
          if (!txt) continue;
          const pel = node.parentElement;
          if (!pel) continue;
          const op = cumOpacity(pel);
          if (op <= 0.02) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const rb = relBox(range.getBoundingClientRect());
          if (!inVp(rb)) continue;
          const pcs = getComputedStyle(pel);
          allTextLeaves.push({
            text: txt,
            box: rb,
            opacity: +op.toFixed(3),
            fontSize: parseFloat(pcs.fontSize || '18'),
            fontWeight: parseInt(pcs.fontWeight || '400', 10) || 400,
            isDecorative: Boolean(pel.closest('[data-c2v-decorative="true"]')),
          });
        }
        // Check HTML overflow clipping strictly at +2px tolerance (matches Rev 3 Final spec §3.1.2!)
        for (const el of root.querySelectorAll('div, span, p, h1, h2, h3, h4, section, header, footer')) {
          if (!el.textContent || !el.textContent.trim()) continue;
          const cs = getComputedStyle(el);
          if (cumOpacity(el) <= 0.05) continue;
          const clips = cs.overflow === 'hidden' || cs.overflowX === 'hidden' || cs.overflowY === 'hidden' || cs.textOverflow === 'ellipsis';
          if (clips && el.clientWidth > 0 && el.clientHeight > 0) {
            if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2) {
              overflows.push({
                id: el.getAttribute('data-c2v-id') || el.className || el.tagName,
                text: el.textContent.trim().slice(0, 50),
                scrollW: el.scrollWidth, clientW: el.clientWidth,
                scrollH: el.scrollHeight, clientH: el.clientHeight,
              });
            }
          }
        }
        // Check SVG NaN attributes
        const svgNans = [];
        for (const el of root.querySelectorAll('svg *')) {
          for (const attr of el.attributes) {
            if (/\b(NaN|Infinity|undefined)\b/.test(attr.value)) {
              svgNans.push({ tag: el.tagName, attr: attr.name, value: attr.value.slice(0, 60) });
            }
          }
        }

        const allVisibleText = allTextLeaves.map(t => t.text).join(' ') + ' ' + (rt?.texts ?? []).map(t => t.text).join(' ');
        return {
          targets,
          threeIssues,
          threeBoxes,
          safeZones,
          allTextLeaves,
          allVisibleText,
          overflows,
          svgNans,
          minDurByBeat: rt?.minDurByBeat ?? {},
        };
      }, { W: width, H: height });
    }

    // Helper: capture counterfactual text-ablation pair (normal + hidden-text PNG)
    // P0-4 fix:
    //  - Uses -webkit-text-fill-color / -webkit-text-stroke-color (NEVER mutates `color`, preserving borders & SVG currentColor!)
    //  - Dispatches `__c2v-ablation-toggle` event so Canvas/WebGL scenes using c2v.isTextAblated() re-render synchronously!
    //  - Targets BOTH #c2v-stage-root AND #remotion-canvas (supports standalone naive_v1!).
    async function captureAblationPair() {
      const t0 = Date.now();
      const normalBuf = await page.screenshot({ type: 'png' });
      await page.evaluate(() => {
        globalThis.__C2V_HIDE_TEXT__ = true;
        let st = document.getElementById('__c2v-ablation-style');
        if (!st) {
          st = document.createElement('style');
          st.id = '__c2v-ablation-style';
          st.textContent = `
            #c2v-stage-root, #c2v-stage-root *, #remotion-canvas, #remotion-canvas * {
              -webkit-text-fill-color: transparent !important;
              -webkit-text-stroke-color: transparent !important;
              text-shadow: none !important;
              text-decoration-color: transparent !important;
            }
            #c2v-stage-root svg text, #c2v-stage-root svg tspan, #remotion-canvas svg text, #remotion-canvas svg tspan {
              visibility: hidden !important;
              opacity: 0 !important;
            }
          `;
          document.head.appendChild(st);
        }
        window.dispatchEvent(new Event('__c2v-ablation-toggle'));
      });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const noTextBuf = await page.screenshot({ type: 'png' });
      await page.evaluate(() => {
        globalThis.__C2V_HIDE_TEXT__ = false;
        const st = document.getElementById('__c2v-ablation-style');
        if (st) st.remove();
        window.dispatchEvent(new Event('__c2v-ablation-toggle'));
      });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      totalAblationMs += Date.now() - t0;
      ablationCount++;
      return {
        normalImg: decodePngRgba(normalBuf),
        noTextImg: decodePngRgba(noTextBuf),
      };
    }

    // Precompute visible-text clause windows for on-demand transient F-clause pixel ablation (R-2 fix!)
    const visibleClauseWindows = editClauses
      .filter(cl => cl.atom?.kind === 'visible' && cl.atom?.target)
      .map(cl => {
        const a = resolveTimeExpr(cl.window[0], timeline);
        const b = resolveTimeExpr(cl.window[1], timeline);
        const padIn = Math.max(0, Math.round(cl.transitionPad?.inFrames ?? 0));
        const padOut = Math.max(0, Math.round(cl.transitionPad?.outFrames ?? 0));
        const ws = Math.max(0, Math.min(totalFrames - 1, a + padIn));
        const we = Math.max(ws, Math.min(totalFrames - 1, b - padOut - 1));
        return { id: cl.id, target: cl.atom.target, ws, we, minContrast: cl.atom.minContrast };
      });
    const transientAblatedPass = new Set();
    const transientAblationTries = new Map();

    // Scan sampled frames
    for (const f of sampledFrames) {
      const td0 = Date.now();
      await seekFrame(f, null);
      const obs = await inspectDom(width, height);
      totalDomMs += Date.now() - td0;
      collectedMinDur = { ...collectedMinDur, ...obs.minDurByBeat };

      for (const n of obs.svgNans) {
        p2Diagnostics.push({ code: 'V1_P2_SVG_NAN', severity: 'critical', frame: f, ...n });
      }
      for (const ov of obs.overflows) {
        p2Diagnostics.push({ code: 'V1_P2_HTML_OVERFLOW', severity: 'major', frame: f, ...ov });
      }
      for (const ti of obs.threeIssues ?? []) {
        p2Diagnostics.push({ ...ti, frame: f });
      }
      // 3D entity vs HUD safe-zone collision check
      for (const tb of obs.threeBoxes ?? []) {
        for (const sz of obs.safeZones ?? []) {
          const area = boxOverlapArea(tb.box, sz.box, 2);
          const tbArea = Math.max(1, tb.box[2] * tb.box[3]);
          if (area / tbArea > 0.12) {
            p2Diagnostics.push({
              code: 'V1_P2_SAFE_ZONE_COLLISION',
              severity: 'major',
              frame: f,
              target: tb.id,
              safeZone: sz.name,
              overlapRatio: +(area / tbArea).toFixed(2),
            });
          }
        }
      }

      // Text-on-text overlap across visible non-decorative text leaves
      const leaves = obs.allTextLeaves.filter(l => !l.isDecorative && l.opacity >= 0.6);
      for (let i = 0; i < leaves.length; i++) {
        for (let j = i + 1; j < leaves.length; j++) {
          const area = boxOverlapArea(leaves[i].box, leaves[j].box, 1.5);
          const minArea = Math.min(leaves[i].box[2] * leaves[i].box[3], leaves[j].box[2] * leaves[j].box[3]);
          if (minArea > 0 && area / minArea > 0.18) {
            p2Diagnostics.push({
              code: 'V1_P2_TEXT_OVERLAP',
              severity: 'major',
              frame: f,
              a: leaves[i].text.slice(0, 30),
              b: leaves[j].text.slice(0, 30),
              overlapRatio: +(area / minArea).toFixed(2),
            });
          }
        }
      }

      // Counterfactual text-ablation pixel contrast measurement on scheduled ablationFrames
      // OR on-demand for transient visible text clauses (e.g. F clauses appearing on mid-grid frames)!
      const matchedTransientClauses = visibleClauseWindows.filter(vc => {
        if (transientAblatedPass.has(vc.id)) return false;
        if ((transientAblationTries.get(vc.id) ?? 0) >= 3) return false;
        if (f < vc.ws || f > vc.we) return false;
        const t = obs.targets[vc.target];
        return Boolean(t && t.inViewport && (t.text || (t.textBoxes && t.textBoxes.length > 0)));
      });
      if (ablationFrames.has(f) || matchedTransientClauses.length > 0) {
        const { normalImg, noTextImg } = await captureAblationPair();
        for (const [id, t] of Object.entries(obs.targets)) {
          if (!t.inViewport) continue;
          const boxes = t.textBoxes?.length ? t.textBoxes : (t.text ? [{ box: t.box, fontSize: t.fontSize, fontWeight: t.fontWeight }] : []);
          if (!boxes.length) continue;
          let worst = null;
          for (const tb of boxes) {
            const m = measureAblationContrast(normalImg, noTextImg, tb.box);
            if (!worst || m.contrastRatio < worst.contrastRatio) worst = m;
          }
          t.ablation = worst;
        }
        for (const vc of visibleClauseWindows) {
          if (f < vc.ws || f > vc.we) continue;
          const t = obs.targets[vc.target];
          if (!t?.ablation) continue;
          transientAblationTries.set(vc.id, (transientAblationTries.get(vc.id) ?? 0) + 1);
          const isLarge = (t.fontSize ?? 18) >= 24 || ((t.fontWeight ?? 400) >= 700 && (t.fontSize ?? 18) >= 18.5);
          const reqWcag = Number.isFinite(vc.minContrast) ? vc.minContrast : (isLarge ? 3.0 : 4.5);
          if (t.ablation.inkPixels >= 4 && t.ablation.contrastRatio >= reqWcag) {
            transientAblatedPass.add(vc.id);
          }
        }
        for (const l of leaves) {
          const m = measureAblationContrast(normalImg, noTextImg, l.box);
          const isLarge = l.fontSize >= 24 || (l.fontWeight >= 700 && l.fontSize >= 18.5);
          const minWcag = isLarge ? 3.0 : 4.5;
          if (m.inkPixels < 4) {
            p2Diagnostics.push({
              code: 'V1_P2_BLANK_TEXT_RENDER',
              severity: 'critical',
              frame: f,
              text: l.text.slice(0, 40),
              message: `Visible DOM text "${l.text.slice(0, 40)}" produced 0 rendered ink pixels (blank render / backdrop drop)!`,
            });
          } else if (m.contrastRatio < minWcag * 0.75) {
            p2Diagnostics.push({
              code: 'V1_P2_LOW_TEXT_CONTRAST',
              severity: 'major',
              frame: f,
              text: l.text.slice(0, 40),
              contrast: m.contrastRatio,
              required: minWcag,
            });
          }
        }
      }

      frameObsMap.set(f, obs);
    }

    // 6. True Seamless Loop Continuity Check (Opus 5.5 exact formula: frame(N) === frame(0) & MAD(N-1->0) in adj dist!)
    const loopClause = p0Clauses.find(c => c.atom?.kind === 'value' && c.atom?.subtype === 'loop_continuity');
    if (loopClause || contract.delivery?.seamlessLoop) {
      const captureAt = async (f, vOver = null) => {
        await seekFrame(f, vOver);
        return decodePngRgba(await page.screenshot({ type: 'png' }));
      };
      const img0 = await captureAt(0, 0);
      const imgLast = await captureAt(totalFrames - 1, totalFrames - 1);
      const imgVirtualN = await captureAt(0, totalFrames);
      const virtualClosureMad = computeImageMad(imgVirtualN, img0);
      const seamStepMad = computeImageMad(imgLast, img0);

      const adjDiffs = [];
      const pairCount = Math.min(8, Math.max(2, Math.floor(totalFrames / 10)));
      for (let k = 1; k <= pairCount; k++) {
        const fA = Math.min(totalFrames - 2, Math.floor((k / (pairCount + 1)) * (totalFrames - 2)));
        const iA = await captureAt(fA, fA);
        const iB = await captureAt(fA + 1, fA + 1);
        adjDiffs.push(computeImageMad(iA, iB));
      }
      adjDiffs.sort((a, b) => a - b);
      const medianAdj = adjDiffs[Math.floor(adjDiffs.length / 2)] ?? 0;
      const p90Adj = adjDiffs[Math.min(adjDiffs.length - 1, Math.floor(adjDiffs.length * 0.9))] ?? 0;
      const maxVirtualDiff = loopClause?.atom?.maxVirtualDiff ?? 0.008;
      const closureOk = virtualClosureMad <= maxVirtualDiff;
      const notFrozenDup = medianAdj < 1e-5 || seamStepMad >= 0.05 * medianAdj;
      // P0-7 fix: Tighten jump tolerance (remove huge 0.015/+0.01 floor that hid banner flashes!)
      const notJump = seamStepMad <= Math.max(0.003, 3.5 * p90Adj);
      const ok = closureOk && notFrozenDup && notJump;
      loopResult = {
        ok,
        virtualClosureMad: +virtualClosureMad.toFixed(5),
        seamStepMad: +seamStepMad.toFixed(5),
        medianAdjMad: +medianAdj.toFixed(5),
        p90AdjMad: +p90Adj.toFixed(5),
        closureOk,
        notFrozenDup,
        notJump,
        message: ok
          ? `Loop seamless: frame(N) vs frame(0) MAD=${virtualClosureMad.toFixed(4)}, seam step=${seamStepMad.toFixed(4)}`
          : `Loop seam defect: closureOk=${closureOk} (MAD=${virtualClosureMad.toFixed(4)}), notFrozenDup=${notFrozenDup}, notJump=${notJump} (seam=${seamStepMad.toFixed(4)}, p90=${p90Adj.toFixed(4)})`,
      };
    }

    if (pageErrors.length > 0) {
      for (const pe of pageErrors) {
        p2Diagnostics.push({ code: 'V1_RUNTIME_PAGE_ERROR', severity: 'critical', message: pe });
      }
    }
    if (externalNetworkBlocked.length > 0) {
      for (const url of [...new Set(externalNetworkBlocked)]) {
        p2Diagnostics.push({ code: 'V1_P2_EXTERNAL_NETWORK_REQUEST', severity: 'critical', url, message: `Blocked external network request: ${url}` });
      }
    }
  } finally {
    await browser.close();
    server.close();
    rmSync(bundleDir, { recursive: true, force: true });
  }

  // Evaluate Acoustic Policy (including loop mix.wav seam check!) & World-Time Physics/Metamorphic clauses
  const mixAbsPath = audioManifest?.mixPath ? join(projectDir, audioManifest.mixPath) : null;
  const acousticResult = evaluateAcousticPolicy(contract, audioManifest, timeline, mixAbsPath);
  const worldResults = isV3Mode
    ? await evaluateWorldValueClauses(projectDir, [...p0Clauses, ...p1MetamorphicClauses], timeline)
    : [];

  // P1-1 fix: Verify scene-registered c2v.registerMinDur against compiled STN beat durations!
  for (const [bid, reqF] of Object.entries(collectedMinDur)) {
    const b = timeline.beatMap?.[bid];
    if (b && reqF > b.durationFrames) {
      p2Diagnostics.push({
        code: 'V1_BEAT_MINDUR_TRUNCATION',
        severity: 'major',
        beatId: bid,
        requiredFrames: reqF,
        allocatedFrames: b.durationFrames,
        message: `Beat "${bid}" registered animation minDur=${reqF}f > allocated ${b.durationFrames}f; re-solve STN with --minDur`,
      });
    }
  }

  // 7. Evaluate Edit-Time STL clauses + Mutation-Kill Anti-Vacuity Gate
  const clauseResults = editClauses.map(cl => evaluateEditStlClause(cl, frameObsMap, timeline, contract));
  const mutationGate = runMutationKillCheck(editClauses, frameObsMap, timeline, contract);

  // P0-5 fix: Coverage report includes BOTH atom.target AND atom.targets[], AND missingTargets blocks ok!
  const declaredTargets = new Set();
  for (const c of editClauses) {
    if (c.atom?.target) declaredTargets.add(c.atom.target);
    if (Array.isArray(c.atom?.targets)) {
      for (const tid of c.atom.targets) if (tid) declaredTargets.add(tid);
    }
  }
  const seenTargets = new Set();
  for (const obs of frameObsMap.values()) {
    for (const k of Object.keys(obs.targets)) seenTargets.add(k);
  }
  const matchedDeclared = [...declaredTargets].filter(t => seenTargets.has(t));
  const missingTargets = [...declaredTargets].filter(t => !seenTargets.has(t));
  const coverage = {
    declaredTargets: [...declaredTargets],
    matchedTargets: matchedDeclared,
    missingTargets,
    ratio: declaredTargets.size > 0 ? +(matchedDeclared.length / declaredTargets.size).toFixed(3) : 1.0,
  };
  if (missingTargets.length > 0) {
    p2Diagnostics.push({
      code: 'V1_MISSING_DECLARED_TARGET',
      severity: 'critical',
      missingTargets,
      message: `Declared target(s) never appeared in any sampled frame (not found != pass): ${missingTargets.join(', ')}`,
    });
  }

  // Deduplicate P2 diagnostics
  const uniqueP2 = [];
  const seenP2 = new Set();
  for (const d of p2Diagnostics) {
    const key = `${d.code}:${d.frame ?? ''}:${d.text ?? d.a ?? d.target ?? d.id ?? d.url ?? d.beatId ?? d.message ?? ''}`;
    if (!seenP2.has(key)) {
      seenP2.add(key);
      uniqueP2.push(d);
    }
  }

  // P1-5 fix: Forward fragile-margin witnesses AND critical pre-reveal boundary frames (t*-1) for not_visible clauses!
  const witnessFrames = [];
  for (const cr of clauseResults) {
    if (!cr.ok || cr.robustness < 0.35) {
      witnessFrames.push({
        clauseId: cr.clauseId,
        frame: cr.witnessFrame,
        sec: cr.witnessSec,
        robustness: cr.robustness,
        detail: cr.detail,
      });
    } else if (cr.atomKind === 'not_visible' && Array.isArray(cr.window)) {
      const boundaryF = Math.max(0, cr.window[1] - 1);
      witnessFrames.push({
        clauseId: cr.clauseId,
        frame: boundaryF,
        sec: +(boundaryF / fps).toFixed(3),
        robustness: 0.34, // always forward pre-reveal boundary witness for V2 semantic spoiler double-check!
        detail: `pre-reveal boundary witness for ${cr.clauseId}`,
      });
    }
  }
  witnessFrames.sort((a, b) => a.robustness - b.robustness);

  const allClausesOk = clauseResults.every(c => c.ok);
  const allWorldOk = worldResults.filter(w => w.clock === 'world' && !String(w.clauseId).endsWith('_metamorphic')).every(w => w.ok);
  const p2Blocking = uniqueP2.filter(d => d.severity === 'critical' || d.severity === 'major');
  const ok =
    astAudit.ok &&
    acousticResult.ok &&
    allClausesOk &&
    allWorldOk &&
    mutationGate.ok &&
    (loopResult ? loopResult.ok : true) &&
    p2Blocking.length === 0;

  return {
    ok,
    mode,
    version: 'c2v-v1-monitor-v3',
    astAudit,
    acousticResult,
    clauseResults,
    worldResults,
    loopResult,
    mutationGate,
    coverage,
    p2Diagnostics: uniqueP2,
    witnessFrames,
    collectedMinDur,
    timing: {
      bundleMs,
      framesScanned: sampledFrames.length,
      domMsPerFrame: sampledFrames.length ? +(totalDomMs / sampledFrames.length).toFixed(1) : 0,
      ablationFrames: ablationCount,
      ablationMsPerFrame: ablationCount ? +(totalAblationMs / ablationCount).toFixed(1) : 0,
      totalMonitorMs: Date.now() - tStart,
    },
  };
}
