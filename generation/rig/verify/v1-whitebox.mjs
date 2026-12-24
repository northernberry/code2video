// V1: Deterministic whitebox verification + automatic counterfactual rig perturbation probes.
// 100% task-agnostic: consumes only generic project.json, direction.json, compileRig, storyboard checks,
// and unmodified scanBindings() from scripts/relation-probe/binding/scan.mjs.

import { bundle } from '@remotion/bundler';
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { digest, readJSON } from '../../../src/contracts.mjs';
import { descriptor } from '../../../src/project.mjs';
import { compileRig } from '../compile.mjs';
import {
  auditRigAgainstStoryboard,
  checkStoryboard,
  extractStoryboardIdentities,
} from '../storyboard.mjs';
import { scanBindings } from '../../../scripts/relation-probe/binding/scan.mjs';

export const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export function resolveChromePath(chromePath) {
  return chromePath || process.env.C2V_CHROME || DEFAULT_CHROME;
}

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
};

const TIME_EXPR_RE = /^([A-Za-z][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})?)(?:\+(\d+))?$/;

function inside(root, p) {
  const rel = relative(root, p);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function ownerOf(key) {
  const dot = key.indexOf('.');
  return dot > 0 ? key.slice(0, dot) : key;
}

function refEntity(ref) {
  if (typeof ref !== 'string' || ref.startsWith('self.')) return null;
  const idx = ref.lastIndexOf('.');
  return idx > 0 ? ref.slice(0, idx) : null;
}

function resolveTimeBound(bound, events, frames, isEnd) {
  if (bound === undefined || bound === null) return isEnd ? frames : 0;
  if (Number.isInteger(bound)) return bound;
  if (typeof bound === 'string' && events) {
    const m = bound.match(TIME_EXPR_RE);
    if (m && Number.isInteger(events[m[1]])) {
      const val = events[m[1]] + (m[2] !== undefined ? Number(m[2]) : 0);
      return isEnd ? Math.min(frames, val) : val;
    }
  }
  return null;
}

function isWindowActiveAt(when, frame, events, frames) {
  if (!when) return true;
  const s = resolveTimeBound(when[0], events, frames, false);
  const e = resolveTimeBound(when[1], events, frames, true);
  if (s === null || e === null) return false;
  return frame >= s && frame < e;
}

async function serveBundleDir(root) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      const name = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const target = await realpath(resolve(root, '.' + (name === '/' ? '/index.html' : name)));
      if (!inside(root, target) || !(await stat(target)).isFile()) {
        throw new Error('not served');
      }
      res.setHeader('Content-Type', MIME[extname(target)] ?? 'application/octet-stream');
      if (req.method === 'HEAD') res.end();
      else createReadStream(target).on('error', () => res.destroy()).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(ok => server.close(ok)),
  };
}

async function waitRemotionReady(page) {
  await page.waitForFunction(
    () => window.remotion_cancelledError !== undefined || window.remotion_renderReady === true,
    null,
    { timeout: 10000 }
  );
  if (await page.evaluate(() => window.remotion_cancelledError !== undefined)) {
    throw new Error('Project cancelled its render');
  }
}

// Browser-side helper: checks SVG NaN/Infinity/undefined attributes and collects both stage & camera-inverse scene boxes.
function inspectFrameGeometryAndSvg({ keys, stageWidth, stageHeight }) {
  const stage = document.getElementById('remotion-canvas');
  const stageRect = stage?.getBoundingClientRect();
  if (!stage || !stageRect?.width || !stageRect.height) {
    throw new Error('No measurable composition stage');
  }
  const sx = stageWidth / stageRect.width;
  const sy = stageHeight / stageRect.height;

  const badTokenRe = /(?:^|[^A-Za-z0-9_-])(NaN|Infinity|undefined)(?:$|[^A-Za-z0-9_-])/;
  const nanIssues = [];
  for (const el of stage.querySelectorAll('svg, svg *')) {
    for (const attr of el.attributes) {
      if (badTokenRe.test(attr.value)) {
        nanIssues.push({
          tag: el.localName,
          id: el.getAttribute('data-c2v-id') ?? el.getAttribute('id') ?? null,
          part: el.getAttribute('data-c2v-part') ?? null,
          attr: attr.name,
          value: attr.value.length > 120 ? attr.value.slice(0, 120) + '...' : attr.value,
        });
      }
    }
  }

  const allBoundNodes = [...stage.querySelectorAll('[data-c2v-id],[data-c2v-part]')].filter(
    n => !n.closest('defs,clipPath,mask,symbol,pattern,marker')
  );
  const cameraMatches = allBoundNodes.filter(n => n.dataset.c2vId === 'camera');
  const validMatrix = m =>
    m &&
    [m.a, m.b, m.c, m.d, m.e, m.f].every(Number.isFinite) &&
    Math.abs(m.a * m.d - m.b * m.c) > 1e-12;

  let cameraEl = null;
  let cameraCtm = null;
  let cameraInv = null;
  if (cameraMatches.length === 1 && typeof cameraMatches[0].getScreenCTM === 'function') {
    const ctm = cameraMatches[0].getScreenCTM();
    if (validMatrix(ctm)) {
      cameraEl = cameraMatches[0];
      cameraCtm = ctm;
      cameraInv = ctm.inverse();
    }
  }

  const transformCorners = (m, x, y, w, h) => {
    const pts = [
      [x, y],
      [x + w, y],
      [x, y + h],
      [x + w, y + h],
    ].map(([px, py]) => [m.a * px + m.c * py + m.e, m.b * px + m.d * py + m.f]);
    const xs = pts.map(p => p[0]);
    const ys = pts.map(p => p[1]);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    return [minX, minY, maxX - minX, maxY - minY];
  };

  const boxes = {};
  for (const key of keys) {
    const dot = key.indexOf('.');
    const entity = dot > 0 ? key.slice(0, dot) : key;
    const part = dot > 0 ? key.slice(dot + 1) : null;
    const owners = allBoundNodes.filter(n => n.dataset.c2vId === entity);
    if (owners.length !== 1 || owners[0].localName === 'use') continue;
    const hits = !part
      ? owners
      : allBoundNodes.filter(n => n.dataset.c2vPart === part && n.closest('[data-c2v-id]') === owners[0]);
    if (hits.length !== 1 || hits[0].localName === 'use') continue;

    const n = hits[0];
    const r = n.getBoundingClientRect();
    if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) continue;
    const stageBox = [
      (r.x - stageRect.x) * sx,
      (r.y - stageRect.y) * sy,
      r.width * sx,
      r.height * sy,
    ];

    let sceneBox = null;
    let coordSpace = 'stage';
    const inCamera = Boolean(cameraEl && cameraInv && cameraEl.contains(n));
    if (inCamera && typeof n.getScreenCTM === 'function' && typeof n.getBBox === 'function') {
      const nodeCtm = n.getScreenCTM();
      if (validMatrix(nodeCtm)) {
        const b = n.getBBox();
        if ([b.x, b.y, b.width, b.height].every(Number.isFinite) && (b.width > 0 || b.height > 0)) {
          const rel = cameraInv.multiply(nodeCtm);
          if (validMatrix(rel)) {
            sceneBox = transformCorners(rel, b.x, b.y, b.width, b.height);
            coordSpace = 'camera_inverse_bbox';
          }
        }
      }
    }
    if (!sceneBox && inCamera && cameraInv) {
      sceneBox = transformCorners(cameraInv, r.x, r.y, r.width, r.height);
      coordSpace = 'camera_inverse_rect';
    }
    if (!sceneBox && typeof n.getScreenCTM === 'function' && typeof n.getBBox === 'function' && n.ownerSVGElement) {
      const rootCtm = n.ownerSVGElement.getScreenCTM();
      const nodeCtm = n.getScreenCTM();
      if (validMatrix(rootCtm) && validMatrix(nodeCtm)) {
        const b = n.getBBox();
        if ([b.x, b.y, b.width, b.height].every(Number.isFinite) && (b.width > 0 || b.height > 0)) {
          const rel = rootCtm.inverse().multiply(nodeCtm);
          if (validMatrix(rel)) {
            sceneBox = transformCorners(rel, b.x, b.y, b.width, b.height);
            coordSpace = 'svg_root_bbox';
          }
        }
      }
    }
    if (!sceneBox) {
      sceneBox = [...stageBox];
      coordSpace = 'stage';
    }

    boxes[key] = {
      tag: n.localName,
      coordSpace,
      stageBox,
      sceneBox,
      centerStage: [stageBox[0] + stageBox[2] / 2, stageBox[1] + stageBox[3] / 2],
      centerScene: [sceneBox[0] + sceneBox[2] / 2, sceneBox[1] + sceneBox[3] / 2],
    };
  }

  return {
    nanIssues,
    cameraPresent: Boolean(cameraEl),
    cameraMatrix: cameraCtm ? [cameraCtm.a, cameraCtm.b, cameraCtm.c, cameraCtm.d, cameraCtm.e, cameraCtm.f] : null,
    boxes,
  };
}

// Same-origin Remotion 4.0.550 bundled capture session supporting sparse frame lists in one page context.
export async function openProjectCaptureSession(projectDir, { chromePath, browser: externalBrowser = null } = {}) {
  const projectFile = join(projectDir, 'project.json');
  const dir = dirname(await realpath(projectFile));
  const d = descriptor(readJSON(projectFile));
  const entryPoint = await realpath(resolve(dir, d.entry));
  if (!inside(dir, entryPoint)) throw new Error('Project entry outside descriptor directory');
  const publicDir = d.publicDir ? await realpath(resolve(dir, d.publicDir)) : null;
  if (publicDir && !inside(dir, publicDir)) throw new Error('Project publicDir outside descriptor directory');

  const out = await mkdtemp(join(tmpdir(), 'c2v-verify-bundle-'));
  let web = null;
  let ownedBrowser = null;
  const browser = externalBrowser;

  const close = async () => {
    try {
      await ownedBrowser?.close();
    } finally {
      try {
        await web?.close();
      } finally {
        await rm(out, { recursive: true, force: true });
      }
    }
  };

  try {
    await bundle({ entryPoint, rootDir: dir, publicDir, outDir: out, enableCaching: false, gitSource: null });
    web = await serveBundleDir(await realpath(out));
    const activeBrowser =
      browser ?? (ownedBrowser = await chromium.launch({ executablePath: resolveChromePath(chromePath), headless: true }));

    return {
      browser: activeBrowser,
      close,
      async captureFrames(frameList, { override = {}, inspectFrame = null } = {}) {
        const sortedFrames = [...new Set(frameList)].sort((a, b) => a - b);
        const context = await activeBrowser.newContext({ viewport: { width: 960, height: 540 }, serviceWorkers: 'block' });
        try {
          const page = await context.newPage();
          const issues = new Set();
          page.on('pageerror', e => issues.add('page: ' + e.message));
          page.on('response', r => {
            if (r.status() >= 400 && new URL(r.url()).pathname !== '/favicon.ico') {
              issues.add('asset HTTP ' + r.status() + ': ' + new URL(r.url()).pathname);
            }
          });
          await context.route('**/*', async route => {
            const u = new URL(route.request().url());
            if (u.origin === web.origin || ['data:', 'blob:'].includes(u.protocol)) {
              await route.continue();
            } else {
              issues.add('external asset blocked');
              await route.abort();
            }
          });
          page.on('requestfailed', r => {
            if (r.url().startsWith(web.origin + '/') && r.failure()?.errorText !== 'net::ERR_ABORTED') {
              issues.add('failed local request: ' + new URL(r.url()).pathname);
            }
          });
          await page.addInitScript(
            props => {
              window.process ??= {};
              window.process.env ??= {};
              window.process.env.NODE_ENV = 'production';
              Object.assign(window, {
                remotion_puppeteerTimeout: 8000,
                remotion_inputProps: JSON.stringify(props),
                remotion_initialFrame: 0,
                remotion_isMainTab: true,
                remotion_attempt: 1,
                remotion_audioEnabled: true,
                remotion_videoEnabled: true,
                remotion_sampleRate: 48000,
              });
            },
            { ...(d.inputProps ?? {}), ...override }
          );

          await page.goto(web.origin, { waitUntil: 'load', timeout: 15000 });
          await page.waitForFunction(() => typeof window.remotion_setBundleMode === 'function', null, { timeout: 10000 });
          if ((await page.evaluate(() => window.remotion_version)) !== '4.0.550') {
            throw new Error('Untested Remotion bundle version');
          }
          await page.evaluate(() => window.remotion_setBundleMode({ type: 'evaluation' }));
          await waitRemotionReady(page);
          const m = await page.evaluate(id => window.remotion_calculateComposition(id), d.composition);
          const { width, height, fps, durationInFrames: totalFrames } = m;
          if (
            ![width, height, totalFrames].every(v => Number.isSafeInteger(v) && v > 0) ||
            Math.max(width, height) > 8192 ||
            totalFrames > 14400 ||
            !(fps > 0 && fps <= 240)
          ) {
            throw new Error('Unsupported composition metadata');
          }
          for (const f of sortedFrames) {
            if (!Number.isSafeInteger(f) || f < 0 || f >= totalFrames) {
              throw new Error(`Frame ${f} outside composition range [0, ${totalFrames})`);
            }
          }

          await page.setViewportSize({ width, height });
          await page.evaluate(
            ({ m: meta, id }) =>
              window.remotion_setBundleMode({
                type: 'composition',
                compositionName: id,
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
              }),
            { m, id: d.composition }
          );
          await waitRemotionReady(page);
          await page.waitForSelector('#remotion-canvas', { timeout: 10000 });
          await page.evaluate(() => document.fonts.ready.then(() => true));

          const samples = [];
          for (const frame of sortedFrames) {
            await page.evaluate(
              ({ frame: f, id }) => window.remotion_setFrame(f, id, 1),
              { frame, id: d.composition }
            );
            await waitRemotionReady(page);
            const result = inspectFrame ? await inspectFrame(page, frame, { width, height, fps, totalFrames }) : null;
            samples.push({ frame, data: result });
          }

          const failedFonts = await page.evaluate(async () => {
            await document.fonts.ready;
            return [...document.fonts].filter(f => f.status === 'error').map(f => f.family);
          });
          for (const family of failedFonts) issues.add('failed declared font: ' + family);

          return {
            composition: d.composition,
            clock: { fps, frames: totalFrames },
            stage: { width, height },
            samples,
            evidenceIssues: [...issues],
          };
        } finally {
          await context.close();
        }
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}

// ============================================================================
// V1.1: Static Integrity, Five SHA-256 Hashes & Independent Recomputation
// ============================================================================
export function verifyV1Integrity(projectDir) {
  const diagnostics = [];
  const requiredFiles = ['project.json', 'direction.json', 'entry.jsx', 'Scene.jsx', 'rig-compile.js', 'rig-wrappers.js'];
  const missingFiles = requiredFiles.filter(f => !existsSync(join(projectDir, f)));
  if (missingFiles.length) {
    diagnostics.push({
      code: 'V1_PROJECT_MISSING_FILES',
      severity: 'critical',
      layer: 'L1_L2_integrity',
      missingFiles,
      message: `Missing required project file(s): ${missingFiles.join(', ')}`,
    });
    return {
      ok: false,
      hashes: { ok: false, checks: {} },
      storyboard: null,
      compiled: null,
      audit: null,
      compiledEventsCheck: { ok: false, diffs: [] },
      direction: null,
      diagnostics,
    };
  }

  let projectDesc = null;
  let direction = null;
  try {
    projectDesc = descriptor(readJSON(join(projectDir, 'project.json')));
  } catch (err) {
    diagnostics.push({
      code: 'V1_PROJECT_DESCRIPTOR_INVALID',
      severity: 'critical',
      layer: 'L1_L2_integrity',
      message: err.message,
    });
  }

  try {
    direction = readJSON(join(projectDir, 'direction.json'));
  } catch (err) {
    diagnostics.push({
      code: 'V1_DIRECTION_PARSE_ERROR',
      severity: 'critical',
      layer: 'L1_L2_integrity',
      message: `Failed to parse direction.json: ${err.message}`,
    });
    return {
      ok: false,
      project: projectDesc,
      hashes: { ok: false, checks: {} },
      storyboard: null,
      compiled: null,
      audit: null,
      compiledEventsCheck: { ok: false, diffs: [] },
      direction: null,
      diagnostics,
    };
  }

  // 1. Five SHA-256 hashes (brief, storyboard, rigPlan, rig-compile.js, rig-wrappers.js)
  const compileSrc = readFileSync(join(projectDir, 'rig-compile.js'), 'utf8');
  const wrappersSrc = readFileSync(join(projectDir, 'rig-wrappers.js'), 'utf8');
  const declaredHashes = direction.hashes && typeof direction.hashes === 'object' ? direction.hashes : {};

  const computedHashes = {
    brief: direction.brief !== undefined ? digest(JSON.stringify(direction.brief)) : null,
    storyboard: direction.storyboard !== undefined ? digest(JSON.stringify(direction.storyboard)) : null,
    rigPlan: direction.rigPlan !== undefined ? digest(JSON.stringify(direction.rigPlan)) : null,
    compiler: digest(compileSrc),
    wrappers: digest(wrappersSrc),
  };

  const hashChecks = {};
  let hashesOk = true;
  for (const field of ['brief', 'storyboard', 'rigPlan', 'compiler', 'wrappers']) {
    const expected = typeof declaredHashes[field] === 'string' ? declaredHashes[field] : null;
    const actual = computedHashes[field];
    const ok = Boolean(expected && actual && expected === actual);
    hashChecks[field] = { ok, expected, actual };
    if (!ok) {
      hashesOk = false;
      diagnostics.push({
        code: 'V1_HASH_MISMATCH',
        severity: 'critical',
        layer: 'L1_L2_integrity',
        field,
        expected,
        actual,
        message: `SHA-256 hash mismatch for "${field}" (declared=${expected}, computed=${actual})`,
      });
    }
  }

  // 2. Independent storyboard validation
  let storyboardResult = null;
  try {
    storyboardResult = checkStoryboard(direction.brief, direction.storyboard);
  } catch (err) {
    diagnostics.push({
      code: 'V1_STORYBOARD_INVALID',
      severity: 'critical',
      layer: 'L1_event',
      sourceCode: err.code ?? null,
      detail: err.detail ?? null,
      message: err.message,
    });
  }

  // 3. Independent rig compilation (NEVER trusting receiptOnly)
  let compiled = null;
  try {
    compiled = compileRig(direction.rigPlan);
  } catch (err) {
    diagnostics.push({
      code: 'V1_RIG_COMPILE_FAILED',
      severity: 'critical',
      layer: 'L2_relation',
      sourceCode: err.code ?? null,
      detail: err.detail ?? null,
      message: err.message,
    });
  }

  // 4. Independent L1 -> L2 audit
  let audit = null;
  if (direction.storyboard && direction.rigPlan) {
    try {
      audit = auditRigAgainstStoryboard(direction.storyboard, direction.rigPlan, compiled);
    } catch (err) {
      diagnostics.push({
        code: 'V1_STORYBOARD_AUDIT_FAILED',
        severity: 'critical',
        layer: 'L2_relation',
        sourceCode: err.code ?? null,
        detail: err.detail ?? null,
        message: err.message,
      });
    }
  }

  // 5. Independent verification of compiledEvents receipt vs recomputed events
  const compiledEventsCheck = {
    ok: false,
    receiptOnly: direction.compiledEvents?.receiptOnly ?? null,
    expected: compiled ? { ...compiled.events } : null,
    actual: direction.compiledEvents?.events && typeof direction.compiledEvents.events === 'object'
      ? { ...direction.compiledEvents.events }
      : null,
    diffs: [],
  };

  if (compiled) {
    const receipt = compiledEventsCheck.actual;
    if (!receipt) {
      compiledEventsCheck.diffs.push({ kind: 'missing_receipt', event: null, expected: compiled.events, actual: null });
    } else {
      const allEventIds = new Set([...Object.keys(compiled.events), ...Object.keys(receipt)]);
      for (const evId of [...allEventIds].sort()) {
        const exp = Object.hasOwn(compiled.events, evId) ? compiled.events[evId] : undefined;
        const act = Object.hasOwn(receipt, evId) ? receipt[evId] : undefined;
        if (exp !== act) {
          compiledEventsCheck.diffs.push({
            kind: exp === undefined ? 'extra_in_receipt' : act === undefined ? 'missing_in_receipt' : 'frame_mismatch',
            event: evId,
            expected: exp ?? null,
            actual: act ?? null,
          });
        }
      }
    }
    compiledEventsCheck.ok = compiledEventsCheck.diffs.length === 0;
    if (!compiledEventsCheck.ok) {
      diagnostics.push({
        code: 'V1_COMPILED_EVENTS_MISMATCH',
        severity: 'critical',
        layer: 'L2_relation',
        diffs: compiledEventsCheck.diffs,
        message: `compiledEvents receipt disagrees with independently recomputed rig events (${compiledEventsCheck.diffs.length} diff(s))`,
      });
    }
  }

  const ok = diagnostics.length === 0;
  return {
    ok,
    project: projectDesc,
    hashes: { ok: hashesOk, checks: hashChecks },
    storyboard: storyboardResult,
    compiled,
    audit,
    compiledEventsCheck,
    direction,
    diagnostics,
  };
}

// ============================================================================
// Generic Verification Keyframe Selector
// ============================================================================
export function selectVerificationFrames(direction, compiled = null, { maxFrames = 16 } = {}) {
  const beats = direction?.storyboard?.beats ?? [];
  const totalFrames =
    compiled?.frames ??
    direction?.rigPlan?.frames ??
    direction?.brief?.delivery?.frame_count ??
    beats.at(-1)?.end ??
    0;

  if (!Number.isInteger(totalFrames) || totalFrames <= 0) return [];
  const cap = Math.max(1, Number.isInteger(maxFrames) ? maxFrames : 16);
  const selected = new Set();

  // Tier 1: first frame 0 and last frame totalFrames - 1
  selected.add(0);
  if (cap >= 2 && totalFrames > 1) selected.add(totalFrames - 1);

  // Tier 2: every beat midpoint (uniformly covering all beats)
  const beatMids = beats.map(b => {
    const mid = Math.floor((b.start + b.end - 1) / 2);
    return Math.max(0, Math.min(totalFrames - 1, mid));
  });
  const uniqueBeatMids = [...new Set(beatMids)].filter(f => !selected.has(f));
  if (selected.size + uniqueBeatMids.length <= cap) {
    for (const f of uniqueBeatMids) selected.add(f);
  } else {
    const slots = cap - selected.size;
    for (let i = 0; i < slots; i++) {
      const idx = Math.min(uniqueBeatMids.length - 1, Math.floor((i * uniqueBeatMids.length) / slots));
      selected.add(uniqueBeatMids[idx]);
    }
  }

  // Tier 3: independently recomputed event frames (never reading direction.compiledEvents!)
  const rawEvents = compiled?.events ?? {};
  const eventFrames = [...new Set(Object.values(rawEvents))]
    .filter(f => Number.isInteger(f) && f >= 0 && f < totalFrames && !selected.has(f))
    .sort((a, b) => a - b);

  if (selected.size < cap && eventFrames.length > 0) {
    const minDist = f => {
      let best = Infinity;
      for (const s of selected) {
        const d = Math.abs(f - s);
        if (d < best) best = d;
      }
      return best;
    };

    // Round-robin across beats first so event frames are distributed evenly across all beats
    const beatBuckets = beats.map(b => eventFrames.filter(f => f >= b.start && f < b.end));
    let added = true;
    while (selected.size < cap && added) {
      added = false;
      for (const bucket of beatBuckets) {
        if (selected.size >= cap) break;
        const remaining = bucket.filter(f => !selected.has(f));
        if (!remaining.length) continue;
        remaining.sort((a, b) => minDist(b) - minDist(a) || a - b);
        selected.add(remaining[0]);
        added = true;
      }
    }

    // Fill any leftover slots from remaining event frames by max-min spacing
    while (selected.size < cap) {
      const remaining = eventFrames.filter(f => !selected.has(f));
      if (!remaining.length) break;
      remaining.sort((a, b) => minDist(b) - minDist(a) || a - b);
      selected.add(remaining[0]);
    }
  }

  return [...selected].sort((a, b) => a - b);
}

// Determine whether a declared storyboard identity/part key is expected visible at frame f per compiled rig.
export function isKeyVisibleInRig(key, snap) {
  if (!snap) return false;
  const entities = snap.entities ?? {};
  const limbs = snap.limbs ?? {};
  if (key.includes('.')) {
    const hasEnt = Object.hasOwn(entities, key);
    const hasLimb = Object.hasOwn(limbs, key);
    if (hasEnt || hasLimb) {
      return Boolean((hasEnt && entities[key]?.visible !== false) || (hasLimb && limbs[key]?.visible !== false));
    }
    const own = ownerOf(key);
    return isKeyVisibleInRig(own, snap);
  }
  if (Object.hasOwn(entities, key)) return entities[key]?.visible !== false;
  const prefix = key + '.';
  const ownedEnts = Object.keys(entities).filter(k => k.startsWith(prefix));
  const ownedLimbs = Object.keys(limbs).filter(k => k.startsWith(prefix));
  if (ownedEnts.length || ownedLimbs.length) {
    return (
      ownedEnts.some(k => entities[k]?.visible !== false) ||
      ownedLimbs.some(k => limbs[k]?.visible !== false)
    );
  }
  return false;
}

// ============================================================================
// V1.2: Live Chromium DOM Binding, Offstage Leak, NaN & Scene-Coordinate Check
// ============================================================================
export async function verifyV1Dom(
  projectDir,
  { frames = null, chromePath, direction = null, compiled = null, browser = null, session = null, extraFrames = [] } = {}
) {
  const dirData = direction ?? readJSON(join(projectDir, 'direction.json'));
  const comp = compiled ?? compileRig(dirData.rigPlan);
  const identities = extractStoryboardIdentities(dirData.storyboard);
  const declaredKeys = identities.keys;
  const targetFrames = frames
    ? [...new Set(frames)].sort((a, b) => a - b)
    : selectVerificationFrames(dirData, comp);
  const captureSet = [...new Set([...targetFrames, ...extraFrames])].sort((a, b) => a - b);
  const targetFrameSet = new Set(targetFrames);

  let ownedSession = null;
  const activeSession = session ?? (ownedSession = await openProjectCaptureSession(projectDir, { chromePath, browser }));

  try {
    const capture = await activeSession.captureFrames(captureSet, {
      inspectFrame: async (page, frame, meta) => {
        // Call UNMODIFIED scanBindings imported from scripts/relation-probe/binding/scan.mjs
        const bindings = await page.evaluate(scanBindings, declaredKeys);
        const geom = await page.evaluate(inspectFrameGeometryAndSvg, {
          keys: declaredKeys,
          stageWidth: meta.width,
          stageHeight: meta.height,
        });
        return { bindings, ...geom };
      },
    });

    const diagnostics = [];
    for (const issue of capture.evidenceIssues) {
      diagnostics.push({
        code: 'V1_DOM_EVIDENCE_ISSUE',
        severity: 'critical',
        layer: 'L3_drawing',
        issue,
        message: `Chromium capture evidence issue: ${issue}`,
      });
    }

    const samples = [];
    const allSamplesMap = new Map();
    const bindingFailures = [];
    const offstageLeaks = [];
    const nanIssues = [];
    let totalExpectedVisibleChecks = 0;
    let locatedCount = 0;

    for (const raw of capture.samples) {
      const f = raw.frame;
      const beat = dirData.storyboard.beats.find(b => f >= b.start && f < b.end) ?? null;
      const snap = comp(f);
      const { bindings, nanIssues: frameNans, cameraPresent, cameraMatrix, boxes } = raw.data;
      const expectedVisible = [];
      const expectedOffstage = [];

      for (const k of declaredKeys) {
        if (isKeyVisibleInRig(k, snap)) expectedVisible.push(k);
        else expectedOffstage.push(k);
      }

      const sampleObj = {
        frame: f,
        beatId: beat?.id ?? null,
        cameraPresent,
        cameraMatrix,
        expectedVisible,
        expectedOffstage,
        bindings,
        boxes,
        nanIssues: frameNans,
      };
      allSamplesMap.set(f, sampleObj);

      if (!targetFrameSet.has(f)) continue;
      samples.push(sampleObj);

      for (const n of frameNans) {
        nanIssues.push({ frame: f, ...n });
      }

      const bindingByKey = new Map(bindings.map(b => [b.key, b]));
      for (const k of expectedVisible) {
        totalExpectedVisibleChecks++;
        const r = bindingByKey.get(k);
        if (r?.status === 'located') {
          locatedCount++;
        } else {
          bindingFailures.push({
            frame: f,
            beatId: beat?.id ?? null,
            key: k,
            status: r?.status ?? 'missing_reading',
          });
        }
      }

      for (const k of expectedOffstage) {
        const r = bindingByKey.get(k);
        if (!r) continue;
        const isPart = k.includes('.');
        const leaked = isPart
          ? r.status === 'located' || r.status === 'no_box' || r.status === 'part_multiple' || r.status === 'unsupported_instance'
          : r.status !== 'entity_missing';
        if (leaked) {
          offstageLeaks.push({
            frame: f,
            beatId: beat?.id ?? null,
            key: k,
            status: r.status,
            box: r.box,
          });
        }
      }
    }

    if (nanIssues.length > 0) {
      diagnostics.push({
        code: 'V1_SVG_NAN_ATTRIBUTE',
        severity: 'critical',
        layer: 'L3_drawing',
        count: nanIssues.length,
        examples: nanIssues.slice(0, 10),
        message: `Detected ${nanIssues.length} SVG attribute(s) containing NaN/Infinity/undefined`,
      });
    }

    if (bindingFailures.length > 0) {
      const grouped = new Map();
      for (const bf of bindingFailures) {
        const gKey = `${bf.key}:${bf.status}`;
        if (!grouped.has(gKey)) grouped.set(gKey, { key: bf.key, status: bf.status, frames: [] });
        grouped.get(gKey).frames.push(bf.frame);
      }
      for (const g of grouped.values()) {
        diagnostics.push({
          code: 'V1_DOM_BINDING_FAILED',
          severity: 'critical',
          layer: 'L3_drawing',
          target: g.key,
          status: g.status,
          frames: g.frames,
          message: `Onstage declared key "${g.key}" failed scanBindings() with status="${g.status}" on frame(s) [${g.frames.join(', ')}]`,
        });
      }
    }

    if (offstageLeaks.length > 0) {
      const grouped = new Map();
      for (const leak of offstageLeaks) {
        const gKey = `${leak.key}:${leak.status}`;
        if (!grouped.has(gKey)) grouped.set(gKey, { key: leak.key, status: leak.status, frames: [] });
        grouped.get(gKey).frames.push(leak.frame);
      }
      for (const g of grouped.values()) {
        diagnostics.push({
          code: 'V1_DOM_OFFSTAGE_LEAK',
          severity: 'critical',
          layer: 'L3_drawing',
          target: g.key,
          status: g.status,
          frames: g.frames,
          message: `Offstage entity/part "${g.key}" leaked into DOM (status="${g.status}") on frame(s) [${g.frames.join(', ')}]`,
        });
      }
    }

    const ok =
      capture.evidenceIssues.length === 0 &&
      nanIssues.length === 0 &&
      bindingFailures.length === 0 &&
      offstageLeaks.length === 0;

    return {
      ok,
      frames: targetFrames,
      stage: capture.stage,
      clock: capture.clock,
      declaredKeys,
      evidenceIssues: capture.evidenceIssues,
      nanIssues,
      bindingSummary: {
        totalExpectedVisibleChecks,
        locatedCount,
        locatedRate: totalExpectedVisibleChecks > 0 ? locatedCount / totalExpectedVisibleChecks : 1,
        missingOrBrokenCount: bindingFailures.length,
        offstageLeakCount: offstageLeaks.length,
      },
      bindingFailures,
      offstageLeaks,
      samples,
      _allSamplesMap: allSamplesMap,
      diagnostics,
    };
  } finally {
    await ownedSession?.close();
  }
}

// ============================================================================
// V1.3: Automatic Counterfactual Rig Perturbation Discovery & Verification
// ============================================================================
function rigNodeBoundsAtFrame(snap, key) {
  if (Object.hasOwn(snap.entities ?? {}, key)) {
    const e = snap.entities[key];
    if (e.visible === false) return null;
    const c = [e.anchors.topLeft, e.anchors.topRight, e.anchors.bottomLeft, e.anchors.bottomRight];
    const x0 = Math.min(c[0].x, c[1].x, c[2].x, c[3].x);
    const x1 = Math.max(c[0].x, c[1].x, c[2].x, c[3].x);
    const y0 = Math.min(c[0].y, c[1].y, c[2].y, c[3].y);
    const y1 = Math.max(c[0].y, c[1].y, c[2].y, c[3].y);
    return {
      kind: 'entity',
      x0,
      y0,
      w: x1 - x0,
      h: y1 - y0,
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      rotation: e.rotation ?? 0,
      state: e.state ?? null,
    };
  }
  if (Object.hasOwn(snap.limbs ?? {}, key)) {
    const l = snap.limbs[key];
    if (l.visible === false) return null;
    const pts = [l.root, l.joint, l.end];
    const x0 = Math.min(pts[0].x, pts[1].x, pts[2].x);
    const x1 = Math.max(pts[0].x, pts[1].x, pts[2].x);
    const y0 = Math.min(pts[0].y, pts[1].y, pts[2].y);
    const y1 = Math.max(pts[0].y, pts[1].y, pts[2].y);
    return {
      kind: 'limb',
      x0,
      y0,
      w: x1 - x0,
      h: y1 - y0,
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      rotation: 0,
      state: null,
    };
  }
  return null;
}

function collectRigDependencyGraph(rigPlan) {
  const outgoing = new Map();
  const incoming = new Map();
  const addEdge = (from, to, type, relId, when) => {
    if (!from || !to || from === to) return;
    if (!outgoing.has(from)) outgoing.set(from, []);
    if (!incoming.has(to)) incoming.set(to, []);
    outgoing.get(from).push({ to, type, relId, when: when ?? null });
    incoming.get(to).push({ from, type, relId, when: when ?? null });
  };

  for (const r of rigPlan.relations ?? []) {
    if (r.type === 'attach') addEdge(r.parent, r.child, 'attach', r.id, r.when);
    else if (r.type === 'align') addEdge(refEntity(r.ref), refEntity(r.target), 'align', r.id, r.when);
    else if (r.type === 'span') {
      const s = refEntity(r.startAnchor);
      const e = refEntity(r.endAnchor);
      if (s && s !== r.entity) addEdge(s, r.entity, 'span', r.id, r.when);
      if (e && e !== r.entity) addEdge(e, r.entity, 'span', r.id, r.when);
    } else if (r.type === 'couple') {
      addEdge(refEntity(r.source), refEntity(r.target), 'couple', r.id, r.when);
    } else if (r.type === 'reach') {
      addEdge(refEntity(r.rootAnchor), r.limb, 'reach', r.id, r.when);
      addEdge(refEntity(r.targetAnchor), r.limb, 'reach', r.id, r.when);
    }
  }
  for (const d of rigPlan.drivers ?? []) {
    if ((d.kind ?? 'keyframes') !== 'keyframes' || !Array.isArray(d.keys)) continue;
    const targetEnt = refEntity(d.target);
    for (const k of d.keys) {
      if (k?.[1] && typeof k[1] === 'object' && typeof k[1].to === 'string') {
        const src = refEntity(k[1].to);
        if (src && targetEnt && src !== targetEnt) {
          addEdge(src, targetEnt, 'driver_anchor', d.id, d.when);
        }
      }
    }
  }
  return { outgoing, incoming };
}

function cloneAndPerturbRigPlan(rigPlan, entityId, prop, delta, driverIdFilter = null) {
  const cloned = structuredClone(rigPlan);
  const ent = (cloned.entities ?? []).find(e => e.id === entityId);
  if (!ent) return null;

  const isSize = prop === 'w' || prop === 'h';
  if (!driverIdFilter) {
    if (isSize) {
      if (ent.point === true || !(ent.rest?.[prop] > 0)) return null;
      const next = ent.rest[prop] + delta;
      if (next <= 4) return null;
      ent.rest[prop] = next;
    } else {
      ent[prop] = (Number.isFinite(ent[prop]) ? ent[prop] : 0) + delta;
    }
  }

  let touchedDriver = false;
  for (const d of cloned.drivers ?? []) {
    if (d.target !== `${entityId}.${prop}`) continue;
    if ((d.kind ?? 'keyframes') !== 'keyframes' || d.relative) continue;
    if (driverIdFilter && d.id !== driverIdFilter) continue;
    for (const k of d.keys ?? []) {
      if (typeof k[1] === 'number' && Number.isFinite(k[1])) {
        const next = k[1] + delta;
        if (isSize && next <= 4) return null;
        k[1] = next;
        touchedDriver = true;
      }
    }
  }
  if (driverIdFilter && !touchedDriver) return null;
  return cloned;
}

export function generateCounterfactualProbes(rigPlan, compiled = null, { maxProbes = 3, storyboard = null } = {}) {
  const baseCompiled = compiled ?? compileRig(rigPlan);
  const totalFrames = baseCompiled.frames;
  const { outgoing, incoming } = collectRigDependencyGraph(rigPlan);
  const upstreamEntities = [...outgoing.keys()];
  if (!upstreamEntities.length) return [];

  const declaredKeySet = storyboard ? new Set(extractStoryboardIdentities(storyboard).keys) : null;
  const allRigNodeKeys = [
    ...(rigPlan.entities ?? []).map(e => e.id),
    ...[...new Set((rigPlan.relations ?? []).filter(r => r.type === 'reach').map(r => r.limb))],
  ].filter(k => !declaredKeySet || declaredKeySet.has(k));

  // Build candidate sample frames across the timeline (avoiding exact boundaries and event transitions)
  const eventSet = new Set(Object.values(baseCompiled.events ?? {}).filter(Number.isInteger));
  const candidateFrameSet = new Set();
  if (storyboard?.beats?.length) {
    for (const b of storyboard.beats) {
      const len = b.end - b.start;
      for (const frac of [0.25, 0.5, 0.75]) {
        const f = Math.max(0, Math.min(totalFrames - 1, b.start + Math.floor(len * frac)));
        candidateFrameSet.add(f);
      }
    }
  } else {
    const step = Math.max(1, Math.floor(totalFrames / 24));
    for (let f = Math.min(5, totalFrames - 1); f < totalFrames; f += step) candidateFrameSet.add(f);
  }
  // Keep away from extreme start/end frames when timeline is long enough (camera zoom boundaries)
  const edgeMargin = totalFrames >= 30 ? 6 : 0;
  const candidateFrames = [...candidateFrameSet]
    .filter(f => f >= edgeMargin && f <= totalFrames - 1 - edgeMargin)
    .filter(f => !eventSet.has(f) && !eventSet.has(f - 1) && !eventSet.has(f + 1))
    .sort((a, b) => a - b);
  const evalFrames = candidateFrames.length ? candidateFrames : [Math.floor(totalFrames / 2)];

  const entitySpecById = new Map((rigPlan.entities ?? []).map(e => [e.id, e]));
  const reachableDownstream = startId => {
    const seen = new Set();
    const q = [startId];
    while (q.length) {
      const cur = q.shift();
      for (const e of outgoing.get(cur) ?? []) {
        if (!seen.has(e.to)) {
          seen.add(e.to);
          q.push(e.to);
        }
      }
    }
    return seen;
  };

  // Order upstream candidates: roots (fewest incoming deps) and most outgoing deps first
  const rankedUpstreams = [...upstreamEntities].sort((a, b) => {
    const inA = (incoming.get(a) ?? []).length;
    const inB = (incoming.get(b) ?? []).length;
    const outA = reachableDownstream(a).size;
    const outB = reachableDownstream(b).size;
    return (inA === 0 ? 0 : 1) - (inB === 0 ? 0 : 1) || outB - outA || a.localeCompare(b);
  });

  const allCandidates = [];

  const evaluatePerturbation = (entityId, prop, delta, perturbedRigPlan, downgradedFromDelta, scope) => {
    let pertCompiled;
    try {
      pertCompiled = compileRig(perturbedRigPlan);
    } catch (err) {
      return { ok: false, errorCode: err.code ?? 'C2V_RIG_ERROR', message: err.message };
    }

    const downstreamSet = reachableDownstream(entityId);
    let bestFrameChoice = null;

    for (const f of evalFrames) {
      const baseSnap = baseCompiled(f);
      const pertSnap = pertCompiled(f);

      // Ensure visibility set is identical at f (no discrete appear/disappear jump)
      let visibilityChanged = false;
      for (const k of allRigNodeKeys) {
        const bv = rigNodeBoundsAtFrame(baseSnap, k) !== null;
        const pv = rigNodeBoundsAtFrame(pertSnap, k) !== null;
        if (bv !== pv) {
          visibilityChanged = true;
          break;
        }
      }
      if (visibilityChanged) continue;

      const rootBase = rigNodeBoundsAtFrame(baseSnap, entityId);
      const rootPert = rigNodeBoundsAtFrame(pertSnap, entityId);
      const rootDx = rootBase && rootPert ? rootPert.cx - rootBase.cx : 0;
      const rootDy = rootBase && rootPert ? rootPert.cy - rootBase.cy : 0;
      const rootDw = rootBase && rootPert ? rootPert.w - rootBase.w : 0;
      const rootDh = rootBase && rootPert ? rootPert.h - rootBase.h : 0;
      const rootMag = Math.hypot(rootDx, rootDy);
      const rootSizeMag = Math.hypot(rootDw, rootDh);

      // Root must actually be affected at this frame
      if (rootBase && rootMag < 4 && rootSizeMag < 4) continue;

      const coupledTargets = [];
      const controlTargets = [];
      let stateMismatch = false;

      for (const k of allRigNodeKeys) {
        if (k === entityId) continue;
        const bb = rigNodeBoundsAtFrame(baseSnap, k);
        const pb = rigNodeBoundsAtFrame(pertSnap, k);
        if (!bb || !pb) continue;
        if (bb.state !== pb.state) {
          stateMismatch = true;
          break;
        }
        const dx = pb.cx - bb.cx;
        const dy = pb.cy - bb.cy;
        const dw = pb.w - bb.w;
        const dh = pb.h - bb.h;
        const drot = pb.rotation - bb.rotation;
        const mag = Math.hypot(dx, dy);

        // Coupled downstream target: must be reachable in dependency graph and have meaningful predicted center shift
        const minShift = bb.kind === 'limb' ? 8 : 6;
        if (downstreamSet.has(k) && mag >= minShift && Math.abs(drot) < 5) {
          coupledTargets.push({
            key: k,
            kind: bb.kind,
            dx: +dx.toFixed(3),
            dy: +dy.toFixed(3),
            mag: +mag.toFixed(3),
            dw: +dw.toFixed(3),
            dh: +dh.toFixed(3),
            baseBox: [bb.x0, bb.y0, bb.w, bb.h],
            perturbedBox: [pb.x0, pb.y0, pb.w, pb.h],
          });
        } else if (mag <= 0.5 && Math.abs(dw) <= 0.5 && Math.abs(dh) <= 0.5 && Math.abs(drot) <= 0.5) {
          controlTargets.push({
            key: k,
            kind: bb.kind,
            dx: +dx.toFixed(3),
            dy: +dy.toFixed(3),
            mag: +mag.toFixed(3),
            baseBox: [bb.x0, bb.y0, bb.w, bb.h],
            perturbedBox: [pb.x0, pb.y0, pb.w, pb.h],
          });
        }
      }

      if (stateMismatch || coupledTargets.length === 0) continue;

      const crossOwnerCoupled = coupledTargets.filter(t => ownerOf(t.key) !== ownerOf(entityId)).length;
      const entityCoupled = coupledTargets.filter(t => t.kind === 'entity').length;
      const avgMag = coupledTargets.reduce((s, t) => s + t.mag, 0) / coupledTargets.length;
      const hasControl = controlTargets.length > 0;
      const activeOutgoingAtF = (outgoing.get(entityId) ?? []).filter(e =>
        isWindowActiveAt(e.when, f, baseCompiled.events, totalFrames)
      ).length;

      const score =
        (hasControl ? 50 : 0) +
        Math.min(4, crossOwnerCoupled) * 18 +
        Math.min(4, entityCoupled) * 12 +
        Math.min(3, controlTargets.length) * 6 +
        (avgMag >= 12 ? 15 : avgMag) +
        (activeOutgoingAtF > 0 ? 10 : 0) +
        (downgradedFromDelta ? -3 : 0);

      if (!bestFrameChoice || score > bestFrameChoice.score) {
        bestFrameChoice = {
          score,
          testFrame: f,
          rootExpected: {
            dx: +rootDx.toFixed(3),
            dy: +rootDy.toFixed(3),
            mag: +rootMag.toFixed(3),
            dw: +rootDw.toFixed(3),
            dh: +rootDh.toFixed(3),
          },
          coupledTargets,
          controlTargets,
        };
      }
    }

    if (!bestFrameChoice) return { ok: false, errorCode: 'NO_ACTIVE_COUPLED_FRAME' };
    return {
      ok: true,
      candidate: {
        rootEntity: entityId,
        prop,
        delta,
        scope,
        downgradedFromDelta,
        perturbedRigPlan,
        ...bestFrameChoice,
      },
    };
  };

  for (const entityId of rankedUpstreams) {
    const spec = entitySpecById.get(entityId);
    if (!spec) continue;
    const propsToTry = [
      { prop: 'x', deltas: [24, -24, 12, -12] },
      { prop: 'y', deltas: [24, -24, 12, -12] },
    ];
    if (!spec.point && spec.rest?.h > 0) propsToTry.push({ prop: 'h', deltas: [20, -20, 12, -12] });
    if (!spec.point && spec.rest?.w > 0) propsToTry.push({ prop: 'w', deltas: [20, -20, 12, -12] });

    for (const { prop, deltas } of propsToTry) {
      let failedLargerDelta = null;
      let foundForProp = false;

      // Attempt 1: global perturbation on entity + its non-relative numeric drivers for prop
      for (const delta of deltas) {
        const perturbed = cloneAndPerturbRigPlan(rigPlan, entityId, prop, delta, null);
        if (!perturbed) continue;
        const res = evaluatePerturbation(entityId, prop, delta, perturbed, failedLargerDelta, 'global');
        if (res.ok) {
          allCandidates.push(res.candidate);
          foundForProp = true;
          break;
        }
        if (res.errorCode === 'C2V_UNREACHABLE' || res.errorCode === 'C2V_HANDOFF_JUMP' || res.errorCode === 'C2V_UNTRIGGERED_EVENT' || res.errorCode === 'C2V_INFEASIBLE') {
          if (failedLargerDelta === null) failedLargerDelta = { delta, reason: res.errorCode };
        }
      }

      // Attempt 2: driver-scoped perturbation if global perturbation failed due to another beat's tight constraint
      if (!foundForProp) {
        const propDrivers = (rigPlan.drivers ?? []).filter(
          d => d.target === `${entityId}.${prop}` && (d.kind ?? 'keyframes') === 'keyframes' && !d.relative
        );
        for (const drv of propDrivers) {
          let scopedFail = null;
          for (const delta of deltas) {
            const perturbed = cloneAndPerturbRigPlan(rigPlan, entityId, prop, delta, drv.id);
            if (!perturbed) continue;
            const res = evaluatePerturbation(entityId, prop, delta, perturbed, scopedFail, `driver:${drv.id}`);
            if (res.ok) {
              allCandidates.push(res.candidate);
              foundForProp = true;
              break;
            }
            if (res.errorCode === 'C2V_UNREACHABLE' || res.errorCode === 'C2V_HANDOFF_JUMP' || res.errorCode === 'C2V_UNTRIGGERED_EVENT') {
              if (scopedFail === null) scopedFail = { delta, reason: res.errorCode };
            }
          }
          if (foundForProp) break;
        }
      }
    }
  }

  if (!allCandidates.length) return [];

  // Greedily pick up to maxProbes maximizing newly covered downstream targets & distinct upstream roots/beats
  const selected = [];
  const usedRoots = new Set();
  const coveredTargets = new Set();
  const usedBeats = new Set();
  const beatOfFrame = f => storyboard?.beats?.find(b => f >= b.start && f < b.end)?.id ?? null;

  const pickBest = requireNewRoot => {
    let bestIdx = -1;
    let bestEffectiveScore = -Infinity;
    for (let i = 0; i < allCandidates.length; i++) {
      const c = allCandidates[i];
      if (selected.includes(c)) continue;
      if (requireNewRoot && usedRoots.has(c.rootEntity)) continue;
      const newTargets = c.coupledTargets.filter(t => !coveredTargets.has(t.key)).length;
      const beatId = beatOfFrame(c.testFrame);
      const newBeatBonus = beatId && !usedBeats.has(beatId) ? 20 : 0;
      const eff = c.score + newTargets * 22 + newBeatBonus;
      if (eff > bestEffectiveScore) {
        bestEffectiveScore = eff;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) return false;
    const chosen = allCandidates[bestIdx];
    selected.push(chosen);
    usedRoots.add(chosen.rootEntity);
    for (const t of chosen.coupledTargets) coveredTargets.add(t.key);
    const beatId = beatOfFrame(chosen.testFrame);
    if (beatId) usedBeats.add(beatId);
    return true;
  };

  while (selected.length < maxProbes) {
    if (!pickBest(true)) {
      if (!pickBest(false)) break;
    }
  }

  return selected.map((p, idx) => ({
    id: `probe_${idx + 1}_${p.rootEntity}_${p.prop}`,
    rootEntity: p.rootEntity,
    prop: p.prop,
    delta: p.delta,
    scope: p.scope,
    testFrame: p.testFrame,
    downgradedFromDelta: p.downgradedFromDelta,
    rootExpected: p.rootExpected,
    coupledTargets: p.coupledTargets,
    controlTargets: p.controlTargets,
    perturbedRigPlan: p.perturbedRigPlan,
  }));
}

export async function verifyV1Counterfactual(
  projectDir,
  {
    probes = null,
    maxProbes = 3,
    chromePath,
    direction = null,
    compiled = null,
    baseSamplesMap = null,
    browser = null,
  } = {}
) {
  const dirData = direction ?? readJSON(join(projectDir, 'direction.json'));
  const comp = compiled ?? compileRig(dirData.rigPlan);
  const { outgoing } = collectRigDependencyGraph(dirData.rigPlan);
  const activeProbes =
    probes ?? generateCounterfactualProbes(dirData.rigPlan, comp, { maxProbes, storyboard: dirData.storyboard });

  if (!activeProbes.length) {
    if (outgoing.size === 0) {
      return { ok: true, skipped: true, reason: 'no_rig_dependencies', probes: [], diagnostics: [] };
    }
    return {
      ok: false,
      skipped: false,
      reason: 'no_valid_probe_generated',
      probes: [],
      diagnostics: [
        {
          code: 'V1_COUNTERFACTUAL_NO_PROBE',
          severity: 'major',
          layer: 'L2_relation',
          message: 'Rig contains dependency edges but no valid counterfactual perturbation compiled cleanly',
        },
      ],
    };
  }

  let ownedBrowser = null;
  const activeBrowser =
    browser ?? (ownedBrowser = await chromium.launch({ executablePath: resolveChromePath(chromePath), headless: true }));

  try {
    // Ensure we have baseline scene-coordinate samples at every probe.testFrame
    const samplesMap = new Map(baseSamplesMap ? baseSamplesMap.entries() : []);
    const missingBaseFrames = [...new Set(activeProbes.map(p => p.testFrame))].filter(f => !samplesMap.has(f));
    if (missingBaseFrames.length > 0) {
      const baseDom = await verifyV1Dom(projectDir, {
        frames: missingBaseFrames,
        chromePath,
        direction: dirData,
        compiled: comp,
        browser: activeBrowser,
      });
      for (const [f, s] of baseDom._allSamplesMap) samplesMap.set(f, s);
    }

    const baseSceneHash = digest(readFileSync(join(projectDir, 'Scene.jsx')));
    const baseEntryHash = digest(readFileSync(join(projectDir, 'entry.jsx')));
    const declaredKeys = extractStoryboardIdentities(dirData.storyboard).keys;

    const probeResults = [];
    const diagnostics = [];

    for (const probe of activeProbes) {
      const tmpCopy = await mkdtemp(join(tmpdir(), 'c2v-cf-probe-'));
      try {
        await cp(projectDir, tmpCopy, { recursive: true });
        // Mutate ONLY rigPlan inside tmpCopy/direction.json; Scene.jsx and entry.jsx remain byte-identical!
        const nextDir = { ...dirData, rigPlan: probe.perturbedRigPlan };
        await writeFile(join(tmpCopy, 'direction.json'), JSON.stringify(nextDir), 'utf8');

        const copySceneHash = digest(readFileSync(join(tmpCopy, 'Scene.jsx')));
        const copyEntryHash = digest(readFileSync(join(tmpCopy, 'entry.jsx')));
        if (copySceneHash !== baseSceneHash || copyEntryHash !== baseEntryHash) {
          throw new Error('Internal invariant violation: counterfactual copy altered Scene.jsx or entry.jsx');
        }

        const pertSession = await openProjectCaptureSession(tmpCopy, { chromePath, browser: activeBrowser });
        let pertCapture;
        try {
          pertCapture = await pertSession.captureFrames([probe.testFrame], {
            inspectFrame: async (page, frame, meta) => {
              const bindings = await page.evaluate(scanBindings, declaredKeys);
              const geom = await page.evaluate(inspectFrameGeometryAndSvg, {
                keys: declaredKeys,
                stageWidth: meta.width,
                stageHeight: meta.height,
              });
              return { bindings, ...geom };
            },
          });
        } finally {
          await pertSession.close();
        }

        const baseSample = samplesMap.get(probe.testFrame);
        const pertData = pertCapture.samples[0]?.data;
        const coupledMeasurements = [];
        const controlMeasurements = [];
        let probeOk = pertCapture.evidenceIssues.length === 0 && (pertData?.nanIssues?.length ?? 0) === 0;

        if (!probeOk) {
          diagnostics.push({
            code: 'V1_COUNTERFACTUAL_RUNTIME_ERROR',
            severity: 'critical',
            layer: 'L3_drawing',
            probeId: probe.id,
            frame: probe.testFrame,
            evidenceIssues: pertCapture.evidenceIssues,
            nanIssues: pertData?.nanIssues ?? [],
            message: `Counterfactual probe ${probe.id} triggered runtime/NaN issue at frame ${probe.testFrame}`,
          });
        }

        for (const t of probe.coupledTargets) {
          const baseBoxObj = baseSample?.boxes?.[t.key];
          const pertBoxObj = pertData?.boxes?.[t.key];
          if (!baseBoxObj || !pertBoxObj) {
            probeOk = false;
            coupledMeasurements.push({ key: t.key, ok: false, reason: 'missing_dom_box' });
            diagnostics.push({
              code: 'V1_COUNTERFACTUAL_DECOUPLED',
              severity: 'critical',
              layer: 'L3_drawing',
              probeId: probe.id,
              frame: probe.testFrame,
              rootEntity: probe.rootEntity,
              prop: probe.prop,
              delta: probe.delta,
              target: t.key,
              reason: 'missing_dom_box',
              message: `Coupled target "${t.key}" had no measurable DOM box during probe ${probe.id} at frame ${probe.testFrame}`,
            });
            continue;
          }

          const actualDx = pertBoxObj.centerScene[0] - baseBoxObj.centerScene[0];
          const actualDy = pertBoxObj.centerScene[1] - baseBoxObj.centerScene[1];
          const actualMag = Math.hypot(actualDx, actualDy);
          const errorPx = Math.hypot(actualDx - t.dx, actualDy - t.dy);
          const tolerancePx = Math.max(5, 0.25 * t.mag);
          const ok = errorPx <= tolerancePx;

          coupledMeasurements.push({
            key: t.key,
            kind: t.kind,
            expectedDelta: { dx: t.dx, dy: t.dy, mag: t.mag },
            actualDelta: { dx: +actualDx.toFixed(3), dy: +actualDy.toFixed(3), mag: +actualMag.toFixed(3) },
            errorPx: +errorPx.toFixed(3),
            tolerancePx: +tolerancePx.toFixed(3),
            coordSpace: pertBoxObj.coordSpace,
            ok,
          });

          if (!ok) {
            probeOk = false;
            diagnostics.push({
              code: 'V1_COUNTERFACTUAL_DECOUPLED',
              severity: 'critical',
              layer: 'L3_drawing',
              probeId: probe.id,
              frame: probe.testFrame,
              rootEntity: probe.rootEntity,
              prop: probe.prop,
              delta: probe.delta,
              target: t.key,
              expectedDelta: { dx: t.dx, dy: t.dy, mag: t.mag },
              actualDelta: { dx: +actualDx.toFixed(3), dy: +actualDy.toFixed(3), mag: +actualMag.toFixed(3) },
              errorPx: +errorPx.toFixed(3),
              tolerancePx: +tolerancePx.toFixed(3),
              message:
                `Coupled target "${t.key}" decoupled from ${probe.rootEntity}.${probe.prop} (${probe.delta >= 0 ? '+' : ''}${probe.delta}) ` +
                `at frame ${probe.testFrame}: expected (${t.dx.toFixed(1)}, ${t.dy.toFixed(1)})px, ` +
                `actual (${actualDx.toFixed(1)}, ${actualDy.toFixed(1)})px, error=${errorPx.toFixed(2)}px > tol=${tolerancePx.toFixed(2)}px`,
            });
          }
        }

        for (const c of probe.controlTargets) {
          const baseBoxObj = baseSample?.boxes?.[c.key];
          const pertBoxObj = pertData?.boxes?.[c.key];
          if (!baseBoxObj || !pertBoxObj) continue;
          const actualDx = pertBoxObj.centerScene[0] - baseBoxObj.centerScene[0];
          const actualDy = pertBoxObj.centerScene[1] - baseBoxObj.centerScene[1];
          const actualMag = Math.hypot(actualDx, actualDy);
          const maxDriftPx = 2.5;
          const ok = actualMag <= maxDriftPx;

          controlMeasurements.push({
            key: c.key,
            kind: c.kind,
            actualDelta: { dx: +actualDx.toFixed(3), dy: +actualDy.toFixed(3), mag: +actualMag.toFixed(3) },
            maxDriftPx,
            coordSpace: pertBoxObj.coordSpace,
            ok,
          });

          if (!ok) {
            probeOk = false;
            diagnostics.push({
              code: 'V1_COUNTERFACTUAL_CONTROL_DRIFT',
              severity: 'major',
              layer: 'L3_drawing',
              probeId: probe.id,
              frame: probe.testFrame,
              rootEntity: probe.rootEntity,
              prop: probe.prop,
              delta: probe.delta,
              target: c.key,
              actualDelta: { dx: +actualDx.toFixed(3), dy: +actualDy.toFixed(3), mag: +actualMag.toFixed(3) },
              maxDriftPx,
              message:
                `Uncoupled control "${c.key}" drifted ${actualMag.toFixed(2)}px (> ${maxDriftPx}px) ` +
                `under ${probe.rootEntity}.${probe.prop} (${probe.delta >= 0 ? '+' : ''}${probe.delta}) at frame ${probe.testFrame}`,
            });
          }
        }

        probeResults.push({
          id: probe.id,
          ok: probeOk,
          rootEntity: probe.rootEntity,
          prop: probe.prop,
          delta: probe.delta,
          scope: probe.scope,
          testFrame: probe.testFrame,
          downgradedFromDelta: probe.downgradedFromDelta,
          sceneByteIdentical: true,
          entryByteIdentical: true,
          coupled: coupledMeasurements,
          controls: controlMeasurements,
        });
      } finally {
        await rm(tmpCopy, { recursive: true, force: true });
      }
    }

    const ok = probeResults.every(p => p.ok) && diagnostics.length === 0;
    return {
      ok,
      skipped: false,
      probeCount: probeResults.length,
      probes: probeResults,
      diagnostics,
    };
  } finally {
    await ownedBrowser?.close();
  }
}

// ============================================================================
// Unified V1 Orchestrator
// ============================================================================
export async function runV1Verification(
  projectDir,
  { frames = null, maxFrames = 16, maxProbes = 3, probes = null, chromePath, stopOnIntegrityFailure = true } = {}
) {
  const integrity = verifyV1Integrity(projectDir);
  if (!integrity.ok && (stopOnIntegrityFailure || !integrity.compiled || !integrity.direction)) {
    return {
      ok: false,
      verdict: 'fail',
      frames: [],
      integrity,
      dom: null,
      counterfactual: null,
      diagnostics: [...integrity.diagnostics],
    };
  }

  const targetFrames = frames
    ? [...new Set(frames)].sort((a, b) => a - b)
    : selectVerificationFrames(integrity.direction, integrity.compiled, { maxFrames });

  const plannedProbes =
    probes ??
    generateCounterfactualProbes(integrity.direction.rigPlan, integrity.compiled, {
      maxProbes,
      storyboard: integrity.direction.storyboard,
    });
  const extraProbeFrames = plannedProbes.map(p => p.testFrame);

  const sharedBrowser = await chromium.launch({
    executablePath: resolveChromePath(chromePath),
    headless: true,
  });

  try {
    const dom = await verifyV1Dom(projectDir, {
      frames: targetFrames,
      extraFrames: extraProbeFrames,
      chromePath,
      direction: integrity.direction,
      compiled: integrity.compiled,
      browser: sharedBrowser,
    });

    const counterfactual = await verifyV1Counterfactual(projectDir, {
      probes: plannedProbes,
      maxProbes,
      chromePath,
      direction: integrity.direction,
      compiled: integrity.compiled,
      baseSamplesMap: dom._allSamplesMap,
      browser: sharedBrowser,
    });

    // Clean internal helper map from returned dom object
    const { _allSamplesMap, ...cleanDom } = dom;
    const diagnostics = [...integrity.diagnostics, ...cleanDom.diagnostics, ...counterfactual.diagnostics];
    const ok = integrity.ok && cleanDom.ok && counterfactual.ok;

    return {
      ok,
      verdict: ok ? 'pass' : 'fail',
      frames: targetFrames,
      integrity,
      dom: cleanDom,
      counterfactual,
      diagnostics,
    };
  } finally {
    await sharedBrowser.close();
  }
}
