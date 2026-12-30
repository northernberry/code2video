// Code2Video v5 Step 3 — AI-Native Diffusion Model Tooling (Levels 1-4)
// Enforces the three anti-drift constraints from v5-ai-native-method.md:
//   1. Text-Free Diffusion Rule (prompt negative guards + real tesseract.js OCR verification)
//   2. Content-Addressed Asset Cache (sha256 of level/model/seed/prompt/controlImageHash/palette -> zero drift across turns)
//   3. Boundary & Alpha Fusion (Level 2 RGBA flood-fill/chroma extraction + edge-purity check; Level 4 fail-closed & seam check)

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createWorker } from 'tesseract.js';
import { decodePngRgba } from '../v3/v1-monitor.mjs';
import { resolveMediaTools } from './media-utils.mjs';
import { analyzeTemporalSignal } from './temporal-signal.mjs';

export const DIFFUSION_CACHE_VERSION = 'c2v-diffusion-cache-v5';
export const TEXT_FREE_SUFFIX =
  'STRICTLY NO text, NO letters, NO numbers, NO dates, NO typography, NO captions, NO speech-bubble words, NO watermarks, and NO logos anywhere in the image.';

// ============================================================================
// Pure-Node RGBA PNG Encoder (for Level-2 alpha extraction & test synthesis)
// ============================================================================
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodePngRgba(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function ensurePngBuffer(imagePath) {
  const raw = readFileSync(imagePath);
  if (raw.length >= 8 && raw.readUInt32BE(0) === 0x89504e47) return raw;
  // Convert JPEG/WebP/etc. to PNG via Remotion bundled ffmpeg
  const { ffmpeg, env } = resolveMediaTools();
  const res = spawnSync(
    ffmpeg,
    ['-v', 'error', '-i', imagePath, '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
    { env, maxBuffer: 64 * 1024 * 1024 }
  );
  if (res.status !== 0) {
    throw new Error(`Failed to convert image to PNG (${imagePath}): ${res.stderr?.toString('utf8')}`);
  }
  return res.stdout;
}

// ============================================================================
// Content-Addressed Deterministic Asset Cache
// ============================================================================
export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/**
 * Enforces Text-Free Diffusion Rule + optional global palette/lighting inheritance.
 */
export function buildTextFreePrompt({
  prompt,
  palette = null,
  lighting = null,
  level = 'L1',
  backdropHint = null,
}) {
  const parts = [String(prompt || '').trim()];
  if (palette) parts.push(`Global color palette constraint: ${Array.isArray(palette) ? palette.join(', ') : palette}.`);
  if (lighting) parts.push(`Consistent lighting direction and mood: ${lighting}.`);
  if (level === 'L2' && backdropHint) {
    parts.push(`Isolated single subject centered on a completely flat uniform ${backdropHint} background with clean crisp silhouette and no floor shadow.`);
  }
  if (level === 'L3') {
    parts.push('Preserve the exact spatial layout, horizon line, object positions, scale, and silhouettes of the reference layout blueprint while transforming only the artistic medium, brushwork, and surface texture.');
  }
  parts.push(TEXT_FREE_SUFFIX);
  return parts.filter(Boolean).join(' ');
}

/**
 * Compute deterministic content-addressed key over generation parameters AND exact control image bytes.
 */
export function computeAssetKey(spec) {
  let controlImageHash = spec.controlImageHash || null;
  if (!controlImageHash && spec.controlImagePath && existsSync(spec.controlImagePath)) {
    controlImageHash = sha256File(spec.controlImagePath);
  }
  // Canonicalize prompt identically whether caller passed raw spec.json OR prepareDiffusionRequest().spec!
  const rawPrompt = String(spec.prompt || '').trim();
  const normalizedPrompt = rawPrompt.includes(TEXT_FREE_SUFFIX)
    ? rawPrompt
    : buildTextFreePrompt({
        prompt: rawPrompt,
        palette: spec.palette || null,
        lighting: spec.lighting || null,
        level: spec.level || 'L1',
        backdropHint: (spec.level || 'L1') === 'L2' ? (spec.backdropHint || 'pure chroma green (#00FF00)') : null,
      });
  const canonicalSpec = {
    level: spec.level || 'L1',
    provider: spec.provider || 'nano-banana',
    model: spec.model || 'default',
    seed: spec.seed ?? 0,
    prompt: normalizedPrompt,
    negativePrompt: String(spec.negativePrompt || TEXT_FREE_SUFFIX).trim(),
    controlImageHash,
    width: spec.width || 1920,
    height: spec.height || 1080,
    palette: spec.palette || null,
    lighting: spec.lighting || null,
    extractAlpha: spec.extractAlpha || null,
  };
  return {
    assetKey: sha256Buffer(Buffer.from(canonicalJson(canonicalSpec), 'utf8')).slice(0, 24),
    controlImageHash,
    canonicalSpec,
  };
}

export function loadAssetCache(cacheDir) {
  const manifestPath = join(resolve(cacheDir), 'asset-cache.json');
  if (!existsSync(manifestPath)) {
    return { version: DIFFUSION_CACHE_VERSION, byAssetKey: {}, byLogicalId: {} };
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

export function saveAssetCache(cacheDir, cache) {
  const absDir = resolve(cacheDir);
  mkdirSync(absDir, { recursive: true });
  const manifestPath = join(absDir, 'asset-cache.json');
  writeFileSync(manifestPath, JSON.stringify(cache, null, 2), 'utf8');
  return manifestPath;
}

export function lookupCachedAsset(cacheDir, specOrKey) {
  const cache = loadAssetCache(cacheDir);
  const key = typeof specOrKey === 'string' ? specOrKey : computeAssetKey(specOrKey).assetKey;
  const rec = cache.byAssetKey?.[key];
  if (!rec || !rec.filePath || !existsSync(rec.filePath)) {
    return { hit: false, assetKey: key, record: null };
  }
  const liveSha = sha256File(rec.filePath);
  if (liveSha !== rec.fileSha256) {
    return { hit: false, assetKey: key, record: null, reason: 'CORRUPTED_OR_MODIFIED_CACHE_FILE' };
  }
  return { hit: true, assetKey: key, record: rec };
}

// ============================================================================
// Constraint 1: Real OCR Text-Free Diffusion Guard (tesseract.js)
// ============================================================================
let _ocrWorkers = new Map();
let _ocrQueue = Promise.resolve();

async function getOcrWorker(lang = 'eng') {
  const key = String(lang || 'eng').trim() || 'eng';
  if (!_ocrWorkers.has(key)) {
    _ocrWorkers.set(key, createWorker(key, 1, { logger: () => {} }));
  }
  return _ocrWorkers.get(key);
}

export async function closeOcrWorker() {
  await _ocrQueue.catch(() => {});
  for (const [, p] of _ocrWorkers.entries()) {
    try {
      const w = await p;
      await w.terminate();
    } catch {
      // ignore close errors
    }
  }
  _ocrWorkers.clear();
}

/**
 * Scan a diffusion-generated image for unintended baked-in text/gibberish using tesseract.js.
 * Serialized through a mutex queue so concurrent Promise.all callers never race on stateful workers.
 * Catches general >=minWordLen words (>=minConfidence) and high-confidence 2-char alphanumeric code tokens (>=85% conf).
 */
export function checkImageTextLeak(imagePath, { minConfidence = 68, minWordLen = 3, maxAllowedWords = 0, lang = 'eng' } = {}) {
  const run = async () => {
    const pngBuf = ensurePngBuffer(imagePath);
    const worker = await getOcrWorker(lang);
    const res = await worker.recognize(pngBuf, {}, { blocks: true });

    const words = [];
    for (const block of res?.data?.blocks || []) {
      for (const para of block.paragraphs || []) {
        for (const line of para.lines || []) {
          for (const w of line.words || []) {
            const cleaned = String(w.text || '').replace(/[^\p{L}\p{N}]/gu, '');
            const conf = Number(w.confidence || 0);
            const isShortAlnumCode = cleaned.length === 2 && conf >= 85 && (/^([A-Z]\d|\d[A-Z])$/i.test(cleaned));
            if ((cleaned.length >= minWordLen && conf >= minConfidence) || isShortAlnumCode) {
              words.push({
                text: cleaned,
                confidence: Number(conf.toFixed(1)),
                bbox: w.bbox || null,
              });
            }
          }
        }
      }
    }
    if (words.length === 0 && Number(res?.data?.confidence || 0) >= minConfidence) {
      const rawTokens = String(res?.data?.text || '')
        .split(/\s+/)
        .map((s) => s.replace(/[^\p{L}\p{N}]/gu, ''))
        .filter((s) => s.length >= minWordLen);
      for (const tok of rawTokens) {
        words.push({ text: tok, confidence: Number(Number(res.data.confidence).toFixed(1)), bbox: null });
      }
    }

    return {
      clean: words.length <= maxAllowedWords,
      lang,
      leakedWords: words,
      leakedWordCount: words.length,
      meanConfidence: Number(Number(res?.data?.confidence || 0).toFixed(1)),
    };
  };
  const task = _ocrQueue.then(run, run);
  _ocrQueue = task.catch(() => {});
  return task;
}

// ============================================================================
// Level 2: Real Pixel-Level Solid/Chroma Backdrop -> True RGBA Transparent PNG
// ============================================================================
/**
 * Edge-connected flood-fill backdrop removal with smooth alpha feathering + spill suppression,
 * plus enclosed high-saturation chroma-hole removal (so closed loops between arms/legs on pure
 * chroma green/magenta/blue screens do not retain solid backdrop patches, while non-chroma
 * backdrops such as white/gray never punch interior subject highlights).
 */
export function removeSolidBackdropToRgbaPng(
  srcImagePath,
  outPngPath,
  { keyMode = 'auto', tolerance = 46, feather = 22, removeInteriorChromaHoles = true } = {}
) {
  const pngBuf = ensurePngBuffer(srcImagePath);
  const { width, height, rgba } = decodePngRgba(pngBuf);
  const out = new Uint8Array(rgba);

  // Determine key RGB color
  let keyRgb;
  if (Array.isArray(keyMode) && keyMode.length === 3) {
    keyRgb = keyMode;
  } else if (keyMode === 'green') {
    keyRgb = [0, 255, 0];
  } else if (keyMode === 'magenta') {
    keyRgb = [255, 0, 255];
  } else if (keyMode === 'white') {
    keyRgb = [255, 255, 255];
  } else {
    // Auto-sample 4 corners (3x3 patches) and take median RGB
    const corners = [
      [1, 1],
      [width - 2, 1],
      [1, height - 2],
      [width - 2, height - 2],
    ];
    const rs = [], gs = [], bs = [];
    for (const [cx, cy] of corners) {
      const o = (Math.max(0, cy) * width + Math.max(0, cx)) * 4;
      rs.push(rgba[o]); gs.push(rgba[o + 1]); bs.push(rgba[o + 2]);
    }
    rs.sort((a, b) => a - b); gs.sort((a, b) => a - b); bs.sort((a, b) => a - b);
    keyRgb = [rs[1], gs[1], bs[1]];
  }

  const distAt = (idx) => {
    const o = idx * 4;
    const dr = rgba[o] - keyRgb[0];
    const dg = rgba[o + 1] - keyRgb[1];
    const db = rgba[o + 2] - keyRgb[2];
    return Math.sqrt(dr * dr + dg * dg + db * db);
  };

  // BFS flood-fill strictly from border pixels so interior colors matching backdrop stay opaque!
  const n = width * height;
  const visited = new Uint8Array(n);
  const bgMask = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qHead = 0;
  let qTail = 0;
  const softLimit = tolerance + feather;

  const tryPush = (idx) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    // Preserve already-transparent border pixels as background too
    if (rgba[idx * 4 + 3] < 10 || distAt(idx) <= softLimit) {
      bgMask[idx] = 1;
      queue[qTail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    tryPush(x);
    tryPush((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    tryPush(y * width);
    tryPush(y * width + (width - 1));
  }

  while (qHead < qTail) {
    const idx = queue[qHead++];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) tryPush(idx - 1);
    if (x + 1 < width) tryPush(idx + 1);
    if (y > 0) tryPush(idx - width);
    if (y + 1 < height) tryPush(idx + width);
  }

  let transparentPx = 0;
  let semiAlphaPx = 0;
  let interiorChromaHolePx = 0;
  const isGreenKey = keyRgb[1] > 200 && keyRgb[1] - Math.max(keyRgb[0], keyRgb[2]) >= 100;
  const isMagentaKey = keyRgb[0] > 200 && keyRgb[2] > 200 && Math.min(keyRgb[0], keyRgb[2]) - keyRgb[1] >= 100;
  const isBlueKey = keyRgb[2] > 200 && keyRgb[2] - Math.max(keyRgb[0], keyRgb[1]) >= 100;
  const isHighChromaKey = isGreenKey || isMagentaKey || isBlueKey;

  // Enclosed interior chroma-hole pass (e.g. gap between arms/legs/ring center on chroma screen).
  // Strictly gated to high-saturation chroma keys + tight distance & dominance so neutral/muted subject colors stay intact.
  if (removeInteriorChromaHoles && isHighChromaKey) {
    const holeTol = Math.min(tolerance, 42);
    const holeSoft = holeTol + Math.min(feather, 18);
    const matchesChromaDominance = (idx) => {
      const o = idx * 4;
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      if (isGreenKey) return g >= 165 && g - Math.max(r, b) >= 80;
      if (isMagentaKey) return r >= 165 && b >= 165 && Math.min(r, b) - g >= 80;
      if (isBlueKey) return b >= 165 && b - Math.max(r, g) >= 80;
      return false;
    };
    const holeQueue = [];
    for (let idx = 0; idx < n; idx++) {
      if (bgMask[idx]) continue;
      if (distAt(idx) <= holeTol && matchesChromaDominance(idx)) {
        bgMask[idx] = 1;
        interiorChromaHolePx++;
        holeQueue.push(idx);
      }
    }
    // Expand 1 soft feather ring into adjacent transition pixels of enclosed holes
    for (let qi = 0; qi < holeQueue.length; qi++) {
      const idx = holeQueue[qi];
      const x = idx % width;
      const y = (idx - x) / width;
      const nbrs = [];
      if (x > 0) nbrs.push(idx - 1);
      if (x + 1 < width) nbrs.push(idx + 1);
      if (y > 0) nbrs.push(idx - width);
      if (y + 1 < height) nbrs.push(idx + width);
      for (const ni of nbrs) {
        if (!bgMask[ni] && distAt(ni) <= holeSoft && matchesChromaDominance(ni)) {
          bgMask[ni] = 1;
          interiorChromaHolePx++;
        }
      }
    }
  }

  for (let idx = 0; idx < n; idx++) {
    const o = idx * 4;
    if (bgMask[idx]) {
      const d = distAt(idx);
      if (d <= tolerance) {
        out[o + 3] = 0;
        transparentPx++;
      } else {
        const a = Math.max(0, Math.min(255, Math.round(((d - tolerance) / Math.max(1, feather)) * 255)));
        out[o + 3] = a;
        if (a < 250) semiAlphaPx++;
        if (isGreenKey && out[o + 1] > Math.max(out[o], out[o + 2])) {
          out[o + 1] = Math.max(out[o], out[o + 2]); // suppress chroma-green edge spill
        }
      }
    } else if (isGreenKey && out[o + 1] > Math.max(out[o], out[o + 2]) + 28) {
      // Spill suppression on thin foreground details (e.g. whiskers/hair) adjacent to chroma green
      const x = idx % width;
      const y = (idx - x) / width;
      const nearBg =
        (x > 0 && bgMask[idx - 1]) ||
        (x + 1 < width && bgMask[idx + 1]) ||
        (y > 0 && bgMask[idx - width]) ||
        (y + 1 < height && bgMask[idx + width]);
      if (nearBg) {
        out[o + 1] = Math.round(0.5 * (out[o] + out[o + 2]));
      }
    }
  }

  mkdirSync(dirname(resolve(outPngPath)), { recursive: true });
  writeFileSync(outPngPath, encodePngRgba(width, height, out));

  return {
    outPngPath: resolve(outPngPath),
    width,
    height,
    keyRgb,
    transparentCoverage: Number((transparentPx / Math.max(1, n)).toFixed(4)),
    featheredEdgeRatio: Number((semiAlphaPx / Math.max(1, n)).toFixed(4)),
    interiorChromaHolePx,
  };
}

// ============================================================================
// Registration & High-Level Tool API (Levels 1-4)
// ============================================================================
export async function registerGeneratedAsset({
  cacheDir,
  logicalId,
  spec,
  sourceImagePath,
  verifyTextFree = true,
  strictTextFree = true,
  extractAlpha = null,
}) {
  const absCache = resolve(cacheDir);
  const assetsDir = join(absCache, 'assets');
  mkdirSync(assetsDir, { recursive: true });

  const { assetKey, controlImageHash, canonicalSpec } = computeAssetKey({ ...spec, extractAlpha });

  let ocrReport = { clean: true, skipped: !verifyTextFree, leakedWords: [] };
  if (verifyTextFree) {
    ocrReport = await checkImageTextLeak(sourceImagePath);
    if (strictTextFree && !ocrReport.clean) {
      const err = new Error(
        `DIFFUSION_TEXT_LEAK: Generated image "${sourceImagePath}" leaked unintended text: ${ocrReport.leakedWords.map((w) => w.text).join(', ')}`
      );
      err.code = 'DIFFUSION_TEXT_LEAK';
      err.ocrReport = ocrReport;
      throw err;
    }
  }

  const targetPath = join(assetsDir, `${assetKey}.png`);
  let alphaMetrics = null;
  if (extractAlpha) {
    alphaMetrics = removeSolidBackdropToRgbaPng(sourceImagePath, targetPath, {
      keyMode: typeof extractAlpha === 'string' ? extractAlpha : extractAlpha.keyMode || 'auto',
      tolerance: extractAlpha?.tolerance ?? 46,
      feather: extractAlpha?.feather ?? 22,
    });
    if (alphaMetrics.transparentCoverage < 0.03 || alphaMetrics.transparentCoverage > 0.985) {
      const err = new Error(
        `DIFFUSION_L2_ALPHA_PURITY_FAILED: Transparent coverage=${alphaMetrics.transparentCoverage} outside valid sprite range [0.03, 0.985].`
      );
      err.code = 'DIFFUSION_L2_ALPHA_PURITY_FAILED';
      err.alphaMetrics = alphaMetrics;
      throw err;
    }
  } else {
    const pngBuf = ensurePngBuffer(sourceImagePath);
    writeFileSync(targetPath, pngBuf);
  }

  const fileSha256 = sha256File(targetPath);
  const record = {
    assetKey,
    logicalId: logicalId || assetKey,
    level: canonicalSpec.level,
    filePath: targetPath,
    fileSha256,
    controlImageHash,
    canonicalSpec,
    ocrReport,
    alphaMetrics,
    registeredAt: new Date().toISOString(),
  };

  const cache = loadAssetCache(absCache);
  cache.byAssetKey[assetKey] = record;
  if (logicalId) cache.byLogicalId[logicalId] = record;
  saveAssetCache(absCache, cache);
  return record;
}

/**
 * Prepare a Level 1 (Backdrop/Texture), Level 2 (Layered Sprite), or Level 3 (Control-Conditioned Stylization)
 * request: checks content-addressed cache first; if miss, returns the exact canonical key + text-free prompt
 * ready for the agent's image-generator tool (or optional pluggable CLI provider).
 */
export function prepareDiffusionRequest({ cacheDir, logicalId, level = 'L1', prompt, controlImagePath = null, palette = null, lighting = null, seed = 42, width = 1920, height = 1080, provider = 'nano-banana', model = 'default', extractAlpha = null, backdropHint = 'pure chroma green (#00FF00)' }) {
  if (level === 'L3' && (!controlImagePath || !existsSync(controlImagePath))) {
    const err = new Error(`DIFFUSION_L3_CONTROL_MISSING: Level 3 stylization requires an existing code-rendered controlImagePath (${controlImagePath}).`);
    err.code = 'DIFFUSION_L3_CONTROL_MISSING';
    throw err;
  }
  const effectivePrompt = buildTextFreePrompt({ prompt, palette, lighting, level, backdropHint: level === 'L2' ? backdropHint : null });
  const spec = { level, provider, model, seed, prompt: effectivePrompt, controlImagePath, width, height, palette, lighting, extractAlpha };
  const hit = lookupCachedAsset(cacheDir, spec);
  return {
    cacheHit: hit.hit,
    assetKey: hit.assetKey,
    record: hit.record,
    logicalId,
    spec,
    effectivePrompt,
  };
}

/**
 * Level 4 Bounded Video Diffusion Clip interface.
 * Fails closed cleanly with UNCONFIGURED_VIDEO_DIFFUSION_PROVIDER when no real provider is configured
 * (zero fake video stubs!), while providing full cache lookup + seam continuity verification when configured.
 */
export function generateLevel4BoundedClip({
  cacheDir,
  logicalId,
  prompt,
  startFramePngPath,
  endFramePngPath,
  durationSec = 2.0,
  seed = 42,
  providerCmd = null,
}) {
  if (!startFramePngPath || !existsSync(startFramePngPath)) {
    throw new Error(`DIFFUSION_L4_START_FRAME_MISSING: ${startFramePngPath}`);
  }
  const startHash = sha256File(startFramePngPath);
  const endHash = endFramePngPath && existsSync(endFramePngPath) ? sha256File(endFramePngPath) : null;
  const spec = {
    level: 'L4',
    provider: providerCmd ? 'external_video_diffusion' : 'unconfigured',
    seed,
    prompt: buildTextFreePrompt({ prompt, level: 'L4' }),
    controlImageHash: sha256Buffer(Buffer.from(`${startHash}:${endHash || 'none'}:${durationSec}`, 'utf8')),
  };
  const hit = lookupCachedAsset(cacheDir, spec);
  if (hit.hit) return { cacheHit: true, record: hit.record };

  if (!providerCmd) {
    const err = new Error(
      'UNCONFIGURED_VIDEO_DIFFUSION_PROVIDER: Level-4 bounded I2V video diffusion requires an external video diffusion providerCmd (none configured in this environment; refusing to fabricate fake video).'
    );
    err.code = 'UNCONFIGURED_VIDEO_DIFFUSION_PROVIDER';
    throw err;
  }

  const absCache = resolve(cacheDir);
  const outMp4 = join(absCache, 'assets', `${hit.assetKey}.mp4`);
  mkdirSync(dirname(outMp4), { recursive: true });
  execFileSync(providerCmd[0], [...providerCmd.slice(1), '--start', startFramePngPath, ...(endFramePngPath ? ['--end', endFramePngPath] : []), '--prompt', spec.prompt, '--duration', String(durationSec), '--out', outMp4], { encoding: 'utf8' });
  const fileSha256 = sha256File(outMp4);
  const record = { assetKey: hit.assetKey, logicalId, level: 'L4', filePath: outMp4, fileSha256, spec, registeredAt: new Date().toISOString() };
  const cache = loadAssetCache(absCache);
  cache.byAssetKey[hit.assetKey] = record;
  if (logicalId) cache.byLogicalId[logicalId] = record;
  saveAssetCache(absCache, cache);
  return { cacheHit: false, record };
}

/**
 * Verify Level-4 clip seam continuity inside a rendered master MP4 using Step 1's temporal operator.
 */
export function verifyLevel4ClipSeams(masterMp4Path, clipSeams = []) {
  const report = analyzeTemporalSignal(masterMp4Path, { clipSeams });
  const seamDefects = report.defects.filter((d) => d.code === 'CLIP_SEAM_DISCONTINUITY');
  return { passed: seamDefects.length === 0, seamDefects, temporalSummary: report.summary };
}
