// Code2Video v4.0 — Step 3B + Step 4:
//   - Source-Blind V2 Pack Builder (`buildV4BlindPack`) with strict source-scrubbing of V1 Flight Recorder +
//     preview MP4 + 18-frame keygrids + 3-4 native 1080p full-res stills + V1 auto-cropped 1080p witnesses
//   - Calibrated Stopping Rule (`shouldStopRepair`): stops cleanly on 0 hard failures + 0 active ledger failures + 0 crit/maj
//   - Provenance-Localized Surgical Repair (`localizeDefectsToSource`): reverse-maps V2 `(frame, cropBox)` defects
//     back to ranked `top-1 / top-3` (`File.jsx:line` | Three.js mesh | post-process pass) using V1's provenanceIndex!
//   - Incremental Audio Patch + Closed-Loop BS.1770 Loudness Normalization (`applyV4IncrementalAudioPatch`)
//   - Lexicographic Cross-Turn / Repair Monotonic Guard (`compareV4SnapshotsLexicographic`)

import { bundle } from '@remotion/bundler';
import { openBrowser, renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '../../src/contracts.mjs';
import { execFf } from '../../src/ffbin.mjs';
import { repoWebpackOverride, resolveChromePath } from '../rig/verify/v1-whitebox.mjs';
import { renderKeyGrids18 } from '../v3/v2-v3.mjs';
import { computeLivePackagedHash } from './package.mjs';
import { compileV4Plan } from './timeline-ledger.mjs';

const VALID_ARTIFACTS = new Set(['code_module', 'audio_clip', 'timing_constraint']);
const VALID_KINDS = new Set(['static', 'dynamic']);
const VALID_SEVS = new Set(['critical', 'major', 'minor']);

/**
 * Strip ALL source file paths, line numbers (`src` / `srcLoc` / `provenanceIndex`), and local disk paths
 * from V1's White-Box Flight Recorder before handing it to source-blind `V2-Blind`.
 */
export function scrubFlightRecorderForBlind(v1Report) {
  const fr = v1Report?.flightRecorder;
  if (!fr) return null;

  return {
    version: fr.version,
    delivery: fr.delivery,
    determinismCheck: fr.determinismCheck,
    loopResult: fr.loopResult,
    audio: fr.audio,
    textLifetimes: (fr.textLifetimes ?? []).map(({ text, firstFrame, lastFrame, firstSec, lastSec, minContrast }) => ({
      text,
      firstFrame,
      lastFrame,
      firstSec,
      lastSec,
      minContrast,
    })),
    freezeAnalysis: fr.freezeAnalysis,
    three: {
      active: Boolean(fr.three?.active),
      hasOffscreenPostprocess: Boolean(fr.three?.hasOffscreenPostprocess),
      blowoutSuspectCount: Number(fr.three?.blowoutSuspectCount ?? 0),
      frustumClips: (fr.three?.frustumClips ?? []).map(({ frame, sec, mesh, margins, nearClipped }) => ({
        frame,
        sec,
        mesh,
        margins,
        nearClipped,
      })),
      postprocessDiffs: (fr.three?.postprocessDiffs ?? []).map(p => ({
        frame: p.frame,
        sec: p.sec,
        contrastRetention: p.contrastRetention,
        allContrastRetention: p.allContrastRetention,
        whiteBlowoutDelta: p.whiteBlowoutDelta,
        allWhiteBlowoutDelta: p.allWhiteBlowoutDelta,
        satRetention: p.satRetention,
        bloomBlowoutSuspect: p.bloomBlowoutSuspect,
      })),
    },
    advisories: (fr.advisories ?? []).map(a => {
      const clean = { ...a };
      // P1-1 fix: Strip ALL source provenance keys (*src, file, line) AND scrub File.jsx:line from message!
      for (const k of Object.keys(clean)) {
        if (/src[a-z0-9]*$/i.test(k) || k === 'file' || k === 'line') {
          delete clean[k];
        }
      }
      if (typeof clean.message === 'string') {
        clean.message = clean.message
          .replace(/\(\s*[\w./-]+\.(?:[cm]?[jt]sx?):\d+\s*\)/g, '(scene element)')
          .replace(/\b[\w./-]+\.(?:[cm]?[jt]sx?):\d+\b/g, 'scene element');
      }
      return clean;
    }),
  };
}

/**
 * Build Source-Blind V2 Evidence Pack (v4.1):
 *   - Preview MP4 + 18-frame keygrids
 *   - Native 1080p motion-extrema stills (progress=0.90 so peak-motion graphic overlaps never slip past midpoint checks!)
 *   - 5-frame transition micro-strips around every declared transition / inter-beat boundary (prevents 18-frame grid transition blindness!)
 *   - V1 auto-cropped 1080p witnesses + source-scrubbed Flight Recorder + Turn-Versioned Active Ledger + `projectHash`!
 * ZERO source code paths or line numbers included!
 */
export async function buildV4BlindPack(projectDir, rawBrief, v1Report, outDir, {
  scale = 0.5,
  witnessSrcDir = null,
  nativeStillCount = 6,
  maxTransitionStrips = 8,
  cacheDir = null,
} = {}) {
  mkdirSync(outDir, { recursive: true });
  const absProj = resolve(projectDir);
  const direction = JSON.parse(readFileSync(join(absProj, 'v4-direction.json'), 'utf8'));
  const projectHash = direction.hashes?.project ?? null;
  const previewMp4 = join(outDir, 'preview.mp4');
  const stillsDir = join(outDir, 'stills_1080p');
  const stripsDir = join(outDir, 'transition_strips');
  mkdirSync(stillsDir, { recursive: true });
  mkdirSync(stripsDir, { recursive: true });

  const totalFrames = Number(direction.timeline.totalFrames);
  const fps = Number(direction.timeline.fps);
  const clampF = (f) => Math.max(0, Math.min(totalFrames - 1, Math.round(f)));

  // Pick motion-extrema (0.90) frames across beats so peak collisions & final poses are caught at native 1080p!
  const stillFrames = [];
  const beats = direction.timeline.beats ?? [];
  if (beats.length > 0 && beats.length <= nativeStillCount) {
    for (const b of beats) {
      const dur = Math.max(1, b.endFrame - b.startFrame);
      const frac = (b.intent ?? 'animate') === 'hold' ? 0.50 : 0.90;
      stillFrames.push(clampF(b.startFrame + dur * frac));
    }
  } else if (beats.length > nativeStillCount) {
    for (let i = 0; i < nativeStillCount; i++) {
      const b = beats[Math.floor((i * (beats.length - 1)) / Math.max(1, nativeStillCount - 1))];
      const dur = Math.max(1, b.endFrame - b.startFrame);
      stillFrames.push(clampF(b.startFrame + dur * 0.90));
    }
  } else {
    for (let i = 0; i < nativeStillCount; i++) {
      const frac = nativeStillCount === 1 ? 0.5 : 0.12 + (i * 0.78) / (nativeStillCount - 1);
      stillFrames.push(clampF(totalFrames * frac));
    }
  }
  const uniqueStillFrames = [...new Set(stillFrames)].sort((a, b) => a - b);
  const nativeStills = [];

  // Plan up to `maxTransitionStrips` 5-frame transition micro-strips across declared transitions (or inter-beat cuts)
  const declaredTransitions = direction.timeline.transitions ?? [];
  let stripSpecs = [];
  if (declaredTransitions.length > 0) {
    stripSpecs = declaredTransitions.map(tr => {
      const dur = Math.max(1, tr.endFrame - tr.startFrame);
      const frames = [
        clampF(tr.startFrame - 1),
        clampF(tr.startFrame + Math.floor(dur * 0.25)),
        clampF(tr.startFrame + Math.floor(dur * 0.50)),
        clampF(tr.startFrame + Math.floor(dur * 0.75)),
        clampF(tr.endFrame + 1),
      ];
      return { fromBeatId: tr.fromBeatId, toBeatId: tr.toBeatId, kind: tr.kind ?? 'custom', overlapFrames: dur, frames };
    });
  } else if (beats.length >= 2) {
    for (let i = 1; i < beats.length; i++) {
      const cutF = beats[i].startFrame;
      stripSpecs.push({
        fromBeatId: beats[i - 1].id,
        toBeatId: beats[i].id,
        kind: 'cut_or_inline',
        overlapFrames: 0,
        frames: [clampF(cutF - 2), clampF(cutF - 1), clampF(cutF), clampF(cutF + 1), clampF(cutF + 2)],
      });
    }
  }
  if (stripSpecs.length > maxTransitionStrips) {
    const picked = [];
    for (let i = 0; i < maxTransitionStrips; i++) {
      picked.push(stripSpecs[Math.floor((i * (stripSpecs.length - 1)) / Math.max(1, maxTransitionStrips - 1))]);
    }
    stripSpecs = picked;
  }
  const transitionStrips = [];

  const liveHash = computeLivePackagedHash(absProj);
  let bundleDir;
  let ownsBundleDir = true;
  if (cacheDir && liveHash) {
    mkdirSync(resolve(cacheDir), { recursive: true });
    bundleDir = join(resolve(cacheDir), `plain-${liveHash.slice(0, 20)}`);
    ownsBundleDir = false;
  } else {
    bundleDir = mkdtempSync(join(tmpdir(), 'c2v-v4-v2b-'));
  }

  const browser = await openBrowser('chrome', {
    browserExecutable: resolveChromePath(),
    chromiumOptions: { headless: true },
  });
  const tPack0 = Date.now();
  let bundleMs = 0;
  let bundleCacheHit = false;
  let framesRasterized = 0;
  try {
    let serveUrl;
    if (!ownsBundleDir && existsSync(join(bundleDir, 'index.html'))) {
      serveUrl = bundleDir;
      bundleCacheHit = true;
    } else {
      mkdirSync(bundleDir, { recursive: true });
      const tb0 = Date.now();
      serveUrl = await bundle({
        entryPoint: join(absProj, 'entry.jsx'),
        rootDir: absProj,
        publicDir: existsSync(join(absProj, 'public')) ? join(absProj, 'public') : null,
        outDir: bundleDir,
        enableCaching: false,
        gitSource: null,
        webpackOverride: repoWebpackOverride,
      });
      bundleMs = Date.now() - tb0;
    }
    const comp = await selectComposition({ serveUrl, id: 'Main', puppeteerInstance: browser });
    await renderMedia({
      composition: comp,
      serveUrl,
      codec: 'h264',
      pixelFormat: 'yuv420p',
      audioCodec: 'aac',
      audioBitrate: '128k',
      crf: 26,
      imageFormat: 'jpeg',
      jpegQuality: 82,
      scale,
      concurrency: 1,
      outputLocation: previewMp4,
      puppeteerInstance: browser,
    });
    framesRasterized += Number(comp.durationInFrames ?? totalFrames ?? 0);

    // Capture native full-resolution lossless PNG stills at motion extrema
    for (const f of uniqueStillFrames) {
      const relPng = `stills_1080p/still_f${String(f).padStart(4, '0')}.png`;
      await renderStill({
        composition: comp,
        serveUrl,
        frame: f,
        imageFormat: 'png',
        scale: 1,
        output: join(outDir, relPng),
        puppeteerInstance: browser,
      });
      framesRasterized++;
      nativeStills.push({ frame: f, sec: +(f / fps).toFixed(2), png: relPng });
    }

    // Capture 5-frame transition micro-strips and stitch horizontally via lightweight Playwright canvas!
    if (stripSpecs.length > 0) {
      const tmpStripDir = mkdtempSync(join(tmpdir(), 'c2v-v4-tr-'));
      const stitchBrowser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
      try {
        const stitchPage = await stitchBrowser.newPage();
        const vw = Number(direction.plan?.delivery?.width ?? 1280);
        const vh = Number(direction.plan?.delivery?.height ?? 720);
        const cellW = vw >= vh ? 426 : 240;
        const cellH = Math.round((cellW * vh) / Math.max(1, vw));
        const headerH = 24;
        for (let si = 0; si < stripSpecs.length; si++) {
          const spec = stripSpecs[si];
          const tiles = [];
          for (let ti = 0; ti < spec.frames.length; ti++) {
            const tf = spec.frames[ti];
            const tmpPng = join(tmpStripDir, `s${si}_${ti}.png`);
            await renderStill({
              composition: comp,
              serveUrl,
              frame: tf,
              imageFormat: 'png',
              scale: Math.min(1, cellW / Math.max(1, vw)),
              output: tmpPng,
              puppeteerInstance: browser,
            });
            framesRasterized++;
            tiles.push({
              frame: tf,
              sec: +(tf / fps).toFixed(2),
              url: 'data:image/png;base64,' + readFileSync(tmpPng).toString('base64'),
            });
          }
          const b64 = await stitchPage.evaluate(async ({ items, W, H, HH, label }) => {
            const c = document.createElement('canvas');
            c.width = items.length * W;
            c.height = H + HH;
            const ctx = c.getContext('2d');
            ctx.fillStyle = '#0d1117';
            ctx.fillRect(0, 0, c.width, c.height);
            for (let i = 0; i < items.length; i++) {
              const img = new Image();
              img.src = items[i].url;
              await img.decode();
              const x = i * W;
              ctx.fillStyle = '#161b22';
              ctx.fillRect(x, 0, W, HH);
              ctx.fillStyle = '#58f2b8';
              ctx.font = 'bold 12px monospace';
              ctx.fillText(`${label} | f${items[i].frame} (${items[i].sec.toFixed(2)}s)`, x + 6, 16);
              ctx.drawImage(img, x, HH, W, H);
            }
            return c.toDataURL('image/png').split(',')[1];
          }, { items: tiles, W: cellW, H: cellH, HH: headerH, label: `${spec.fromBeatId}->${spec.toBeatId}` });
          const relStrip = `transition_strips/tr_${String(si + 1).padStart(2, '0')}_${spec.fromBeatId}_to_${spec.toBeatId}.png`;
          writeFileSync(join(outDir, relStrip), Buffer.from(b64, 'base64'));
          transitionStrips.push({
            fromBeatId: spec.fromBeatId,
            toBeatId: spec.toBeatId,
            kind: spec.kind,
            overlapFrames: spec.overlapFrames,
            frames: spec.frames,
            png: relStrip,
          });
        }
      } finally {
        try { await stitchBrowser.close(); } catch {}
        rmSync(tmpStripDir, { recursive: true, force: true });
      }
    }
  } finally {
    await browser.close({ silent: true });
    if (ownsBundleDir) rmSync(bundleDir, { recursive: true, force: true });
  }

  const keygrids = await renderKeyGrids18(previewMp4, outDir, 'keygrid');

  // Copy V1 auto-cropped 1080p witness PNGs if present
  const copiedWitnesses = [];
  const wDir = join(outDir, 'witness');
  if (witnessSrcDir && existsSync(witnessSrcDir)) {
    mkdirSync(wDir, { recursive: true });
    for (const w of v1Report?.flightRecorder?.autoWitnesses ?? []) {
      const entry = { tag: w.tag, frame: w.frame, sec: w.sec, summary: w.summary };
      if (w.fullPng && existsSync(join(witnessSrcDir, w.fullPng))) {
        copyFileSync(join(witnessSrcDir, w.fullPng), join(wDir, w.fullPng));
        entry.fullPng = `witness/${w.fullPng}`;
      }
      if (w.cropPng && existsSync(join(witnessSrcDir, w.cropPng))) {
        copyFileSync(join(witnessSrcDir, w.cropPng), join(wDir, w.cropPng));
        entry.cropPng = `witness/${w.cropPng}`;
      }
      if (entry.fullPng || entry.cropPng) copiedWitnesses.push(entry);
    }
  }

  const ledger = direction.plan?.ledger ?? [];
  const activeLedger = ledger
    .filter(x => (x.status ?? 'active') === 'active')
    .map(({ id, turn, text, modalities, beatIds, originQuote }) => ({ id, turn, text, modalities, beatIds, originQuote }));
  const supersededLedger = ledger
    .filter(x => x.status === 'superseded')
    .map(({ id, turn, supersededBy, supersededAtTurn, text }) => ({ id, turn, supersededBy, supersededAtTurn, text }));

  const manifest = {
    version: 'c2v-v2-blind-manifest-v4.1',
    sourceCodeIncluded: false,
    projectHash,
    turn: Number(direction.plan?.turn ?? 1),
    rawBrief,
    delivery: direction.plan.delivery,
    hasAudio: Boolean(direction.audioManifest?.active),
    durationSec: direction.timeline.durationSec,
    fps,
    beats: direction.timeline.beats,
    transitions: direction.timeline.transitions ?? [],
    activeLedger,
    supersededLedger,
    flightRecorder: scrubFlightRecorderForBlind(v1Report),
    media: {
      previewMp4: 'preview.mp4',
      keygrids: keygrids.map(k => relative(resolve(outDir), resolve(k)).replace(/\\/g, '/')),
      nativeStills1080p: nativeStills,
      transitionStrips,
      autoWitnesses: copiedWitnesses,
    },
  };

  const manifestPath = join(outDir, 'v2-blind-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return {
    ok: true,
    outDir,
    projectHash,
    manifestPath,
    previewMp4,
    keygrids,
    nativeStills,
    transitionStrips,
    witnesses: copiedWitnesses,
    timing: { totalMs: Date.now() - tPack0, bundleMs, bundleCacheHit, framesRasterized },
  };
}

/**
 * Validate source-blind V2 audit JSON against active turn-versioned ledger items.
 */
export function validateV4BlindAudit(audit, plan) {
  const errors = [];
  if (!audit || typeof audit !== 'object') {
    return { ok: false, errors: ['V2 audit must be a JSON object'] };
  }
  if (!['pass', 'fail'].includes(audit.verdict)) {
    errors.push(`Invalid verdict "${audit.verdict}" (expected "pass" or "fail")`);
  }
  if (!Array.isArray(audit.independentChecks) || audit.independentChecks.length === 0) {
    errors.push('independentChecks[] must be non-empty (V2 must independently verify the raw user brief)');
  } else {
    for (let i = 0; i < audit.independentChecks.length; i++) {
      const c = audit.independentChecks[i];
      if (!c || typeof c !== 'object') {
        errors.push(`independentChecks[${i}] must be an object`);
        continue;
      }
      if (!c.id || !c.requirement) errors.push(`independentChecks[${i}] missing id or requirement`);
      if (!['pass', 'fail'].includes(c.status)) {
        errors.push(`independentChecks[${i}] ("${c.id}") has invalid status "${c.status}" (expected "pass" or "fail")`);
      }
    }
  }

  const matrix = Array.isArray(audit.ledgerMatrix) ? audit.ledgerMatrix : [];
  const seenIds = new Set();
  for (const m of matrix) {
    if (!m?.id) {
      errors.push('ledgerMatrix entry missing id');
      continue;
    }
    if (seenIds.has(m.id)) {
      errors.push(`ledgerMatrix contains duplicate id "${m.id}"`);
    }
    seenIds.add(m.id);
    if (!['pass', 'fail'].includes(m.status)) {
      errors.push(`ledgerMatrix item "${m.id}" has invalid status "${m.status}"`);
    }
  }
  const activeIds = new Set((plan?.ledger ?? []).filter(x => (x.status ?? 'active') === 'active').map(x => x.id));
  for (const id of activeIds) {
    if (!seenIds.has(id)) errors.push(`ledgerMatrix missing active ledger item "${id}"`);
  }

  const defects = Array.isArray(audit.defects) ? audit.defects : [];
  let majorCriticalCount = 0;
  for (let i = 0; i < defects.length; i++) {
    const d = defects[i];
    if (!VALID_SEVS.has(d?.severity)) errors.push(`defects[${i}] invalid severity "${d?.severity}"`);
    if (!VALID_ARTIFACTS.has(d?.artifact)) errors.push(`defects[${i}] invalid artifact "${d?.artifact}"`);
    if (!VALID_KINDS.has(d?.kind)) errors.push(`defects[${i}] invalid kind "${d?.kind}"`);
    if (!d?.observation || !d?.expected) errors.push(`defects[${i}] missing observation or expected`);
    if (d?.severity === 'critical' || d?.severity === 'major') majorCriticalCount++;
  }

  const activeLedgerPassed = matrix.filter(m => m.status === 'pass' && activeIds.has(m.id)).length;
  const activeLedgerFailed = matrix.filter(m => m.status === 'fail' && activeIds.has(m.id)).length;
  const independentFailed = (audit.independentChecks ?? []).filter(c => c?.status === 'fail').length;
  const minorCount = defects.filter(d => d?.severity === 'minor').length;

  if (audit.verdict === 'pass' && (majorCriticalCount > 0 || activeLedgerFailed > 0 || independentFailed > 0)) {
    errors.push(`verdict cannot be "pass" with ${activeLedgerFailed} active ledger failure(s), ${independentFailed} independent failure(s), and ${majorCriticalCount} critical/major defect(s)`);
  }
  if (audit.verdict === 'fail' && activeLedgerFailed === 0 && independentFailed === 0 && defects.length === 0) {
    errors.push('verdict cannot be "fail" with 0 failed ledger items, 0 failed independent checks, and 0 defects');
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      activeLedgerTotal: activeIds.size,
      activeLedgerPassed,
      activeLedgerFailed,
      independentTotal: audit.independentChecks?.length ?? 0,
      independentFailed,
      majorCriticalCount,
      minorCount,
    },
  };
}

/**
 * Calibrated Stopping Rule (v4.0):
 * Stops immediately once V1 hard axioms pass + 0 active ledger failures + 0 critical/major defects!
 * Prevents burning extra renders on subjective minor polish nitpicks.
 */
export function shouldStopRepair({ v1Report, v2Validation, v2Audit }) {
  const v1HardOk = Boolean(v1Report?.ok);
  const v2Valid = Boolean(v2Validation?.ok);
  const st = v2Validation?.stats ?? {};
  const zeroBlocking =
    v1HardOk &&
    v2Valid &&
    (st.activeLedgerFailed ?? 1) === 0 &&
    (st.independentFailed ?? 1) === 0 &&
    (st.majorCriticalCount ?? 1) === 0;

  if (zeroBlocking) {
    return {
      stop: true,
      reason: (st.minorCount ?? 0) > 0 ? 'calibrated_pass_with_minor_notes' : 'calibrated_clean_pass',
      minorNotesIgnored: st.minorCount ?? 0,
    };
  }

  const reasons = [];
  if (!v1HardOk) reasons.push(`v1_hard_failures(${v1Report?.hardFailures?.length ?? 0})`);
  if (!v2Valid) reasons.push('v2_audit_invalid');
  if ((st.activeLedgerFailed ?? 0) > 0) reasons.push(`active_ledger_failed(${st.activeLedgerFailed})`);
  if ((st.independentFailed ?? 0) > 0) reasons.push(`independent_failed(${st.independentFailed})`);
  if ((st.majorCriticalCount ?? 0) > 0) reasons.push(`major_critical_defects(${st.majorCriticalCount})`);
  if (v2Audit?.verdict === 'fail' && reasons.length === 0) reasons.push('v2_verdict_fail');

  return { stop: false, reason: reasons.join(', ') };
}

function boxIouAndOverlap(a, b) {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  if (x1 <= x0 || y1 <= y0) return { iou: 0, fracOfQuery: 0, fracOfNode: 0 };
  const inter = (x1 - x0) * (y1 - y0);
  const areaA = Math.max(1, a[2] * a[3]);
  const areaB = Math.max(1, b[2] * b[3]);
  return {
    iou: inter / Math.max(1, areaA + areaB - inter),
    fracOfQuery: inter / areaA,
    fracOfNode: inter / areaB,
  };
}

function readSourceSnippet(projectDir, srcLoc, radius = 2) {
  if (!projectDir || !srcLoc || !srcLoc.includes(':')) return null;
  const lastColon = srcLoc.lastIndexOf(':');
  const rel = srcLoc.slice(0, lastColon);
  const lineNum = Number(srcLoc.slice(lastColon + 1));
  if (!Number.isInteger(lineNum) || lineNum < 1) return null;
  const abs = resolve(projectDir, rel);
  if (!existsSync(abs)) return null;
  const lines = readFileSync(abs, 'utf8').split('\n');
  const start = Math.max(1, lineNum - radius);
  const end = Math.min(lines.length, lineNum + radius);
  return lines
    .slice(start - 1, end)
    .map((l, i) => `${start + i === lineNum ? '>' : ' '} ${start + i}: ${l}`)
    .join('\n');
}

function tokenizeKeywords(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_]+/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2);
}

/**
 * Step 4A: Causal Pixel→Code Reverse Provenance Localization (`V3-Surgical`).
 * Maps source-blind V2 defect `(frame, cropBox, observation)` back to ranked `top-1 / top-3`
 * causal origins (`File.jsx:line`, Three.js mesh name, Three.js post-process pass, or audio mix)!
 */
export function localizeDefectsToSource(defects, v1Report, { projectDir = null } = {}) {
  const index = v1Report?.provenanceIndex ?? {};
  const indexedFrames = Object.keys(index).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  const advisories = v1Report?.advisories ?? [];

  function nearestFrameEntry(targetF) {
    if (!indexedFrames.length) return null;
    let best = indexedFrames[0];
    let bestDist = Math.abs(best - targetF);
    for (const f of indexedFrames) {
      const d = Math.abs(f - targetF);
      if (d < bestDist) {
        best = f;
        bestDist = d;
      }
    }
    return index[String(best)] || null;
  }

  return (defects ?? []).map((def, idx) => {
    const defId = def.id ?? `D${idx + 1}`;
    const anchorF = Array.isArray(def.frames) && Number.isFinite(def.frames[0]) ? Math.round(def.frames[0]) : (indexedFrames[0] ?? 0);
    const cropBox = Array.isArray(def.cropBox) && def.cropBox.length === 4 ? def.cropBox.map(Number) : null;
    const obsTokens = tokenizeKeywords(`${def.observation ?? ''} ${def.expected ?? ''}`);
    const candidates = [];

    if (def.artifact === 'audio_clip') {
      candidates.push({
        kind: 'audio_mix',
        loc: 'plan.beats[].narration / audioPolicy',
        score: 0.95,
        reason: 'Audio-artifact defect routed to incremental TTS/STN/loudness pipeline',
      });
    } else {
      if (def.artifact === 'timing_constraint') {
        const beats = v1Report?.flightRecorder?.beats ?? [];
        const beat = beats.find(b => anchorF >= b.startFrame && anchorF < b.endFrame) || beats[beats.length - 1];
        candidates.push({
          kind: 'beat_timing',
          loc: beat ? `plan.beats[${beat.id}] (${beat.startFrame}..${beat.endFrame}f)` : `plan.beats (f${anchorF})`,
          score: 0.85,
          reason: 'Timing-constraint defect mapped to covering timeline beat',
        });
      }
      const frameData = nearestFrameEntry(anchorF);
      const textHint = `${def.observation ?? ''} ${def.expected ?? ''}`.toLowerCase();

      // 1. Check DOM/SVG build-time provenance nodes (`data-c2v-src="File.jsx:line"`)
      if (frameData?.domNodes?.length) {
        for (const node of frameData.domNodes) {
          let score = 0;
          const reasons = [];

          if (cropBox) {
            const { iou, fracOfQuery, fracOfNode } = boxIouAndOverlap(cropBox, node.box);
            if (iou > 0 || fracOfQuery > 0 || fracOfNode > 0) {
              // Favor tight, leaf-most boxes matching the defect crop over huge full-screen wrapper divs!
              const specificity = node.areaRatio > 0.75 ? 0.25 : (1.0 - Math.min(0.65, node.areaRatio * 0.7));
              const spatial = (iou * 0.60 + Math.min(fracOfQuery, fracOfNode) * 0.40) * specificity;
              score += spatial;
              reasons.push(`spatial(iou=${iou.toFixed(2)},spec=${specificity.toFixed(2)})`);
            }
          }

          if (node.text) {
            const nodeTextLower = node.text.toLowerCase();
            if (nodeTextLower.length >= 3 && textHint.includes(nodeTextLower)) {
              score += 0.65;
              reasons.push(`exact_text("${node.text.slice(0, 28)}")`);
            } else {
              const nodeToks = tokenizeKeywords(node.text);
              const overlap = nodeToks.filter(t => obsTokens.includes(t)).length;
              if (overlap > 0 && nodeToks.length > 0) {
                score += 0.35 * (overlap / Math.max(1, nodeToks.length));
                reasons.push(`text_tokens(${overlap}/${nodeToks.length})`);
              }
            }
          }

          // Cross-boost if V1 already caught a whitebox advisory on this exact src near anchorF!
          for (const adv of advisories) {
            if ((adv.src === node.src || adv.srcA === node.src || adv.srcB === node.src) && Math.abs((adv.frame ?? anchorF) - anchorF) <= 15) {
              score += 0.55;
              reasons.push(`v1_advisory(${adv.code})`);
              break;
            }
          }

          if (score > 0.04) {
            candidates.push({
              kind: 'jsx_source',
              loc: node.src,
              tag: node.tag,
              box: node.box,
              score: +score.toFixed(4),
              reason: reasons.join(' + '),
              snippet: readSourceSnippet(projectDir, node.src),
            });
          }
        }
      }

      // 2. Check Three.js real 3D meshes
      if (frameData?.threeMeshes?.length) {
        for (const m of frameData.threeMeshes) {
          if (m.isBackdrop) continue;
          let score = 0;
          const reasons = [];
          if (cropBox) {
            const { iou, fracOfQuery, fracOfNode } = boxIouAndOverlap(cropBox, m.box);
            if (iou > 0 || fracOfQuery > 0) {
              score += iou * 0.65 + fracOfNode * 0.35;
              reasons.push(`3d_proj(iou=${iou.toFixed(2)})`);
            }
          }
          const nameLower = `${m.name || ''} ${m.groupName || ''}`.toLowerCase();
          const nameToks = tokenizeKeywords(nameLower);
          const hits = nameToks.filter(t => obsTokens.includes(t)).length;
          if (hits > 0) {
            score += 0.45 * (hits / Math.max(1, nameToks.length));
            reasons.push(`mesh_name(${m.name})`);
          }
          if (m.frustumClipped || m.nearClipped) {
            score += 0.40;
            reasons.push('3d_frustum_clipped');
          }
          if (score > 0.05) {
            candidates.push({
              kind: 'three_mesh',
              loc: m.groupName ? `${m.groupName}/${m.name}` : m.name,
              box: m.box,
              approxBounds: Boolean(m.approxBounds),
              score: +score.toFixed(4),
              reason: reasons.join(' + '),
            });
          }
        }
      }

      // 3. Check Three.js post-processing blowout signal
      const mentionsBloomOrGlow = /\b(bloom|glow|blowout|whiteout|overexpos|washed out|supernova|glare|halo|postprocess|过曝|发白|泛白|辉光)\b/i.test(textHint);
      if (frameData?.hasOffscreenPostprocess && (frameData.bloomBlowoutSuspect || mentionsBloomOrGlow)) {
        candidates.push({
          kind: 'three_postprocess',
          loc: 'EffectComposer / UnrealBloomPass (post-processing)',
          score: frameData.bloomBlowoutSuspect ? 0.92 : 0.60,
          reason: frameData.bloomBlowoutSuspect
            ? 'V1 Beauty-vs-Final diff flagged bloom/highlight blowout on this frame'
            : 'Offscreen Three.js post-processing active and observation mentions glow/exposure',
        });
      }
    }

    // Deduplicate by (kind, loc) keeping highest score, then rank top-3!
    const bestByKey = new Map();
    for (const c of candidates) {
      const k = `${c.kind}:${c.loc}`;
      const prev = bestByKey.get(k);
      if (!prev || c.score > prev.score) bestByKey.set(k, c);
    }
    const ranked = [...bestByKey.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((c, r) => ({ rank: r + 1, ...c }));

    return {
      defectId: defId,
      severity: def.severity,
      artifact: def.artifact,
      anchorFrame: anchorF,
      cropBox,
      observation: def.observation,
      topCandidates: ranked,
    };
  });
}

/**
 * Step 4C: Incremental Audio Patch with WAV cache reuse + STN L1 minimal perturbation + Closed-Loop BS.1770 loudness!
 */
export function applyV4IncrementalAudioPatch(plan, prevTimeline, narrationEdits, options = {}) {
  const nextPlan = structuredClone(plan);
  const editKeys = Object.keys(narrationEdits ?? {});
  const foundKeys = new Set();
  const changedBeatIds = [];
  for (const b of nextPlan.beats ?? []) {
    if (b.narration?.id && Object.hasOwn(narrationEdits, b.narration.id)) {
      b.narration.text = narrationEdits[b.narration.id];
      changedBeatIds.push(b.id);
      foundKeys.add(b.narration.id);
    }
  }
  const unknownNarIds = editKeys.filter(k => !foundKeys.has(k));
  if (unknownNarIds.length > 0) {
    return {
      ok: false,
      code: 'V4_UNKNOWN_NARRATION_ID',
      unknownNarIds,
      message: `Unknown narrationId(s) in audio patch: ${unknownNarIds.join(', ')}`,
      plan: nextPlan,
      changedBeatIds,
    };
  }
  const rebuilt = compileV4Plan(nextPlan, {
    ...options,
    prevTimeline,
    changedBeatIds,
  });
  return {
    ...rebuilt,
    plan: nextPlan,
    changedBeatIds,
  };
}

/**
 * Lexicographic Monotonic Snapshot Guard (v4.0):
 * Ranks (v1HardOk, editLocalityOk, activeLedgerPassCount, -independentFailedCount, zeroMajorCritical, -majorCriticalCount, -minorCount)
 */
export function scoreV4SnapshotLexicographic({
  v1HardOk,
  editLocalityOk = true,
  activeLedgerPassCount = 0,
  independentFailedCount = 0,
  majorCriticalCount = 0,
  minorCount = 0,
}) {
  return [
    v1HardOk ? 1 : 0,
    editLocalityOk ? 1 : 0,
    Number(activeLedgerPassCount),
    -Number(independentFailedCount),
    majorCriticalCount === 0 ? 1 : 0,
    -Number(majorCriticalCount),
    -Number(minorCount),
  ];
}

export function compareV4SnapshotsLexicographic(prevSnap, nextSnap) {
  const a = scoreV4SnapshotLexicographic(prevSnap);
  const b = scoreV4SnapshotLexicographic(nextSnap);
  const labels = [
    'v1HardOk',
    'editLocalityOk',
    'activeLedgerPassCount',
    'negIndependentFailed',
    'zeroMajorCritical',
    'negMajorCritical',
    'negMinorCount',
  ];
  for (let i = 0; i < a.length; i++) {
    if (b[i] > a[i]) {
      return { keep: 'next', improved: true, regressed: false, decidedBy: labels[i], prevScore: a, nextScore: b };
    }
    if (b[i] < a[i]) {
      return { keep: 'prev', improved: false, regressed: true, decidedBy: labels[i], prevScore: a, nextScore: b };
    }
  }
  return { keep: 'next', improved: false, regressed: false, decidedBy: 'tie', prevScore: a, nextScore: b };
}

/**
 * Hard Programmatic Closed-Loop Seal Gate (v4.1):
 * Prevents "half-v4" execution where a coder skips V2-Blind review or seals after a stale audit!
 */
export function verifySealGate({
  projectDir,
  v1Report,
  v2Audit = null,
  plan,
  localityReport = null,
  maxRepairRoundsReached = false,
  allowSkipV2ForUnitTest = false,
  finalMp4Path = null,
} = {}) {
  const errors = [];
  const checks = {
    liveDiskHashOk: false,
    planHashFresh: true,
    v1HardOk: false,
    v1HashFresh: false,
    v2Present: false,
    v2Valid: false,
    v2HashFresh: false,
    stopRuleSatisfied: false,
    localityOk: true,
    mp4Verified: true,
  };

  let projectHash = null;
  let direction = null;
  let directionMtimeMs = 0;
  if (projectDir) {
    const absDir = resolve(projectDir);
    const liveHash = computeLivePackagedHash(absDir);
    const dirJson = join(absDir, 'v4-direction.json');
    const projJson = join(absDir, 'project.json');
    if (existsSync(dirJson)) {
      direction = JSON.parse(readFileSync(dirJson, 'utf8'));
      directionMtimeMs = statSync(dirJson).mtimeMs;
      const stamped = direction.hashes?.project ?? null;
      if (stamped && stamped !== liveHash) {
        errors.push(`V4_SEAL_DISK_TAMPERED: Live packaged directory hash (${liveHash.slice(0, 12)}) != stamped v4-direction.json projectHash (${stamped.slice(0, 12)}) — re-package and re-verify after any edit!`);
      } else {
        checks.liveDiskHashOk = true;
      }
      projectHash = liveHash;
    } else if (existsSync(projJson)) {
      const p = JSON.parse(readFileSync(projJson, 'utf8'));
      const stamped = p.projectHash ?? null;
      if (stamped && stamped !== liveHash) {
        errors.push(`V4_SEAL_DISK_TAMPERED: Live packaged directory hash (${liveHash.slice(0, 12)}) != project.json projectHash (${stamped.slice(0, 12)})`);
      } else {
        checks.liveDiskHashOk = true;
      }
      projectHash = liveHash;
    } else {
      checks.liveDiskHashOk = true;
      projectHash = liveHash;
    }
  } else {
    checks.liveDiskHashOk = true;
  }

  // Verify --plan against packaged direction.hashes.plan (blocks passing Turn-1 plan.json to bypass Turn-2 gate!)
  if (plan && direction?.hashes?.plan) {
    const providedPlanHash = digest(JSON.stringify(plan));
    if (providedPlanHash !== direction.hashes.plan) {
      checks.planHashFresh = false;
      errors.push(`V4_SEAL_PLAN_MISMATCH: Provided plan hash (${providedPlanHash.slice(0, 12)}) != packaged direction.hashes.plan (${direction.hashes.plan.slice(0, 12)})`);
    }
  }
  const canonicalPlan = direction?.plan ?? plan;

  // 1. V1 Hard Axioms + Freshness Binding
  if (!v1Report || v1Report.ok !== true) {
    errors.push(`V1-Engine hard axioms did not pass (hardFailures=${v1Report?.hardFailures?.length ?? 'missing'})`);
  } else {
    checks.v1HardOk = true;
    if (projectHash && v1Report.projectHash && v1Report.projectHash !== projectHash) {
      errors.push(`V4_SEAL_V1_STALE_HASH: v1-report projectHash (${v1Report.projectHash.slice(0, 12)}) != current packaged projectHash (${projectHash.slice(0, 12)})`);
    } else if (projectHash && !v1Report.projectHash) {
      errors.push(`V4_SEAL_V1_HASH_MISSING: v1-report.json is missing projectHash="${projectHash}" — re-run v1-engine on the current package`);
    } else {
      checks.v1HashFresh = true;
    }
  }

  // 2. Mandatory Source-Blind V2 Audit (unless explicitly bypassed for offline unit testing)
  let v2Validation = null;
  let stopDecision = null;
  if (allowSkipV2ForUnitTest) {
    checks.v2Present = true;
    checks.v2Valid = true;
    checks.v2HashFresh = true;
    checks.stopRuleSatisfied = checks.v1HardOk;
  } else {
    if (!v2Audit || typeof v2Audit !== 'object') {
      errors.push('V4_SEAL_MISSING_V2_AUDIT: Delivery blocked — mandatory source-blind V2 audit JSON is missing');
    } else {
      checks.v2Present = true;
      v2Validation = validateV4BlindAudit(v2Audit, canonicalPlan);
      if (!v2Validation.ok) {
        errors.push(`V4_SEAL_INVALID_V2_AUDIT: ${v2Validation.errors.join('; ')}`);
      } else {
        checks.v2Valid = true;
      }
      if (projectHash) {
        if (!v2Audit.projectHash) {
          errors.push(`V4_SEAL_V2_HASH_MISSING: v2-audit.json must stamp projectHash="${projectHash}" from v2-blind-manifest.json`);
        } else if (v2Audit.projectHash !== projectHash) {
          errors.push(`V4_SEAL_V2_STALE_HASH: v2-audit projectHash (${v2Audit.projectHash.slice(0, 12)}) != current packaged projectHash (${projectHash.slice(0, 12)})`);
        } else {
          checks.v2HashFresh = true;
        }
      } else {
        checks.v2HashFresh = true;
      }
      stopDecision = shouldStopRepair({ v1Report, v2Validation, v2Audit });
      if (stopDecision.stop || maxRepairRoundsReached) {
        checks.stopRuleSatisfied = true;
      } else {
        errors.push(`V4_SEAL_UNRESOLVED_DEFECTS: V2 audit still has blocking defects (${stopDecision.reason}) — run V3-Surgical repair before sealing`);
      }
    }
  }

  // 3. Multi-Turn Edit-Locality Gate (for Turn > 1, cryptographically bound to current projectHash!)
  const turn = Number(canonicalPlan?.turn ?? 1);
  if (turn > 1) {
    if (!localityReport || localityReport.ok !== true) {
      checks.localityOk = false;
      errors.push(`V4_SEAL_LOCALITY_FAILED: Turn ${turn} requires passing prove-locality proof (violations=${localityReport?.violations?.length ?? 'missing'})`);
    } else if (projectHash) {
      if (localityReport.nextProjectHash !== projectHash) {
        checks.localityOk = false;
        errors.push(`V4_SEAL_LOCALITY_STALE: locality nextProjectHash (${String(localityReport.nextProjectHash || 'missing').slice(0, 12)}) != current projectHash (${projectHash.slice(0, 12)})`);
      } else if (!localityReport.prevProjectHash || localityReport.prevProjectHash === projectHash) {
        checks.localityOk = false;
        errors.push('V4_SEAL_LOCALITY_SELF_COMPARE: locality proof compared a project against itself (prevProjectHash === nextProjectHash)');
      }
      const totalBeats = canonicalPlan?.beats?.length ?? 0;
      const editedCount = localityReport.editedBeatIds?.length ?? 0;
      if (totalBeats > editedCount && Number(localityReport.untouchedBeatCount ?? 0) === 0) {
        checks.localityOk = false;
        errors.push('V4_SEAL_LOCALITY_VACUOUS: locality proof checked 0 untouched beats despite untouched beats existing in plan');
      }
    }
  }

  // 4. Optional Final MP4 ffprobe Delivery Verification (resolution, duration, audio stream, freshness)
  let mp4Probe = null;
  if (finalMp4Path && existsSync(resolve(finalMp4Path)) && direction?.plan?.delivery && direction?.timeline) {
    mp4Probe = probeMp4Delivery(finalMp4Path, {
      width: Number(direction.plan.delivery.width),
      height: Number(direction.plan.delivery.height),
      durationSec: Number(direction.timeline.durationSec),
      expectAudio: Boolean(direction.audioManifest?.active),
      minMtimeMs: directionMtimeMs ? directionMtimeMs - 2000 : 0,
    });
    if (!mp4Probe.ok) {
      checks.mp4Verified = false;
      errors.push(...mp4Probe.errors);
    }
  }

  return {
    ok: errors.length === 0,
    projectHash,
    turn,
    checks,
    stopDecision,
    mp4Probe,
    errors,
  };
}

/**
 * Probe a rendered MP4 via ffprobe and verify resolution, duration, audio presence, and freshness.
 */
export function probeMp4Delivery(mp4Path, { width = null, height = null, durationSec = null, expectAudio = false, minMtimeMs = 0 } = {}) {
  const absMp4 = resolve(mp4Path);
  const errors = [];
  if (!existsSync(absMp4)) {
    return { ok: false, errors: [`V4_SEAL_MP4_MISSING: ${absMp4}`] };
  }
  const st = statSync(absMp4);
  if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) {
    errors.push(`V4_SEAL_MP4_STALE: ${absMp4} predates current v4-direction.json (stale pre-repair MP4)`);
  }
  try {
    const pr = JSON.parse(
      execFf('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', absMp4], {
        encoding: 'utf8',
        timeout: 20000,
      })
    );
    const vs = (pr.streams || []).find(s => s.codec_type === 'video');
    const as = (pr.streams || []).find(s => s.codec_type === 'audio');
    if (!vs) {
      errors.push('V4_SEAL_MP4_NO_VIDEO: MP4 has no video stream');
    } else {
      const vw = Number(vs.width);
      const vh = Number(vs.height);
      if (width && vw !== width) errors.push(`V4_SEAL_MP4_DIMS: MP4 width ${vw} != expected ${width} (did you pass a 540p preview?)`);
      if (height && vh !== height) errors.push(`V4_SEAL_MP4_DIMS: MP4 height ${vh} != expected ${height}`);
    }
    const dur = Number(pr.format?.duration || vs?.duration || 0);
    if (durationSec && Math.abs(dur - durationSec) > 0.6) {
      errors.push(`V4_SEAL_MP4_DURATION: MP4 duration ${dur.toFixed(2)}s != timeline ${durationSec.toFixed(2)}s`);
    }
    if (expectAudio && !as) {
      errors.push('V4_SEAL_MP4_NO_AUDIO: Plan expects active audio but MP4 has no audio stream');
    }
    return {
      ok: errors.length === 0,
      width: vs ? Number(vs.width) : null,
      height: vs ? Number(vs.height) : null,
      durationSec: +dur.toFixed(3),
      hasAudio: Boolean(as),
      bytes: st.size,
      errors,
    };
  } catch (err) {
    return { ok: false, errors: [`V4_SEAL_MP4_PROBE_ERR: ${err?.message || err}`] };
  }
}

/**
 * Metered 1080p Final MP4 Renderer (v4.1): reuses plain content-hashed bundle cache (`--cacheDir`)
 * and returns exact `bundleMs`, `bundleCacheHit`, `framesRasterized`, and `totalMs` for `cost-ledger.json`!
 */
export async function renderV4FinalMp4(packagedDir, outMp4Path, { cacheDir = null, crf = 18, concurrency = 2 } = {}) {
  const absProj = resolve(packagedDir);
  const absOut = resolve(outMp4Path);
  mkdirSync(dirname(absOut), { recursive: true });
  const liveHash = computeLivePackagedHash(absProj);

  let bundleDir;
  let ownsBundleDir = true;
  if (cacheDir && liveHash) {
    mkdirSync(resolve(cacheDir), { recursive: true });
    bundleDir = join(resolve(cacheDir), `plain-${liveHash.slice(0, 20)}`);
    ownsBundleDir = false;
  } else {
    bundleDir = mkdtempSync(join(tmpdir(), 'c2v-v4-final-'));
  }

  const t0 = Date.now();
  let bundleMs = 0;
  let bundleCacheHit = false;
  const browser = await openBrowser('chrome', {
    browserExecutable: resolveChromePath(),
    chromiumOptions: { headless: true },
  });
  try {
    let serveUrl;
    if (!ownsBundleDir && existsSync(join(bundleDir, 'index.html'))) {
      serveUrl = bundleDir;
      bundleCacheHit = true;
    } else {
      mkdirSync(bundleDir, { recursive: true });
      const tb0 = Date.now();
      serveUrl = await bundle({
        entryPoint: join(absProj, 'entry.jsx'),
        rootDir: absProj,
        publicDir: existsSync(join(absProj, 'public')) ? join(absProj, 'public') : null,
        outDir: bundleDir,
        enableCaching: false,
        gitSource: null,
        webpackOverride: repoWebpackOverride,
      });
      bundleMs = Date.now() - tb0;
    }
    const comp = await selectComposition({ serveUrl, id: 'Main', puppeteerInstance: browser });
    await renderMedia({
      composition: comp,
      serveUrl,
      codec: 'h264',
      pixelFormat: 'yuv420p',
      audioCodec: 'aac',
      audioBitrate: '192k',
      crf,
      imageFormat: 'jpeg',
      jpegQuality: 95,
      scale: 1,
      concurrency,
      outputLocation: absOut,
      puppeteerInstance: browser,
    });
    return {
      ok: true,
      projectHash: liveHash,
      mp4Path: absOut,
      bytes: fileByteSize(absOut),
      timing: {
        totalMs: Date.now() - t0,
        bundleMs,
        bundleCacheHit,
        framesRasterized: Number(comp.durationInFrames ?? 0),
      },
    };
  } finally {
    await browser.close({ silent: true });
    if (ownsBundleDir) rmSync(bundleDir, { recursive: true, force: true });
  }
}

/**
 * Append a structured compute-accounting event to `<ledgerPath>` and return updated summary.
 */
export function appendCostLedger(ledgerPath, event = {}) {
  if (!ledgerPath) return null;
  const abs = resolve(ledgerPath);
  let data = { version: 'c2v-cost-ledger-v4.1', events: [] };
  if (existsSync(abs)) {
    try {
      const parsed = JSON.parse(readFileSync(abs, 'utf8'));
      if (Array.isArray(parsed?.events)) data = parsed;
    } catch {}
  }
  data.events.push({ ts: new Date().toISOString(), ...event });
  data.summary = summarizeCostEvents(data.events);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, JSON.stringify(data, null, 2), 'utf8');
  return data.summary;
}

export function summarizeCostEvents(events = []) {
  let totalWallMs = 0;
  let bundleCount = 0;
  let bundleCacheHits = 0;
  let totalBundleMs = 0;
  let framesRasterized = 0;
  let previewRenders = 0;
  let finalRenders = 0;
  let ttsSynthesized = 0;
  let ttsCacheHits = 0;
  const byCommand = {};

  for (const e of events) {
    const cmd = e.cmd || 'unknown';
    byCommand[cmd] = (byCommand[cmd] || 0) + 1;
    totalWallMs += Number(e.wallMs || 0);
    totalBundleMs += Number(e.bundleMs || 0);
    if (e.bundled) bundleCount++;
    if (e.bundleCacheHit) bundleCacheHits++;
    framesRasterized += Number(e.framesRasterized || 0);
    previewRenders += Number(e.previewRenders || 0);
    finalRenders += Number(e.finalRenders || 0);
    ttsSynthesized += Number(e.ttsSynthesized || 0);
    ttsCacheHits += Number(e.ttsCacheHits || 0);
  }
  return {
    eventCount: events.length,
    byCommand,
    totalWallSec: +(totalWallMs / 1000).toFixed(2),
    bundleCount,
    bundleCacheHits,
    totalBundleSec: +(totalBundleMs / 1000).toFixed(2),
    framesRasterized,
    previewRenders,
    finalRenders,
    ttsSynthesized,
    ttsCacheHits,
  };
}

export function sha256FileHex(filePath) {
  return createHash('sha256').update(readFileSync(resolve(filePath))).digest('hex');
}

export function fileByteSize(filePath) {
  return statSync(resolve(filePath)).size;
}
