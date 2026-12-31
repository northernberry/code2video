// Code2Video v4.0 — Step 2B + Step 3A + Step 4B:
//   - Persistent Hot Render Session (`openV4Session`) bundling ONCE with automatic JSX provenance + Three.js engine hook
//   - Sub-200ms Hot-Preview Still Inspector (`inspectStill`) for the coder's inner visual loop
//   - Zero-Proxy Engine White-Box Inspector (`runV1Engine`): Hard Axioms ONLY + Structured White-Box Flight Recorder
//     (text lifetimes + counterfactual ink ablation, intent-aware dead-freeze analysis separating `animate` vs `hold`,
//      Three.js frustum + universal Beauty-vs-Final post-processing diff + counterfactual GPU visible-toggle, BS.1770 LUFS,
//      auto-cropped 1080p witnesses, and full per-frame pixel→code provenance index)
//   - Deterministic Multi-Turn Edit-Locality Proof (`proveEditLocality`): symbolic beat-aligned pixel-diff proving
//     ZERO unintended blast radius on untouched beats!

import { bundle } from '@remotion/bundler';
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '../../src/contracts.mjs';
import { resolveChromePath } from '../rig/verify/v1-whitebox.mjs';
import { decodeWavPcm16, measureCanonicalWav } from '../rig/audio-assets.mjs';
import { measureLoudnessLufs } from '../rig/audio.mjs';
import { computeImageMad, decodePngRgba, measureAblationContrast } from '../v3/v1-monitor.mjs';
import { computeLivePackagedHash } from './package.mjs';
import { auditV4DeterminismFirewall, createV4WebpackOverride } from './provenance-plugin.mjs';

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

function boxOverlapArea(a, b, pad = 0) {
  const x0 = Math.max(a[0] + pad, b[0] + pad);
  const y0 = Math.max(a[1] + pad, b[1] + pad);
  const x1 = Math.min(a[0] + a[2] - pad, b[0] + b[2] - pad);
  const y1 = Math.min(a[1] + a[3] - pad, b[1] + b[3] - pad);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

function detectProjectMetadata(projectDir, options = {}) {
  const v4DirPath = join(projectDir, 'v4-direction.json');
  const v3DirPath = join(projectDir, 'v3-direction.json');
  const projJsonPath = join(projectDir, 'project.json');
  const pj = existsSync(projJsonPath) ? JSON.parse(readFileSync(projJsonPath, 'utf8')) : {};

  if (existsSync(v4DirPath)) {
    const direction = JSON.parse(readFileSync(v4DirPath, 'utf8'));
    return {
      mode: 'v4_plan',
      direction,
      plan: direction.plan,
      timeline: direction.timeline,
      audioManifest: direction.audioManifest ?? { active: false, mode: 'silent' },
      entryRel: options.entryRel || pj.entry || 'entry.jsx',
      compositionId: options.compositionId || pj.compositionId || 'Main',
      seamlessLoop: Boolean(options.seamlessLoop ?? direction.plan?.delivery?.seamlessLoop),
    };
  }

  if (existsSync(v3DirPath)) {
    const direction = JSON.parse(readFileSync(v3DirPath, 'utf8'));
    const inferLegacyIntent = (b) => b.intent ?? (/(^|_)(hold|end_card|outro_hold|still|freeze_end)($|_)/i.test(String(b.id || '')) ? 'hold' : 'animate');
    const beats = (direction.timeline?.beats ?? []).map(b => ({
      ...b,
      intent: inferLegacyIntent(b),
    }));
    const timeline = { ...direction.timeline, beats };
    return {
      mode: 'v3_legacy',
      direction,
      plan: {
        version: 'v3_legacy',
        delivery: direction.contract?.delivery ?? { width: pj.width || 1920, height: pj.height || 1080, fps: pj.fps || 30 },
        audioPolicy: direction.contract?.audioPolicy ?? { mode: 'silent' },
        beats: (direction.contract?.beats ?? []).map(b => ({ ...b, intent: inferLegacyIntent(b) })),
        ledger: [],
      },
      timeline,
      audioManifest: direction.audioManifest ?? { active: false, mode: 'silent' },
      entryRel: options.entryRel || pj.entry || 'entry.jsx',
      compositionId: options.compositionId || pj.compositionId || 'Main',
      seamlessLoop: Boolean(options.seamlessLoop ?? direction.contract?.delivery?.seamlessLoop),
    };
  }

  const entryRel =
    options.entryRel ||
    pj.entry ||
    ['entry.jsx', 'entry.tsx', 'entry.js', 'src/index.jsx', 'src/index.tsx', 'src/index.ts', 'src/index.js', 'index.jsx', 'index.ts', 'index.js'].find(f =>
      existsSync(join(projectDir, f))
    ) ||
    'entry.jsx';
  const compositionId = options.compositionId || pj.compositionId || pj.composition || null;

  let audioManifest = { active: false, mode: 'silent' };
  const candidateMixes = [
    'public/audio/mix.wav',
    'public/mix.wav',
    'public/audio/narration.wav',
  ];
  const foundMixRel = candidateMixes.find(rel => existsSync(join(projectDir, rel)));
  if (foundMixRel) {
    try {
      const mm = measureCanonicalWav(readFileSync(join(projectDir, foundMixRel)), pj.fps || 30);
      audioManifest = { active: true, mode: 'standalone_mix', mixPath: foundMixRel, mixMetrics: mm, narrations: [], sfx: [], bgm: [] };
    } catch (err) {
      audioManifest = { active: true, mode: 'standalone_mix', mixPath: foundMixRel, mixMetrics: null, standaloneAudioError: String(err?.message || err) };
    }
  }

  return {
    mode: 'standalone',
    direction: null,
    plan: {
      version: 'standalone',
      delivery: {
        width: pj.width || 1920,
        height: pj.height || 1080,
        fps: pj.fps || 30,
        audio_required: Boolean(foundMixRel),
        seamlessLoop: Boolean(options.seamlessLoop),
      },
      audioPolicy: { mode: foundMixRel ? 'standalone_mix' : 'silent' },
      beats: [],
      ledger: [],
    },
    timeline: null,
    audioManifest,
    entryRel,
    compositionId,
    seamlessLoop: Boolean(options.seamlessLoop),
  };
}

function boxIntersect(a, b) {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  if (x1 <= x0 || y1 <= y0) return null;
  return [+x0.toFixed(1), +y0.toFixed(1), +(x1 - x0).toFixed(1), +(y1 - y0).toFixed(1)];
}

function computeBundleCacheKey(absDir, entryRel, injectProvenance, hookThree) {
  // P1-5 fix: Content-based SHA-256 hash over ALL live files (including public/ & symlinks), immune to mtime/size collisions!
  const contentHash = computeLivePackagedHash(absDir);
  return digest(JSON.stringify({ contentHash, entryRel, injectProvenance, hookThree })).slice(0, 24);
}

/**
 * Open a persistent hot Remotion+Chromium diagnostic session.
 * Bundles ONCE with build-time JSX provenance (`data-c2v-src`) and non-invasive Three.js WebGLRenderer hook!
 * Supports content-hashed bundle reuse via `options.cacheDir` to avoid repeated 5-21s webpack cold starts.
 */
export async function openV4Session(projectDir, options = {}) {
  const absDir = resolve(projectDir);
  const meta = detectProjectMetadata(absDir, options);
  const entryAbs = join(absDir, meta.entryRel);
  if (!existsSync(entryAbs)) {
    throw new Error(`V4_SESSION_ENTRY_MISSING: Entry file not found: ${entryAbs}`);
  }

  const injectProvenance = options.injectProvenance ?? true;
  const hookThree = options.hookThree ?? true;
  const cacheDir = options.cacheDir ? resolve(options.cacheDir) : null;
  let bundleDir;
  let ownsBundleDir = true;
  let bundleCacheHit = false;
  let bundleMs = 0;
  let serveDir;

  if (cacheDir) {
    mkdirSync(cacheDir, { recursive: true });
    const cacheKey = computeBundleCacheKey(absDir, meta.entryRel, injectProvenance, hookThree);
    const cachedBundleDir = join(cacheDir, cacheKey);
    if (existsSync(join(cachedBundleDir, 'index.html'))) {
      bundleDir = cachedBundleDir;
      serveDir = cachedBundleDir;
      ownsBundleDir = false;
      bundleCacheHit = true;
    } else {
      bundleDir = cachedBundleDir;
      ownsBundleDir = false;
      mkdirSync(bundleDir, { recursive: true });
      const tBundle0 = Date.now();
      serveDir = await bundle({
        entryPoint: entryAbs,
        rootDir: absDir,
        publicDir: existsSync(join(absDir, 'public')) ? join(absDir, 'public') : null,
        outDir: bundleDir,
        enableCaching: false,
        gitSource: null,
        webpackOverride: createV4WebpackOverride(absDir, { injectProvenance, hookThree }),
      });
      bundleMs = Date.now() - tBundle0;
    }
  } else {
    bundleDir = mkdtempSync(join(tmpdir(), 'c2v-v4-hot-'));
    const tBundle0 = Date.now();
    serveDir = await bundle({
      entryPoint: entryAbs,
      rootDir: absDir,
      publicDir: existsSync(join(absDir, 'public')) ? join(absDir, 'public') : null,
      outDir: bundleDir,
      enableCaching: false,
      gitSource: null,
      webpackOverride: createV4WebpackOverride(absDir, { injectProvenance, hookThree }),
    });
    bundleMs = Date.now() - tBundle0;
  }

  const { server, baseUrl } = await startStaticServer(serveDir);
  const browser = await chromium.launch({
    executablePath: resolveChromePath(),
    headless: true,
    args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'],
  });

  const pageErrors = [];
  const consoleErrors = [];
  const runtimeConsoleErrRe = /(THREE\.WebGLProgram|Shader Error|GL_INVALID_|Minified React error|Uncaught|webglcontextlost|Error creating WebGL context)/i;
  const externalNetworkBlocked = [];
  let closed = false;

  try {
    const initW = Number(meta.plan?.delivery?.width || 1920);
    const initH = Number(meta.plan?.delivery?.height || 1080);
    const page = await browser.newPage({ viewport: { width: initW, height: initH }, deviceScaleFactor: 1 });
    page.on('pageerror', err => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text();
        if (runtimeConsoleErrRe.test(txt)) consoleErrors.push(txt.slice(0, 300));
      }
    });

    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(baseUrl) || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) {
        return route.continue();
      }
      externalNetworkBlocked.push(url);
      return route.abort('blockedbyclient');
    });

    const diagEnabled = options.diagEnabled ?? true;
    await page.addInitScript((enableDiag) => {
      globalThis.__C2V_DIAG_ENABLED__ = Boolean(enableDiag);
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
    }, diagEnabled);

    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => typeof window.remotion_setBundleMode === 'function', { timeout: 20000 });
    await page.evaluate(() => window.remotion_setBundleMode({ type: 'evaluation' }));
    await page.waitForFunction(() => typeof window.remotion_calculateComposition === 'function', { timeout: 15000 });

    let compositionId = meta.compositionId;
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
    const width = Number(compMeta.width);
    const height = Number(compMeta.height);
    const fps = Number(compMeta.fps);
    const totalFrames = Number(compMeta.durationInFrames);

    let timeline = meta.timeline;
    if (!timeline) {
      timeline = {
        fps,
        totalFrames,
        durationSec: +(totalFrames / fps).toFixed(4),
        beats: [{ id: 'standalone', intent: 'unknown', startFrame: 0, endFrame: totalFrames, durationFrames: totalFrames }],
        beatMap: { standalone: { id: 'standalone', intent: 'unknown', startFrame: 0, endFrame: totalFrames, durationFrames: totalFrames } },
      };
    }

    await page.setViewportSize({ width, height });
    await page.evaluate(({ m, cid }) => {
      window.remotion_setBundleMode({
        type: 'composition',
        compositionName: cid,
        serializedResolvedPropsWithSchema: m.serializedResolvedPropsWithCustomSchema,
        compositionDurationInFrames: m.durationInFrames,
        compositionFps: m.fps,
        compositionHeight: m.height,
        compositionWidth: m.width,
        compositionDefaultCodec: m.defaultCodec,
        compositionDefaultOutName: m.defaultOutName,
        compositionDefaultPixelFormat: m.defaultPixelFormat,
        compositionDefaultVideoImageFormat: m.defaultVideoImageFormat,
        compositionDefaultProResProfile: m.defaultProResProfile,
        compositionDefaultSampleRate: m.defaultSampleRate,
      });
    }, { m: compMeta, cid: compositionId });

    await page.waitForSelector('#c2v-stage-root, #remotion-canvas, body > div', { timeout: 15000 });
    await page.evaluate(() => document.fonts.ready.then(() => true));

    let lastRenderedKey = '0:null';
    let canvasDirty = false;

    async function seekFrame(frameNum, virtualOverride = null) {
      const clampedF = Math.max(0, Math.min(totalFrames - 1, Math.round(frameNum)));
      const targetKey = `${clampedF}:${virtualOverride === null ? 'null' : virtualOverride}`;

      // P0-1 fix: Remotion mounts at frame 0; calling remotion_setFrame(0) or re-seeking the same frame
      // does not re-trigger React useEffect([frame])! Step via a detour frame whenever targetKey repeats
      // OR after Beauty-vs-Final / counterfactual passes dirtied the WebGL default framebuffer!
      if (targetKey === lastRenderedKey || canvasDirty) {
        const detourF = totalFrames > 1 ? (clampedF === 0 ? 1 : 0) : 0;
        const detourVOver = totalFrames > 1 ? null : (virtualOverride === null ? -1 : null);
        await page.evaluate(({ f, vOver, cid }) => {
          globalThis.__C2V_VIRTUAL_FRAME__ = vOver;
          if (typeof window.remotion_setFrame === 'function') {
            window.remotion_setFrame(f, cid, 1);
          }
          window.dispatchEvent(new Event('__c2v-ablation-toggle'));
        }, { f: detourF, vOver: detourVOver, cid: compositionId });
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      }

      await page.evaluate(({ f, vOver, cid }) => {
        globalThis.__C2V_THREE_DIAG__ = null;
        globalThis.__C2V_THREE_LAST_FINAL__ = null;
        globalThis.__C2V_THREE_CANVAS_DIRTY__ = false;
        globalThis.__C2V_VIRTUAL_FRAME__ = vOver;
        if (typeof window.remotion_setFrame === 'function') {
          window.remotion_setFrame(f, cid, 1);
        }
        window.dispatchEvent(new Event('__c2v-ablation-toggle'));
      }, { f: clampedF, vOver: virtualOverride, cid: compositionId });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
      lastRenderedKey = targetKey;
      canvasDirty = false;
    }

    async function capturePngBuffer() {
      return page.screenshot({ type: 'png' });
    }

    async function inspectCurrentFrame(opts = {}) {
      const probeOccluders = Boolean(opts?.probeOccluders);
      return page.evaluate(({ W, H, probeOccluders }) => {
        const root = document.getElementById('c2v-stage-root') || document.getElementById('remotion-canvas') || document.body;
        const rootRect = root.getBoundingClientRect();
        const relBox = (r) => [
          +(r.left - rootRect.left).toFixed(1),
          +(r.top - rootRect.top).toFixed(1),
          +r.width.toFixed(1),
          +r.height.toFixed(1),
        ];
        const csCache = new Map();
        const getCS = (el) => {
          let cs = csCache.get(el);
          if (!cs) {
            cs = getComputedStyle(el);
            csCache.set(el, cs);
          }
          return cs;
        };
        const opCache = new Map();
        const cumOpacity = (el) => {
          if (!el || el === document.documentElement) return 1;
          const cached = opCache.get(el);
          if (cached !== undefined) return cached;
          const cs = getCS(el);
          let val = 0;
          if (cs.display !== 'none' && cs.visibility !== 'hidden') {
            val = parseFloat(cs.opacity || '1') * cumOpacity(el.parentElement);
          }
          opCache.set(el, val);
          return val;
        };
        const rectCache = new Map();
        const getElBox = (el) => {
          let b = rectCache.get(el);
          if (!b) {
            b = relBox(el.getBoundingClientRect());
            rectCache.set(el, b);
          }
          return b;
        };
        const enclosesBox = (outer, inner, tol = 3) => (
          outer[0] <= inner[0] + tol &&
          outer[1] <= inner[1] + tol &&
          outer[0] + outer[2] >= inner[0] + inner[2] - tol &&
          outer[1] + outer[3] >= inner[1] + inner[3] - tol
        );
        const inVp = (b) => b[2] >= 2 && b[3] >= 2 && b[0] + b[2] > 0 && b[1] + b[3] > 0 && b[0] < W && b[1] < H;
        const getSrc = (el) => el?.closest?.('[data-c2v-src]')?.getAttribute('data-c2v-src') || null;

        // 1. All visible leaf text boxes (HTML + SVG) WITH exact per-line ClientRects, per-word boxes,
        //    block-root identity (prevents inline <strong> wrap false positives!), and paint-order graphic occluder probes!
        const BLOCK_TAGS = new Set([
          'p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th',
          'dt', 'dd', 'blockquote', 'figcaption', 'pre', 'section', 'article',
          'header', 'footer', 'aside', 'main', 'nav', 'text',
        ]);
        const blockIdMap = new Map();
        let nextBlockId = 1;
        const getBlockRootId = (el) => {
          let cur = el;
          while (cur && cur !== root) {
            const tag = (cur.tagName || '').toLowerCase();
            const pos = getCS(cur).position;
            if (BLOCK_TAGS.has(tag) || pos === 'absolute' || pos === 'fixed') {
              if (!blockIdMap.has(cur)) blockIdMap.set(cur, nextBlockId++);
              return blockIdMap.get(cur);
            }
            cur = cur.parentElement;
          }
          return 0;
        };
        const isSvgEl = (el) => Boolean(el && el.namespaceURI === 'http://www.w3.org/2000/svg');
        const parseRgbaAlpha = (cssColor) => {
          if (!cssColor || cssColor === 'transparent' || cssColor === 'none') return 0;
          const m = String(cssColor).match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/i);
          if (!m) return 1;
          return m[1] === undefined ? 1 : parseFloat(m[1]);
        };
        const opaqueGraphicCache = new Map();
        const isOpaqueGraphicElement = (el) => {
          if (!el || el === root || el === document.body || el === document.documentElement) return false;
          const cached = opaqueGraphicCache.get(el);
          if (cached !== undefined) return cached;
          const tag = (el.tagName || '').toLowerCase();
          let res = false;
          if (tag !== 'text' && tag !== 'tspan' && tag !== 'svg' && tag !== 'g') {
            const op = cumOpacity(el);
            if (op >= 0.35) {
              const cs = getCS(el);
              if (isSvgEl(el)) {
                if (['path', 'rect', 'polygon', 'polyline', 'circle', 'ellipse', 'line', 'image'].includes(tag)) {
                  const fill = cs.fill;
                  const fillOp = parseFloat(cs.fillOpacity ?? '1');
                  const stroke = cs.stroke;
                  const strokeW = parseFloat(cs.strokeWidth ?? '0');
                  const strokeOp = parseFloat(cs.strokeOpacity ?? '1');
                  const hasOpaqueFill = fill && fill !== 'none' && parseRgbaAlpha(fill) * fillOp * op >= 0.35;
                  const hasHeavyStroke = stroke && stroke !== 'none' && strokeW >= 4 && parseRgbaAlpha(stroke) * strokeOp * op >= 0.45;
                  res = Boolean(hasOpaqueFill || hasHeavyStroke);
                }
              } else {
                const bgAlpha = parseRgbaAlpha(cs.backgroundColor);
                const hasBgImg = cs.backgroundImage && cs.backgroundImage !== 'none';
                res = Boolean((bgAlpha * op >= 0.45) || (hasBgImg && op >= 0.5) || tag === 'canvas' || tag === 'img');
              }
            }
          }
          opaqueGraphicCache.set(el, res);
          return res;
        };

        const allTextLeaves = [];
        const occluderCandidates = [];
        const overflows = [];
        const seenOverflowKeys = new Set();

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let peStyleEl = null;
        if (probeOccluders) {
          // P1-2 fix: Temporarily normalize pointer-events so pointer-events:none SVGs/overlays cannot hide occluders or invert HUD text!
          peStyleEl = document.createElement('style');
          peStyleEl.id = '__c2v_pe_probe';
          peStyleEl.textContent = '*, svg * { pointer-events: auto !important; }';
          (document.head || document.documentElement).appendChild(peStyleEl);
        }
        let node;
        try {
        while ((node = walker.nextNode())) {
          const rawVal = node.nodeValue || '';
          const txt = rawVal.trim();
          if (!txt) continue;
          const pel = node.parentElement;
          if (!pel) continue;
          const op = cumOpacity(pel);
          if (op <= 0.02) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          let lineBoxes = Array.from(range.getClientRects())
            .map(relBox)
            .filter(b => b[2] >= 1.5 && b[3] >= 1.5 && inVp(b));
          if (lineBoxes.length === 0) {
            const fb = relBox(range.getBoundingClientRect());
            if (inVp(fb)) lineBoxes = [fb];
          }
          if (lineBoxes.length === 0) continue;

          // Tight union box across visible lineBoxes
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const lb of lineBoxes) {
            if (lb[0] < minX) minX = lb[0];
            if (lb[1] < minY) minY = lb[1];
            if (lb[0] + lb[2] > maxX) maxX = lb[0] + lb[2];
            if (lb[1] + lb[3] > maxY) maxY = lb[1] + lb[3];
          }
          const rb = [+minX.toFixed(1), +minY.toFixed(1), +(maxX - minX).toFixed(1), +(maxY - minY).toFixed(1)];
          const pcs = getCS(pel);
          const fontSize = parseFloat(pcs.fontSize || '18');
          const fontWeight = parseInt(pcs.fontWeight || '400', 10) || 400;
          const src = getSrc(pel);
          const isDecorative = Boolean(pel.closest('[data-c2v-decorative="true"]'));
          const svgText = isSvgEl(pel);
          const blockRootId = getBlockRootId(pel);

          // Extract per-word rects & probe paint-order graphic occluders / intruders ONLY on ablation frames!
          // Uses Blink's exact rotated-geometry/SVG-path elementsFromPoint hit-test:
          //   - foreground_occlusion: opaque graphic painted IN FRONT OF text
          //   - behind_graphic_collision: non-enclosing opaque graphic intruding BEHIND text (verified via local counterfactual contrast!)
          const wordBoxes = [];
          if (probeOccluders && !isDecorative && op >= 0.65) {
            const wordRe = /\S+/g;
            let wm;
            let wordCount = 0;
            while ((wm = wordRe.exec(rawVal)) !== null && wordCount < 24) {
              const wordStr = wm[0];
              const alnumLen = wordStr.replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '').length;
              if (alnumLen < 2) continue;
              wordCount++;
              try {
                const wr = document.createRange();
                wr.setStart(node, wm.index);
                wr.setEnd(node, wm.index + wordStr.length);
                const wRects = Array.from(wr.getClientRects())
                  .map(relBox)
                  .filter(b => b[2] >= 6 && b[3] >= 6 && b[0] >= 4 && b[1] >= 4 && b[0] + b[2] <= W - 4 && b[1] + b[3] <= H - 4);
                if (wRects.length === 0) continue;
                const wb = wRects.reduce((a, b) => (b[2] * b[3] > a[2] * a[3] ? b : a), wRects[0]);
                wordBoxes.push({ word: wordStr, box: wb });

                const frontHits = [];
                let topFrontOccluder = null;
                const behindHits = [];
                let topBehindIntruder = null;
                const cy = wb[1] + wb[3] * 0.5;
                for (const frac of [0.15, 0.32, 0.50, 0.68, 0.85]) {
                  const cx = wb[0] + wb[2] * frac;
                  const stack = document.elementsFromPoint(rootRect.left + cx, rootRect.top + cy);
                  let seenSelf = false;
                  for (const hitEl of stack) {
                    if (hitEl === pel || pel.contains(hitEl) || hitEl.contains(pel)) {
                      seenSelf = true;
                      continue;
                    }
                    if (!isOpaqueGraphicElement(hitEl)) continue;
                    if (!seenSelf) {
                      frontHits.push([+cx.toFixed(1), +cy.toFixed(1)]);
                      if (!topFrontOccluder) topFrontOccluder = hitEl;
                      break;
                    } else {
                      // First opaque graphic directly behind the text at (cx, cy).
                      // If it cleanly encloses the whole text leaf, it is an intentional card/pill/stage backdrop -> skip!
                      // If it partially cuts into the text leaf (e.g., rotating arm/bar/shape), record as behind_graphic_collision candidate!
                      const gBox = getElBox(hitEl);
                      if (!enclosesBox(gBox, rb, 3)) {
                        behindHits.push([+cx.toFixed(1), +cy.toFixed(1)]);
                        if (!topBehindIntruder) topBehindIntruder = hitEl;
                      }
                      break;
                    }
                  }
                }
                if (frontHits.length >= 1 && topFrontOccluder) {
                  occluderCandidates.push({
                    mode: 'foreground_occlusion',
                    word: wordStr,
                    wordBox: wb,
                    text: txt.slice(0, 80),
                    textSrc: src,
                    occluderSrc: getSrc(topFrontOccluder),
                    occluderTag: topFrontOccluder.tagName.toLowerCase(),
                    occluderBox: getElBox(topFrontOccluder),
                    hitPoints: frontHits,
                    hitCount: frontHits.length,
                    fontSize,
                    fontWeight,
                  });
                } else if (behindHits.length >= 1 && topBehindIntruder) {
                  occluderCandidates.push({
                    mode: 'behind_graphic_collision',
                    word: wordStr,
                    wordBox: wb,
                    text: txt.slice(0, 80),
                    textSrc: src,
                    occluderSrc: getSrc(topBehindIntruder),
                    occluderTag: topBehindIntruder.tagName.toLowerCase(),
                    occluderBox: getElBox(topBehindIntruder),
                    hitPoints: behindHits,
                    hitCount: behindHits.length,
                    fontSize,
                    fontWeight,
                  });
                }
              } catch {
                // Skip invalid range offset
              }
            }
          }

          allTextLeaves.push({
            text: txt,
            box: rb,
            lineBoxes,
            wordBoxes,
            blockRootId,
            isSvgText: svgText,
            opacity: +op.toFixed(3),
            fontSize,
            fontWeight,
            src,
            isDecorative,
          });

          // 2. True Clipping-Boundary HTML Overflow Check:
          //    Checks whether visible HTML leaf text glyphs actually protrude past an overflow:hidden|clip
          //    ancestor's inner padding box (ZERO false positives on SVG 4px baseline or 2px rounded borders!)
          if (!svgText && !isDecorative && op >= 0.25) {
            let anc = pel;
            while (anc && anc !== root && anc !== document.body && anc !== document.documentElement) {
              const acs = getCS(anc);
              const clipX = acs.overflowX === 'hidden' || acs.overflowX === 'clip';
              const clipY = acs.overflowY === 'hidden' || acs.overflowY === 'clip';
              const ellipsisClip = acs.textOverflow === 'ellipsis' && anc.scrollWidth > anc.clientWidth + 3;
              if (clipX || clipY || ellipsisClip) {
                const ar = anc.getBoundingClientRect();
                const bL = parseFloat(acs.borderLeftWidth || '0') || 0;
                const bR = parseFloat(acs.borderRightWidth || '0') || 0;
                const bT = parseFloat(acs.borderTopWidth || '0') || 0;
                const bB = parseFloat(acs.borderBottomWidth || '0') || 0;
                const clipBox = [
                  +(ar.left - rootRect.left + bL).toFixed(1),
                  +(ar.top - rootRect.top + bT).toFixed(1),
                  +Math.max(0, ar.width - bL - bR).toFixed(1),
                  +Math.max(0, ar.height - bT - bB).toFixed(1),
                ];
                let clipped = ellipsisClip;
                let overflowPx = ellipsisClip ? Math.round(anc.scrollWidth - anc.clientWidth) : 0;
                for (const lb of lineBoxes) {
                  if (clipX) {
                    const dxL = clipBox[0] - lb[0];
                    const dxR = (lb[0] + lb[2]) - (clipBox[0] + clipBox[2]);
                    if (dxL > 2.5 || dxR > 2.5) {
                      clipped = true;
                      overflowPx = Math.max(overflowPx, Math.round(Math.max(dxL, dxR)));
                    }
                  }
                  if (clipY) {
                    const dyT = clipBox[1] - lb[1];
                    const dyB = (lb[1] + lb[3]) - (clipBox[1] + clipBox[3]);
                    if (dyT > 2.5 || dyB > 2.5) {
                      clipped = true;
                      overflowPx = Math.max(overflowPx, Math.round(Math.max(dyT, dyB)));
                    }
                  }
                }
                if (clipped) {
                  const ovSrc = getSrc(anc) || src;
                  const ovKey = `${ovSrc || ''}:${txt.slice(0, 30)}`;
                  if (!seenOverflowKeys.has(ovKey)) {
                    seenOverflowKeys.add(ovKey);
                    overflows.push({
                      src: ovSrc,
                      textSrc: src,
                      tag: anc.tagName.toLowerCase(),
                      text: txt.slice(0, 60),
                      box: rb,
                      clipBox,
                      overflowPx,
                    });
                  }
                  break;
                }
              }
              anc = anc.parentElement;
            }
          }
        }
        } finally {
          if (peStyleEl) peStyleEl.remove();
        }

        // Merge optional Canvas 2D c2v.text() entries
        const rt = globalThis.__C2V_V4_RT__ || globalThis.__C2V_RUNTIME__;
        for (const ct of rt?.texts ?? []) {
          if (ct.box && inVp(ct.box)) {
            allTextLeaves.push({
              text: String(ct.text ?? ''),
              box: ct.box,
              lineBoxes: [ct.box],
              wordBoxes: [],
              blockRootId: -1,
              isSvgText: false,
              opacity: ct.opacity ?? 1,
              fontSize: ct.fontSize ?? 18,
              fontWeight: ct.fontWeight ?? 400,
              src: ct.src ?? null,
              isCanvasText: true,
              isDecorative: false,
            });
          }
        }

        // 3. SVG NaN / Infinity / undefined attribute checks WITH provenance
        const svgNans = [];
        for (const el of root.querySelectorAll('svg *')) {
          for (const attr of el.attributes) {
            if (/\b(NaN|Infinity|undefined)\b/.test(attr.value)) {
              svgNans.push({
                src: getSrc(el),
                tag: el.tagName.toLowerCase(),
                attr: attr.name,
                value: attr.value.slice(0, 60),
              });
            }
          }
        }

        // 4. Spatial Provenance Index: cap repetitive loop elements per `src` (max 10/src) and prioritize
        // text-bearing & foreground painter-order elements so large SVG grids never starve HUD localization!
        const bySrc = new Map();
        const srcEls = root.querySelectorAll('[data-c2v-src]');
        let zOrder = 0;
        for (const el of srcEls) {
          const op = cumOpacity(el);
          if (op <= 0.02) continue;
          const b = relBox(el.getBoundingClientRect());
          if (!inVp(b)) continue;
          const area = +(b[2] * b[3]).toFixed(1);
          const ownText = Array.from(el.childNodes)
            .filter(cn => cn.nodeType === 3)
            .map(cn => (cn.nodeValue || '').trim())
            .filter(Boolean)
            .join(' ')
            .slice(0, 80);
          const src = el.getAttribute('data-c2v-src');
          const rec = {
            src,
            tag: el.tagName.toLowerCase(),
            box: b,
            area,
            areaRatio: +(area / Math.max(1, W * H)).toFixed(4),
            text: ownText || (el.tagName.toLowerCase() === 'text' ? (el.textContent || '').trim().slice(0, 80) : ''),
            zOrder: zOrder++,
          };
          if (!bySrc.has(src)) bySrc.set(src, []);
          bySrc.get(src).push(rec);
        }
        const provenanceNodes = [];
        for (const list of bySrc.values()) {
          if (list.length > 10) {
            list.sort((a, b) => (b.text ? 1 : 0) - (a.text ? 1 : 0) || b.zOrder - a.zOrder || b.area - a.area);
          }
          provenanceNodes.push(...list.slice(0, 10));
        }
        provenanceNodes.sort((a, b) => (b.text ? 1 : 0) - (a.text ? 1 : 0) || b.zOrder - a.zOrder);

        // 5. Real Three.js engine telemetry (ZERO dummy proxy divs!)
        const td = globalThis.__C2V_THREE_DIAG__;
        const three = td && td.active
          ? {
              active: true,
              passCount: td.passCount,
              hasOffscreenPostprocess: Boolean(td.hasOffscreenPostprocess),
              mainPassSeen: Boolean(td.mainPassSeen),
              canvasSize: td.canvasSize,
              meshes: td.meshes || [],
            }
          : { active: false, passCount: 0, hasOffscreenPostprocess: false, mainPassSeen: false, meshes: [] };

        return {
          allTextLeaves,
          occluderCandidates,
          overflows,
          svgNans,
          provenanceNodes: provenanceNodes.slice(0, 300),
          three,
          minDurByBeat: rt?.minDurByBeat ?? {},
        };
      }, { W: width, H: height, probeOccluders });
    }

    async function captureAblationNoTextPng() {
      await page.evaluate(() => {
        globalThis.__C2V_HIDE_TEXT__ = true;
        const root = document.getElementById('c2v-stage-root') || document.getElementById('remotion-canvas') || document.body;
        // P1-3 fix: Tag CSS gradient-clipped text (`background-clip: text`) so hiding text also hides gradient ink!
        for (const el of root.querySelectorAll('*')) {
          const cs = getComputedStyle(el);
          if (cs.webkitBackgroundClip === 'text' || cs.backgroundClip === 'text') {
            el.setAttribute('data-c2v-ablate-bgclip', '1');
          }
        }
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
            [data-c2v-ablate-bgclip="1"] {
              background: transparent !important;
              background-image: none !important;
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
      try {
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        return await page.screenshot({ type: 'png' });
      } finally {
        await page.evaluate(() => {
          globalThis.__C2V_HIDE_TEXT__ = false;
          const st = document.getElementById('__c2v-ablation-style');
          if (st) st.remove();
          for (const el of document.querySelectorAll('[data-c2v-ablate-bgclip="1"]')) {
            el.removeAttribute('data-c2v-ablate-bgclip');
          }
          window.dispatchEvent(new Event('__c2v-ablation-toggle'));
        });
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      }
    }

    async function captureThreeBeautyDiff() {
      const res = await page.evaluate(() => {
        if (typeof globalThis.__C2V_CAPTURE_THREE_BEAUTY_DIFF__ === 'function') {
          return globalThis.__C2V_CAPTURE_THREE_BEAUTY_DIFF__();
        }
        return { postprocess: 'none' };
      });
      if (res && res.postprocess === 'offscreen_detected') canvasDirty = true;
      return res;
    }

    async function counterfactualHideThreeNode(uuidOrName) {
      const res = await page.evaluate((id) => {
        if (typeof globalThis.__C2V_COUNTERFACTUAL_HIDE_THREE_NODE__ === 'function') {
          return globalThis.__C2V_COUNTERFACTUAL_HIDE_THREE_NODE__(id);
        }
        return null;
      }, uuidOrName);
      if (res) canvasDirty = true;
      return res;
    }

    async function saveCropPng(fullPngBuf, box, outPath, padPx = 48) {
      const b64 = await page.evaluate(async ({ src, b, pad }) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const x = Math.max(0, Math.floor(b[0] - pad));
        const y = Math.max(0, Math.floor(b[1] - pad));
        const x2 = Math.min(img.width, Math.ceil(b[0] + b[2] + pad));
        const y2 = Math.min(img.height, Math.ceil(b[1] + b[3] + pad));
        const w = Math.max(64, x2 - x);
        const h = Math.max(64, y2 - y);
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, x, y, w, h, 0, 0, w, h);
        return c.toDataURL('image/png').split(',')[1];
      }, { src: 'data:image/png;base64,' + fullPngBuf.toString('base64'), b: box, pad: padPx });
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, Buffer.from(b64, 'base64'));
      return outPath;
    }

    async function close() {
      if (closed) return;
      closed = true;
      try { await browser.close(); } catch {}
      try { server.close(); } catch {}
      if (ownsBundleDir) {
        try { rmSync(bundleDir, { recursive: true, force: true }); } catch {}
      }
    }

    return {
      projectDir: absDir,
      mode: meta.mode,
      plan: meta.plan,
      timeline,
      audioManifest: meta.audioManifest,
      seamlessLoop: meta.seamlessLoop,
      compositionId,
      width,
      height,
      fps,
      totalFrames,
      bundleMs,
      bundleCacheHit,
      browser,
      page,
      pageErrors,
      consoleErrors,
      externalNetworkBlocked,
      seekFrame,
      capturePngBuffer,
      inspectCurrentFrame,
      captureAblationNoTextPng,
      captureThreeBeautyDiff,
      counterfactualHideThreeNode,
      saveCropPng,
      close,
    };
  } catch (err) {
    try { await browser.close(); } catch {}
    try { server.close(); } catch {}
    if (ownsBundleDir) {
      try { rmSync(bundleDir, { recursive: true, force: true }); } catch {}
    }
    throw err;
  }
}

/**
 * Coder Inner-Loop Hot-Preview Still Inspector (<200ms per frame on an open session!).
 */
export async function inspectStill(sessionOrProjectDir, frame, outPngPath = null, options = {}) {
  const ownsSession = typeof sessionOrProjectDir === 'string';
  const session = ownsSession ? await openV4Session(sessionOrProjectDir, options) : sessionOrProjectDir;
  const t0 = Date.now();
  try {
    const f = Math.max(0, Math.min(session.totalFrames - 1, Math.round(frame)));
    await session.seekFrame(f, null);
    const obs = await session.inspectCurrentFrame({ probeOccluders: Boolean(options.probeOccluders) });
    const pngBuf = await session.capturePngBuffer();
    if (outPngPath) {
      mkdirSync(dirname(outPngPath), { recursive: true });
      writeFileSync(outPngPath, pngBuf);
    }
    let beautyDiff = null;
    if (obs.three.active && obs.three.hasOffscreenPostprocess) {
      beautyDiff = await session.captureThreeBeautyDiff();
    }
    return {
      ok: obs.svgNans.length === 0 && session.pageErrors.length === 0,
      frame: f,
      sec: +(f / session.fps).toFixed(3),
      elapsedMs: Date.now() - t0,
      bundleMs: ownsSession ? session.bundleMs : 0,
      bundleCacheHit: Boolean(session.bundleCacheHit),
      pngPath: outPngPath,
      textCount: obs.allTextLeaves.length,
      overflows: obs.overflows,
      occluderCandidates: obs.occluderCandidates?.length ?? 0,
      svgNans: obs.svgNans,
      three: {
        active: obs.three.active,
        meshCount: obs.three.meshes.length,
        hasOffscreenPostprocess: obs.three.hasOffscreenPostprocess,
        frustumClipped: obs.three.meshes.filter(m => m.frustumClipped || m.nearClipped),
        approxBoundsNodes: obs.three.meshes.filter(m => m.approxBounds),
      },
      beautyDiff,
      pageErrors: [...session.pageErrors],
    };
  } finally {
    if (ownsSession) await session.close();
  }
}

/**
 * Batch Hot-Preview Inspector (v4.1):
 * Opens ONE hot session (optionally reusing `--cacheDir` webpack bundle) and captures N stills
 * at true ~150-250ms/frame, optionally stitching a labeled contact sheet PNG on the same Chromium!
 */
export async function inspectStillsBatch(projectDir, frames = [], outDir = null, options = {}) {
  const tStart = Date.now();
  const absDir = resolve(projectDir);
  const session = await openV4Session(absDir, options);
  const uniqueFrames = [...new Set(
    (frames ?? [])
      .map(n => Math.max(0, Math.min(session.totalFrames - 1, Math.round(Number(n)))))
      .filter(Number.isFinite)
  )].sort((a, b) => a - b);

  const stills = [];
  const dataUrls = [];
  try {
    if (outDir) mkdirSync(resolve(outDir), { recursive: true });
    for (const f of uniqueFrames) {
      const outPng = outDir ? join(resolve(outDir), `still_f${String(f).padStart(4, '0')}.png`) : null;
      const res = await inspectStill(session, f, outPng, options);
      stills.push(res);
      if (options.contactSheetPath && outPng && existsSync(outPng)) {
        dataUrls.push({
          frame: f,
          sec: res.sec,
          url: 'data:image/png;base64,' + readFileSync(outPng).toString('base64'),
        });
      }
    }

    let contactSheetPath = null;
    if (options.contactSheetPath && dataUrls.length > 0) {
      const sheetPage = await session.browser.newPage();
      try {
        const cols = Math.min(3, dataUrls.length);
        const rows = Math.ceil(dataUrls.length / cols);
        const cellW = session.width >= session.height ? 640 : 360;
        const cellH = Math.round((cellW * session.height) / Math.max(1, session.width));
        const headerH = 26;
        const b64 = await sheetPage.evaluate(async ({ items, cols: C, rows: R, W, H, HH }) => {
          const c = document.createElement('canvas');
          c.width = C * W;
          c.height = R * (H + HH);
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#0d1117';
          ctx.fillRect(0, 0, c.width, c.height);
          for (let i = 0; i < items.length; i++) {
            const img = new Image();
            img.src = items[i].url;
            await img.decode();
            const x = (i % C) * W;
            const y = Math.floor(i / C) * (H + HH);
            ctx.fillStyle = '#161b22';
            ctx.fillRect(x, y, W, HH);
            ctx.fillStyle = '#58f2b8';
            ctx.font = 'bold 14px monospace';
            ctx.fillText(`f${items[i].frame} | t=${items[i].sec.toFixed(2)}s`, x + 10, y + 18);
            ctx.drawImage(img, x, y + HH, W, H);
          }
          return c.toDataURL('image/png').split(',')[1];
        }, { items: dataUrls, cols, rows, W: cellW, H: cellH, HH: headerH });
        contactSheetPath = resolve(options.contactSheetPath);
        mkdirSync(dirname(contactSheetPath), { recursive: true });
        writeFileSync(contactSheetPath, Buffer.from(b64, 'base64'));
      } finally {
        await sheetPage.close();
      }
    }

    return {
      ok: stills.every(s => s.ok),
      projectDir: absDir,
      bundleMs: session.bundleMs,
      bundleCacheHit: session.bundleCacheHit,
      framesRasterized: stills.length,
      totalMs: Date.now() - tStart,
      contactSheetPath,
      stills,
    };
  } finally {
    await session.close();
  }
}

function findBeatForFrame(timeline, frame) {
  // P2-1 fix: Match runtime.mjs createV4ClockView semantics during transition overlaps (return last/incoming active beat).
  const beats = timeline?.beats ?? [];
  let matched = null;
  for (const b of beats) {
    if (frame >= b.startFrame && frame < b.endFrame) matched = b;
  }
  return matched ?? beats[beats.length - 1] ?? { id: 'standalone', intent: 'unknown', startFrame: 0, endFrame: timeline?.totalFrames ?? 1 };
}

function measureAudioFlightMetrics(audioManifest, projectDir, seamlessLoop) {
  const hardFailures = [];
  const advisories = [];
  const metrics = {
    active: Boolean(audioManifest?.active),
    mode: audioManifest?.mode ?? 'silent',
    integratedLufs: null,
    peakDbfs: null,
    activeRmsDbfs: null,
    durationSec: null,
    loopEdgeJump: null,
  };

  if (!audioManifest?.active) {
    return { metrics, hardFailures, advisories };
  }

  if (audioManifest.standaloneAudioError) {
    hardFailures.push({
      code: 'V1_AUDIO_FORMAT_INVALID',
      severity: 'critical',
      message: audioManifest.standaloneAudioError,
    });
    return { metrics, hardFailures, advisories };
  }

  const mixRel = audioManifest.mixPath;
  const mixAbs = mixRel ? join(projectDir, mixRel) : null;
  if (!mixAbs || !existsSync(mixAbs)) {
    hardFailures.push({
      code: 'V1_AUDIO_MIX_MISSING',
      severity: 'critical',
      message: `Active audio requires mix WAV at ${mixRel || 'public/audio/mix.wav'}`,
    });
    return { metrics, hardFailures, advisories };
  }

  const wavBuf = readFileSync(mixAbs);
  let pcm;
  let mm;
  try {
    pcm = decodeWavPcm16(wavBuf);
    mm = audioManifest.mixMetrics || (audioManifest.mode === 'external_track' ? null : measureCanonicalWav(wavBuf, 30));
  } catch (err) {
    if (audioManifest.mode === 'external_track') {
      return { metrics, hardFailures, advisories };
    }
    hardFailures.push({ code: 'V1_AUDIO_FORMAT_INVALID', severity: 'critical', message: String(err?.message || err) });
    return { metrics, hardFailures, advisories };
  }
  const lufs = measureLoudnessLufs(pcm.left, pcm.right, pcm.sampleRate);
  let rawPeak = 0;
  let sq = 0;
  for (let i = 0; i < pcm.frames; i++) {
    const p = Math.max(Math.abs(pcm.left[i]), Math.abs(pcm.right[i]));
    if (p > rawPeak) rawPeak = p;
    const m = 0.5 * (pcm.left[i] + pcm.right[i]);
    sq += m * m;
  }
  const peakDbfs = mm ? mm.peakDbfs : (rawPeak > 1e-9 ? +(20 * Math.log10(rawPeak)).toFixed(2) : -120);
  const activeRmsDbfs = mm ? mm.activeRmsDbfs : (sq > 1e-12 ? +(10 * Math.log10(sq / Math.max(1, pcm.frames))).toFixed(2) : -120);
  const durationSec = mm ? mm.durationSec : +(pcm.frames / Math.max(1, pcm.sampleRate)).toFixed(3);

  metrics.integratedLufs = Number.isFinite(lufs) && lufs > -119 ? +lufs.toFixed(2) : null;
  metrics.peakDbfs = peakDbfs;
  metrics.activeRmsDbfs = activeRmsDbfs;
  metrics.durationSec = durationSec;

  if (audioManifest.mode !== 'external_track' && peakDbfs > -0.3) {
    hardFailures.push({
      code: 'V1_AUDIO_CLIPPING',
      severity: 'critical',
      peakDbfs,
      message: `Audio peak ${peakDbfs} dBFS exceeds -0.3 dBFS clipping ceiling`,
    });
  }
  if (activeRmsDbfs < -45) {
    hardFailures.push({
      code: 'V1_AUDIO_DEAD_SILENT',
      severity: 'critical',
      activeRmsDbfs,
      message: `Active audio track is effectively silent (${activeRmsDbfs} dBFS RMS)`,
    });
  }

  if (audioManifest.mode !== 'external_track' && metrics.integratedLufs !== null && (metrics.integratedLufs < -24.0 || metrics.integratedLufs > -11.0)) {
    advisories.push({
      code: 'V1_AUDIO_LOUDNESS_OUT_OF_RANGE',
      severity: 'major',
      integratedLufs: metrics.integratedLufs,
      targetRange: [-24, -11],
      message: `Integrated loudness ${metrics.integratedLufs} LUFS is outside broadcast-comfortable [-24, -11] LUFS`,
    });
  }

  if (seamlessLoop && pcm.frames > 16) {
    const edgeJump = Math.max(
      Math.abs(pcm.left[pcm.frames - 1] - pcm.left[0]),
      Math.abs(pcm.right[pcm.frames - 1] - pcm.right[0])
    );
    metrics.loopEdgeJump = +edgeJump.toFixed(4);
    if (edgeJump > 0.08) {
      hardFailures.push({
        code: 'V1_AUDIO_LOOP_SEAM_CLICK',
        severity: 'major',
        edgeJump: metrics.loopEdgeJump,
        message: `Seamless loop mix.wav has sample discontinuity ${metrics.loopEdgeJump} across N-1 -> 0`,
      });
    }
  }

  return { metrics, hardFailures, advisories };
}

/**
 * Step 3A: Zero-Proxy Engine White-Box Inspector (`V1-Engine`).
 * Works identically on v4 projects AND untouched historical v3/v2/naive projects!
 */
export async function runV1Engine(sessionOrProjectDir, options = {}) {
  const tStart = Date.now();
  const ownsSession = typeof sessionOrProjectDir === 'string';
  const projectDir = ownsSession ? resolve(sessionOrProjectDir) : sessionOrProjectDir.projectDir;
  const metaPre = detectProjectMetadata(projectDir, options);

  // 1. Reachable-Graph Multi-File Determinism Firewall (excludes unimported build/render scripts!)
  const astAudit = auditV4DeterminismFirewall(projectDir, {
    allowMediaTags: metaPre.mode !== 'v4_plan',
    disallowRawUseCurrentFrame: metaPre.mode === 'v4_plan' && metaPre.seamlessLoop,
    entryRel: metaPre.entryRel,
  });
  if (!astAudit.ok && !options.continueOnFirewallError) {
    return {
      ok: false,
      mode: metaPre.mode,
      stage: 'determinism_firewall',
      astAudit,
      hardFailures: astAudit.diagnostics.map(d => ({ ...d, severity: 'critical' })),
      advisories: [],
      flightRecorder: null,
      provenanceIndex: {},
      timing: { totalMs: Date.now() - tStart },
    };
  }

  const session = ownsSession ? await openV4Session(projectDir, options) : sessionOrProjectDir;
  const hardFailures = [];
  const advisories = [];
  const autoWitnesses = [];
  const provenanceIndex = {};

  if (!astAudit.ok) {
    for (const d of astAudit.diagnostics) {
      hardFailures.push({ ...d, severity: 'critical' });
    }
  }

  const { width, height, fps, totalFrames, timeline, audioManifest, plan, seamlessLoop } = session;

  // Hard Axiom: Delivery spec match in v4_plan mode
  if (session.mode === 'v4_plan' && plan?.delivery) {
    if (width !== Number(plan.delivery.width) || height !== Number(plan.delivery.height)) {
      hardFailures.push({
        code: 'V1_DELIVERY_DIMS_MISMATCH',
        severity: 'critical',
        message: `Rendered dims ${width}x${height} != plan delivery ${plan.delivery.width}x${plan.delivery.height}`,
      });
    }
    if (Math.abs(fps - Number(plan.delivery.fps)) > 0.01) {
      hardFailures.push({
        code: 'V1_DELIVERY_FPS_MISMATCH',
        severity: 'critical',
        message: `Rendered fps ${fps} != plan fps ${plan.delivery.fps}`,
      });
    }
    if (timeline && totalFrames !== Number(timeline.totalFrames)) {
      hardFailures.push({
        code: 'V1_DELIVERY_FRAMES_MISMATCH',
        severity: 'critical',
        message: `Rendered durationInFrames ${totalFrames} != compiled timeline ${timeline.totalFrames}`,
      });
    }
  }
  if (plan?.delivery?.audio_required && !audioManifest?.active) {
    hardFailures.push({
      code: 'V1_AUDIO_REQUIRED_MISSING',
      severity: 'critical',
      message: 'delivery.audio_required is true, but audio track is inactive or missing',
    });
  }

  // Sampling grid: beat boundaries + midpoints + motion extrema (0.90 & 0.98) + transition midpoints + uniform stride!
  const stepFrames = Math.max(1, options.gridStepFrames ?? Math.max(1, Math.round(fps * 0.5)));
  const maxFrames = options.maxFrames ?? 96;
  const maxAblationFrames = options.maxAblationFrames ?? 18;
  const maxBeautyDiffFrames = options.maxBeautyDiffFrames ?? 6;
  const freezeThresholdSec = options.freezeThresholdSec ?? 3.0;
  const freezeDuringSpeechSec = options.freezeDuringSpeechSec ?? 2.0;
  const outWitnessDir = options.outWitnessDir ? resolve(options.outWitnessDir) : null;

  const frameSet = new Set([0, Math.max(0, totalFrames - 1)]);
  const ablationCandidates = new Set();

  for (const b of timeline.beats ?? []) {
    const dur = Math.max(1, (b.endFrame ?? totalFrames) - (b.startFrame ?? 0));
    const clampF = (f) => Math.max(0, Math.min(totalFrames - 1, Math.floor(f)));
    const fStart = clampF(b.startFrame + Math.min(dur - 1, Math.round(dur * 0.05)));
    const fMid = clampF(b.startFrame + dur * 0.5);
    const fPeak = clampF(b.startFrame + dur * 0.90);
    const fEnd = clampF(b.endFrame - 1);
    frameSet.add(clampF(b.startFrame));
    frameSet.add(fStart);
    frameSet.add(fMid);
    frameSet.add(fPeak);
    frameSet.add(fEnd);
    ablationCandidates.add(fMid);
    if ((b.intent ?? 'animate') !== 'hold') {
      ablationCandidates.add(fPeak);
      if (dur >= 45) ablationCandidates.add(clampF(b.startFrame + dur * 0.96));
    }
  }
  for (const tr of timeline.transitions ?? []) {
    const tMid = Math.max(0, Math.min(totalFrames - 1, Math.floor((tr.startFrame + tr.endFrame) / 2)));
    frameSet.add(tMid);
  }
  for (const frac of [0.12, 0.35, 0.62, 0.88]) {
    const f = Math.min(totalFrames - 1, Math.floor(totalFrames * frac));
    frameSet.add(f);
    ablationCandidates.add(f);
  }
  const remainingSlots = Math.max(1, maxFrames - frameSet.size);
  const effectiveStep = Math.max(stepFrames, Math.ceil(totalFrames / remainingSlots));
  for (let f = 0; f < totalFrames && frameSet.size < maxFrames; f += effectiveStep) {
    frameSet.add(f);
  }
  const sampledFrames = [...frameSet].sort((a, b) => a - b);

  // Pick up to maxAblationFrames evenly distributed from ablationCandidates
  const sortedAbl = [...ablationCandidates].sort((a, b) => a - b);
  const ablationSet = new Set();
  if (sortedAbl.length <= maxAblationFrames) {
    for (const f of sortedAbl) ablationSet.add(f);
  } else {
    for (let i = 0; i < maxAblationFrames; i++) {
      ablationSet.add(sortedAbl[Math.floor((i * (sortedAbl.length - 1)) / (maxAblationFrames - 1))]);
    }
  }

  let totalScanMs = 0;
  let totalAblationMs = 0;
  let ablationCount = 0;
  let determinismCheck = null;
  let loopResult = null;
  let collectedMinDur = {};

  const textLifetimes = new Map(); // normalizedText -> { text, firstFrame, lastFrame, minContrast, src, samples }
  const frameDiffSeries = []; // { fA, fB, dtSec, mad, beatId, beatIntent, duringSpeech }
  const threeFrustumClips = [];
  const threeApproxNodes = new Map(); // name -> { name, groupName, uuid, sampleFrame, counterfactual }
  const postprocessDiffs = [];
  let threeActiveAny = false;
  let threeOffscreenAny = false;
  let prevDecoded = null;
  let prevFrame = null;
  let beautyDiffBudget = maxBeautyDiffFrames;
  const beautyDiffStride = Math.max(1, Math.floor(sampledFrames.length / Math.max(1, maxBeautyDiffFrames)));
  const witnessBudget = { remaining: 6 };

  async function maybeSaveWitness(tag, frame, pngBuf, box = null, summary = '') {
    if (!outWitnessDir || witnessBudget.remaining <= 0) return null;
    witnessBudget.remaining--;
    mkdirSync(outWitnessDir, { recursive: true });
    const fullName = `v1_${tag}_f${String(frame).padStart(4, '0')}.png`;
    const fullPath = join(outWitnessDir, fullName);
    writeFileSync(fullPath, pngBuf);
    let cropRel = null;
    if (Array.isArray(box) && box[2] >= 12 && box[3] >= 12) {
      const cropName = `v1_${tag}_f${String(frame).padStart(4, '0')}_crop.png`;
      await session.saveCropPng(pngBuf, box, join(outWitnessDir, cropName), 56);
      cropRel = cropName;
    }
    const entry = { tag, frame, sec: +(frame / fps).toFixed(2), fullPng: fullName, cropPng: cropRel, box, summary };
    autoWitnesses.push(entry);
    return entry;
  }

  try {
    const speakingArr = audioManifest?.envelopes?.frameSpeaking ?? [];

    for (let idx = 0; idx < sampledFrames.length; idx++) {
      const f = sampledFrames[idx];
      const t0 = Date.now();
      await session.seekFrame(f, null);
      const obs = await session.inspectCurrentFrame({ probeOccluders: ablationSet.has(f) });
      const pngBuf = await session.capturePngBuffer();
      const decoded = decodePngRgba(pngBuf);
      totalScanMs += Date.now() - t0;

      collectedMinDur = { ...collectedMinDur, ...obs.minDurByBeat };

      // Consecutive-frame pixel MAD for intent-aware freeze detection
      if (prevDecoded !== null && prevFrame !== null) {
        const mad = computeImageMad(prevDecoded, decoded);
        const midF = Math.floor((prevFrame + f) / 2);
        const beat = findBeatForFrame(timeline, midF);
        let duringSpeech = false;
        if (speakingArr.length > 0) {
          let speakCnt = 0;
          for (let sf = prevFrame; sf <= f && sf < speakingArr.length; sf++) {
            if (speakingArr[sf]) speakCnt++;
          }
          duringSpeech = speakCnt > (f - prevFrame + 1) * 0.35;
        }
        frameDiffSeries.push({
          fA: prevFrame,
          fB: f,
          dtSec: +((f - prevFrame) / fps).toFixed(3),
          mad: +mad.toFixed(5),
          beatId: beat.id,
          beatIntent: beat.intent ?? 'unknown',
          duringSpeech,
        });
      }
      prevDecoded = decoded;
      prevFrame = f;

      // Hard Axiom: SVG NaN
      for (const n of obs.svgNans) {
        hardFailures.push({ code: 'V1_SVG_NAN', severity: 'critical', frame: f, ...n });
      }

      // White-box advisory: HTML overflow clipping
      for (const ov of obs.overflows) {
        advisories.push({
          code: 'V1_HTML_OVERFLOW',
          severity: 'major',
          frame: f,
          sec: +(f / fps).toFixed(2),
          ...ov,
        });
        await maybeSaveWitness('overflow', f, pngBuf, ov.box, `HTML overflow on "${ov.text}"`);
      }

      // White-box advisory: per-line leaf text overlap (immune to inline <strong> multi-line wrap & intentional shadow copies!)
      const curBeat = findBeatForFrame(timeline, f);
      const leaves = obs.allTextLeaves.filter(l => !l.isDecorative && l.opacity >= 0.55);
      for (let i = 0; i < leaves.length; i++) {
        const l = leaves[i];
        const normText = l.text.replace(/\s+/g, ' ').trim();
        const lifeKey = normText ? `${l.src || 'anon'}::${curBeat.id}::${normText}` : '';
        if (lifeKey) {
          const cur = textLifetimes.get(lifeKey) || {
            text: normText.slice(0, 80),
            beatId: curBeat.id,
            firstFrame: f,
            lastFrame: f,
            minContrast: null,
            src: l.src,
            samples: 0,
          };
          cur.lastFrame = f;
          cur.samples++;
          if (!cur.src && l.src) cur.src = l.src;
          textLifetimes.set(lifeKey, cur);
        }
        const lLines = l.lineBoxes?.length ? l.lineBoxes : [l.box];
        for (let j = i + 1; j < leaves.length; j++) {
          const lj = leaves[j];
          // P2-2 fix: Skip sibling inline nodes inside the same non-SVG HTML block (e.g., <strong>/<sup>/<sub> with tight line-height)
          if (!l.isSvgText && !lj.isSvgText && l.blockRootId > 0 && l.blockRootId === lj.blockRootId) continue;
          const normJ = lj.text.replace(/\s+/g, ' ').trim();
          // Skip intentional same-text drop-shadow / extrusion duplicate layers
          if (normText && normText === normJ) {
            const cAx = l.box[0] + l.box[2] * 0.5;
            const cAy = l.box[1] + l.box[3] * 0.5;
            const cBx = lj.box[0] + lj.box[2] * 0.5;
            const cBy = lj.box[1] + lj.box[3] * 0.5;
            const maxShift = Math.max(10, 0.35 * Math.max(l.fontSize || 18, lj.fontSize || 18));
            if (Math.hypot(cAx - cBx, cAy - cBy) <= maxShift) continue;
          }
          const jLines = lj.lineBoxes?.length ? lj.lineBoxes : [lj.box];
          let worstRatio = 0;
          let worstBox = null;
          for (const ra of lLines) {
            for (const rb of jLines) {
              const inter = boxIntersect(ra, rb);
              if (!inter || inter[2] <= 4 || inter[3] <= 4) continue;
              const area = boxOverlapArea(ra, rb, 2.0);
              const minArea = Math.min(ra[2] * ra[3], rb[2] * rb[3]);
              if (minArea > 0) {
                const ratio = area / minArea;
                if (ratio > worstRatio) {
                  worstRatio = ratio;
                  worstBox = ra;
                }
              }
            }
          }
          if (worstRatio > 0.22 && worstBox) {
            advisories.push({
              code: 'V1_TEXT_OVERLAP',
              severity: 'major',
              frame: f,
              sec: +(f / fps).toFixed(2),
              a: l.text.slice(0, 40),
              b: lj.text.slice(0, 40),
              srcA: l.src,
              srcB: lj.src,
              overlapRatio: +worstRatio.toFixed(2),
              box: worstBox,
            });
          }
        }
      }

      // Counterfactual ink-ablation text contrast + ZERO-EXTRA-RENDER per-word graphic-over-text occlusion!
      if (ablationSet.has(f) && leaves.length > 0) {
        const ta0 = Date.now();
        const noTextBuf = await session.captureAblationNoTextPng();
        const noTextImg = decodePngRgba(noTextBuf);
        totalAblationMs += Date.now() - ta0;
        ablationCount++;

        for (const l of leaves) {
          const m = measureAblationContrast(decoded, noTextImg, l.box);
          const normText = l.text.replace(/\s+/g, ' ').trim();
          const lifeKey = normText ? `${l.src || 'anon'}::${curBeat.id}::${normText}` : '';
          const cur = lifeKey ? textLifetimes.get(lifeKey) : null;
          if (cur && (cur.minContrast === null || m.contrastRatio < cur.minContrast)) {
            cur.minContrast = m.contrastRatio;
          }
          const isLarge = l.fontSize >= 24 || (l.fontWeight >= 700 && l.fontSize >= 18.5);
          const minWcag = isLarge ? 3.0 : 4.5;
          if (m.inkPixels < 4) {
            advisories.push({
              code: 'V1_BLANK_TEXT_RENDER',
              severity: 'critical',
              frame: f,
              sec: +(f / fps).toFixed(2),
              text: l.text.slice(0, 50),
              src: l.src,
              box: l.box,
              message: `Visible DOM text "${l.text.slice(0, 40)}" produced 0 ink pixels under counterfactual ablation`,
            });
            await maybeSaveWitness('blank_text', f, pngBuf, l.box, `Blank text render "${l.text.slice(0, 30)}"`);
          } else if (m.contrastRatio < minWcag * 0.75) {
            advisories.push({
              code: 'V1_LOW_TEXT_CONTRAST',
              severity: 'major',
              frame: f,
              sec: +(f / fps).toFixed(2),
              text: l.text.slice(0, 50),
              src: l.src,
              box: l.box,
              contrast: m.contrastRatio,
              required: minWcag,
            });
            await maybeSaveWitness('low_contrast', f, pngBuf, l.box, `Low text contrast ${m.contrastRatio}:1 on "${l.text.slice(0, 30)}"`);
          }
        }

        // Two-key proof of graphic-vs-text occlusion & collision (ZERO extra Chromium screenshots!):
        //   Mode A (foreground_occlusion): elementsFromPoint hit an opaque graphic IN FRONT OF the word
        //     + counterfactual (decoded vs noTextImg) confirms text ink is erased (<=1 ink pixel).
        //   Mode B (behind_graphic_collision): a non-enclosing opaque graphic intrudes BEHIND the word
        //     + counterfactual confirms local glyph contrast crashes below 0.85 * WCAG at the collision slice!
        const seenOccl = new Set();
        for (const cand of obs.occluderCandidates ?? []) {
          let zeroInkHits = 0;
          let lowContrastHits = 0;
          let worstContrast = Infinity;
          const isLargeCand = (cand.fontSize || 18) >= 24 || ((cand.fontWeight || 400) >= 700 && (cand.fontSize || 18) >= 18.5);
          const minWcagCand = isLargeCand ? 3.0 : 4.5;
          const microW = Math.max(8, Math.min(18, Math.round(cand.wordBox[2] * 0.30)));
          const microH = Math.max(8, cand.wordBox[3]);
          for (const [hx] of cand.hitPoints) {
            const sliceBox = [
              Math.max(0, Math.floor(hx - microW * 0.5)),
              Math.max(0, Math.floor(cand.wordBox[1])),
              microW,
              microH,
            ];
            const sm = measureAblationContrast(decoded, noTextImg, sliceBox);
            if (sm.inkPixels <= 1) {
              zeroInkHits++;
            } else if (sm.contrastRatio < minWcagCand * 0.85) {
              // P1-2 fix: Also catches 85-95% semi-opaque foreground occluders that collapse local contrast!
              lowContrastHits++;
              if (sm.contrastRatio < worstContrast) worstContrast = sm.contrastRatio;
            }
          }
          const confirmed = zeroInkHits >= 1 || lowContrastHits >= 1;
          if (confirmed) {
            const okKey = `${cand.textSrc || ''}:${cand.occluderSrc || ''}:${cand.word}`;
            if (!seenOccl.has(okKey)) {
              seenOccl.add(okKey);
              advisories.push({
                code: 'V1_GRAPHIC_OCCLUDES_TEXT',
                severity: 'major',
                occlusionMode: cand.mode,
                frame: f,
                sec: +(f / fps).toFixed(2),
                occludedWord: cand.word,
                text: cand.text,
                src: cand.occluderSrc || cand.textSrc,
                textSrc: cand.textSrc,
                occluderSrc: cand.occluderSrc,
                occluderTag: cand.occluderTag,
                hitPointsOccluded: zeroInkHits + lowContrastHits,
                hitPointsTotal: cand.hitPoints.length,
                localContrast: Number.isFinite(worstContrast) ? +worstContrast.toFixed(2) : null,
                requiredContrast: minWcagCand,
                box: cand.wordBox,
                message: cand.mode === 'foreground_occlusion'
                  ? `Foreground <${cand.occluderTag}> (${cand.occluderSrc || 'unknown'}) physically occluded "${cand.word}" in "${cand.text.slice(0, 45)}"`
                  : `Intruding <${cand.occluderTag}> (${cand.occluderSrc || 'unknown'}) collided with "${cand.word}" and collapsed local contrast to ${Number.isFinite(worstContrast) ? worstContrast.toFixed(2) : '0'}:1 (<${minWcagCand}:1)`,
              });
              await maybeSaveWitness('graphic_occludes_text', f, pngBuf, cand.wordBox, `Graphic <${cand.occluderTag}> occludes "${cand.word}"`);
            }
          }
        }
      }

      // Real Three.js engine telemetry
      let frameBeautyDiff = null;
      if (obs.three.active) {
        threeActiveAny = true;
        if (obs.three.hasOffscreenPostprocess) threeOffscreenAny = true;

        for (const m of obs.three.meshes) {
          if (m.frustumClipped || m.nearClipped) {
            threeFrustumClips.push({
              frame: f,
              sec: +(f / fps).toFixed(2),
              mesh: m.name,
              groupName: m.groupName,
              margins: m.margins,
              nearClipped: m.nearClipped,
              box: m.box,
            });
            if (threeFrustumClips.length <= 2) {
              await maybeSaveWitness('3d_frustum', f, pngBuf, m.box, `3D mesh "${m.name}" clipped stage edge/near plane`);
            }
          }
          if (m.approxBounds && !threeApproxNodes.has(m.name) && threeApproxNodes.size < 4) {
            let cf = null;
            if (threeApproxNodes.size < 2) {
              cf = await session.counterfactualHideThreeNode(m.uuid || m.name);
            }
            threeApproxNodes.set(m.name, {
              name: m.name,
              groupName: m.groupName,
              uuid: m.uuid,
              sampleFrame: f,
              box: m.box,
              counterfactual: cf,
            });
          }
        }

        // Universal Beauty-vs-Final post-processing diff (after final PNG is already captured!)
        if (obs.three.hasOffscreenPostprocess && beautyDiffBudget > 0 && (idx % beautyDiffStride === 0 || idx === Math.floor(sampledFrames.length / 2))) {
          beautyDiffBudget--;
          frameBeautyDiff = await session.captureThreeBeautyDiff();
          if (frameBeautyDiff && frameBeautyDiff.postprocess === 'offscreen_detected') {
            postprocessDiffs.push({ frame: f, sec: +(f / fps).toFixed(2), ...frameBeautyDiff });
            if (frameBeautyDiff.bloomBlowoutSuspect) {
              const mainFg = obs.three.meshes.find(m => !m.isBackdrop && m.areaRatio >= 0.01) || null;
              advisories.push({
                code: 'V1_THREE_POSTPROCESS_BLOWOUT',
                severity: 'critical',
                frame: f,
                sec: +(f / fps).toFixed(2),
                contrastRetention: frameBeautyDiff.contrastRetention,
                allContrastRetention: frameBeautyDiff.allContrastRetention,
                whiteBlowoutDelta: frameBeautyDiff.whiteBlowoutDelta,
                allWhiteBlowoutDelta: frameBeautyDiff.allWhiteBlowoutDelta,
                satRetention: frameBeautyDiff.satRetention,
                box: mainFg?.box ?? null,
                message: `Offscreen 3D post-processing blew out highlights vs Beauty pass (fg whiteDelta=+${frameBeautyDiff.whiteBlowoutDelta}, contrastRetention=${frameBeautyDiff.contrastRetention}, allWhiteDelta=+${frameBeautyDiff.allWhiteBlowoutDelta})`,
              });
              await maybeSaveWitness('3d_blowout', f, pngBuf, mainFg?.box ?? null, `3D postprocess blowout at f${f} (whiteDelta=+${frameBeautyDiff.whiteBlowoutDelta})`);
            }
          }
        }
      }

      // Record per-frame pixel→code provenance index (kept for V3-Surgical, scrubbed from V2-Blind!)
      provenanceIndex[String(f)] = {
        frame: f,
        sec: +(f / fps).toFixed(3),
        domNodes: obs.provenanceNodes,
        threeMeshes: obs.three.active ? obs.three.meshes : [],
        hasOffscreenPostprocess: obs.three.hasOffscreenPostprocess,
        bloomBlowoutSuspect: Boolean(frameBeautyDiff?.bloomBlowoutSuspect),
      };
    }

    // Hard Axiom: Random-Access Frame Determinism Check (render fDet -> seek away -> render fDet again!)
    if (options.checkDeterminism !== false && totalFrames >= 4) {
      const fDet = Math.min(totalFrames - 1, Math.floor(totalFrames * 0.45));
      const fOther = (fDet + Math.max(2, Math.floor(totalFrames * 0.25))) % totalFrames;
      await session.seekFrame(fDet, null);
      const imgA = decodePngRgba(await session.capturePngBuffer());
      await session.seekFrame(fOther, null);
      await session.seekFrame(fDet, null);
      const imgB = decodePngRgba(await session.capturePngBuffer());
      const detMad = computeImageMad(imgA, imgB);
      const detOk = detMad <= (options.maxDeterminismMad ?? 0.002);
      determinismCheck = { ok: detOk, testFrame: fDet, detourFrame: fOther, mad: +detMad.toFixed(6) };
      if (!detOk) {
        hardFailures.push({
          code: 'V1_NONDETERMINISTIC_RENDER',
          severity: 'critical',
          frame: fDet,
          mad: determinismCheck.mad,
          message: `Random-access render at f${fDet} drifted by MAD=${determinismCheck.mad} after seeking away to f${fOther}`,
        });
      }
    }

    // Hard Axiom: Exact Seamless Loop Closure (NO `notFrozenDup` false-positive heuristic!)
    if (seamlessLoop) {
      try {
        await session.seekFrame(0, 0);
        const img0 = decodePngRgba(await session.capturePngBuffer());
        await session.seekFrame(totalFrames - 1, totalFrames - 1);
        const imgLast = decodePngRgba(await session.capturePngBuffer());
        await session.seekFrame(0, totalFrames);
        const imgVirtualN = decodePngRgba(await session.capturePngBuffer());
        const virtualClosureMad = computeImageMad(imgVirtualN, img0);
        const seamStepMad = computeImageMad(imgLast, img0);

        const adjDiffs = [];
        const pairCount = Math.min(6, Math.max(2, Math.floor(totalFrames / 12)));
        for (let k = 1; k <= pairCount; k++) {
          const fA = Math.min(totalFrames - 2, Math.floor((k / (pairCount + 1)) * (totalFrames - 2)));
          await session.seekFrame(fA, fA);
          const iA = decodePngRgba(await session.capturePngBuffer());
          await session.seekFrame(fA + 1, fA + 1);
          const iB = decodePngRgba(await session.capturePngBuffer());
          adjDiffs.push(computeImageMad(iA, iB));
        }
        adjDiffs.sort((a, b) => a - b);
        const p90Adj = adjDiffs[Math.min(adjDiffs.length - 1, Math.floor(adjDiffs.length * 0.9))] ?? 0;
        const maxVirtualDiff = options.maxVirtualDiff ?? 0.008;
        const closureOk = virtualClosureMad <= maxVirtualDiff;
        const notJump = seamStepMad <= Math.max(0.004, 4.0 * p90Adj);
        const ok = closureOk && notJump;
        loopResult = {
          ok,
          virtualClosureMad: +virtualClosureMad.toFixed(5),
          seamStepMad: +seamStepMad.toFixed(5),
          p90AdjMad: +p90Adj.toFixed(5),
          closureOk,
          notJump,
        };
        if (!ok) {
          hardFailures.push({
            code: 'V1_LOOP_CLOSURE_FAILED',
            severity: 'critical',
            ...loopResult,
            message: `Seamless loop failed: closureOk=${closureOk} (MAD=${loopResult.virtualClosureMad}), notJump=${notJump} (seam=${loopResult.seamStepMad})`,
          });
        }
      } finally {
        await session.page.evaluate(() => { globalThis.__C2V_VIRTUAL_FRAME__ = null; });
      }
    }

    // Runtime page errors & external network hard axioms
    for (const pe of [...new Set(session.pageErrors)]) {
      hardFailures.push({ code: 'V1_RUNTIME_PAGE_ERROR', severity: 'critical', message: pe });
    }
    for (const url of [...new Set(session.externalNetworkBlocked)]) {
      hardFailures.push({ code: 'V1_EXTERNAL_NETWORK_REQUEST', severity: 'critical', url, message: `Blocked external request: ${url}` });
    }

    // Scene-registered animation minDur check
    for (const [bid, reqF] of Object.entries(collectedMinDur)) {
      const b = timeline.beatMap?.[bid];
      if (b && reqF > b.durationFrames) {
        hardFailures.push({
          code: 'V1_BEAT_MINDUR_TRUNCATION',
          severity: 'major',
          beatId: bid,
          requiredFrames: reqF,
          allocatedFrames: b.durationFrames,
          message: `Beat "${bid}" registered minDur=${reqF}f > allocated ${b.durationFrames}f`,
        });
      }
    }
  } finally {
    if (ownsSession) await session.close();
  }

  // Intent-Aware Dead-Freeze Analysis (strictly distinguishes `animate` beats from legal `hold` beats!)
  // P0-2 & P0-3 fix:
  //   1. Break static span across unsampled gaps (`dtSec > maxContinuousGapSec`).
  //   2. Split static span whenever `beatIntent === 'hold'` transitions to/from non-hold so a brief trailing
  //      settle on an `animate` beat NEVER merges with an adjacent legal `hold` beat!
  //   3. Accumulate exact `speechFrozenSec` instead of boolean ORing a brief speech tail!
  const staticThresh = options.staticMadThreshold ?? 0.0015;
  const maxContinuousGapSec = Math.max(2.5, (effectiveStep / fps) * 2.2);
  const staticSpans = [];
  let curSpan = null;
  for (const d of frameDiffSeries) {
    const pairIsHold = d.beatIntent === 'hold';
    const pairTooSparse = d.dtSec > maxContinuousGapSec;
    if (d.mad < staticThresh && !pairTooSparse) {
      if (curSpan && curSpan.isHold !== pairIsHold) {
        staticSpans.push(curSpan);
        curSpan = null;
      }
      if (!curSpan) {
        curSpan = {
          startFrame: d.fA,
          endFrame: d.fB,
          isHold: pairIsHold,
          beatIds: new Set([d.beatId]),
          intents: new Set([d.beatIntent]),
          speechFrozenSec: d.duringSpeech ? d.dtSec : 0,
          maxMad: d.mad,
        };
      } else {
        curSpan.endFrame = d.fB;
        curSpan.beatIds.add(d.beatId);
        curSpan.intents.add(d.beatIntent);
        if (d.duringSpeech) curSpan.speechFrozenSec += d.dtSec;
        curSpan.maxMad = Math.max(curSpan.maxMad, d.mad);
      }
    } else if (curSpan) {
      staticSpans.push(curSpan);
      curSpan = null;
    }
  }
  if (curSpan) staticSpans.push(curSpan);

  const freezeSpans = [];
  const deadFreezeSuspects = [];
  const totalDurSec = totalFrames / fps;
  for (const sp of staticSpans) {
    const durSec = +((sp.endFrame - sp.startFrame) / fps).toFixed(2);
    const speechFrozenSec = +sp.speechFrozenSec.toFixed(2);
    const duringSpeech = speechFrozenSec >= freezeDuringSpeechSec;
    const intents = [...sp.intents];
    const allHold = sp.isHold;
    const isStandaloneTerminalHold =
      intents.length > 0 &&
      intents.every(x => x === 'unknown') &&
      !duringSpeech &&
      sp.endFrame >= totalFrames - Math.ceil(fps * 0.5) &&
      durSec <= Math.min(6.0, totalDurSec * 0.2);
    const expectedHold = allHold || isStandaloneTerminalHold;
    const suspect = !expectedHold && (durSec >= freezeThresholdSec || duringSpeech);
    const rec = {
      startFrame: sp.startFrame,
      endFrame: sp.endFrame,
      startSec: +(sp.startFrame / fps).toFixed(2),
      endSec: +(sp.endFrame / fps).toFixed(2),
      durationSec: durSec,
      beatIds: [...sp.beatIds],
      intents,
      duringSpeech,
      speechFrozenSec,
      expectedHold,
      suspect,
      maxMad: +sp.maxMad.toFixed(5),
    };
    freezeSpans.push(rec);
    if (suspect) {
      deadFreezeSuspects.push(rec);
      advisories.push({
        code: 'V1_DEAD_FREEZE_SUSPECT',
        severity: durSec >= 5.0 || duringSpeech ? 'critical' : 'major',
        frame: sp.startFrame,
        endFrame: sp.endFrame,
        startSec: rec.startSec,
        endSec: rec.endSec,
        durationSec: durSec,
        beatIds: rec.beatIds,
        duringSpeech,
        speechFrozenSec,
        message: `Scene froze for ${durSec}s (${rec.startSec}s–${rec.endSec}s, ${((durSec / Math.max(0.1, totalDurSec)) * 100).toFixed(0)}% of video) on non-hold beat(s) [${rec.beatIds.join(',')}]`,
      });
    }
  }

  // Audio Flight Metrics & Hard Axioms
  const audioEval = measureAudioFlightMetrics(audioManifest, projectDir, seamlessLoop);
  hardFailures.push(...audioEval.hardFailures);
  advisories.push(...audioEval.advisories);

  // Deduplicate advisories (P2-2 fix: include occludedWord so multiple occluded words in one text leaf are preserved!)
  const uniqueAdvisories = [];
  const seenAdv = new Set();
  for (const a of advisories) {
    const k = `${a.code}:${a.frame ?? ''}:${a.occludedWord ?? a.text ?? a.a ?? a.message ?? ''}`;
    if (!seenAdv.has(k)) {
      seenAdv.add(k);
      uniqueAdvisories.push(a);
    }
  }

  // Deduplicate frustum clips per mesh
  const uniqueFrustumClips = [];
  const seenClipMesh = new Set();
  for (const fc of threeFrustumClips) {
    const k = `${fc.mesh}:${Math.floor(fc.frame / Math.max(1, fps))}`;
    if (!seenClipMesh.has(k)) {
      seenClipMesh.add(k);
      uniqueFrustumClips.push(fc);
    }
  }

  const flightRecorder = {
    version: 'c2v-v4-flight-recorder',
    delivery: { width, height, fps, totalFrames, durationSec: +(totalFrames / fps).toFixed(3), seamlessLoop },
    beats: (timeline?.beats ?? []).map(b => ({ id: b.id, intent: b.intent ?? 'unknown', startFrame: b.startFrame, endFrame: b.endFrame })),
    determinismCheck,
    loopResult,
    audio: audioEval.metrics,
    textLifetimes: [...textLifetimes.values()].map(t => ({
      text: t.text,
      firstFrame: t.firstFrame,
      lastFrame: t.lastFrame,
      firstSec: +(t.firstFrame / fps).toFixed(2),
      lastSec: +(t.lastFrame / fps).toFixed(2),
      minContrast: t.minContrast,
      src: t.src,
    })),
    freezeAnalysis: {
      sampledPairs: frameDiffSeries.length,
      staticSpans: freezeSpans,
      deadFreezeSuspects,
      longestSuspectSec: deadFreezeSuspects.reduce((m, s) => Math.max(m, s.durationSec), 0),
    },
    three: {
      active: threeActiveAny,
      hasOffscreenPostprocess: threeOffscreenAny,
      frustumClips: uniqueFrustumClips,
      approxBoundsNodes: [...threeApproxNodes.values()],
      postprocessDiffs,
      blowoutSuspectCount: postprocessDiffs.filter(p => p.bloomBlowoutSuspect).length,
    },
    advisories: uniqueAdvisories,
    autoWitnesses,
  };

  const liveProjectHash = computeLivePackagedHash(projectDir);
  return {
    ok: hardFailures.length === 0,
    mode: session.mode,
    projectHash: liveProjectHash,
    hardFailures,
    advisories: uniqueAdvisories,
    flightRecorder,
    provenanceIndex,
    collectedMinDur,
    timing: {
      bundleMs: session.bundleMs,
      bundleCacheHit: Boolean(session.bundleCacheHit),
      scanMs: totalScanMs,
      ablationMs: totalAblationMs,
      ablationCount,
      sampledFrameCount: sampledFrames.length,
      totalMs: Date.now() - tStart,
    },
  };
}

/**
 * Step 4B: Deterministic Multi-Turn Edit-Locality Proof (`proveEditLocality` v4.1).
 * Verifies ALL THREE NLE Ripple-Edit Invariants on every UNTOUCHED beat between Turn k-1 and Turn k:
 *   1. Duration invariance (`durNext === durPrev` in elastic mode — catches STN squeezing untouched beats!)
 *   2. Narration relative-offset invariance (`|relNarStartNext - relNarStartPrev| <= 1f`)
 *   3. Pixel-level invariance (`MAD <= maxAllowedMad`) at identical `localOffset` frames inside the unified
 *      non-transition interior window (immune to neighbor transition additions/changes!).
 */
export async function proveEditLocality(prevProjectDir, nextProjectDir, {
  editedBeatIds = [],
  timelinePrev = null,
  timelineNext = null,
  samplesPerBeat = 3,
  maxAllowedMad = 0.0015,
  enforceDurationInvariance = null,
  cacheDir = null,
} = {}) {
  const prevDir = resolve(prevProjectDir);
  const nextDir = resolve(nextProjectDir);
  const prevProjectHash = computeLivePackagedHash(prevDir);
  const nextProjectHash = computeLivePackagedHash(nextDir);
  // P1-4 fix: Share { injectProvenance: true, hookThree: true } bundle cache key with v1-engine (hooks short-circuit when diagEnabled=false!)
  const prevSession = await openV4Session(prevDir, { diagEnabled: false, injectProvenance: true, hookThree: true, cacheDir });
  const nextSession = await openV4Session(nextDir, { diagEnabled: false, injectProvenance: true, hookThree: true, cacheDir });

  try {
    const tlPrev = timelinePrev || prevSession.timeline;
    const tlNext = timelineNext || nextSession.timeline;
    const editedSet = new Set(editedBeatIds);
    const checkDurLock = enforceDurationInvariance !== null ? Boolean(enforceDurationInvariance) : !tlNext?.isFixedDuration;

    const prevBeats = new Map((tlPrev?.beats ?? []).map(b => [b.id, b]));
    const nextBeats = new Map((tlNext?.beats ?? []).map(b => [b.id, b]));

    const transitionMarginFor = (tl, beatId) => {
      let inPad = 0;
      let outPad = 0;
      for (const tr of tl?.transitions ?? []) {
        if (tr.toBeatId === beatId) inPad = Math.max(inPad, tr.durationFrames ?? 0);
        if (tr.fromBeatId === beatId) outPad = Math.max(outPad, tr.durationFrames ?? 0);
      }
      return { inPad, outPad };
    };

    const untouchedBeats = [];
    for (const [id, bPrev] of prevBeats.entries()) {
      if (editedSet.has(id)) continue;
      if (nextBeats.has(id)) untouchedBeats.push({ id, prev: bPrev, next: nextBeats.get(id) });
    }

    const fracs = samplesPerBeat <= 1
      ? [0.5]
      : Array.from({ length: samplesPerBeat }, (_, i) => +(0.15 + (i * 0.70) / (samplesPerBeat - 1)).toFixed(4));

    const untouchedBeatsChecked = [];
    const violations = [];

    for (const pair of untouchedBeats) {
      const { id, prev: bP, next: bN } = pair;
      const durP = Math.max(1, bP.durationFrames ?? (bP.endFrame - bP.startFrame));
      const durN = Math.max(1, bN.durationFrames ?? (bN.endFrame - bN.startFrame));
      const durDeltaFrames = durN - durP;
      const durationOk = !checkDurLock || durDeltaFrames === 0;

      let narOffsetDeltaFrames = null;
      let narrationOffsetOk = true;
      if (bP.narration && bN.narration && Number.isInteger(bP.narration.startFrame) && Number.isInteger(bN.narration.startFrame)) {
        const relP = bP.narration.startFrame - bP.startFrame;
        const relN = bN.narration.startFrame - bN.startFrame;
        narOffsetDeltaFrames = relN - relP;
        if (checkDurLock && Math.abs(narOffsetDeltaFrames) > 1) {
          narrationOffsetOk = false;
        }
      }

      const padP = transitionMarginFor(tlPrev, id);
      const padN = transitionMarginFor(tlNext, id);
      // P0-4 fix: Use ONE unified interior window across both turns (covering full 0.45 overlap cap -> 0.46)
      // and compare the EXACT same localOffset frame on both turns so adding/editing a neighbor transition never phase-shifts!
      const minDur = Math.max(1, Math.min(durP, durN));
      const safeIn = Math.min(Math.floor(minDur * 0.46), Math.max(padP.inPad, padN.inPad));
      const safeOut = Math.min(Math.floor(minDur * 0.46), Math.max(padP.outPad, padN.outPad));
      const innerDur = Math.max(1, minDur - safeIn - safeOut);

      const samples = [];
      let maxMad = 0;
      let sumMad = 0;

      for (const p of fracs) {
        const localOffset = safeIn + Math.min(innerDur - 1, Math.floor(p * innerDur));
        const fPrev = Math.min(prevSession.totalFrames - 1, bP.startFrame + localOffset);
        const fNext = Math.min(nextSession.totalFrames - 1, bN.startFrame + localOffset);

        await prevSession.seekFrame(fPrev, null);
        const imgPrev = decodePngRgba(await prevSession.capturePngBuffer());
        await nextSession.seekFrame(fNext, null);
        const imgNext = decodePngRgba(await nextSession.capturePngBuffer());

        const mad = computeImageMad(imgPrev, imgNext);
        samples.push({ progress: p, localOffset, fPrev, fNext, mad: +mad.toFixed(6) });
        if (mad > maxMad) maxMad = mad;
        sumMad += mad;
      }

      const pixelOk = maxMad <= maxAllowedMad;
      const beatOk = pixelOk && durationOk && narrationOffsetOk;
      const rec = {
        beatId: id,
        prevRange: [bP.startFrame, bP.endFrame],
        nextRange: [bN.startFrame, bN.endFrame],
        prevDurFrames: durP,
        nextDurFrames: durN,
        durDeltaFrames,
        narOffsetDeltaFrames,
        shiftedFrames: bN.startFrame - bP.startFrame,
        pixelOk,
        durationOk,
        narrationOffsetOk,
        ok: beatOk,
        maxMad: +maxMad.toFixed(6),
        meanMad: +(sumMad / samples.length).toFixed(6),
        samples,
      };
      untouchedBeatsChecked.push(rec);
      if (!durationOk) {
        violations.push({
          code: 'V4_LOCALITY_DURATION_DRIFT',
          beatId: id,
          prevDurFrames: durP,
          nextDurFrames: durN,
          durDeltaFrames,
          message: `Untouched beat "${id}" duration drifted by ${durDeltaFrames}f (${durP}f -> ${durN}f) in elastic mode`,
        });
      }
      if (!narrationOffsetOk) {
        violations.push({
          code: 'V4_LOCALITY_NARRATION_DRIFT',
          beatId: id,
          narOffsetDeltaFrames,
          message: `Untouched beat "${id}" narration relative start offset drifted by ${narOffsetDeltaFrames}f`,
        });
      }
      if (!pixelOk) {
        const worst = samples.reduce((a, b) => (b.mad > a.mad ? b : a), samples[0]);
        violations.push({
          code: 'V4_LOCALITY_PIXEL_DRIFT',
          beatId: id,
          maxMad: rec.maxMad,
          maxAllowedMad,
          worstSample: worst,
          message: `Untouched beat "${id}" drifted visually by MAD=${rec.maxMad} at progress=${worst.progress} (prev f${worst.fPrev} vs next f${worst.fNext})`,
        });
      }
    }

    return {
      ok: violations.length === 0,
      prevProjectHash,
      nextProjectHash,
      enforceDurationInvariance: checkDurLock,
      editedBeatIds: [...editedSet],
      untouchedBeatCount: untouchedBeatsChecked.length,
      maxAllowedMad,
      untouchedBeatsChecked,
      violations,
      timing: {
        bundleMs: (prevSession.bundleMs ?? 0) + (nextSession.bundleMs ?? 0),
        bundleCount: (prevSession.bundleCacheHit ? 0 : 1) + (nextSession.bundleCacheHit ? 0 : 1),
        bundleCacheHits: (prevSession.bundleCacheHit ? 1 : 0) + (nextSession.bundleCacheHit ? 1 : 0),
      },
    };
  } finally {
    await prevSession.close();
    await nextSession.close();
  }
}
