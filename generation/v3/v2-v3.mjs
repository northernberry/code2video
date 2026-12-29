// Code2Video v3.0: V2 Source-Blind Oracle Pack Builder + V3 Overview+Detail Surgical Refinement
// & Lexicographic Monotonic Snapshot Guard.
//
// Core guarantees:
// 1. V2-Blind receives strictly { raw prompt, contract, rendered media (preview MP4 + 18-frame keygrids), V1 witness frames }
//    — ZERO source code access, and independently derives brief obligations to prevent single-LLM common-mode omissions!
// 2. V3-Surgical unlocks ALL cross-layer defects (code_module | audio_clip | timing_constraint), eliminating v2's advisoryNonL3 trap:
//    - audio_clip: incremental single-clip TTS re-synthesis + integer-frame STN L1 minimal-perturbation re-solve
//    - code_module: Overview (keygrids) + Detail (1080p zoomed crop for static defects OR 5-frame temporal strip for dynamic defects)
// 3. Lexicographic Monotonic Guard: strictly ranks (v1Pass, p0PassCount, zeroMajor, -majorCount, -minorCount)
//    so a repair round NEVER regresses a previously better snapshot!

import { bundle } from '@remotion/bundler';
import { openBrowser, renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFf } from '../../src/ffbin.mjs';
import { repoWebpackOverride, resolveChromePath } from '../rig/verify/v1-whitebox.mjs';
import { buildV3AudioAndTimeline } from './contract.mjs';

const VALID_ARTIFACTS = new Set(['code_module', 'audio_clip', 'timing_constraint']);
const VALID_KINDS = new Set(['static', 'dynamic']);
const VALID_SEVS = new Set(['critical', 'major', 'minor']);

/**
 * Render non-overlapping 2x(3x3) 18-frame PNG keygrids from an MP4 using headless Chromium canvas.
 */
export async function renderKeyGrids18(mp4Path, outDir, prefix = 'keygrid') {
  mkdirSync(outDir, { recursive: true });
  const pr = JSON.parse(
    execFf('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', mp4Path], {
      encoding: 'utf8',
      timeout: 20000,
    })
  );
  const vs = (pr.streams || []).find(s => s.codec_type === 'video');
  const dur = Number(pr.format?.duration || vs?.duration || 1);
  const vw = Number(vs?.width || 1920);
  const vh = Number(vs?.height || 1080);
  const rParts = String(vs?.avg_frame_rate || '30/1').split('/').map(Number);
  const fpsVal = rParts[1] ? rParts[0] / rParts[1] : 30;
  const maxSafeT = Math.max(0, dur - 2 / Math.max(1, fpsVal));

  const cellW = vw >= vh ? 640 : 360;
  const cellH = Math.round((cellW * vh) / vw);
  const headerH = 28;
  const times = Array.from({ length: 18 }, (_, i) =>
    +Math.min(maxSafeT, dur * (0.02 + (i * 0.96) / 17)).toFixed(3)
  );

  const tmp = mkdtempSync(join(tmpdir(), 'c2v-v3-kg-'));
  const outputs = [];
  try {
    const dataUrls = [];
    for (let i = 0; i < times.length; i++) {
      const p = join(tmp, `f${i}.png`);
      execFf('ffmpeg', ['-y', '-v', 'error', '-ss', String(times[i]), '-i', mp4Path, '-vf', `scale=${cellW}:${cellH}`, '-frames:v', '1', '-update', '1', p], { timeout: 30000 });
      if (!existsSync(p)) {
        execFf('ffmpeg', ['-y', '-v', 'error', '-i', mp4Path, '-ss', String(times[i]), '-vf', `scale=${cellW}:${cellH}`, '-frames:v', '1', '-update', '1', p], { timeout: 30000 });
      }
      dataUrls.push({ idx: i + 1, t: times[i], frame: Math.round(times[i] * fpsVal), url: 'data:image/png;base64,' + readFileSync(p).toString('base64') });
    }

    const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
    try {
      const page = await browser.newPage();
      for (let g = 0; g < 2; g++) {
        const chunk = dataUrls.slice(g * 9, g * 9 + 9);
        const b64 = await page.evaluate(async ({ items, W, H, HH }) => {
          const c = document.createElement('canvas');
          c.width = 3 * W;
          c.height = 3 * (H + HH);
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#0d1117';
          ctx.fillRect(0, 0, c.width, c.height);
          for (let i = 0; i < items.length; i++) {
            const img = new Image();
            img.src = items[i].url;
            await img.decode();
            const x = (i % 3) * W;
            const y = Math.floor(i / 3) * (H + HH);
            ctx.fillStyle = '#161b22';
            ctx.fillRect(x, y, W, HH);
            ctx.fillStyle = '#58f2b8';
            ctx.font = 'bold 14px monospace';
            ctx.fillText(`#${items[i].idx}/18 | t=${items[i].t.toFixed(2)}s (f${items[i].frame})`, x + 10, y + 19);
            ctx.drawImage(img, x, y + HH, W, H);
          }
          return c.toDataURL('image/png').split(',')[1];
        }, { items: chunk, W: cellW, H: cellH, HH: headerH });
        const outPng = join(outDir, `${prefix}-${g + 1}.png`);
        writeFileSync(outPng, Buffer.from(b64, 'base64'));
        outputs.push(outPng);
      }
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return outputs;
}

/**
 * Extract Overview+Detail evidence for V3-Surgical from a rendered MP4:
 *  - static defect -> full-frame PNG + zoomed crop PNG if cropBox given
 *  - dynamic defect -> 5-frame consecutive temporal strip PNG (frame-2 .. frame+2)
 */
export async function extractV3DetailEvidence(
  mp4Path,
  defects,
  outDir,
  { maxDefects = 4, stageWidth = null, stageHeight = null, packagedDir = null } = {}
) {
  mkdirSync(outDir, { recursive: true });
  const pr = JSON.parse(
    execFf('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', mp4Path], {
      encoding: 'utf8',
      timeout: 20000,
    })
  );
  const vs = (pr.streams || []).find(s => s.codec_type === 'video');
  const dur = Number(pr.format?.duration || vs?.duration || 1);
  const vw = Number(vs?.width || 1920);
  const vh = Number(vs?.height || 1080);
  // P0-3 fix: Normalize cropBox against logical STAGE coordinates (e.g. 1920x1080), NEVER half-res MP4 pixels!
  let normW = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : vw;
  let normH = Number.isFinite(stageHeight) && stageHeight > 0 ? stageHeight : vh;
  if (packagedDir && existsSync(join(packagedDir, 'v3-direction.json'))) {
    const dirMeta = JSON.parse(readFileSync(join(packagedDir, 'v3-direction.json'), 'utf8'));
    normW = Number(dirMeta?.contract?.delivery?.width || normW);
    normH = Number(dirMeta?.contract?.delivery?.height || normH);
  }
  const rParts = String(vs?.avg_frame_rate || '30/1').split('/').map(Number);
  const fps = rParts[1] ? rParts[0] / rParts[1] : 30;
  const maxSafeT = Math.max(0, dur - 2 / Math.max(1, fps));

  const sevRank = { critical: 0, major: 1, minor: 2 };
  const visualDefects = (defects ?? [])
    .filter(d => d.artifact === 'code_module' || d.artifact === 'timing_constraint')
    .sort((a, b) => (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3))
    .slice(0, maxDefects);

  const extracted = [];
  if (!visualDefects.length) return extracted;

  // Optional 1080p full-res lossless renderStill session when packagedDir is supplied for static defects!
  let remotionStillCtx = null;
  const hasStatic = visualDefects.some(d => d.kind !== 'dynamic');
  if (hasStatic && packagedDir && existsSync(join(packagedDir, 'entry.jsx'))) {
    const bDir = mkdtempSync(join(tmpdir(), 'c2v-v3-still-'));
    const rBrowser = await openBrowser('chrome', {
      browserExecutable: resolveChromePath(),
      chromiumOptions: { headless: true },
    });
    const serveUrl = await bundle({
      entryPoint: join(packagedDir, 'entry.jsx'),
      rootDir: packagedDir,
      publicDir: existsSync(join(packagedDir, 'public')) ? join(packagedDir, 'public') : null,
      outDir: bDir,
      enableCaching: false,
      gitSource: null,
      webpackOverride: repoWebpackOverride,
    });
    const comp = await selectComposition({ serveUrl, id: 'Main', puppeteerInstance: rBrowser });
    remotionStillCtx = { bDir, rBrowser, serveUrl, comp };
  }

  const tmp = mkdtempSync(join(tmpdir(), 'c2v-v3-det-'));
  const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
  try {
    const page = await browser.newPage();
    for (let di = 0; di < visualDefects.length; di++) {
      const def = visualDefects[di];
      const anchorF = Array.isArray(def.frames) && Number.isFinite(def.frames[0]) ? def.frames[0] : 0;
      const isDynamic = def.kind === 'dynamic';

      if (isDynamic) {
        const offsets = [-2, -1, 0, 1, 2];
        const tileW = vw >= vh ? 420 : 270;
        const tileH = Math.round((tileW * vh) / vw);
        const frames = [];
        for (const off of offsets) {
          const f = Math.max(0, anchorF + off);
          const t = Math.min(maxSafeT, f / fps);
          const p = join(tmp, `d${di}_o${off}.png`);
          execFf('ffmpeg', ['-y', '-v', 'error', '-ss', String(t.toFixed(4)), '-i', mp4Path, '-vf', `scale=${tileW}:${tileH}`, '-frames:v', '1', '-update', '1', p], { timeout: 25000 });
          if (existsSync(p)) {
            frames.push({ f, t, url: 'data:image/png;base64,' + readFileSync(p).toString('base64') });
          }
        }
        if (frames.length) {
          const b64 = await page.evaluate(async ({ items, W, H }) => {
            const HH = 26;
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
              ctx.fillStyle = '#161b22';
              ctx.fillRect(i * W, 0, W, HH);
              ctx.fillStyle = '#f8c555';
              ctx.font = 'bold 13px monospace';
              ctx.fillText(`f${items[i].f} (${items[i].t.toFixed(2)}s)`, i * W + 8, 18);
              ctx.drawImage(img, i * W, HH, W, H);
            }
            return c.toDataURL('image/png').split(',')[1];
          }, { items: frames, W: tileW, H: tileH });
          const outPng = join(outDir, `defect-${String(di + 1).padStart(2, '0')}-strip.png`);
          writeFileSync(outPng, Buffer.from(b64, 'base64'));
          extracted.push({ defectId: def.id ?? `D${di + 1}`, kind: 'dynamic_strip', frame: anchorF, path: outPng });
        }
      } else {
        const outPng = join(outDir, `defect-${String(di + 1).padStart(2, '0')}-frame.png`);
        if (remotionStillCtx) {
          const clampedF = Math.max(0, Math.min(remotionStillCtx.comp.durationInFrames - 1, Math.round(anchorF)));
          await renderStill({
            composition: remotionStillCtx.comp,
            serveUrl: remotionStillCtx.serveUrl,
            frame: clampedF,
            imageFormat: 'png',
            scale: 1,
            output: outPng,
            puppeteerInstance: remotionStillCtx.rBrowser,
          });
        } else {
          const t = Math.min(maxSafeT, anchorF / fps);
          execFf('ffmpeg', ['-y', '-v', 'error', '-ss', String(t.toFixed(4)), '-i', mp4Path, '-frames:v', '1', '-update', '1', outPng], { timeout: 25000 });
        }
        let cropPath = null;
        if (Array.isArray(def.cropBox) && def.cropBox.length === 4 && existsSync(outPng)) {
          const [cx, cy, cw, ch] = def.cropBox.map(Number);
          if (cw > 8 && ch > 8) {
            const url = 'data:image/png;base64,' + readFileSync(outPng).toString('base64');
            const b64 = await page.evaluate(async ({ src, x, y, w, h, W, H }) => {
              const img = new Image();
              img.src = src;
              await img.decode();
              const rx = Math.max(0, Math.min(img.width - 1, Math.round((x / W) * img.width)));
              const ry = Math.max(0, Math.min(img.height - 1, Math.round((y / H) * img.height)));
              const rw = Math.max(16, Math.min(img.width - rx, Math.round((w / W) * img.width)));
              const rh = Math.max(16, Math.min(img.height - ry, Math.round((h / H) * img.height)));
              const c = document.createElement('canvas');
              c.width = rw;
              c.height = rh;
              c.getContext('2d').drawImage(img, rx, ry, rw, rh, 0, 0, rw, rh);
              return c.toDataURL('image/png').split(',')[1];
            }, { src: url, x: cx, y: cy, w: cw, h: ch, W: normW, H: normH });
            cropPath = join(outDir, `defect-${String(di + 1).padStart(2, '0')}-crop.png`);
            writeFileSync(cropPath, Buffer.from(b64, 'base64'));
          }
        }
        extracted.push({
          defectId: def.id ?? `D${di + 1}`,
          kind: 'static_frame',
          nativeFullRes: Boolean(remotionStillCtx),
          frame: anchorF,
          path: cropPath || outPng,
          fullFramePath: outPng,
        });
      }
    }
  } finally {
    await browser.close();
    if (remotionStillCtx) {
      await remotionStillCtx.rBrowser.close({ silent: true });
      rmSync(remotionStillCtx.bDir, { recursive: true, force: true });
    }
    rmSync(tmp, { recursive: true, force: true });
  }
  return extracted;
}

/**
 * Build source-blind V2 evidence pack: preview MP4 + 18-frame keygrids + witness frames + manifest (ZERO source code!).
 */
export async function buildV2BlindPack(projectDir, rawPromptText, v1Report, outDir, { scale = 0.5 } = {}) {
  mkdirSync(outDir, { recursive: true });
  const direction = JSON.parse(readFileSync(join(projectDir, 'v3-direction.json'), 'utf8'));
  const previewMp4 = join(outDir, 'preview.mp4');

  const bundleDir = mkdtempSync(join(tmpdir(), 'c2v-v3-v2b-'));
  const browser = await openBrowser('chrome', {
    browserExecutable: resolveChromePath(),
    chromiumOptions: { headless: true },
  });
  try {
    const serveUrl = await bundle({
      entryPoint: join(projectDir, 'entry.jsx'),
      rootDir: projectDir,
      publicDir: existsSync(join(projectDir, 'public')) ? join(projectDir, 'public') : null,
      outDir: bundleDir,
      enableCaching: false,
      gitSource: null,
      webpackOverride: repoWebpackOverride,
    });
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
  } finally {
    await browser.close({ silent: true });
    rmSync(bundleDir, { recursive: true, force: true });
  }

  const keygrids = await renderKeyGrids18(previewMp4, outDir, 'keygrid');

  // Extract up to 4 worst-margin witness frames (sorted by ascending robustness!) forwarded from V1-Monitor
  const witnessDir = join(outDir, 'witness');
  mkdirSync(witnessDir, { recursive: true });
  const witnessEntries = [];
  const fps = direction.timeline.fps;
  const maxSafeT = Math.max(0, direction.timeline.durationSec - 2 / fps);
  const sortedWitnesses = [...(v1Report?.witnessFrames ?? [])].sort((a, b) => (a.robustness ?? 0) - (b.robustness ?? 0));
  for (const w of sortedWitnesses.slice(0, 4)) {
    const t = Math.min(maxSafeT, w.frame / fps);
    const pngPath = join(witnessDir, `witness_f${String(w.frame).padStart(4, '0')}.png`);
    execFf('ffmpeg', ['-y', '-v', 'error', '-ss', String(t.toFixed(4)), '-i', previewMp4, '-frames:v', '1', '-update', '1', pngPath], { timeout: 20000 });
    if (existsSync(pngPath)) {
      witnessEntries.push({ clauseId: w.clauseId, frame: w.frame, sec: w.sec, png: `witness/witness_f${String(w.frame).padStart(4, '0')}.png` });
    }
  }

  const manifest = {
    version: 'c2v-v2-blind-manifest-v3',
    sourceCodeIncluded: false,
    rawBrief: rawPromptText,
    delivery: direction.contract.delivery,
    hasAudio: Boolean(direction.audioManifest?.active),
    durationSec: direction.timeline.durationSec,
    fps,
    beats: direction.timeline.beats,
    p0Obligations: (direction.contract.obligations ?? []).filter(o => o.priority === 'P0').map(o => ({
      id: o.id, quote: o.quote, modalities: o.modalities, beatIds: o.beatIds ?? [],
    })),
    p1AdvisoryCommitments: (direction.contract.obligations ?? []).filter(o => o.priority === 'P1').map(o => ({
      id: o.id, supportsP0: o.supportsP0, summary: o.summary, beatIds: o.beatIds ?? [],
    })),
    media: {
      previewMp4: 'preview.mp4',
      keygrids: keygrids.map(k => k.replace(outDir + '/', '')),
      witnessFrames: witnessEntries,
    },
  };
  const manifestPath = join(outDir, 'v2-blind-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { ok: true, outDir, manifestPath, previewMp4, keygrids, witnessEntries };
}

/**
 * Validate V2-Blind audit JSON: ensures independent brief obligation extraction + 1-to-1 P0 coverage + valid defect schema.
 */
export function validateV2BlindAudit(audit, contract) {
  const errors = [];
  if (!audit || typeof audit !== 'object') {
    return { ok: false, errors: ['V2 audit must be a JSON object'] };
  }
  if (!['pass', 'fail'].includes(audit.verdict)) {
    errors.push(`Invalid verdict "${audit.verdict}" (expected "pass" or "fail")`);
  }
  if (!Array.isArray(audit.independentBriefObligations) || audit.independentBriefObligations.length === 0) {
    errors.push('independentBriefObligations[] must be non-empty (V2 must independently derive obligations from raw prompt)');
  }
  const matrix = Array.isArray(audit.obligationMatrix) ? audit.obligationMatrix : [];
  const seenIds = new Set(matrix.map(m => m?.id));
  const p0Ids = new Set((contract?.obligations ?? []).filter(o => o.priority === 'P0').map(o => o.id));
  for (const id of p0Ids) {
    if (!seenIds.has(id)) errors.push(`obligationMatrix missing contract P0 "${id}"`);
  }
  const unmatchedIndIds = new Set(
    (audit.independentBriefObligations ?? [])
      .filter(io => io && (io.matchedContractP0 === null || io.matchedContractP0 === undefined))
      .map(io => io.id)
      .filter(Boolean)
  );
  for (const iid of unmatchedIndIds) {
    if (!seenIds.has(iid)) errors.push(`obligationMatrix missing unmatched independent obligation "${iid}"`);
  }
  for (const m of matrix) {
    if (!m || !['pass', 'fail'].includes(m.status)) {
      errors.push(`obligationMatrix item "${m?.id}" has invalid status "${m?.status}"`);
    }
  }
  const defects = Array.isArray(audit.defects) ? audit.defects : [];
  let majorOrCrit = 0;
  for (let i = 0; i < defects.length; i++) {
    const d = defects[i];
    if (!VALID_SEVS.has(d?.severity)) errors.push(`defects[${i}] invalid severity "${d?.severity}"`);
    if (!VALID_ARTIFACTS.has(d?.artifact)) errors.push(`defects[${i}] invalid artifact "${d?.artifact}"`);
    if (!VALID_KINDS.has(d?.kind)) errors.push(`defects[${i}] invalid kind "${d?.kind}"`);
    if (!d?.observation || !d?.expected) errors.push(`defects[${i}] missing observation or expected`);
    if (d?.severity === 'critical' || d?.severity === 'major') majorOrCrit++;
  }
  const contractP0Passed = matrix.filter(m => m.status === 'pass' && p0Ids.has(m.id)).length;
  const contractP0Failed = matrix.filter(m => m.status === 'fail' && p0Ids.has(m.id)).length;
  const independentFailed = matrix.filter(m => m.status === 'fail' && !p0Ids.has(m.id)).length;
  const anyObligationFailed = contractP0Failed + independentFailed;
  if (audit.verdict === 'pass' && (majorOrCrit > 0 || anyObligationFailed > 0)) {
    errors.push(`verdict cannot be "pass" with ${anyObligationFailed} failed obligation(s) and ${majorOrCrit} major/critical defect(s)`);
  }
  return {
    ok: errors.length === 0,
    errors,
    stats: {
      contractP0Passed,
      contractP0Failed,
      independentFailed,
      p0Passed: contractP0Passed,
      p0Failed: contractP0Failed + independentFailed,
      independentCount: audit.independentBriefObligations?.length ?? 0,
      majorCriticalCount: majorOrCrit,
      minorCount: defects.filter(d => d.severity === 'minor').length,
    },
  };
}

/**
 * Route ALL actionable findings (zero advisoryNonL3 lockouts!) into surgical artifact buckets.
 */
export function routeV3SurgicalActions(v2Audit) {
  const defects = Array.isArray(v2Audit?.defects) ? v2Audit.defects : [];
  const failedObligations = (v2Audit?.obligationMatrix ?? []).filter(m => m.status === 'fail');
  const buckets = { audio_clip: [], timing_constraint: [], code_module: [] };
  for (const d of defects) {
    if (buckets[d.artifact]) buckets[d.artifact].push(d);
    else buckets.code_module.push(d);
  }
  const needsRepair = failedObligations.length > 0 || defects.length > 0;
  return {
    needsRepair,
    failedObligations,
    buckets,
    hasAudioPatches: buckets.audio_clip.length > 0,
    hasTimingPatches: buckets.timing_constraint.length > 0,
    hasCodePatches: buckets.code_module.length > 0,
  };
}

/**
 * Incremental single-clip audio repair: modifies ONLY named narration text(s) in contract,
 * reuses cached unchanged WAVs, re-solves integer-frame STN with distance-weighted L1 minimal perturbation,
 * and outputs fresh timeline + deterministic mix.wav!
 */
export function applyIncrementalAudioRepair(contract, prevTimeline, narrationEdits, options = {}) {
  const nextContract = structuredClone(contract);
  const editKeys = Object.keys(narrationEdits ?? {});
  const foundKeys = new Set();
  const changedBeatIds = [];
  for (const b of nextContract.beats ?? []) {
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
      code: 'C2V_V3_UNKNOWN_NARRATION_ID',
      unknownNarIds,
      message: `Unknown narrationId(s) in audio patch: ${unknownNarIds.join(', ')}`,
      contract: nextContract,
      changedBeatIds,
    };
  }
  const rebuilt = buildV3AudioAndTimeline(nextContract, {
    ...options,
    prevTimeline,
    changedBeatIds,
  });
  return {
    ...rebuilt,
    contract: nextContract,
    changedBeatIds,
  };
}

/**
 * Lexicographic Monotonic Snapshot Guard (Opus 5.5 §1 & §4, P1-4 denominator-drift fix):
 * Strictly ranks snapshots by fixed-denominator tuple:
 *   (v1Pass, contractP0PassCount, -independentFailedCount, zeroMajorCritical, -majorCriticalCount, -minorCount)
 */
export function scoreSnapshotLexicographic({
  v1Ok,
  contractP0PassCount,
  p0PassCount,
  independentFailedCount = 0,
  majorCriticalCount,
  minorCount,
}) {
  return [
    v1Ok ? 1 : 0,
    Number(contractP0PassCount ?? p0PassCount ?? 0),
    -Number(independentFailedCount ?? 0),
    majorCriticalCount === 0 ? 1 : 0,
    -Number(majorCriticalCount ?? 0),
    -Number(minorCount ?? 0),
  ];
}

export function compareSnapshotsLexicographic(prevSnap, nextSnap) {
  const a = scoreSnapshotLexicographic(prevSnap);
  const b = scoreSnapshotLexicographic(nextSnap);
  const labels = ['v1Pass', 'contractP0PassCount', 'negIndependentFailed', 'zeroMajorCritical', 'negMajorCritical', 'negMinorCount'];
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
