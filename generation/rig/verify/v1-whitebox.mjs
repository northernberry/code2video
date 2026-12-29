// V1: Deterministic whitebox verification + automatic counterfactual rig perturbation probes.
// 100% task-agnostic: consumes only generic project.json, direction.json, compileRig, storyboard checks,
// and unmodified scanBindings() from scripts/relation-probe/binding/scan.mjs.

import { parse as babelParse } from '@babel/parser';
import { bundle } from '@remotion/bundler';
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { digest, readJSON, safeAssetPath } from '../../../src/contracts.mjs';
import { descriptor } from '../../../src/project.mjs';
import { checkAudioClip, inspectAudioAsset } from '../../../src/audio-clock.mjs';
import { checkMedia, probeMedia } from '../../../src/media.mjs';
import { execFf } from '../../../src/ffbin.mjs';
import { compileRig } from '../compile.mjs';
import { DEFAULT_ENGINE, getEngineAdapter, resolveEngine } from '../engines/index.mjs';
import {
  auditRigAgainstStoryboard,
  checkStoryboard,
  extractStoryboardIdentities,
} from '../storyboard.mjs';
import { CANONICAL_SAMPLE_RATE, decodeWavPcm16 } from '../audio-assets.mjs';
import {
  AUDIO_EVENT_PREFIX,
  classifyRigEvents,
  compileAudioPlan,
  expectedAudioAnchorEvents,
  findRealizersForL1Event,
  hasStoryboardAudio,
  mixAudioPlan,
  validateAudioPlan,
} from '../audio.mjs';
import { scanBindings } from '../../../scripts/relation-probe/binding/scan.mjs';

const REPO_NODE_MODULES = fileURLToPath(new URL('../../../node_modules', import.meta.url));
export function repoWebpackOverride(config) {
  return {
    ...config,
    resolve: {
      ...config.resolve,
      modules: [...(config.resolve?.modules ?? ['node_modules']), REPO_NODE_MODULES],
    },
  };
}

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
  '.glb': 'model/gltf-binary',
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

// Browser-side helper: collects ALL registered Remotion assets without src filtering.
// Captures audio, inline-audio (@remotion/media), video, artifact, etc. across every frame.
function collectAllRemotionAssets({ expectedMixSource }) {
  if (typeof window.remotion_collectAssets !== 'function') {
    return { available: false, assets: [], mixAudio: [] };
  }
  const raw = window.remotion_collectAssets() || [];
  const expectedUrl = expectedMixSource
    ? new URL(
        (window.remotion_staticBase || '') +
          '/' +
          expectedMixSource
            .split('/')
            .map(encodeURIComponent)
            .join('/'),
        location.href
      ).href
    : null;
  const assets = raw.map(a => ({
    type: a?.type ?? null,
    id: a?.id ?? null,
    src: a?.src ?? null,
    frame: a?.frame ?? null,
    mediaFrame: a?.mediaFrame ?? null,
    playbackRate: a?.playbackRate ?? null,
    matchesMix: Boolean(expectedUrl && a?.type === 'audio' && a?.src === expectedUrl),
  }));
  const mixAudio = assets
    .filter(a => a.matchesMix)
    .map(a => ({
      source: expectedMixSource,
      id: a.id,
      master: a.frame,
      media: a.mediaFrame,
      rate: a.playbackRate,
    }));
  return { available: true, assets, mixAudio };
}

// ============================================================================
// AST Scene Import & Global Whitelist Firewall (blocks private/rogue audio)
// ============================================================================
const ALLOWED_SCENE_IMPORTS = new Set(['react', 'remotion', './rig-wrappers.js', './rig-wrappers.mjs']);
const FORBIDDEN_REMOTION_IMPORTS = new Set([
  'Audio',
  'Html5Audio',
  'Video',
  'OffthreadVideo',
  'staticFile',
  'continueRender',
  'delayRender',
  'cancelRender',
]);
const FORBIDDEN_CALLS = new Set(['require', 'eval', 'Function']);
const FORBIDDEN_CTORS = new Set(['Function', 'Audio', 'AudioContext', 'webkitAudioContext', 'OfflineAudioContext']);
const FORBIDDEN_GLOBALS = new Set(['window', 'globalThis', 'require', 'eval']);
const FORBIDDEN_JSX_TAGS = new Set(['audio', 'video', 'Audio', 'Html5Audio', 'Video', 'OffthreadVideo']);

export function checkSceneAudioFirewall(sceneCode, { engine = DEFAULT_ENGINE } = {}) {
  if (typeof sceneCode !== 'string') {
    return {
      ok: false,
      violations: [{ code: 'V1_SCENE_PARSE_ERROR', message: 'Scene source must be a string' }],
    };
  }
  let allowedImports = ALLOWED_SCENE_IMPORTS;
  try {
    allowedImports = getEngineAdapter(engine).allowedSceneImports;
  } catch (err) {
    return {
      ok: false,
      violations: [{ code: 'V1_ENGINE_UNSUPPORTED', message: err.message }],
    };
  }
  let ast;
  try {
    ast = babelParse(sceneCode, {
      sourceType: 'module',
      plugins: ['jsx', 'typescript'],
    });
  } catch (err) {
    return {
      ok: false,
      violations: [{ code: 'V1_SCENE_PARSE_ERROR', message: `Failed to parse Scene.jsx: ${err.message}` }],
    };
  }

  const violations = [];
  const push = (code, message, node) => {
    violations.push({
      code,
      message,
      line: node?.loc?.start?.line ?? null,
    });
  };

  const checkImportSource = (sourceVal, node) => {
    if (!allowedImports.has(sourceVal)) {
      push('V1_SCENE_FORBIDDEN_IMPORT', `Forbidden import source in Scene.jsx (engine="${engine}"): "${sourceVal}"`, node);
      return false;
    }
    return true;
  };

  function visit(node, parent = null, key = null) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parent, key);
      return;
    }
    const t = node.type;
    if (!t) return;

    if (t === 'ImportDeclaration') {
      const src = node.source?.value;
      if (checkImportSource(src, node) && src === 'remotion') {
        for (const spec of node.specifiers ?? []) {
          if (spec.type === 'ImportNamespaceSpecifier' || spec.type === 'ImportDefaultSpecifier') {
            push('V1_SCENE_FORBIDDEN_IMPORT', `Namespace/default import from "remotion" is forbidden in Scene.jsx`, spec);
          } else if (spec.type === 'ImportSpecifier') {
            const imported = spec.imported?.name ?? spec.imported?.value;
            if (FORBIDDEN_REMOTION_IMPORTS.has(imported)) {
              push('V1_SCENE_FORBIDDEN_IMPORT', `Forbidden remotion import "${imported}" in Scene.jsx`, spec);
            }
          }
        }
      }
      return;
    }

    if ((t === 'ExportNamedDeclaration' || t === 'ExportAllDeclaration') && node.source) {
      checkImportSource(node.source.value, node);
    }

    if (t === 'ImportExpression') {
      push('V1_SCENE_FORBIDDEN_DYNAMIC_IMPORT', 'Dynamic import() is forbidden in Scene.jsx', node);
    }

    if (t === 'CallExpression') {
      if (node.callee?.type === 'Import') {
        push('V1_SCENE_FORBIDDEN_DYNAMIC_IMPORT', 'Dynamic import() is forbidden in Scene.jsx', node);
      } else if (node.callee?.type === 'Identifier' && FORBIDDEN_CALLS.has(node.callee.name)) {
        push('V1_SCENE_FORBIDDEN_CALL', `Forbidden call "${node.callee.name}()" in Scene.jsx`, node);
      }
    }

    if (t === 'NewExpression' && node.callee?.type === 'Identifier' && FORBIDDEN_CTORS.has(node.callee.name)) {
      push('V1_SCENE_FORBIDDEN_CALL', `Forbidden constructor "new ${node.callee.name}()" in Scene.jsx`, node);
    }

    if (t === 'JSXOpeningElement') {
      if (node.name?.type === 'JSXIdentifier' && FORBIDDEN_JSX_TAGS.has(node.name.name)) {
        push('V1_SCENE_FORBIDDEN_JSX', `Forbidden JSX media element <${node.name.name}> in Scene.jsx`, node);
      } else if (node.name?.type === 'JSXMemberExpression') {
        const propName = node.name.property?.name;
        if (FORBIDDEN_JSX_TAGS.has(propName)) {
          push('V1_SCENE_FORBIDDEN_JSX', `Forbidden JSX media element <...${propName}> in Scene.jsx`, node);
        }
      }
    }

    if (t === 'MemberExpression' || t === 'OptionalMemberExpression') {
      if (!node.computed && node.property?.type === 'Identifier') {
        const p = node.property.name;
        if (p === 'defaultView' || p.startsWith('remotion_')) {
          push('V1_SCENE_FORBIDDEN_GLOBAL', `Forbidden member access ".${p}" in Scene.jsx`, node);
        }
      } else if (node.computed && node.property?.type === 'StringLiteral') {
        const p = node.property.value;
        if (p === 'defaultView' || p.startsWith('remotion_')) {
          push('V1_SCENE_FORBIDDEN_GLOBAL', `Forbidden member access ["${p}"] in Scene.jsx`, node);
        }
      }
    }

    if (t === 'Identifier') {
      const isNonComputedProp =
        (parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
        key === 'property' &&
        !parent.computed;
      const isNonComputedObjKey =
        (parent?.type === 'ObjectProperty' || parent?.type === 'ObjectMethod') &&
        key === 'key' &&
        !parent.computed;
      const isJsxAttr = parent?.type === 'JSXAttribute' && key === 'name';
      const isBindingParamOrId =
        (parent?.type === 'FunctionDeclaration' && key === 'id') ||
        (parent?.type === 'LabeledStatement' && key === 'label');
      if (!isNonComputedProp && !isNonComputedObjKey && !isJsxAttr && !isBindingParamOrId) {
        if (FORBIDDEN_GLOBALS.has(node.name) || node.name.startsWith('remotion_')) {
          push('V1_SCENE_FORBIDDEN_GLOBAL', `Forbidden global identifier "${node.name}" in Scene.jsx`, node);
        }
      }
    }

    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments' || k === 'extra') {
        continue;
      }
      visit(node[k], node, k);
    }
  }

  visit(ast.program, null, null);
  return { ok: violations.length === 0, violations };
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
    let sceneBox3 = null;
    let coordSpace = 'stage';
    const rawSceneBoxAttr =
      n.getAttribute('data-c2v-scene-box') ??
      n.querySelector?.(':scope > [data-c2v-scene-box]')?.getAttribute?.('data-c2v-scene-box') ??
      null;
    const rawSceneBox3Attr =
      n.getAttribute('data-c2v-scene-box3') ??
      n.querySelector?.(':scope > [data-c2v-scene-box3]')?.getAttribute?.('data-c2v-scene-box3') ??
      null;
    const rawStageBoxAttr =
      n.getAttribute('data-c2v-raw-stage-box') ??
      n.querySelector?.(':scope > [data-c2v-raw-stage-box]')?.getAttribute?.('data-c2v-raw-stage-box') ??
      null;
    const nearClipped =
      n.getAttribute('data-c2v-near-clipped') === '1' ||
      Boolean(n.querySelector?.(':scope > [data-c2v-near-clipped="1"]'));
    let rawStageBox = null;
    if (rawStageBoxAttr) {
      const rp = rawStageBoxAttr.split(',').map(Number);
      if (rp.length === 4 && rp.every(Number.isFinite)) rawStageBox = rp;
    }
    if (rawSceneBoxAttr) {
      const parts = rawSceneBoxAttr.split(',').map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite) && (parts[2] > 0 || parts[3] > 0)) {
        sceneBox = parts;
        coordSpace = 'three_world_box3';
      }
    }
    if (rawSceneBox3Attr) {
      const p3 = rawSceneBox3Attr.split(',').map(Number);
      if (p3.length === 6 && p3.every(Number.isFinite) && (p3[3] > 0 || p3[4] > 0 || p3[5] > 0)) {
        sceneBox3 = p3;
        if (!sceneBox) {
          sceneBox = [p3[0], p3[1], p3[3], p3[4]];
          coordSpace = 'three_world_box3';
        }
      }
    }
    const inCamera = Boolean(cameraEl && cameraInv && cameraEl.contains(n));
    if (!sceneBox && inCamera && typeof n.getScreenCTM === 'function' && typeof n.getBBox === 'function') {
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

    const occludedBy = n.getAttribute('data-c2v-occluded-by') || null;
    const occRatioRaw = n.getAttribute('data-c2v-occlusion-ratio');
    const occlusionRatio = occRatioRaw !== null && Number.isFinite(Number(occRatioRaw)) ? Number(occRatioRaw) : null;

    boxes[key] = {
      tag: n.localName,
      coordSpace,
      stageBox,
      ...(rawStageBox ? { rawStageBox } : {}),
      ...(nearClipped ? { nearClipped: true } : {}),
      ...(occludedBy ? { occludedBy, occlusionRatio } : {}),
      sceneBox,
      ...(sceneBox3 ? { sceneBox3, centerScene3D: [sceneBox3[0] + sceneBox3[3] / 2, sceneBox3[1] + sceneBox3[4] / 2, sceneBox3[2] + sceneBox3[5] / 2] } : {}),
      centerStage: [stageBox[0] + stageBox[2] / 2, stageBox[1] + stageBox[3] / 2],
      centerScene: [sceneBox[0] + sceneBox[2] / 2, sceneBox[1] + sceneBox[3] / 2],
    };
  }

  // ---- Generic SVG Text & Container Layout Invariants (clipPath- & opacity-aware) ----
  const textLayoutIssues = [];
  const domSafeZones = [];
  const svgRoot = stage.querySelector('svg');
  if (svgRoot) {
    const toStageRect = r => [
      (r.x - stageRect.x) * sx,
      (r.y - stageRect.y) * sy,
      r.width * sx,
      r.height * sy,
    ];
    const intersectBoxes = (a, b) => {
      const x1 = Math.max(a[0], b[0]);
      const y1 = Math.max(a[1], b[1]);
      const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
      const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
      const w = x2 - x1;
      const h = y2 - y1;
      return w > 0 && h > 0 ? [x1, y1, w, h] : null;
    };
    const parseColorAlpha = (val, elOpacity) => {
      if (!val || val === 'none' || val === 'transparent') return 0;
      const urlMatch = val.match(/url\(["']?#([^"')]+)["']?\)/);
      if (urlMatch) {
        const ref = document.getElementById(urlMatch[1]) || svgRoot.querySelector('#' + CSS.escape(urlMatch[1]));
        if (!ref) return 0;
        const stops = ref.querySelectorAll('stop');
        if (!stops.length) return elOpacity;
        let maxStop = 0;
        for (const st of stops) {
          const stCs = getComputedStyle(st);
          const soAttr = st.getAttribute('stop-opacity');
          const so = soAttr !== null ? parseFloat(soAttr) : parseFloat(stCs.stopOpacity || '1');
          const sc = st.getAttribute('stop-color') || stCs.stopColor || '';
          const rgbaM = sc.match(/rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/);
          const cAlpha = rgbaM ? parseFloat(rgbaM[1]) : 1;
          const eff = (Number.isFinite(so) ? so : 1) * (Number.isFinite(cAlpha) ? cAlpha : 1);
          if (eff > maxStop) maxStop = eff;
        }
        return maxStop * elOpacity;
      }
      const rgbaM = val.match(/rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/);
      if (rgbaM) {
        const a = parseFloat(rgbaM[1]);
        return (Number.isFinite(a) ? a : 1) * elOpacity;
      }
      return elOpacity;
    };
    const resolveClipBoxStage = el => {
      let clipBox = null;
      let cur = el;
      while (cur && cur !== stage && cur.nodeType === 1) {
        const attrCp = cur.getAttribute?.('clip-path') || '';
        const cssCp = getComputedStyle(cur).clipPath || '';
        const cpStr = attrCp.includes('url(') ? attrCp : cssCp;
        const m = cpStr.match(/url\(["']?#([^"')]+)["']?\)/);
        if (m) {
          const cpEl = document.getElementById(m[1]) || svgRoot.querySelector('#' + CSS.escape(m[1]));
          if (cpEl && typeof cur.getScreenCTM === 'function') {
            const ctm = cur.getScreenCTM();
            if (validMatrix(ctm)) {
              const units = cpEl.getAttribute('clipPathUnits') || 'userSpaceOnUse';
              let uBox = null;
              if (units === 'objectBoundingBox') {
                const er = cur.getBoundingClientRect();
                if (er.width > 0 && er.height > 0) uBox = toStageRect(er);
              } else {
                const shapes = cpEl.querySelectorAll('rect,circle,ellipse,polygon,path,line,polyline');
                let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                for (const sh of shapes) {
                  if (typeof sh.getBBox !== 'function') continue;
                  try {
                    const bb = sh.getBBox();
                    if (![bb.x, bb.y, bb.width, bb.height].every(Number.isFinite)) continue;
                    const sc = transformCorners(ctm, bb.x, bb.y, bb.width, bb.height);
                    const stB = [
                      (sc[0] - stageRect.x) * sx,
                      (sc[1] - stageRect.y) * sy,
                      sc[2] * sx,
                      sc[3] * sy,
                    ];
                    minX = Math.min(minX, stB[0]);
                    minY = Math.min(minY, stB[1]);
                    maxX = Math.max(maxX, stB[0] + stB[2]);
                    maxY = Math.max(maxY, stB[1] + stB[3]);
                  } catch {
                    // ignore unmeasurable clip child
                  }
                }
                if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
                  uBox = [minX, minY, maxX - minX, maxY - minY];
                }
              }
              if (uBox) {
                clipBox = clipBox ? intersectBoxes(clipBox, uBox) : uBox;
                if (!clipBox) return [0, 0, 0, 0];
              }
            }
          }
        }
        cur = cur.parentElement;
      }
      return clipBox;
    };
    const effectiveVisibility = el => {
      let op = 1;
      let cur = el;
      while (cur && cur !== stage && cur.nodeType === 1) {
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden') return 0;
        const o = parseFloat(cs.opacity);
        if (Number.isFinite(o)) op *= o;
        if (op < 0.08) return 0;
        cur = cur.parentElement;
      }
      return op;
    };

    const allSvgNodes = [...svgRoot.querySelectorAll('rect, text')].filter(
      el => !el.closest('defs,clipPath,mask,symbol,pattern,marker')
    );

    const visibleRects = [];
    const visibleTexts = [];

    for (let domIndex = 0; domIndex < allSvgNodes.length; domIndex++) {
      const el = allSvgNodes[domIndex];
      const op = effectiveVisibility(el);
      if (op < 0.12) continue;
      const r = el.getBoundingClientRect();
      if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0.5 || r.height <= 0.5) continue;
      const rawBox = toStageRect(r);
      const clipBox = resolveClipBoxStage(el);
      const visBox = clipBox ? intersectBoxes(rawBox, clipBox) : rawBox;
      if (!visBox || visBox[2] <= 0.5 || visBox[3] <= 0.5) continue;

      const ownerNode = el.closest('[data-c2v-id]');
      const ownerId = ownerNode && ownerNode.dataset.c2vId !== 'scene-root' && ownerNode.dataset.c2vId !== 'camera'
        ? ownerNode.dataset.c2vId
        : null;

      if (el.localName === 'rect') {
        if (el.getAttribute('data-c2v-editorial-transition') === '1') continue;
        if (visBox[2] < 16 || visBox[3] < 10) continue;
        const cs = getComputedStyle(el);
        const fillVal = el.getAttribute('fill') ?? cs.fill ?? '';
        const fillOpAttr = el.getAttribute('fill-opacity');
        const fillOp = fillOpAttr !== null ? parseFloat(fillOpAttr) : parseFloat(cs.fillOpacity || '1');
        const effFillOpacity = parseColorAlpha(fillVal, op * (Number.isFinite(fillOp) ? fillOp : 1));
        const strokeVal = el.getAttribute('stroke') ?? cs.stroke ?? 'none';
        const strokeW = parseFloat(el.getAttribute('stroke-width') ?? cs.strokeWidth ?? '0');
        const strokeOpAttr = el.getAttribute('stroke-opacity');
        const strokeOp = strokeOpAttr !== null ? parseFloat(strokeOpAttr) : parseFloat(cs.strokeOpacity || '1');
        const effStrokeOpacity = parseColorAlpha(strokeVal, op * (Number.isFinite(strokeOp) ? strokeOp : 1));
        const hasStroke = effStrokeOpacity >= 0.15 && Number.isFinite(strokeW) && strokeW > 0;
        if (!hasStroke && effFillOpacity < 0.15) continue;
        visibleRects.push({
          domIndex,
          ownerId,
          parentG: el.parentElement,
          box: visBox,
          hasStroke,
          fillOpacity: effFillOpacity,
          area: visBox[2] * visBox[3],
        });
      } else {
        const txt = (el.textContent || '').trim();
        if (!txt) continue;
        // Trim SVG em-box leading & empty descender space proportionally to rendered box height
        // so large headline numerals (e.g. 148px "4.4") above a subtitle never false-positive.
        const hasDescender = /[gjpqy,;()[\]{}|]/.test(txt);
        const padTop = visBox[3] * 0.14;
        const padBottom = visBox[3] * (hasDescender ? 0.1 : 0.21);
        const tightBox = [
          visBox[0],
          visBox[1] + padTop,
          visBox[2],
          Math.max(1, visBox[3] - padTop - padBottom),
        ];
        const clippedByAncestor = Boolean(
          clipBox &&
            (rawBox[0] < clipBox[0] - 1 ||
              rawBox[1] < clipBox[1] - 1 ||
              rawBox[0] + rawBox[2] > clipBox[0] + clipBox[2] + 1 ||
              rawBox[1] + rawBox[3] > clipBox[1] + clipBox[3] + 1)
        );
        visibleTexts.push({
          domIndex,
          ownerId,
          parentG: el.parentElement,
          text: txt.slice(0, 60),
          box: visBox,
          tightBox,
          area: tightBox[2] * tightBox[3],
          clippedByAncestor,
        });
      }
    }

    // Identify primary container rect per owned entity (largest filled/stroked card rect >= 140x60)
    const primaryCardByOwner = new Map();
    for (const rr of visibleRects) {
      if (!rr.ownerId || rr.box[2] < 140 || rr.box[3] < 60) continue;
      if (rr.fillOpacity < 0.25 && !rr.hasStroke) continue;
      // Exclude subtle drop-shadow rects (no stroke and shifted right/down compared to an equally-sized stroked/filled sibling)
      const prev = primaryCardByOwner.get(rr.ownerId);
      if (!prev || (rr.hasStroke && !prev.hasStroke && rr.area >= prev.area * 0.9) || rr.area > prev.area * 1.05) {
        primaryCardByOwner.set(rr.ownerId, rr);
      }
    }

    // Invariant A: Visible text-over-text overlap
    for (let i = 0; i < visibleTexts.length; i++) {
      const a = visibleTexts[i];
      for (let j = i + 1; j < visibleTexts.length; j++) {
        const b = visibleTexts[j];
        // Exempt intentional drop-shadow text duplicate in same parent group
        if (
          a.parentG === b.parentG &&
          a.text === b.text &&
          Math.abs(a.box[0] - b.box[0]) <= 5 &&
          Math.abs(a.box[1] - b.box[1]) <= 5
        ) {
          continue;
        }
        const inter = intersectBoxes(a.tightBox, b.tightBox);
        if (!inter) continue;
        const minArea = Math.min(a.area, b.area);
        const ratio = minArea > 0 ? (inter[2] * inter[3]) / minArea : 0;
        if (inter[2] >= 6 && inter[3] >= 5 && ratio >= 0.18) {
          textLayoutIssues.push({
            kind: 'text_overlap',
            targets: [...new Set([a.ownerId, b.ownerId].filter(Boolean))],
            textA: a.text,
            textB: b.text,
            overlapPx: [+inter[2].toFixed(1), +inter[3].toFixed(1)],
            overlapRatio: +ratio.toFixed(3),
          });
        }
      }
    }

    // Invariant B: Text straddling its enclosing pill/container border or spilling out bottom of a card container
    const insideTextCountByOwner = new Map();
    for (const t of visibleTexts) {
      if (!t.ownerId) continue;
      const card = primaryCardByOwner.get(t.ownerId);
      if (!card || card.domIndex >= t.domIndex) continue;
      const [rx, ry, rw, rh] = card.box;
      const [tx, ty, tw, th] = t.tightBox;
      if (tx >= rx - 2 && tx + tw <= rx + rw + 2 && ty >= ry - 2 && ty + th <= ry + rh + 2) {
        insideTextCountByOwner.set(t.ownerId, (insideTextCountByOwner.get(t.ownerId) ?? 0) + 1);
      }
    }

    for (const t of visibleTexts) {
      if (t.clippedByAncestor) continue;
      const [tx, ty, tw, th] = t.tightBox;
      const tcy = ty + th / 2;

      // B1: Right/left border straddle across a stroked pill/box rect in the same owner or parentG
      let flaggedBorder = false;
      for (const rr of visibleRects) {
        if (rr.domIndex >= t.domIndex) continue;
        const sameScope =
          (t.ownerId && rr.ownerId === t.ownerId) ||
          (!t.ownerId && !rr.ownerId && rr.parentG === t.parentG);
        if (!sameScope) continue;
        const [rx, ry, rw, rh] = rr.box;
        if (rw < 40 || rh < 16) continue;
        const isPrimaryCard = Boolean(t.ownerId && primaryCardByOwner.get(t.ownerId) === rr);
        if (!rr.hasStroke && !isPrimaryCard) continue;
        if (!isPrimaryCard && rh > Math.max(th * 3.5, 80)) continue;
        if (tcy <= ry + 1 || tcy >= ry + rh - 1) continue;
        const inter = intersectBoxes(t.tightBox, rr.box);
        if (!inter || inter[2] < 8 || inter[3] < 6) continue;
        const overflowRight = tx + tw - (rx + rw);
        const overflowLeft = rx - tx;
        if (overflowRight >= 6 || overflowLeft >= 6) {
          textLayoutIssues.push({
            kind: 'text_border_clip',
            subkind: overflowRight >= 6 ? 'right_straddle' : 'left_straddle',
            targets: t.ownerId ? [t.ownerId] : [],
            text: t.text,
            overflowPx: +Math.max(overflowRight, overflowLeft).toFixed(1),
          });
          flaggedBorder = true;
          break;
        }
      }
      if (flaggedBorder) continue;

      // B2: Vertical overflow out the bottom of a card container that already holds >=1 text inside
      if (t.ownerId && (insideTextCountByOwner.get(t.ownerId) ?? 0) >= 1) {
        const card = primaryCardByOwner.get(t.ownerId);
        if (card && card.domIndex < t.domIndex) {
          const [rx, ry, rw, rh] = card.box;
          const cardBottom = ry + rh;
          const horizAligned = tx >= rx - 8 && tx + tw <= rx + rw + 8;
          const overflowBottom = ty + th - cardBottom;
          if (horizAligned && overflowBottom >= 6 && ty < cardBottom + 200) {
            textLayoutIssues.push({
              kind: 'text_border_clip',
              subkind: ty < cardBottom - 2 ? 'bottom_straddle' : 'card_bottom_spill',
              targets: [t.ownerId],
              text: t.text,
              overflowPx: +overflowBottom.toFixed(1),
            });
          }
        }
      }
    }

    // Invariant C: Later-painted opaque rect from another entity/group covering visible text
    for (const t of visibleTexts) {
      for (const rr of visibleRects) {
        if (rr.domIndex <= t.domIndex) continue;
        if (rr.fillOpacity < 0.65 || rr.box[2] < 60 || rr.box[3] < 36) continue;
        if (t.ownerId && rr.ownerId && t.ownerId === rr.ownerId) continue;
        if (rr.parentG === t.parentG) continue;
        const inter = intersectBoxes(t.tightBox, rr.box);
        if (!inter) continue;
        const ratio = t.area > 0 ? (inter[2] * inter[3]) / t.area : 0;
        if ((inter[2] >= 8 && inter[3] >= 6 && ratio >= 0.2) || (inter[2] >= 24 && inter[3] >= 8)) {
          textLayoutIssues.push({
            kind: 'text_occluded',
            targets: [...new Set([rr.ownerId, t.ownerId].filter(Boolean))],
            text: t.text,
            occluderId: rr.ownerId,
            overlapPx: [+inter[2].toFixed(1), +inter[3].toFixed(1)],
            overlapRatio: +ratio.toFixed(3),
          });
          break;
        }
      }
    }

    for (const szEl of svgRoot.querySelectorAll('[data-c2v-safe-zone]')) {
      if (effectiveVisibility(szEl) < 0.12) continue;
      const r = szEl.getBoundingClientRect();
      if (!(r.width > 1 && r.height > 1)) continue;
      const box = toStageRect(r);
      const rawEx = (szEl.getAttribute('data-c2v-safe-exclude') || '').trim();
      const excludeEntities = rawEx ? rawEx.split(',').map(s => s.trim()).filter(Boolean) : [];
      domSafeZones.push({
        id: szEl.getAttribute('data-c2v-safe-zone') || `dom_safe_${domSafeZones.length}`,
        box: box.map(v => +v.toFixed(2)),
        excludeEntities,
      });
    }
  }

  return {
    nanIssues,
    textLayoutIssues,
    domSafeZones,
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
    await bundle({
      entryPoint,
      rootDir: dir,
      publicDir,
      outDir: out,
      enableCaching: false,
      gitSource: null,
      webpackOverride: repoWebpackOverride,
    });
    web = await serveBundleDir(await realpath(out));
    const activeBrowser =
      browser ?? (ownedBrowser = await chromium.launch({ executablePath: resolveChromePath(chromePath), headless: true }));

    let vpWidth = 960;
    let vpHeight = 540;
    try {
      const dirPath = join(dir, 'direction.json');
      if (existsSync(dirPath)) {
        const dirJson = readJSON(dirPath);
        const dw = Number(dirJson?.brief?.delivery?.width);
        const dh = Number(dirJson?.brief?.delivery?.height);
        if (Number.isFinite(dw) && dw > 0 && Number.isFinite(dh) && dh > 0) {
          if (dw >= dh) {
            vpWidth = 960;
            vpHeight = Math.max(360, Math.round((960 * dh) / dw));
          } else {
            vpHeight = 960;
            vpWidth = Math.max(360, Math.round((960 * dw) / dh));
          }
        }
      }
    } catch {
      // Fallback to 960x540 when direction.json is absent (generic Remotion fixtures)
    }

    return {
      browser: activeBrowser,
      close,
      async captureFrames(frameList, { override = {}, inspectFrame = null, audioClearance = null } = {}) {
        const sortedFrames = [...new Set(frameList)].sort((a, b) => a - b);
        const targetSet = new Set(sortedFrames);
        const context = await activeBrowser.newContext({ viewport: { width: vpWidth, height: vpHeight }, serviceWorkers: 'block' });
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
          const audioFrameSamples = [];
          if (audioClearance) {
            for (let frame = 0; frame < totalFrames; frame++) {
              await page.evaluate(
                ({ frame: f, id }) => window.remotion_setFrame(f, id, 1),
                { frame, id: d.composition }
              );
              await waitRemotionReady(page);
              const collected = await page.evaluate(collectAllRemotionAssets, {
                expectedMixSource: audioClearance.mixSource ?? null,
              });
              audioFrameSamples.push({ frame, ...collected });
              if (targetSet.has(frame)) {
                const result = inspectFrame ? await inspectFrame(page, frame, { width, height, fps, totalFrames }) : null;
                samples.push({ frame, data: result });
              }
            }
          } else {
            for (const frame of sortedFrames) {
              await page.evaluate(
                ({ frame: f, id }) => window.remotion_setFrame(f, id, 1),
                { frame, id: d.composition }
              );
              await waitRemotionReady(page);
              const result = inspectFrame ? await inspectFrame(page, frame, { width, height, fps, totalFrames }) : null;
              samples.push({ frame, data: result });
            }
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
            audioFrameSamples,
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

  // 1. Five base SHA-256 hashes (+ engine runtime hash when using non-SVG engine such as `three`)
  let engine = DEFAULT_ENGINE;
  let engineAdapter = getEngineAdapter(DEFAULT_ENGINE);
  try {
    engine = resolveEngine(direction.engine ?? direction.storyboard?.engine ?? DEFAULT_ENGINE);
    engineAdapter = getEngineAdapter(engine);
  } catch (err) {
    diagnostics.push({
      code: 'V1_ENGINE_UNSUPPORTED',
      severity: 'critical',
      layer: 'L1_L2_integrity',
      message: err.message,
    });
  }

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

  const hashFields = ['brief', 'storyboard', 'rigPlan', 'compiler', 'wrappers'];
  if (engineAdapter.runtimeFile) {
    const rtPath = join(projectDir, engineAdapter.runtimeFile.fileName);
    if (!existsSync(rtPath)) {
      diagnostics.push({
        code: 'V1_PROJECT_MISSING_FILES',
        severity: 'critical',
        layer: 'L1_L2_integrity',
        missingFiles: [engineAdapter.runtimeFile.fileName],
        message: `Missing required engine runtime file for engine="${engine}": ${engineAdapter.runtimeFile.fileName}`,
      });
    } else {
      computedHashes[engineAdapter.runtimeFile.hashKey] = digest(readFileSync(rtPath, 'utf8'));
    }
    hashFields.push(engineAdapter.runtimeFile.hashKey);
  }

  // Verify declared GLB binary assets on disk if rigPlan.assets is present
  if (Array.isArray(direction.rigPlan?.assets) && direction.rigPlan.assets.length > 0) {
    const glbManifest = direction.glbManifest ?? null;
    if (!glbManifest || typeof glbManifest !== 'object') {
      diagnostics.push({
        code: 'V1_GLB_MANIFEST_MISSING',
        severity: 'critical',
        layer: 'L1_L2_integrity',
        message: 'rigPlan.assets is declared but direction.glbManifest is missing',
      });
    } else {
      const recomputedGlb = {};
      for (const a of direction.rigPlan.assets) {
        const meta = glbManifest[a.id];
        const relPath = a.path.startsWith('public/') ? a.path.slice(7) : a.path;
        const publicPath = `public/${relPath}`;
        const diskPath = join(projectDir, publicPath);
        if (!meta || !existsSync(diskPath)) {
          diagnostics.push({
            code: 'V1_GLB_ASSET_MISSING',
            severity: 'critical',
            layer: 'L1_L2_integrity',
            assetId: a.id,
            publicPath,
            message: `Missing preloaded GLB asset on disk: ${publicPath}`,
          });
          continue;
        }
        const buf = readFileSync(diskPath);
        const sha = digest(buf);
        if (sha !== meta.sha256) {
          diagnostics.push({
            code: 'V1_GLB_ASSET_MISMATCH',
            severity: 'critical',
            layer: 'L1_L2_integrity',
            assetId: a.id,
            expected: meta.sha256,
            actual: sha,
            message: `GLB asset "${a.id}" SHA-256 mismatch on disk`,
          });
        }
        recomputedGlb[a.id] = { id: a.id, path: relPath, publicPath, bytes: buf.length, sha256: sha };
      }
      computedHashes.glbAssets = digest(JSON.stringify(recomputedGlb));
      hashFields.push('glbAssets');
    }
  }

  const hashChecks = {};
  let hashesOk = true;
  for (const field of hashFields) {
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

  // 5b. AST Scene Firewall (blocks private audio/video/staticFile/window/direction imports)
  const sceneSrc = readFileSync(join(projectDir, 'Scene.jsx'), 'utf8');
  const sceneFirewall = checkSceneAudioFirewall(sceneSrc, { engine });
  if (!sceneFirewall.ok) {
    for (const v of sceneFirewall.violations) {
      diagnostics.push({
        code: v.code,
        severity: 'critical',
        layer: 'L3_drawing',
        line: v.line,
        message: v.message,
      });
    }
  }

  // 6. Audio Track Binding Integrity (when storyboard declares audio or brief requires audio)
  const audioActive = hasStoryboardAudio(direction.storyboard);
  const audioRequired = Boolean(direction.brief?.delivery?.audio_required);
  let audioReport = null;

  if (audioRequired && !audioActive) {
    diagnostics.push({
      code: 'V1_AUDIO_DOWNGRADE_DETECTED',
      severity: 'critical',
      layer: 'L1_L2_integrity',
      message: 'Brief requires audio (delivery.audio_required=true) but storyboard has no audio block or narration',
    });
  }

  if (audioActive) {
    const audioDiagnosticsStart = diagnostics.length;
    const audioCompilerPath = join(projectDir, 'rig-audio.js');
    const hasAudioCompiler = existsSync(audioCompilerPath);
    if (!hasAudioCompiler) {
      diagnostics.push({
        code: 'V1_PROJECT_MISSING_FILES',
        severity: 'critical',
        layer: 'L1_L2_integrity',
        missingFiles: ['rig-audio.js'],
        message: 'Missing required audio project file: rig-audio.js',
      });
    }

    const audioManifest = direction.audioManifest ?? null;
    const audioPlan = direction.audioPlan ?? null;
    const compiledAudioReceipt = direction.compiledAudioReceipt ?? null;
    if (!audioManifest || !audioPlan || !compiledAudioReceipt) {
      diagnostics.push({
        code: 'V1_AUDIO_METADATA_MISSING',
        severity: 'critical',
        layer: 'L1_L2_integrity',
        message: 'Audio-active project is missing audioManifest, audioPlan, or compiledAudioReceipt in direction.json',
      });
    }

    const publicDir = projectDesc?.publicDir ? join(projectDir, projectDesc.publicDir) : join(projectDir, 'public');
    const mixPublicPath = compiledAudioReceipt?.mixPublicPath ?? null;
    const mixSource = compiledAudioReceipt?.mixSource ?? null;
    const mixDiskPath = mixPublicPath ? join(projectDir, mixPublicPath) : null;
    const mixDiskBuf = mixDiskPath && existsSync(mixDiskPath) ? readFileSync(mixDiskPath) : null;
    const audioCompilerSrc = hasAudioCompiler ? readFileSync(audioCompilerPath, 'utf8') : null;
    const repoAudioCompilerSrc = readFileSync(new URL('../audio.mjs', import.meta.url), 'utf8');
    const repoAudioCompilerHash = digest(repoAudioCompilerSrc);

    const audioComputedHashes = {
      audioManifest: audioManifest ? digest(JSON.stringify(audioManifest)) : null,
      audioPlan: audioPlan ? digest(JSON.stringify(audioPlan)) : null,
      audioCompiler: audioCompilerSrc !== null ? digest(audioCompilerSrc) : null,
      mixWav: mixDiskBuf ? digest(mixDiskBuf) : null,
    };
    const compilerDrift = Boolean(audioComputedHashes.audioCompiler && audioComputedHashes.audioCompiler !== repoAudioCompilerHash);

    for (const field of ['audioManifest', 'audioPlan', 'audioCompiler', 'mixWav']) {
      const expected = typeof declaredHashes[field] === 'string' ? declaredHashes[field] : null;
      const actual = audioComputedHashes[field];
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

    // Verify all frozen source assets on disk (SHA-256 + ffprobe rational duration, any issue = hard fail)
    const sourceBuffers = {};
    const assetChecks = {};
    let assetsOk = true;
    if (audioManifest?.assets && typeof audioManifest.assets === 'object') {
      for (const [assetId, asset] of Object.entries(audioManifest.assets)) {
        if (!asset?.source || !safeAssetPath(asset.source) || !asset?.publicPath) {
          assetsOk = false;
          assetChecks[assetId] = { ok: false, reason: 'invalid_asset_path' };
          diagnostics.push({
            code: 'V1_AUDIO_ASSET_MISMATCH',
            severity: 'critical',
            layer: 'L1_L2_integrity',
            assetId,
            message: `Invalid public audio asset path for "${assetId}"`,
          });
          continue;
        }
        const diskPath = join(projectDir, asset.publicPath);
        if (!existsSync(diskPath)) {
          assetsOk = false;
          assetChecks[assetId] = { ok: false, reason: 'missing_file' };
          diagnostics.push({
            code: 'V1_AUDIO_ASSET_MISSING',
            severity: 'critical',
            layer: 'L1_L2_integrity',
            assetId,
            publicPath: asset.publicPath,
            message: `Missing audio asset on disk: ${asset.publicPath}`,
          });
          continue;
        }
        const buf = readFileSync(diskPath);
        const inspected = inspectAudioAsset(publicDir, asset.source);
        if (inspected.issue) {
          assetsOk = false;
          assetChecks[assetId] = { ok: false, reason: inspected.issue };
          diagnostics.push({
            code: 'V1_AUDIO_ASSET_PROBE_FAILED',
            severity: 'critical',
            layer: 'L1_L2_integrity',
            assetId,
            issue: inspected.issue,
            message: `inspectAudioAsset failed for "${assetId}" (${asset.source}): ${inspected.issue}`,
          });
          continue;
        }
        const shaOk = inspected.sha256 === asset.sha256 && digest(buf) === asset.sha256;
        const durOk = inspected.ticks === asset.ticks && inspected.time_base === asset.time_base;
        if (!shaOk || !durOk) {
          assetsOk = false;
          assetChecks[assetId] = { ok: false, shaOk, durOk, inspected };
          diagnostics.push({
            code: 'V1_AUDIO_ASSET_MISMATCH',
            severity: 'critical',
            layer: 'L1_L2_integrity',
            assetId,
            shaOk,
            durOk,
            message: `Audio asset "${assetId}" on disk disagrees with frozen audioManifest`,
          });
          continue;
        }
        sourceBuffers[asset.publicPath] = buf;
        sourceBuffers[asset.source] = buf;
        sourceBuffers[assetId] = buf;
        assetChecks[assetId] = { ok: true, sha256: asset.sha256, ticks: asset.ticks, time_base: asset.time_base };
      }
    }

    // Verify materialized aud_* events match audioManifest identically
    let anchorsOk = false;
    if (audioManifest && direction.rigPlan) {
      try {
        const expectedAnchors = expectedAudioAnchorEvents(audioManifest);
        const expectedMap = new Map(expectedAnchors.map(a => [a.id, a.at]));
        const actualAnchors = (direction.rigPlan.events ?? []).filter(
          ev => typeof ev?.id === 'string' && ev.id.startsWith(AUDIO_EVENT_PREFIX)
        );
        anchorsOk =
          actualAnchors.length === expectedAnchors.length &&
          actualAnchors.every(ev => expectedMap.has(ev.id) && ev.at === expectedMap.get(ev.id));
        if (!anchorsOk) {
          diagnostics.push({
            code: 'V1_AUDIO_ANCHOR_MISMATCH',
            severity: 'critical',
            layer: 'L2_relation',
            message: 'Materialized aud_* events in rigPlan.events do not match audioManifest narrationSchedule',
          });
        }
      } catch (err) {
        diagnostics.push({
          code: 'V1_AUDIO_ANCHOR_MISMATCH',
          severity: 'critical',
          layer: 'L2_relation',
          sourceCode: err.code ?? null,
          message: err.message,
        });
      }
    }

    // Validate audioPlan (static anti-fake-event enforcement)
    let planValid = false;
    if (audioManifest && audioPlan && direction.storyboard && direction.rigPlan) {
      try {
        validateAudioPlan(direction.storyboard, direction.rigPlan, audioPlan, audioManifest);
        planValid = true;
      } catch (err) {
        diagnostics.push({
          code: 'V1_AUDIO_PLAN_INVALID',
          severity: 'critical',
          layer: 'L2_audio',
          sourceCode: err.code ?? null,
          detail: err.detail ?? null,
          message: err.message,
        });
      }
    }

    // Independently compile audioPlan and verify receipt + mixdown
    let compiledAudio = null;
    let mixCheck = { ok: false, mode: null, maxAbsLsb: null, diffRatio: null };
    let mixAssetProbe = null;
    if (mixSource && safeAssetPath(mixSource)) {
      mixAssetProbe = inspectAudioAsset(publicDir, mixSource);
      if (mixAssetProbe.issue) {
        diagnostics.push({
          code: 'V1_AUDIO_MIX_PROBE_FAILED',
          severity: 'critical',
          layer: 'L2_audio',
          issue: mixAssetProbe.issue,
          message: `inspectAudioAsset failed for mix "${mixSource}": ${mixAssetProbe.issue}`,
        });
      }
    }

    if (compiled && audioPlan && audioManifest && direction.storyboard) {
      try {
        compiledAudio = compileAudioPlan(compiled, audioPlan, audioManifest, direction.storyboard.beats);
        if (compiledAudioReceipt) {
          const evMatch =
            JSON.stringify(compiledAudio.events) === JSON.stringify(compiledAudioReceipt.events ?? null);
          const clipsMatch =
            Array.isArray(compiledAudioReceipt.clips) &&
            compiledAudioReceipt.clips.length === compiledAudio.clips.length &&
            compiledAudio.clips.every((c, i) => {
              const r = compiledAudioReceipt.clips[i];
              return r && r.id === c.id && r.masterIn === c.masterIn && r.masterOut === c.masterOut;
            });
          if (!evMatch || !clipsMatch) {
            diagnostics.push({
              code: 'V1_COMPILED_AUDIO_MISMATCH',
              severity: 'critical',
              layer: 'L2_audio',
              message: 'compiledAudioReceipt disagrees with independently recomputed compileAudioPlan()',
            });
          }
        }
      } catch (err) {
        diagnostics.push({
          code: 'V1_AUDIO_COMPILE_FAILED',
          severity: 'critical',
          layer: 'L2_audio',
          sourceCode: err.code ?? null,
          detail: err.detail ?? null,
          message: err.message,
        });
      }
    }

    if (compiledAudio && assetsOk && mixDiskBuf) {
      try {
        const recomputedMix = mixAudioPlan(compiledAudio, audioManifest, sourceBuffers);
        const diskSha = digest(mixDiskBuf);
        if (recomputedMix.mixSha256 === diskSha) {
          mixCheck = { ok: true, mode: 'exact_sha256', maxAbsLsb: 0, diffRatio: 0 };
        } else if (compilerDrift) {
          mixCheck = { ok: false, mode: 'compiler_drift', maxAbsLsb: null, diffRatio: null };
          diagnostics.push({
            code: 'V1_AUDIO_COMPILER_DRIFT',
            severity: 'critical',
            layer: 'L1_L2_integrity',
            projectAudioCompilerHash: audioComputedHashes.audioCompiler,
            repoAudioCompilerHash,
            message:
              'Embedded rig-audio.js hash differs from repo audio.mjs and recomputed mix SHA-256 differs from disk mix',
          });
        } else {
          // Cross-Node/V8 floating-point tolerance fallback: max(|Δ|) <= 1 LSB AND diff ratio < 1e-4
          const refPcm = decodeWavPcm16(recomputedMix.mixWav);
          const diskPcm = decodeWavPcm16(mixDiskBuf);
          const sameFmt =
            refPcm.sampleRate === diskPcm.sampleRate &&
            refPcm.channels === diskPcm.channels &&
            refPcm.frames === diskPcm.frames;
          if (!sameFmt) {
            mixCheck = { ok: false, mode: 'format_mismatch', maxAbsLsb: null, diffRatio: 1 };
            diagnostics.push({
              code: 'V1_AUDIO_MIX_MISMATCH',
              severity: 'critical',
              layer: 'L2_audio',
              message: 'On-disk mix WAV format or length differs from independently recomputed mixAudioPlan()',
            });
          } else {
            let maxAbsLsb = 0;
            let diffCount = 0;
            const totalSamples = refPcm.frames * 2;
            for (let i = 0; i < refPcm.frames; i++) {
              const dl = Math.abs(Math.round(refPcm.left[i] * 32768) - Math.round(diskPcm.left[i] * 32768));
              const dr = Math.abs(Math.round(refPcm.right[i] * 32768) - Math.round(diskPcm.right[i] * 32768));
              if (dl > 0) diffCount++;
              if (dr > 0) diffCount++;
              if (dl > maxAbsLsb) maxAbsLsb = dl;
              if (dr > maxAbsLsb) maxAbsLsb = dr;
            }
            const diffRatio = totalSamples > 0 ? diffCount / totalSamples : 0;
            const lsbPass = maxAbsLsb <= 1 && diffRatio < 1e-4;
            mixCheck = {
              ok: lsbPass,
              mode: lsbPass ? 'cross_v8_1lsb_tolerance' : 'tampered_or_divergent',
              maxAbsLsb,
              diffRatio: +diffRatio.toExponential(3),
            };
            if (!lsbPass) {
              diagnostics.push({
                code: 'V1_AUDIO_MIX_MISMATCH',
                severity: 'critical',
                layer: 'L2_audio',
                maxAbsLsb,
                diffRatio,
                message: `On-disk mix WAV diverges from recomputed mix (maxAbsLsb=${maxAbsLsb}, diffRatio=${diffRatio.toExponential(3)})`,
              });
            }
          }
        }
      } catch (err) {
        diagnostics.push({
          code: 'V1_AUDIO_MIX_FAILED',
          severity: 'critical',
          layer: 'L2_audio',
          sourceCode: err.code ?? null,
          message: err.message,
        });
      }
    }

    audioReport = {
      active: true,
      ok: diagnostics.length === audioDiagnosticsStart,
      compilerDrift,
      assetsOk,
      assetChecks,
      anchorsOk,
      planValid,
      mixSource,
      mixPublicPath,
      mixAssetProbe,
      mixCheck,
      compiledAudio,
    };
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
    sceneFirewall,
    audio: audioReport,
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

  // Tier 3A: L2-derived active resize/morph & high-motion transition midpoint frames
  // Ensures V1 DOM checks and V2 blind visual audits inspect dynamic morphs (card shrinking,
  // panel resizing, squash/stretch, cross-stage sweeps) rather than only steady-state holds.
  const morphMidpoints = [];
  const motionMidpoints = [];
  if (compiled && totalFrames >= 5) {
    const entityIds = (compiled.order ?? Object.keys(compiled(0)?.entities ?? [])).filter(id => id !== 'camera');
    const stageSpan = Math.max(
      direction?.brief?.delivery?.width ?? 1920,
      direction?.brief?.delivery?.height ?? 1080,
      1000
    );
    const resizeActive = new Uint8Array(totalFrames);
    const motionActive = new Uint8Array(totalFrames);
    const frameResizeScore = new Float64Array(totalFrames);
    const frameMotionScore = new Float64Array(totalFrames);

    let prevSnap = compiled(0);
    for (let f = 1; f < totalFrames; f++) {
      const currSnap = compiled(f);
      let maxResize = 0;
      let maxMove = 0;
      for (const id of entityIds) {
        const a = prevSnap?.entities?.[id];
        const b = currSnap?.entities?.[id];
        if (!a || !b || a.visible === false || b.visible === false) continue;
        if (!a.point && !b.point) {
          const rw = Math.max(20, a.rest?.w || Math.max(a.w, b.w, 1));
          const rh = Math.max(20, a.rest?.h || Math.max(a.h, b.h, 1));
          const rd = Math.max(20, a.rest?.d || Math.max(a.d ?? 0, b.d ?? 0, 1));
          const rRate =
            Math.abs(b.w - a.w) / rw +
            Math.abs(b.h - a.h) / rh +
            (a.rest?.d > 0 || (a.d ?? 0) > 0 || (b.d ?? 0) > 0 ? Math.abs((b.d ?? 0) - (a.d ?? 0)) / rd : 0);
          if (rRate > maxResize) maxResize = rRate;
        }
        const mRate = Math.hypot(b.x - a.x, b.y - a.y, (b.z ?? 0) - (a.z ?? 0)) / stageSpan;
        if (mRate > maxMove) maxMove = mRate;
      }
      for (const limbId of Object.keys(currSnap?.limbs ?? {})) {
        const la = prevSnap?.limbs?.[limbId];
        const lb = currSnap?.limbs?.[limbId];
        if (!la || !lb || la.visible === false || lb.visible === false) continue;
        const mRate = Math.hypot(lb.end.x - la.end.x, lb.end.y - la.end.y, (lb.end.z ?? 0) - (la.end.z ?? 0)) / stageSpan;
        if (mRate > maxMove) maxMove = mRate;
      }
      if (prevSnap?.camera?.position && currSnap?.camera?.position) {
        const ca = prevSnap.camera.position;
        const cb = currSnap.camera.position;
        const camRate = Math.hypot(cb.x - ca.x, cb.y - ca.y, (cb.z ?? 0) - (ca.z ?? 0)) / (stageSpan * 2);
        if (camRate > maxMove) maxMove = camRate;
      }
      frameResizeScore[f] = maxResize;
      frameMotionScore[f] = maxMove;
      if (maxResize >= 0.005) resizeActive[f] = 1;
      if (maxMove >= 0.006) motionActive[f] = 1;
      prevSnap = currSnap;
    }

    const collectIntervals = (flags, scores, minLen, minIntegrated) => {
      const intervals = [];
      let start = -1;
      let gap = 0;
      for (let f = 1; f < totalFrames; f++) {
        if (flags[f]) {
          if (start < 0) start = f;
          gap = 0;
        } else if (start >= 0) {
          gap++;
          if (gap > 3) {
            const end = f - gap;
            intervals.push([start, end]);
            start = -1;
            gap = 0;
          }
        }
      }
      if (start >= 0) intervals.push([start, totalFrames - 1 - gap]);

      const out = [];
      for (const [a, b] of intervals) {
        if (b - a + 1 < minLen) continue;
        let integrated = 0;
        for (let f = a; f <= b; f++) integrated += scores[f];
        if (integrated < minIntegrated) continue;
        const mid = Math.floor((a + b) / 2);
        out.push({ frame: mid, start: a, end: b, score: integrated });
      }
      out.sort((x, y) => y.score - x.score || x.frame - y.frame);
      return out;
    };

    morphMidpoints.push(...collectIntervals(resizeActive, frameResizeScore, 4, 0.15));
    motionMidpoints.push(...collectIntervals(motionActive, frameMotionScore, 4, 0.06));
  }

  const minDist = f => {
    let best = Infinity;
    for (const s of selected) {
      const d = Math.abs(f - s);
      if (d < best) best = d;
    }
    return best;
  };

  // Reserve up to half of remaining slots (at least 1 when available) for L2 resize/morph midpoints
  // spaced cleanly from already-selected beat midpoints, before distributing remaining slots to events.
  if (selected.size < cap && morphMidpoints.length > 0) {
    const morphBudget = Math.min(morphMidpoints.length, Math.max(1, Math.ceil((cap - selected.size) / 2)));
    let addedMorph = 0;
    const candidates = morphMidpoints.filter(c => !selected.has(c.frame) && minDist(c.frame) >= 6);
    while (addedMorph < morphBudget && selected.size < cap && candidates.length > 0) {
      // Balance morph magnitude and spacing from existing picks so transitions across distinct beats are covered
      candidates.sort((a, b) => {
        const scoreA = Math.min(minDist(a.frame), 120) * (0.5 + Math.min(a.score, 2));
        const scoreB = Math.min(minDist(b.frame), 120) * (0.5 + Math.min(b.score, 2));
        return scoreB - scoreA || a.frame - b.frame;
      });
      const pick = candidates.shift();
      if (!selected.has(pick.frame) && minDist(pick.frame) >= 6) {
        selected.add(pick.frame);
        addedMorph++;
      }
    }
  }

  // Tier 3B: independently recomputed event frames (never reading direction.compiledEvents!)
  const rawEvents = compiled?.events ?? {};
  const eventFrames = [...new Set(Object.values(rawEvents))]
    .filter(f => Number.isInteger(f) && f >= 0 && f < totalFrames && !selected.has(f))
    .sort((a, b) => a - b);

  if (selected.size < cap && eventFrames.length > 0) {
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

  // Tier 3C: fill any remaining unused budget from high-motion transition midpoints
  if (selected.size < cap && motionMidpoints.length > 0) {
    const remaining = motionMidpoints
      .map(m => m.frame)
      .filter(f => !selected.has(f) && minDist(f) >= 6);
    while (selected.size < cap && remaining.length > 0) {
      remaining.sort((a, b) => minDist(b) - minDist(a) || a - b);
      const next = remaining.shift();
      if (!selected.has(next) && minDist(next) >= 6) selected.add(next);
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
  if (Object.hasOwn(limbs, key)) return limbs[key]?.visible !== false;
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
  {
    frames = null,
    chromePath,
    direction = null,
    compiled = null,
    browser = null,
    session = null,
    extraFrames = [],
    scanAllAudioFrames = false,
    checkTextLayout = true,
  } = {}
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
  const audioActive = hasStoryboardAudio(dirData.storyboard);
  const mixSource = audioActive ? dirData.compiledAudioReceipt?.mixSource ?? null : null;
  const mixSha256 = audioActive ? dirData.compiledAudioReceipt?.mixSha256 ?? dirData.hashes?.mixWav ?? null : null;

  let ownedSession = null;
  const activeSession = session ?? (ownedSession = await openProjectCaptureSession(projectDir, { chromePath, browser }));

  try {
    const capture = await activeSession.captureFrames(captureSet, {
      audioClearance: scanAllAudioFrames ? { active: audioActive, mixSource } : null,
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
    const textLayoutIssues = [];
    const frustumClipIssues = [];
    const hudCollisionIssues = [];
    const occlusionIssues = [];
    let totalExpectedVisibleChecks = 0;
    let locatedCount = 0;

    for (const raw of capture.samples) {
      const f = raw.frame;
      const beat = dirData.storyboard.beats.find(b => f >= b.start && f < b.end) ?? null;
      const snap = comp(f);
      const isHudOnly = Boolean(snap?.editorial?.hudOnly);
      const { bindings, nanIssues: frameNans, textLayoutIssues: frameTextIssues = [], cameraPresent, cameraMatrix, boxes } = raw.data;
      const expectedVisible = [];
      const expectedOffstage = [];

      if (!isHudOnly) {
        for (const k of declaredKeys) {
          if (isKeyVisibleInRig(k, snap)) expectedVisible.push(k);
          else expectedOffstage.push(k);
        }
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
        textLayoutIssues: frameTextIssues,
      };
      allSamplesMap.set(f, sampleObj);

      if (!targetFrameSet.has(f)) continue;
      samples.push(sampleObj);

      for (const n of frameNans) {
        nanIssues.push({ frame: f, ...n });
      }
      if (checkTextLayout) {
        for (const ti of frameTextIssues) {
          textLayoutIssues.push({ frame: f, beatId: beat?.id ?? null, ...ti });
        }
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

      // Optional declarative L2 camera.keepInFrame frustum check (skipped on editorial hudOnly frames)
      const keepInFrame = isHudOnly ? [] : (snap?.camera?.keepInFrame ?? []);
      if (keepInFrame.length > 0 && targetFrameSet.has(f)) {
        const sw = capture.stage.width;
        const sh = capture.stage.height;
        for (const k of keepInFrame) {
          if (!isKeyVisibleInRig(k, snap)) continue;
          const b = raw.data?.boxes?.[k];
          const frustumBox = b?.rawStageBox ?? b?.stageBox ?? null;
          if (!b || !Array.isArray(frustumBox)) {
            frustumClipIssues.push({ frame: f, key: k, reason: 'missing_or_clipped_outside_frustum' });
            continue;
          }
          const [bx, by, bw, bh] = frustumBox;
          const clippedEdge =
            Boolean(b.nearClipped) ||
            bw <= 4 || bh <= 4 || bx < -4 || by < -4 || bx + bw > sw + 4 || by + bh > sh + 4;
          if (clippedEdge) {
            frustumClipIssues.push({
              frame: f,
              key: k,
              stageBox: b.stageBox.map(v => +v.toFixed(1)),
              rawStageBox: frustumBox.map(v => +v.toFixed(1)),
              ...(b.nearClipped ? { nearClipped: true } : {}),
              reason: b.nearClipped ? 'clipped_by_camera_near_plane' : 'outside_or_degenerate_in_camera_frustum',
            });
          }
        }
      }
      // Optional 3D-to-2D HUD safe-zone collision check (declarative camera.safeZones + L3 [data-c2v-safe-zone])
      const activeSafeZones = [
        ...(snap?.camera?.safeZones ?? []).map(z => ({
          id: z.id,
          box: [z.x, z.y, z.w, z.h],
          excludeEntities: z.excludeEntities ?? [],
          source: 'rig_camera',
        })),
        ...(raw.data?.domSafeZones ?? []).map(z => ({
          id: z.id,
          box: z.box,
          excludeEntities: z.excludeEntities ?? [],
          source: 'dom_hud',
        })),
      ];
      if (!isHudOnly && activeSafeZones.length > 0 && targetFrameSet.has(f)) {
        const topKeys = declaredKeys.filter(k => !k.includes('.'));
        for (const sz of activeSafeZones) {
          const [zx, zy, zw, zh] = sz.box;
          const excludeSet = new Set(sz.excludeEntities);
          for (const k of topKeys) {
            if (excludeSet.has(k) || !isKeyVisibleInRig(k, snap)) continue;
            const b = raw.data?.boxes?.[k];
            const eb = b?.rawStageBox ?? b?.stageBox ?? null;
            if (!Array.isArray(eb)) continue;
            const [bx, by, bw, bh] = eb;
            const ix0 = Math.max(zx, bx);
            const iy0 = Math.max(zy, by);
            const ix1 = Math.min(zx + zw, bx + bw);
            const iy1 = Math.min(zy + zh, by + bh);
            const iw = ix1 - ix0;
            const ih = iy1 - iy0;
            if (iw > 4 && ih > 4) {
              hudCollisionIssues.push({
                frame: f,
                beatId: beat?.id ?? null,
                safeZoneId: sz.id,
                source: sz.source,
                entity: k,
                safeZoneBox: sz.box.map(v => +v.toFixed(1)),
                entityStageBox: eb.map(v => +v.toFixed(1)),
                overlapPx: [+iw.toFixed(1), +ih.toFixed(1)],
              });
            }
          }
        }
      }
      // Optional transparent/cutaway-aware mesh-level occlusion check (populated by RigThreeStage when camera.checkOcclusion is declared)
      const checkOcc = isHudOnly ? [] : (snap?.camera?.checkOcclusion ?? []);
      if (checkOcc.length > 0 && targetFrameSet.has(f)) {
        for (const k of checkOcc) {
          if (!isKeyVisibleInRig(k, snap)) continue;
          const b = raw.data?.boxes?.[k];
          if (b?.occludedBy) {
            occlusionIssues.push({
              frame: f,
              beatId: beat?.id ?? null,
              entity: k,
              occludedBy: b.occludedBy,
              occlusionRatio: b.occlusionRatio ?? 1,
            });
          }
        }
      }
    }

    if (occlusionIssues.length > 0) {
      diagnostics.push({
        code: 'V1_DOM_ANCHOR_OCCLUDED',
        severity: 'major',
        layer: 'L2_relation',
        count: occlusionIssues.length,
        examples: occlusionIssues.slice(0, 10),
        message: `Target entity line-of-sight occluded by opaque unclipped geometry (${occlusionIssues
          .slice(0, 5)
          .map(x => `${x.entity}<-${x.occludedBy}@f${x.frame}`)
          .join(', ')})`,
      });
    }

    if (hudCollisionIssues.length > 0) {
      diagnostics.push({
        code: 'V1_DOM_3D_HUD_COLLISION',
        severity: 'major',
        layer: 'L2_relation',
        count: hudCollisionIssues.length,
        examples: hudCollisionIssues.slice(0, 10),
        message: `3D/managed entity collided with declared HUD safe zone (${hudCollisionIssues
          .slice(0, 5)
          .map(x => `${x.entity}->${x.safeZoneId}@f${x.frame}`)
          .join(', ')})`,
      });
    }

    if (frustumClipIssues.length > 0) {
      diagnostics.push({
        code: 'V1_DOM_CAMERA_FRUSTUM_CLIP',
        severity: 'major',
        layer: 'L2_relation',
        count: frustumClipIssues.length,
        examples: frustumClipIssues.slice(0, 10),
        message: `Declarative camera.keepInFrame entity clipped/missing from frustum (${frustumClipIssues
          .slice(0, 5)
          .map(x => `${x.key}@f${x.frame}`)
          .join(', ')})`,
      });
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

    if (checkTextLayout && textLayoutIssues.length > 0) {
      const byKind = {
        text_overlap: [],
        text_border_clip: [],
        text_occluded: [],
      };
      for (const ti of textLayoutIssues) {
        if (byKind[ti.kind]) byKind[ti.kind].push(ti);
      }
      if (byKind.text_overlap.length > 0) {
        const framesHit = [...new Set(byKind.text_overlap.map(x => x.frame))].sort((a, b) => a - b);
        const targets = [...new Set(byKind.text_overlap.flatMap(x => x.targets ?? []))];
        diagnostics.push({
          code: 'V1_DOM_TEXT_OVERLAP',
          severity: 'major',
          layer: 'L3_drawing',
          targets,
          frames: framesHit,
          count: byKind.text_overlap.length,
          examples: byKind.text_overlap.slice(0, 8),
          message: `Detected ${byKind.text_overlap.length} visible text-over-text overlap(s) on frame(s) [${framesHit.join(', ')}]`,
        });
      }
      if (byKind.text_border_clip.length > 0) {
        const framesHit = [...new Set(byKind.text_border_clip.map(x => x.frame))].sort((a, b) => a - b);
        const targets = [...new Set(byKind.text_border_clip.flatMap(x => x.targets ?? []))];
        diagnostics.push({
          code: 'V1_DOM_TEXT_BORDER_CLIP',
          severity: 'major',
          layer: 'L3_drawing',
          targets,
          frames: framesHit,
          count: byKind.text_border_clip.length,
          examples: byKind.text_border_clip.slice(0, 8),
          message: `Detected ${byKind.text_border_clip.length} text container overflow / border-clip violation(s) on frame(s) [${framesHit.join(', ')}]`,
        });
      }
      if (byKind.text_occluded.length > 0) {
        const framesHit = [...new Set(byKind.text_occluded.map(x => x.frame))].sort((a, b) => a - b);
        const targets = [...new Set(byKind.text_occluded.flatMap(x => x.targets ?? []))];
        diagnostics.push({
          code: 'V1_DOM_TEXT_OCCLUDED',
          severity: 'major',
          layer: 'L3_drawing',
          targets,
          frames: framesHit,
          count: byKind.text_occluded.length,
          examples: byKind.text_occluded.slice(0, 8),
          message: `Detected ${byKind.text_occluded.length} visible text element(s) occluded by a later-painted opaque panel/card on frame(s) [${framesHit.join(', ')}]`,
        });
      }
    }

    // Unfiltered Chrome all-frame asset clearance + unmodified checkAudioClip verification
    let audioClearanceReport = null;
    if (scanAllAudioFrames) {
      const audioFrames = capture.audioFrameSamples ?? [];
      const rogueAssets = [];
      const badMixMounts = [];
      let collectorUnavailable = false;
      for (const af of audioFrames) {
        if (!af.available) {
          collectorUnavailable = true;
          break;
        }
        if (!audioActive) {
          const mediaAssets = af.assets.filter(a => a.type === 'audio' || a.type === 'inline-audio' || a.type === 'video');
          if (mediaAssets.length > 0) {
            rogueAssets.push({ frame: af.frame, assets: mediaAssets });
          }
        } else {
          const unexpected = af.assets.filter(a => !a.matchesMix);
          if (unexpected.length > 0) {
            rogueAssets.push({ frame: af.frame, assets: unexpected });
          }
          const matchedCount = af.assets.filter(a => a.matchesMix).length;
          if (matchedCount !== 1) {
            badMixMounts.push({ frame: af.frame, matchedCount });
          }
        }
      }

      if (collectorUnavailable) {
        diagnostics.push({
          code: 'V1_AUDIO_COLLECTOR_UNAVAILABLE',
          severity: 'critical',
          layer: 'L3_drawing',
          message: 'window.remotion_collectAssets() unavailable during all-frame audio asset clearance',
        });
      }
      if (rogueAssets.length > 0) {
        diagnostics.push({
          code: 'V1_AUDIO_ROGUE_ASSET',
          severity: 'critical',
          layer: 'L3_drawing',
          count: rogueAssets.length,
          examples: rogueAssets.slice(0, 5),
          message: `Detected unexpected audio/inline-audio/video asset(s) on ${rogueAssets.length} frame(s)`,
        });
      }
      if (badMixMounts.length > 0) {
        diagnostics.push({
          code: 'V1_AUDIO_MIX_MOUNT_INVALID',
          severity: 'critical',
          layer: 'L3_drawing',
          count: badMixMounts.length,
          examples: badMixMounts.slice(0, 5),
          message: `Expected exactly 1 mix <Audio> asset on every frame; failed on ${badMixMounts.length} frame(s)`,
        });
      }

      let audioClockViolation = null;
      if (audioActive && !collectorUnavailable && mixSource && mixSha256) {
        const projDesc = descriptor(readJSON(join(projectDir, 'project.json')));
        const publicDir = projDesc.publicDir ? join(projectDir, projDesc.publicDir) : join(projectDir, 'public');
        const state = {
          clock: { fps: capture.clock.fps, frames: capture.clock.frames },
          audioAssets: { [mixSource]: inspectAudioAsset(publicDir, mixSource) },
          samples: audioFrames.map(af => ({ frame: af.frame, audio: af.mixAudio })),
        };
        audioClockViolation = checkAudioClip(
          {
            source: mixSource,
            sha256: mixSha256,
            master_in: 0,
            master_out: capture.clock.frames,
            src_in: 0,
            src_out: capture.clock.frames,
          },
          state,
          'rig-audio-mix'
        );
        if (audioClockViolation) {
          diagnostics.push({
            code: 'V1_AUDIO_CLOCK_VIOLATION',
            severity: 'critical',
            layer: 'L2_audio',
            violation: audioClockViolation,
            message: `checkAudioClip() rejected mounted mix track: ${audioClockViolation.check_id} (${audioClockViolation.reason ?? 'clock mismatch'})`,
          });
        }
      }

      audioClearanceReport = {
        ok: !collectorUnavailable && rogueAssets.length === 0 && badMixMounts.length === 0 && !audioClockViolation,
        audioActive,
        scannedFrames: audioFrames.length,
        expectedFrames: capture.clock.frames,
        rogueAssetFrameCount: rogueAssets.length,
        badMixMountFrameCount: badMixMounts.length,
        audioClockViolation,
      };
    }

    const ok =
      capture.evidenceIssues.length === 0 &&
      nanIssues.length === 0 &&
      bindingFailures.length === 0 &&
      offstageLeaks.length === 0 &&
      frustumClipIssues.length === 0 &&
      hudCollisionIssues.length === 0 &&
      occlusionIssues.length === 0 &&
      (!checkTextLayout || textLayoutIssues.length === 0) &&
      (!audioClearanceReport || audioClearanceReport.ok);

    return {
      ok,
      frames: targetFrames,
      stage: capture.stage,
      clock: capture.clock,
      declaredKeys,
      evidenceIssues: capture.evidenceIssues,
      nanIssues,
      textLayoutIssues,
      frustumClipIssues,
      hudCollisionIssues,
      occlusionIssues,
      bindingSummary: {
        totalExpectedVisibleChecks,
        locatedCount,
        locatedRate: totalExpectedVisibleChecks > 0 ? locatedCount / totalExpectedVisibleChecks : 1,
        missingOrBrokenCount: bindingFailures.length,
        offstageLeakCount: offstageLeaks.length,
      },
      bindingFailures,
      offstageLeaks,
      audioClearance: audioClearanceReport,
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
    // Exact 8-vertex 3D rotated AABB via affine box half-axis vectors (valid for arbitrary rotX/rotY/rotation & pivot!)
    const center = e.anchors.center;
    const vx = {
      x: (e.anchors.right.x - e.anchors.left.x) * 0.5,
      y: (e.anchors.right.y - e.anchors.left.y) * 0.5,
      z: ((e.anchors.right.z ?? 0) - (e.anchors.left.z ?? 0)) * 0.5,
    };
    const vy = {
      x: (e.anchors.bottom.x - e.anchors.top.x) * 0.5,
      y: (e.anchors.bottom.y - e.anchors.top.y) * 0.5,
      z: ((e.anchors.bottom.z ?? 0) - (e.anchors.top.z ?? 0)) * 0.5,
    };
    const vz =
      e.anchors.front && e.anchors.back
        ? {
            x: (e.anchors.front.x - e.anchors.back.x) * 0.5,
            y: (e.anchors.front.y - e.anchors.back.y) * 0.5,
            z: ((e.anchors.front.z ?? 0) - (e.anchors.back.z ?? 0)) * 0.5,
          }
        : { x: 0, y: 0, z: 0 };
    const hx = Math.abs(vx.x) + Math.abs(vy.x) + Math.abs(vz.x);
    const hy = Math.abs(vx.y) + Math.abs(vy.y) + Math.abs(vz.y);
    const hz = Math.abs(vx.z) + Math.abs(vy.z) + Math.abs(vz.z);
    const cx = center.x;
    const cy = center.y;
    const cz = center.z ?? 0;
    return {
      kind: 'entity',
      x0: cx - hx,
      y0: cy - hy,
      z0: cz - hz,
      w: hx * 2,
      h: hy * 2,
      d: hz * 2,
      cx,
      cy,
      cz,
      rotation: e.rotation ?? 0,
      rotX: e.rotX ?? 0,
      rotY: e.rotY ?? 0,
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
    const z0 = Math.min(pts[0].z ?? 0, pts[1].z ?? 0, pts[2].z ?? 0);
    const z1 = Math.max(pts[0].z ?? 0, pts[1].z ?? 0, pts[2].z ?? 0);
    return {
      kind: 'limb',
      x0,
      y0,
      z0,
      w: x1 - x0,
      h: y1 - y0,
      d: z1 - z0,
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      cz: (z0 + z1) / 2,
      rotation: 0,
      rotX: 0,
      rotY: 0,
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

  const isSize = prop === 'w' || prop === 'h' || prop === 'd';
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
      if (baseSnap?.editorial?.hudOnly || pertSnap?.editorial?.hudOnly) continue;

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
      const rootDz = rootBase && rootPert ? (rootPert.cz ?? 0) - (rootBase.cz ?? 0) : 0;
      const rootDw = rootBase && rootPert ? rootPert.w - rootBase.w : 0;
      const rootDh = rootBase && rootPert ? rootPert.h - rootBase.h : 0;
      const rootDd = rootBase && rootPert ? (rootPert.d ?? 0) - (rootBase.d ?? 0) : 0;
      const rootMag = Math.hypot(rootDx, rootDy, rootDz);
      const rootSizeMag = Math.hypot(rootDw, rootDh, rootDd);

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
        const dz = (pb.cz ?? 0) - (bb.cz ?? 0);
        const dw = pb.w - bb.w;
        const dh = pb.h - bb.h;
        const dd = (pb.d ?? 0) - (bb.d ?? 0);
        const drot = Math.max(
          Math.abs(pb.rotation - bb.rotation),
          Math.abs((pb.rotX ?? 0) - (bb.rotX ?? 0)),
          Math.abs((pb.rotY ?? 0) - (bb.rotY ?? 0))
        );
        const mag = Math.hypot(dx, dy, dz);

        // Coupled downstream target: must be reachable in dependency graph and have meaningful predicted center shift
        const minShift = bb.kind === 'limb' ? 8 : 6;
        if (downstreamSet.has(k) && mag >= minShift && drot < 5) {
          coupledTargets.push({
            key: k,
            kind: bb.kind,
            dx: +dx.toFixed(3),
            dy: +dy.toFixed(3),
            ...(Math.abs(dz) > 1e-6 || prop === 'z' || prop === 'd' ? { dz: +dz.toFixed(3) } : {}),
            mag: +mag.toFixed(3),
            dw: +dw.toFixed(3),
            dh: +dh.toFixed(3),
            baseBox: [bb.x0, bb.y0, bb.w, bb.h],
            perturbedBox: [pb.x0, pb.y0, pb.w, pb.h],
          });
        } else if (mag <= 0.5 && Math.abs(dw) <= 0.5 && Math.abs(dh) <= 0.5 && Math.abs(dd) <= 0.5 && drot <= 0.5) {
          controlTargets.push({
            key: k,
            kind: bb.kind,
            dx: +dx.toFixed(3),
            dy: +dy.toFixed(3),
            ...(prop === 'z' || prop === 'd' ? { dz: +dz.toFixed(3) } : {}),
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

  const rigHas3D =
    (rigPlan.entities ?? []).some(e => (e.z ?? 0) !== 0 || (e.rest?.d ?? 0) > 0 || (e.rotX ?? 0) !== 0 || (e.rotY ?? 0) !== 0) ||
    (rigPlan.relations ?? []).some(r => String(r.axes ?? r.axis ?? '').includes('z') || (r.plane && r.plane !== 'xy')) ||
    (rigPlan.drivers ?? []).some(d => typeof d.target === 'string' && /\.(z|d|rotX|rotY)$/.test(d.target));

  for (const entityId of rankedUpstreams) {
    const spec = entitySpecById.get(entityId);
    if (!spec) continue;
    const propsToTry = [
      { prop: 'x', deltas: [24, -24, 12, -12] },
      { prop: 'y', deltas: [24, -24, 12, -12] },
    ];
    if (rigHas3D) propsToTry.push({ prop: 'z', deltas: [24, -24, 12, -12] });
    if (!spec.point && spec.rest?.h > 0) propsToTry.push({ prop: 'h', deltas: [20, -20, 12, -12] });
    if (!spec.point && spec.rest?.w > 0) propsToTry.push({ prop: 'w', deltas: [20, -20, 12, -12] });
    if (rigHas3D && !spec.point && spec.rest?.d > 0) propsToTry.push({ prop: 'd', deltas: [20, -20, 12, -12] });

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

  // Greedily pick up to maxProbes maximizing newly covered downstream targets, distinct roots/beats,
  // and axis diversity (ensuring 3D rigs include at least one depth z/d probe when available).
  const selected = [];
  const usedRoots = new Set();
  const usedProps = new Set();
  const coveredTargets = new Set();
  const usedBeats = new Set();
  const beatOfFrame = f => storyboard?.beats?.find(b => f >= b.start && f < b.end)?.id ?? null;

  const pickBest = requireNewRoot => {
    let bestIdx = -1;
    let bestEffectiveScore = -Infinity;
    const hasDepthProbe = selected.some(s => s.prop === 'z' || s.prop === 'd');
    for (let i = 0; i < allCandidates.length; i++) {
      const c = allCandidates[i];
      if (selected.includes(c)) continue;
      if (requireNewRoot && usedRoots.has(c.rootEntity)) continue;
      const newTargets = c.coupledTargets.filter(t => !coveredTargets.has(t.key)).length;
      const beatId = beatOfFrame(c.testFrame);
      const newBeatBonus = beatId && !usedBeats.has(beatId) ? 20 : 0;
      const newPropBonus = !usedProps.has(c.prop) ? 24 : 0;
      const depthBonus = rigHas3D && !hasDepthProbe && (c.prop === 'z' || c.prop === 'd') ? 45 : 0;
      const eff = c.score + newTargets * 22 + newBeatBonus + newPropBonus + depthBonus;
      if (eff > bestEffectiveScore) {
        bestEffectiveScore = eff;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) return false;
    const chosen = allCandidates[bestIdx];
    selected.push(chosen);
    usedRoots.add(chosen.rootEntity);
    usedProps.add(chosen.prop);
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
    if (maxProbes === 0 || outgoing.size === 0) {
      return { ok: true, skipped: true, reason: maxProbes === 0 ? 'max_probes_zero' : 'no_rig_dependencies', probes: [], diagnostics: [] };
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

          const use3D = Boolean(
            pertBoxObj.centerScene3D &&
            baseBoxObj.centerScene3D &&
            (t.dz !== undefined || probe.prop === 'z' || probe.prop === 'd')
          );
          const actualDx = pertBoxObj.centerScene[0] - baseBoxObj.centerScene[0];
          const actualDy = pertBoxObj.centerScene[1] - baseBoxObj.centerScene[1];
          const actualDz = use3D ? pertBoxObj.centerScene3D[2] - baseBoxObj.centerScene3D[2] : 0;
          const expDz = t.dz ?? 0;
          const actualMag = use3D ? Math.hypot(actualDx, actualDy, actualDz) : Math.hypot(actualDx, actualDy);
          const errorPx = use3D
            ? Math.hypot(actualDx - t.dx, actualDy - t.dy, actualDz - expDz)
            : Math.hypot(actualDx - t.dx, actualDy - t.dy);
          const tolerancePx = Math.max(5, 0.25 * t.mag);
          const ok = errorPx <= tolerancePx;

          coupledMeasurements.push({
            key: t.key,
            kind: t.kind,
            expectedDelta: use3D ? { dx: t.dx, dy: t.dy, dz: expDz, mag: t.mag } : { dx: t.dx, dy: t.dy, mag: t.mag },
            actualDelta: use3D
              ? { dx: +actualDx.toFixed(3), dy: +actualDy.toFixed(3), dz: +actualDz.toFixed(3), mag: +actualMag.toFixed(3) }
              : { dx: +actualDx.toFixed(3), dy: +actualDy.toFixed(3), mag: +actualMag.toFixed(3) },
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
          const use3D = Boolean(
            pertBoxObj.centerScene3D &&
            baseBoxObj.centerScene3D &&
            (c.dz !== undefined || probe.prop === 'z' || probe.prop === 'd')
          );
          const actualDx = pertBoxObj.centerScene[0] - baseBoxObj.centerScene[0];
          const actualDy = pertBoxObj.centerScene[1] - baseBoxObj.centerScene[1];
          const actualDz = use3D ? pertBoxObj.centerScene3D[2] - baseBoxObj.centerScene3D[2] : 0;
          const actualMag = use3D ? Math.hypot(actualDx, actualDy, actualDz) : Math.hypot(actualDx, actualDy);
          const maxDriftPx = 2.5;
          const ok = actualMag <= maxDriftPx;

          controlMeasurements.push({
            key: c.key,
            kind: c.kind,
            actualDelta: use3D
              ? { dx: +actualDx.toFixed(3), dy: +actualDy.toFixed(3), dz: +actualDz.toFixed(3), mag: +actualMag.toFixed(3) }
              : { dx: +actualDx.toFixed(3), dy: +actualDy.toFixed(3), mag: +actualMag.toFixed(3) },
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
// V1.3b: Node All-Dynamic-Realizer Audiovisual Counterfactual Probe
// ============================================================================
function refBaseEvent(bound) {
  if (typeof bound !== 'string') return null;
  const plus = bound.indexOf('+');
  return plus > 0 ? bound.slice(0, plus) : bound;
}

export function verifyV1AudioCounterfactual(direction, compiled = null) {
  if (!hasStoryboardAudio(direction?.storyboard)) {
    return { ok: true, status: 'skipped', reason: 'no_storyboard_audio', probes: [], diagnostics: [] };
  }
  const rigPlan = direction.rigPlan;
  const audioPlan = direction.audioPlan;
  const audioManifest = direction.audioManifest;
  const beats = direction.storyboard?.beats ?? [];
  const baseCompiled = compiled ?? compileRig(rigPlan);
  const baseAudio = compileAudioPlan(baseCompiled, audioPlan, audioManifest, beats);
  const baseClipById = new Map(baseAudio.clips.map(c => [c.id, c]));

  const eventCues = (direction.storyboard.audio?.cues ?? []).filter(c => Boolean(c.event));
  if (!eventCues.length) {
    return { ok: true, status: 'unverified', reason: 'no_event_bound_cues', probes: [], diagnostics: [] };
  }

  // Build ordered entity list prioritizing entities involved in contact/release events & upstream graph
  const priorityEntities = new Set();
  for (const ev of rigPlan.events ?? []) {
    if (ev.on_contact) {
      const ea = refEntity(ev.on_contact.a);
      const eb = refEntity(ev.on_contact.b);
      if (ea) priorityEntities.add(ea);
      if (eb) priorityEntities.add(eb);
    }
    if (ev.on_release) {
      const ea = refEntity(ev.on_release.a);
      const eb = refEntity(ev.on_release.b);
      if (ea) priorityEntities.add(ea);
      if (eb) priorityEntities.add(eb);
    }
  }
  const { outgoing } = collectRigDependencyGraph(rigPlan);
  for (const k of outgoing.keys()) priorityEntities.add(k);
  const allEntityIds = [
    ...priorityEntities,
    ...(rigPlan.entities ?? []).map(e => e.id).filter(id => !priorityEntities.has(id)),
  ];
  const entitySpecById = new Map((rigPlan.entities ?? []).map(e => [e.id, e]));
  const driverById = new Map((rigPlan.drivers ?? []).map(d => [d.id, d]));
  const relationById = new Map((rigPlan.relations ?? []).map(r => [r.id, r]));

  const probes = [];
  const diagnostics = [];

  for (const cue of eventCues) {
    const matchedClips = baseAudio.clips.filter(c => c.bus === 'sfx' && c.cueId === cue.id);
    if (!matchedClips.length) {
      probes.push({ cueId: cue.id, l1Event: cue.event, status: 'unverified', reason: 'missing_clip' });
      continue;
    }
    const realizers = findRealizersForL1Event(rigPlan, cue.event);
    const dynamicEventSet = new Set(realizers.dynamicRigEvents);
    for (const dId of realizers.dynamicDrivers) {
      const d = driverById.get(dId);
      if (!d) continue;
      for (const r of [refBaseEvent(d.startEvent), refBaseEvent(d.stopEvent), ...(Array.isArray(d.when) ? d.when.map(refBaseEvent) : [])]) {
        if (r && Number.isInteger(baseCompiled.events[r])) dynamicEventSet.add(r);
      }
    }
    for (const rId of realizers.dynamicRelations) {
      const rel = relationById.get(rId);
      if (!rel || !Array.isArray(rel.when)) continue;
      for (const r of rel.when.map(refBaseEvent)) {
        if (r && Number.isInteger(baseCompiled.events[r])) dynamicEventSet.add(r);
      }
    }
    const dynamicEvents = [...dynamicEventSet];
    if (!dynamicEvents.length) {
      probes.push({ cueId: cue.id, l1Event: cue.event, status: 'unverified', reason: 'no_dynamic_realizer' });
      continue;
    }

    let foundProbe = null;
    const deltas = [24, -24, 48, -48, 80, -80, 120, -120];
    const rigHas3D =
      (rigPlan.entities ?? []).some(e => (e.z ?? 0) !== 0 || (e.rest?.d ?? 0) > 0 || (e.rotX ?? 0) !== 0 || (e.rotY ?? 0) !== 0) ||
      (rigPlan.events ?? []).some(ev => String(ev.on_contact?.axis ?? '').includes('z')) ||
      (rigPlan.drivers ?? []).some(d => typeof d.target === 'string' && /\.(z|d|rotX|rotY)$/.test(d.target));
    outer: for (const entityId of allEntityIds) {
      const spec = entitySpecById.get(entityId);
      if (!spec) continue;
      const props = ['x', 'y'];
      if (rigHas3D) props.push('z');
      if (!spec.point && spec.rest?.w > 0) props.push('w');
      if (!spec.point && spec.rest?.h > 0) props.push('h');
      if (rigHas3D && !spec.point && spec.rest?.d > 0) props.push('d');

      const scopes = [
        null,
        ...(rigPlan.drivers ?? [])
          .filter(d => (d.kind ?? 'keyframes') === 'keyframes' && !d.relative && d.target?.startsWith(`${entityId}.`))
          .map(d => d.id),
      ];

      for (const prop of props) {
        for (const scopeId of scopes) {
          if (scopeId && driverById.get(scopeId)?.target !== `${entityId}.${prop}`) continue;
          for (const delta of deltas) {
            const perturbedRigPlan = cloneAndPerturbRigPlan(rigPlan, entityId, prop, delta, scopeId);
            if (!perturbedRigPlan) continue;
            let pertCompiled;
            try {
              pertCompiled = compileRig(perturbedRigPlan);
            } catch {
              continue;
            }
            // Check ALL dynamic realizers of this L1 event (in world-clock space when editorial is active!)
            const baseWorldEvents = baseCompiled.worldEvents ?? baseCompiled.events;
            const pertWorldEvents = pertCompiled.worldEvents ?? pertCompiled.events;
            const shiftedRealizer = dynamicEvents.find(
              evId =>
                Number.isInteger(baseWorldEvents[evId]) &&
                Number.isInteger(pertWorldEvents[evId]) &&
                pertWorldEvents[evId] !== baseWorldEvents[evId]
            );
            if (!shiftedRealizer) continue;

            const deltaWorld = pertWorldEvents[shiftedRealizer] - baseWorldEvents[shiftedRealizer];
            const deltaF = Number.isInteger(baseCompiled.events[shiftedRealizer]) && Number.isInteger(pertCompiled.events[shiftedRealizer])
              ? pertCompiled.events[shiftedRealizer] - baseCompiled.events[shiftedRealizer]
              : deltaWorld;
            let pertAudio;
            try {
              pertAudio = compileAudioPlan(pertCompiled, audioPlan, audioManifest, beats);
            } catch (err) {
              // If an aggressive probe delta merely pushed an event-bound narration clip into a film-end/neighbor boundary, try another delta first
              if (err?.code === 'C2V_AUDIO_OVERFLOW' || err?.code === 'C2V_AUDIO_OVERLAP') {
                continue;
              }
              foundProbe = {
                cueId: cue.id,
                l1Event: cue.event,
                dynamicRealizer: shiftedRealizer,
                rootEntity: entityId,
                prop,
                delta,
                scope: scopeId ? `driver:${scopeId}` : 'global',
                worldEventDelta: deltaWorld,
                eventDelta: deltaF,
                status: 'fail',
                error: err.message,
              };
              diagnostics.push({
                code: 'V1_AUDIO_COUNTERFACTUAL_DECOUPLED',
                severity: 'critical',
                layer: 'L2_audio',
                cueId: cue.id,
                l1Event: cue.event,
                message: `Audio plan failed to compile under perturbed ${entityId}.${prop} (${delta}): ${err.message}`,
              });
              break outer;
            }

            const pertClipById = new Map(pertAudio.clips.map(c => [c.id, c]));
            let cueOk = true;
            const clipResults = [];
            for (const baseClip of matchedClips) {
              const pertClip = pertClipById.get(baseClip.id);
              const audioDelta = pertClip ? pertClip.masterIn - baseClip.masterIn : null;
              // Under dual-clock editorial, compute exact expected edit-frame shift for this clip's observing shot (scales by 1/speed!)
              let expectedDelta = deltaF;
              if (baseCompiled.hasEditorial && baseClip.editorialShotId) {
                const pertOccs = (pertCompiled.editorial?.eventOccurrences?.[shiftedRealizer] ?? []).filter(
                  o => o.audioMode !== 'mute_world_sfx'
                );
                const matchedPertOcc = pertOccs.find(o => o.shotId === baseClip.editorialShotId) ?? pertOccs[0] ?? null;
                if (matchedPertOcc) {
                  const off = baseClip.trigger?.offsetFrames ?? 0;
                  expectedDelta = matchedPertOcc.editFrame + off - baseClip.masterIn;
                }
              }
              const matchedShift = audioDelta === expectedDelta;
              clipResults.push({
                clipId: baseClip.id,
                baseAudioFrame: baseClip.masterIn,
                perturbedAudioFrame: pertClip?.masterIn ?? null,
                audioDelta,
                expectedDelta,
                ...(baseClip.editorialSpeed && baseClip.editorialSpeed !== 1 ? { editorialSpeed: baseClip.editorialSpeed } : {}),
                ok: matchedShift,
              });
              if (!matchedShift) {
                cueOk = false;
                diagnostics.push({
                  code: 'V1_AUDIO_COUNTERFACTUAL_DECOUPLED',
                  severity: 'critical',
                  layer: 'L2_audio',
                  cueId: cue.id,
                  l1Event: cue.event,
                  dynamicRealizer: shiftedRealizer,
                  rootEntity: entityId,
                  prop,
                  delta,
                  worldEventDelta: deltaWorld,
                  eventDelta: expectedDelta,
                  audioDelta,
                  message:
                    `Audiovisual causality broken for cue "${cue.id}" (L1 event "${cue.event}"): ` +
                    `dynamic realizer "${shiftedRealizer}" shifted by ${deltaWorld >= 0 ? '+' : ''}${deltaWorld}f world (${expectedDelta >= 0 ? '+' : ''}${expectedDelta}f edit) under ${entityId}.${prop} (${delta}), ` +
                    `but audio clip "${baseClip.id}" shifted by ${audioDelta}f`,
                });
              }
            }

            // Control check: static narration, BGM, and static beat-bound SFX must remain at 0 drift;
            // dynamic event-anchored narration clips must track their bound event shift cleanly!
            let controlsChecked = 0;
            for (const baseCtrl of baseAudio.clips) {
              const boundNarEvent = baseCtrl.bus === 'narration' ? baseCtrl.trigger?.event : undefined;
              const pertCtrl = pertClipById.get(baseCtrl.id);
              if (boundNarEvent !== undefined) {
                if (boundNarEvent === shiftedRealizer) {
                  const narDelta = pertCtrl ? pertCtrl.masterIn - baseCtrl.masterIn : null;
                  if (narDelta !== deltaF) {
                    cueOk = false;
                    diagnostics.push({
                      code: 'V1_AUDIO_COUNTERFACTUAL_DECOUPLED',
                      severity: 'critical',
                      layer: 'L2_audio',
                      cueId: baseCtrl.cueId,
                      controlClipId: baseCtrl.id,
                      eventDelta: deltaF,
                      audioDelta: narDelta,
                      message: `Event-anchored narration "${baseCtrl.id}" failed to track "${shiftedRealizer}" shift (${narDelta}f vs ${deltaF}f)`,
                    });
                  }
                }
                continue;
              }
              const isControl =
                baseCtrl.bus === 'narration' ||
                baseCtrl.bus === 'bgm' ||
                (baseCtrl.bus === 'sfx' && !baseCtrl.l1Event);
              if (!isControl) continue;
              controlsChecked++;
              const drift = pertCtrl ? pertCtrl.masterIn - baseCtrl.masterIn : null;
              if (drift !== 0) {
                cueOk = false;
                diagnostics.push({
                  code: 'V1_AUDIO_COUNTERFACTUAL_CONTROL_DRIFT',
                  severity: 'major',
                  layer: 'L2_audio',
                  cueId: cue.id,
                  controlClipId: baseCtrl.id,
                  drift,
                  message: `Control audio clip "${baseCtrl.id}" drifted by ${drift}f under perturbation of ${entityId}.${prop}`,
                });
              }
            }

            foundProbe = {
              cueId: cue.id,
              l1Event: cue.event,
              dynamicRealizer: shiftedRealizer,
              rootEntity: entityId,
              prop,
              delta,
              scope: scopeId ? `driver:${scopeId}` : 'global',
              baseEventFrame: baseCompiled.events[shiftedRealizer],
              perturbedEventFrame: pertCompiled.events[shiftedRealizer],
              eventDelta: deltaF,
              clips: clipResults,
              controlsChecked,
              status: cueOk ? 'pass' : 'fail',
            };
            break outer;
          }
        }
      }
    }

    if (foundProbe) probes.push(foundProbe);
    else probes.push({ cueId: cue.id, l1Event: cue.event, status: 'unverified', reason: 'no_shift_perturbation_found' });
  }

  const ok = diagnostics.length === 0;
  const anyPass = probes.some(p => p.status === 'pass');
  return {
    ok,
    status: !ok ? 'fail' : anyPass ? 'pass' : 'unverified',
    probes,
    diagnostics,
  };
}

// ============================================================================
// V1-B: Final Delivered MP4 / WAV Per-Channel Stereo Verification
// ============================================================================
function pearsonCorrWindow(ref, act, lag, start, len) {
  let sumR = 0, sumA = 0;
  for (let i = 0; i < len; i++) {
    sumR += ref[start + i];
    sumA += act[start + i + lag];
  }
  const meanR = sumR / len;
  const meanA = sumA / len;
  let num = 0, denR = 0, denA = 0;
  for (let i = 0; i < len; i++) {
    const dr = ref[start + i] - meanR;
    const da = act[start + i + lag] - meanA;
    num += dr * da;
    denR += dr * dr;
    denA += da * da;
  }
  if (denR <= 1e-18 && denA <= 1e-18) return 1.0;
  if (denR <= 1e-18 || denA <= 1e-18) return 0.0;
  return num / Math.sqrt(denR * denA);
}

function compareStereoChannel(ref, act, sampleRate) {
  const nRef = ref.length;
  const nAct = act.length;
  const maxLag = Math.min(Math.round(0.050 * sampleRate), Math.floor(Math.min(nRef, nAct) / 4)); // +-50ms

  // Coarse search (step 16 samples) + exact fine search around best coarse AND around lag=0
  const evalLag = lag => {
    const start = Math.max(0, -lag);
    const end = Math.min(nRef, nAct - lag);
    const len = end - start;
    if (len < Math.min(480, Math.floor(nRef / 2))) return -2;
    // Fast dot-product normalized score on strided or full window
    let dot = 0, eR = 0, eA = 0;
    for (let i = start; i < end; i++) {
      const r = ref[i];
      const a = act[i + lag];
      dot += r * a;
      eR += r * r;
      eA += a * a;
    }
    if (eR <= 1e-18 && eA <= 1e-18) return 1;
    if (eR <= 1e-18 || eA <= 1e-18) return 0;
    return dot / Math.sqrt(eR * eA);
  };

  let bestCoarseLag = 0;
  let bestCoarseScore = -2;
  for (let lag = -maxLag; lag <= maxLag; lag += 16) {
    const s = evalLag(lag);
    if (s > bestCoarseScore) {
      bestCoarseScore = s;
      bestCoarseLag = lag;
    }
  }

  const fineSet = new Set();
  for (let lag = Math.max(-maxLag, bestCoarseLag - 48); lag <= Math.min(maxLag, bestCoarseLag + 48); lag++) fineSet.add(lag);
  for (let lag = Math.max(-maxLag, -48); lag <= Math.min(maxLag, 48); lag++) fineSet.add(lag);

  let bestLag = 0;
  let bestScore = -2;
  for (const lag of fineSet) {
    const s = evalLag(lag);
    if (s > bestScore || (s === bestScore && Math.abs(lag) < Math.abs(bestLag))) {
      bestScore = s;
      bestLag = lag;
    }
  }

  const start = Math.max(0, -bestLag);
  const end = Math.min(nRef, nAct - bestLag);
  const len = Math.max(1, end - start);
  const waveformCorr = pearsonCorrWindow(ref, act, bestLag, start, len);

  // Residual SNR
  let sigSq = 0;
  let errSq = 0;
  for (let i = 0; i < len; i++) {
    const r = ref[start + i];
    const e = act[start + i + bestLag] - r;
    sigSq += r * r;
    errSq += e * e;
  }
  const waveformSnrDb =
    sigSq <= 1e-18
      ? (errSq <= 1e-18 ? 120 : -120)
      : errSq <= 1e-18
        ? 120
        : +(10 * Math.log10(sigSq / errSq)).toFixed(2);

  // 5ms RMS envelope correlation
  const block = Math.round(0.005 * sampleRate); // 240 samples
  const blocks = Math.floor(len / block);
  let envCorr = waveformCorr;
  if (blocks >= 4) {
    const envR = new Float64Array(blocks);
    const envA = new Float64Array(blocks);
    for (let b = 0; b < blocks; b++) {
      let sr = 0, sa = 0;
      const base = start + b * block;
      for (let j = 0; j < block; j++) {
        const rv = ref[base + j];
        const av = act[base + j + bestLag];
        sr += rv * rv;
        sa += av * av;
      }
      envR[b] = Math.sqrt(sr / block);
      envA[b] = Math.sqrt(sa / block);
    }
    envCorr = pearsonCorrWindow(envR, envA, 0, 0, blocks);
  }

  return {
    sampleLag: bestLag,
    lagMs: +((bestLag / sampleRate) * 1000).toFixed(4),
    waveformCorr: +waveformCorr.toFixed(6),
    envCorr: +envCorr.toFixed(6),
    waveformSnrDb,
  };
}

function countClippedRuns(channelFloat) {
  let runs = 0;
  let cur = 0;
  for (let i = 0; i < channelFloat.length; i++) {
    const s16 = Math.abs(Math.round(channelFloat[i] * 32768));
    if (s16 >= 32766) {
      cur++;
      if (cur === 3) runs++;
    } else {
      cur = 0;
    }
  }
  return runs;
}

function rmsDbfs(arr) {
  if (!arr.length) return -120;
  let sq = 0;
  for (let i = 0; i < arr.length; i++) sq += arr[i] * arr[i];
  const r = Math.sqrt(sq / arr.length);
  return r <= 1e-9 ? -120 : +(20 * Math.log10(r)).toFixed(2);
}

function decodeRgbPngMinimal(buf) {
  let pos = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idats = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idats.push(data);
    }
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idats));
  const outBuf = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[src + x];
      const a = x >= bpp ? outBuf[dst + x - bpp] : 0;
      const b = y > 0 ? outBuf[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? outBuf[dst - stride + x - bpp] : 0;
      outBuf[dst + x] =
        (filter === 0
          ? val
          : filter === 1
            ? val + a
            : filter === 2
              ? val + b
              : filter === 3
                ? val + ((a + b) >> 1)
                : val + paeth(a, b, c)) & 255;
    }
  }
  outBuf.width = w;
  outBuf.height = h;
  outBuf.bpp = bpp;
  return outBuf;
}

// ============================================================================
// V1-Temporal: Unified Spatial-Tile Signal Continuity & Cross-Modal Verifier
// ============================================================================
// Treats the rendered video as a 4x3 spatial-tile visual motion-rate field M(t, tile)
// (with global mean m(t)) aligned against declared structural clocks E (beats + rig events).
// One unified Hampel local-median outlier + physical reversibility + spatial-support continuity model partitions:
//   1. Reversible transient spikes (global or tile-localized, span 1..2f) -> V1B_VIDEO_FLICKER
//   2. Irreversible spatially-coherent repeated step clusters OR periodic freeze-frame stutter -> V1B_TEMPORAL_STEP_JITTER
//   3. Dynamic AV event windows (t in E_dyn) lacking static change OR moving-camera temporal innovation -> V1B_AV_EVENT_FROZEN_VISUAL
function temporalMedian(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

export function extractTemporalContext(direction, compiled = null) {
  const declared = new Set();
  const declaredEventSet = new Set();
  const declaredFreezeRanges = [];
  for (const b of direction?.storyboard?.beats ?? []) {
    if (Number.isInteger(b?.start)) declared.add(b.start);
    if (Number.isInteger(b?.end)) declared.add(b.end);
  }
  // Always independently recompute rig (including Editorial Shot Graph cut points & freeze ranges!)
  let comp = compiled;
  if (!comp && direction?.rigPlan) {
    try {
      comp = compileRig(direction.rigPlan);
    } catch {
      comp = null;
    }
  }
  let resolvedEvents = comp?.events ?? null;
  if (!resolvedEvents && direction?.compiledEvents) {
    const rawEv = direction.compiledEvents.events ?? direction.compiledEvents;
    if (rawEv && typeof rawEv === 'object') resolvedEvents = rawEv;
  }
  if (resolvedEvents && typeof resolvedEvents === 'object') {
    for (const f of Object.values(resolvedEvents)) {
      if (Number.isInteger(f)) {
        declared.add(f);
        declaredEventSet.add(f);
      }
    }
  }
  // Dual-clock Editorial cuts & intentional speed===0 freeze windows
  if (comp?.hasEditorial && comp.editorial) {
    for (const cf of comp.editorial.cutFrames ?? []) {
      if (Number.isInteger(cf)) {
        declared.add(cf);
        declaredEventSet.add(cf);
      }
    }
    for (const fr of comp.editorial.freezeRanges ?? []) {
      if (Array.isArray(fr) && fr.length === 2) declaredFreezeRanges.push([fr[0], fr[1]]);
    }
  }

  const dynamicAvEvents = [];
  if (direction?.rigPlan && resolvedEvents) {
    const { dynamicEvents } = classifyRigEvents(direction.rigPlan);
    const cuesByEventKey = new Map();
    for (const clip of direction?.audioPlan?.clips ?? []) {
      const ev = clip?.trigger?.event;
      const offset = Number.isInteger(clip?.trigger?.offsetFrames) ? clip.trigger.offsetFrames : 0;
      if (typeof ev !== 'string' || !dynamicEvents.has(ev)) continue;
      if (comp?.hasEditorial && comp.editorial?.eventOccurrences?.[ev]) {
        for (const occ of comp.editorial.eventOccurrences[ev]) {
          if (occ.audioMode === 'mute_world_sfx' || occ.hudOnly || occ.speed === 0) continue;
          const frame = occ.editFrame + offset;
          const key = `${ev}@${frame}`;
          if (!cuesByEventKey.has(key)) cuesByEventKey.set(key, { eventId: ev, frame, cueIds: [] });
          cuesByEventKey.get(key).cueIds.push(clip.cueId ?? clip.id);
        }
      } else if (Number.isInteger(resolvedEvents[ev])) {
        const frame = resolvedEvents[ev] + offset;
        const key = `${ev}@${frame}`;
        if (!cuesByEventKey.has(key)) cuesByEventKey.set(key, { eventId: ev, frame, cueIds: [] });
        cuesByEventKey.get(key).cueIds.push(clip.cueId ?? clip.id);
      }
    }
    for (const entry of cuesByEventKey.values()) {
      dynamicAvEvents.push(entry);
    }
  }

  return {
    declaredFrames: [...declared].sort((a, b) => a - b),
    declaredEventFrames: [...declaredEventSet].sort((a, b) => a - b),
    declaredFreezeRanges,
    dynamicAvEvents,
  };
}

export async function verifyV1Temporal(
  mediaPath,
  {
    scale = 'auto',
    spikeMadThreshold = 5.0,
    twoFrameSpikeThreshold = 8.0,
    tileSpikeMadThreshold = 18.0,
    tileTwoFrameSpikeThreshold = 24.0,
    spanMadCeiling = 3.0,
    spanRatioCeiling = 0.35,
    stepMadMin = 3.0,
    tileStepMadMin = 10.0,
    stepRatioMin = 3.0,
    tileStepRatioMin = 4.0,
    stepNeighborRatio = 2.5,
    stepReversibilityMin = 0.6,
    stepClusterMaxGap = 18,
    stepClusterMinCount = 3,
    declaredFrameMargin = 2,
    avResponseMinMad = 0.05,
    declaredFrames = [],
    declaredEventFrames = [],
    declaredFreezeRanges = [],
    dynamicAvEvents = [],
    checkStepJitter = true,
    checkAvEventResponse = true,
    fps = 30,
  } = {}
) {
  const absMedia = resolve(mediaPath);
  const diagnostics = [];
  if (!existsSync(absMedia)) {
    diagnostics.push({
      code: 'V1B_MEDIA_MISSING',
      severity: 'critical',
      layer: 'L3_drawing',
      message: `Rendered video file not found: ${absMedia}`,
    });
    return {
      ok: false,
      verdict: 'fail',
      totalFrames: 0,
      flickerCount: 0,
      flickers: [],
      stepJitterCount: 0,
      stepJitterClusters: [],
      undeclaredStepFrames: [],
      avEventResponses: [],
      diagnostics,
    };
  }

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-v1b-video-'));
  try {
    let resolvedScale = scale;
    if (!resolvedScale || resolvedScale === 'auto') {
      resolvedScale = '96:54';
      try {
        const pr = execFf('ffprobe', [
          '-v', 'error', '-select_streams', 'v:0',
          '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', absMedia,
        ], { encoding: 'utf8', timeout: 15000 }).trim();
        const [vw, vh] = pr.split('x').map(Number);
        if (Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0) {
          const maxSide = Math.max(vw, vh);
          const sw = Math.max(16, Math.round((96 * vw) / maxSide / 2) * 2);
          const sh = Math.max(16, Math.round((96 * vh) / maxSide / 2) * 2);
          resolvedScale = `${sw}:${sh}`;
        }
      } catch {
        resolvedScale = '96:54';
      }
    }
    execFf('ffmpeg', ['-y', '-v', 'error', '-i', absMedia, '-vf', `scale=${resolvedScale}`, join(tmp, 'f%05d.png')]);
    const files = readdirSync(tmp)
      .filter(f => f.endsWith('.png'))
      .sort();
    const imgs = files.map(f => decodeRgbPngMinimal(readFileSync(join(tmp, f))));
    const TILE_COLS = 4;
    const TILE_ROWS = 3;
    const NUM_TILES = TILE_COLS * TILE_ROWS;

    const mad = (a, b) => {
      const len = Math.min(a.length, b.length);
      let s = 0;
      for (let i = 0; i < len; i++) s += Math.abs(a[i] - b[i]);
      return len > 0 ? s / len : 0;
    };

    const tileMadAll = (a, b) => {
      const w = a.width || 96;
      const h = a.height || 54;
      const bpp = a.bpp || 3;
      const out = new Float64Array(NUM_TILES);
      const cnt = new Uint32Array(NUM_TILES);
      for (let y = 0; y < h; y++) {
        const ty = Math.min(TILE_ROWS - 1, Math.floor((y * TILE_ROWS) / h));
        const rowOff = y * w * bpp;
        for (let x = 0; x < w; x++) {
          const tx = Math.min(TILE_COLS - 1, Math.floor((x * TILE_COLS) / w));
          const tIdx = ty * TILE_COLS + tx;
          const off = rowOff + x * bpp;
          let s = 0;
          for (let c = 0; c < bpp; c++) s += Math.abs(a[off + c] - b[off + c]);
          out[tIdx] += s;
          cnt[tIdx] += bpp;
        }
      }
      for (let t = 0; t < NUM_TILES; t++) out[t] = cnt[t] > 0 ? out[t] / cnt[t] : 0;
      return out;
    };

    const totalFrames = imgs.length;
    const m = new Array(totalFrames).fill(0);
    const tileM = new Array(totalFrames);
    tileM[0] = new Float64Array(NUM_TILES);
    for (let f = 1; f < totalFrames; f++) {
      const tm = tileMadAll(imgs[f], imgs[f - 1]);
      tileM[f] = tm;
      let sum = 0;
      for (let t = 0; t < NUM_TILES; t++) sum += tm[t];
      m[f] = sum / NUM_TILES;
    }

    const declaredEventSet = new Set(declaredEventFrames);

    // 1. Reversible transient spikes (span = 1 or 2, global OR tile-localized)
    const localBaselineAt = (center, tIdx = -1) => {
      const nb = [];
      for (let k = Math.max(1, center - 5); k <= Math.min(totalFrames - 1, center + 5); k++) {
        if (Math.abs(k - center) <= 2) continue;
        nb.push(tIdx >= 0 ? tileM[k][tIdx] : m[k]);
      }
      return temporalMedian(nb);
    };
    const flickers = [];
    const transientFrameSet = new Set();
    for (let f = 1; f < totalFrames - 1; f++) {
      // Allow deliberate 1-frame impact flashes strictly on an exact declared rig event frame
      if (declaredEventSet.has(f)) continue;
      const dPrev = m[f];
      const dNext = m[f + 1];
      const dSpan = mad(imgs[f - 1], imgs[f + 1]);
      const adaptiveCeil = Math.max(spanMadCeiling, localBaselineAt(f) * 3.0);
      const spanLimit = Math.min(adaptiveCeil, Math.min(dPrev, dNext) * spanRatioCeiling);
      if (dPrev > spikeMadThreshold && dNext > spikeMadThreshold && dSpan < spanLimit) {
        flickers.push({
          frame: f,
          span: 1,
          scope: 'global',
          timeSec: +(f / fps).toFixed(3),
          dPrev: +dPrev.toFixed(2),
          dNext: +dNext.toFixed(2),
          dSpan: +dSpan.toFixed(2),
        });
        transientFrameSet.add(f);
        continue;
      }
      // Tile-localized 1-frame drop/corruption check
      let bestTile = -1;
      let bestMinPair = 0;
      for (let t = 0; t < NUM_TILES; t++) {
        const pairMin = Math.min(tileM[f][t], tileM[f + 1][t]);
        if (pairMin > bestMinPair) {
          bestMinPair = pairMin;
          bestTile = t;
        }
      }
      if (bestTile >= 0 && bestMinPair > tileSpikeMadThreshold) {
        const tSpanAll = tileMadAll(imgs[f - 1], imgs[f + 1]);
        const tPrev = tileM[f][bestTile];
        const tNext = tileM[f + 1][bestTile];
        const tSpan = tSpanAll[bestTile];
        const tBase = localBaselineAt(f, bestTile);
        const tCeil = Math.max(spanMadCeiling * 1.5, tBase * 3.0);
        const tSpanLimit = Math.min(tCeil, Math.min(tPrev, tNext) * spanRatioCeiling);
        if (tSpan < tSpanLimit) {
          flickers.push({
            frame: f,
            span: 1,
            scope: `tile:${bestTile}`,
            timeSec: +(f / fps).toFixed(3),
            dPrev: +tPrev.toFixed(2),
            dNext: +tNext.toFixed(2),
            dSpan: +tSpan.toFixed(2),
          });
          transientFrameSet.add(f);
        }
      }
    }
    for (let f = 1; f < totalFrames - 2; f++) {
      if (transientFrameSet.has(f) || transientFrameSet.has(f + 1)) continue;
      const dIn = m[f];
      const dOut = m[f + 2];
      const dSpan2 = mad(imgs[f - 1], imgs[f + 2]);
      const adaptiveCeil2 = Math.max(spanMadCeiling, localBaselineAt(f) * 4.5);
      const spanLimit2 = Math.min(adaptiveCeil2, Math.min(dIn, dOut) * spanRatioCeiling);
      if (dIn > twoFrameSpikeThreshold && dOut > twoFrameSpikeThreshold && dSpan2 < spanLimit2) {
        flickers.push({
          frame: f,
          span: 2,
          scope: 'global',
          timeSec: +(f / fps).toFixed(3),
          dPrev: +dIn.toFixed(2),
          dNext: +dOut.toFixed(2),
          dSpan: +dSpan2.toFixed(2),
        });
        transientFrameSet.add(f);
        transientFrameSet.add(f + 1);
        continue;
      }
      let bestTile = -1;
      let bestMinPair = 0;
      for (let t = 0; t < NUM_TILES; t++) {
        const pairMin = Math.min(tileM[f][t], tileM[f + 2][t]);
        if (pairMin > bestMinPair) {
          bestMinPair = pairMin;
          bestTile = t;
        }
      }
      if (bestTile >= 0 && bestMinPair > tileTwoFrameSpikeThreshold) {
        const tSpan2All = tileMadAll(imgs[f - 1], imgs[f + 2]);
        const tIn = tileM[f][bestTile];
        const tOut = tileM[f + 2][bestTile];
        const tSpan2 = tSpan2All[bestTile];
        const tBase = localBaselineAt(f, bestTile);
        const tCeil2 = Math.max(spanMadCeiling * 1.5, tBase * 4.5);
        const tSpanLimit2 = Math.min(tCeil2, Math.min(tIn, tOut) * spanRatioCeiling);
        if (tSpan2 < tSpanLimit2) {
          flickers.push({
            frame: f,
            span: 2,
            scope: `tile:${bestTile}`,
            timeSec: +(f / fps).toFixed(3),
            dPrev: +tIn.toFixed(2),
            dNext: +tOut.toFixed(2),
            dSpan: +tSpan2.toFixed(2),
          });
          transientFrameSet.add(f);
          transientFrameSet.add(f + 1);
        }
      }
    }

    if (flickers.length > 0) {
      diagnostics.push({
        code: 'V1B_VIDEO_FLICKER',
        severity: 'critical',
        layer: 'L3_drawing',
        count: flickers.length,
        frames: flickers.map(x => x.frame),
        examples: flickers.slice(0, 10),
        message: `Detected ${flickers.length} transient video flicker/flash glitch(es) at frame(s) [${flickers
          .slice(0, 10)
          .map(x => x.frame)
          .join(', ')}]`,
      });
    }

    // 2. Irreversible impulsive steps via Hampel local-median baseline (global OR localized tile)
    //    grouped by spatial-support overlap so staggered UI card reveals in disjoint tiles are NOT misclassified!
    const isNearDeclared = f => declaredFrames.some(df => Math.abs(f - df) <= declaredFrameMargin);
    const stepImpulses = [];
    for (let f = 3; f < totalFrames - 3; f++) {
      if (transientFrameSet.has(f) || transientFrameSet.has(f - 1) || isNearDeclared(f)) continue;
      const neighbors = [];
      for (let k = Math.max(1, f - 5); k <= Math.min(totalFrames - 1, f + 5); k++) {
        if (k === f || transientFrameSet.has(k)) continue;
        neighbors.push(m[k]);
      }
      const baseline = temporalMedian(neighbors);
      const ratio = m[f] / Math.max(baseline, 0.25);
      const dSpan = mad(imgs[f - 1], imgs[f + 1]);
      const reversibility = dSpan / Math.max(m[f], 1e-6);
      const globalHit =
        m[f] >= stepMadMin &&
        ratio >= stepRatioMin &&
        m[f] >= m[f - 1] * stepNeighborRatio &&
        m[f] >= m[f + 1] * stepNeighborRatio &&
        reversibility >= stepReversibilityMin;

      let localHit = false;
      let localBestVal = 0;
      let localBestBase = 0;
      let localBestRatio = 0;
      let bestTileIdx = -1;
      for (let t = 0; t < NUM_TILES; t++) {
        if (tileM[f][t] > localBestVal) {
          localBestVal = tileM[f][t];
          bestTileIdx = t;
        }
      }
      if (!globalHit && bestTileIdx >= 0 && localBestVal >= tileStepMadMin) {
        const tNeighbors = [];
        for (let k = Math.max(1, f - 5); k <= Math.min(totalFrames - 1, f + 5); k++) {
          if (k === f || transientFrameSet.has(k)) continue;
          tNeighbors.push(tileM[k][bestTileIdx]);
        }
        localBestBase = temporalMedian(tNeighbors);
        localBestRatio = localBestVal / Math.max(localBestBase, 0.35);
        if (
          localBestRatio >= tileStepRatioMin &&
          localBestVal >= tileM[f - 1][bestTileIdx] * stepNeighborRatio &&
          localBestVal >= tileM[f + 1][bestTileIdx] * stepNeighborRatio
        ) {
          const tSpanAll = tileMadAll(imgs[f - 1], imgs[f + 1]);
          const tRev = tSpanAll[bestTileIdx] / Math.max(localBestVal, 1e-6);
          if (tRev >= stepReversibilityMin) localHit = true;
        }
      }

      if (globalHit || localHit) {
        const activeTiles = [];
        const activeThresh = Math.max(2.0, localBestVal * 0.45);
        for (let t = 0; t < NUM_TILES; t++) {
          if (tileM[f][t] >= activeThresh) activeTiles.push(t);
        }
        if (activeTiles.length === 0 && bestTileIdx >= 0) activeTiles.push(bestTileIdx);
        stepImpulses.push({
          frame: f,
          timeSec: +(f / fps).toFixed(3),
          scope: globalHit ? 'global' : `tile:${bestTileIdx}`,
          mad: +(globalHit ? m[f] : localBestVal).toFixed(2),
          baseline: +(globalHit ? baseline : localBestBase).toFixed(2),
          ratio: +(globalHit ? ratio : localBestRatio).toFixed(2),
          activeTiles,
        });
      }
    }

    const stepJitterClusters = [];
    const clusteredFrames = new Set();
    const sharesTile = (a, b) => a.activeTiles.some(t => b.activeTiles.includes(t));
    // Build spatially-coherent clusters where consecutive steps share at least one active tile
    // (quantized zoom & quantized local object motion recur on overlapping tiles; staggered disjoint UI pops do not!)
    const visitedImp = new Uint8Array(stepImpulses.length);
    for (let i = 0; i < stepImpulses.length; i++) {
      if (visitedImp[i]) continue;
      const chain = [stepImpulses[i]];
      visitedImp[i] = 1;
      for (let j = i + 1; j < stepImpulses.length; j++) {
        if (visitedImp[j]) continue;
        const last = chain[chain.length - 1];
        if (stepImpulses[j].frame - last.frame > stepClusterMaxGap) break;
        if (sharesTile(last, stepImpulses[j])) {
          chain.push(stepImpulses[j]);
          visitedImp[j] = 1;
        }
      }
      if (chain.length >= stepClusterMinCount) {
        for (const s of chain) clusteredFrames.add(s.frame);
        stepJitterClusters.push({
          kind: 'quantized_step_jitter',
          startFrame: chain[0].frame,
          endFrame: chain[chain.length - 1].frame,
          startSec: chain[0].timeSec,
          endSec: chain[chain.length - 1].timeSec,
          stepCount: chain.length,
          frames: chain.map(s => s.frame),
          maxRatio: Math.max(...chain.map(s => s.ratio)),
        });
      }
    }

    // 2b. Periodic duplicate-frame / dropped-frame cadence stutter (exempting intentional editorial speed===0 freeze ranges!)
    const isInDeclaredFreeze = f =>
      Array.isArray(declaredFreezeRanges) &&
      declaredFreezeRanges.some(([a, b]) => f >= a - 1 && f <= b);
    const freezeNotches = [];
    for (let f = 2; f < totalFrames - 2; f++) {
      if (transientFrameSet.has(f) || isNearDeclared(f) || isInDeclaredFreeze(f)) continue;
      const prevM = m[f - 1];
      const nextM = m[f + 1];
      const minAdj = Math.min(prevM, nextM);
      if (minAdj >= 0.8 && m[f] <= Math.min(0.15, minAdj * 0.12)) {
        freezeNotches.push({ frame: f, timeSec: +(f / fps).toFixed(3), ratio: +(minAdj / Math.max(m[f], 0.02)).toFixed(2) });
      }
    }
    let fIdx = 0;
    while (fIdx < freezeNotches.length) {
      let fEnd = fIdx;
      while (fEnd + 1 < freezeNotches.length && freezeNotches[fEnd + 1].frame - freezeNotches[fEnd].frame <= 12) {
        fEnd++;
      }
      if (fEnd - fIdx + 1 >= stepClusterMinCount) {
        const slice = freezeNotches.slice(fIdx, fEnd + 1);
        for (const s of slice) clusteredFrames.add(s.frame);
        stepJitterClusters.push({
          kind: 'cadence_freeze_stutter',
          startFrame: slice[0].frame,
          endFrame: slice[slice.length - 1].frame,
          startSec: slice[0].timeSec,
          endSec: slice[slice.length - 1].timeSec,
          stepCount: slice.length,
          frames: slice.map(s => s.frame),
          maxRatio: Math.max(...slice.map(s => s.ratio)),
        });
      }
      fIdx = fEnd + 1;
    }

    if (checkStepJitter && stepJitterClusters.length > 0) {
      diagnostics.push({
        code: 'V1B_TEMPORAL_STEP_JITTER',
        severity: 'major',
        layer: 'L3_drawing',
        count: stepJitterClusters.length,
        clusters: stepJitterClusters,
        frames: stepJitterClusters.flatMap(c => c.frames),
        message: `Detected ${stepJitterClusters.length} quantized step-jitter / stutter segment(s) (${stepJitterClusters
          .map(c => `f${c.startFrame}-f${c.endFrame} (${c.stepCount} steps, max ${c.maxRatio}x)`)
          .join('; ')})`,
      });
    }

    const undeclaredStepFrames = stepImpulses.filter(s => !clusteredFrames.has(s.frame));

    // 3. Cross-modal dynamic AV event visual response check:
    //    - Static background (v ~ 0): requires non-zero velocity (peakMad >= avResponseMinMad).
    //    - Moving/orbiting camera (v > 0): requires localized temporal acceleration
    //      a(f,t) = |M(f,t) - M(f-1,t)| exceeding pre-event acceleration baseline (jumpRatio >= 3.0),
    //      making the gate immune to uniform background camera pans masking a frozen target!
    const avEventResponses = [];
    if (checkAvEventResponse && Array.isArray(dynamicAvEvents) && dynamicAvEvents.length > 0) {
      for (const ev of dynamicAvEvents) {
        if (!Number.isInteger(ev?.frame) || ev.frame < 0 || ev.frame >= totalFrames) continue;
        const p0 = Math.max(1, ev.frame - 10);
        const p1 = Math.max(p0, ev.frame - 3);
        const preGlobalVals = [];
        for (let f = p0; f <= p1; f++) preGlobalVals.push(m[f]);
        const preGlobalMed = preGlobalVals.length ? temporalMedian(preGlobalVals) : 0;

        const preTileMed = new Float64Array(NUM_TILES);
        const preJumps = [];
        for (let t = 0; t < NUM_TILES; t++) {
          const tv = [];
          for (let f = p0; f <= p1; f++) tv.push(tileM[f][t]);
          preTileMed[t] = tv.length ? temporalMedian(tv) : 0;
          for (let f = Math.max(2, p0 + 1); f <= p1; f++) {
            preJumps.push(Math.abs(tileM[f][t] - tileM[f - 1][t]));
          }
        }
        const preMedTileJump = preJumps.length ? temporalMedian(preJumps) : 0;

        const w0 = Math.max(1, ev.frame - 2);
        const w1 = Math.min(totalFrames - 1, ev.frame + 6);
        let peakMad = 0;
        let peakTileMad = 0;
        let maxTileJump = 0;
        let maxRelInnov = 0;
        let peakFrame = ev.frame;
        for (let f = w0; f <= w1; f++) {
          if (m[f] > peakMad) {
            peakMad = m[f];
            peakFrame = f;
          }
          for (let t = 0; t < NUM_TILES; t++) {
            if (tileM[f][t] > peakTileMad) peakTileMad = tileM[f][t];
            if (f >= 2) {
              const j = Math.abs(tileM[f][t] - tileM[f - 1][t]);
              if (j > maxTileJump) maxTileJump = j;
            }
            const rel = Math.abs(tileM[f][t] - preTileMed[t]) / Math.max(preTileMed[t], 0.15);
            if (rel > maxRelInnov) maxRelInnov = rel;
          }
        }

        const jumpRatio = maxTileJump / Math.max(preMedTileJump, 0.02);
        const movingCamera = preGlobalMed >= avResponseMinMad;
        const responsive = movingCamera
          ? maxTileJump >= 0.10 && jumpRatio >= 4.0 && maxRelInnov >= 0.5
          : peakMad >= avResponseMinMad || peakTileMad >= avResponseMinMad * 2.0;

        avEventResponses.push({
          eventId: ev.eventId,
          frame: ev.frame,
          timeSec: +(ev.frame / fps).toFixed(3),
          cueIds: ev.cueIds ?? [],
          movingCamera,
          preGlobalMed: +preGlobalMed.toFixed(4),
          peakMad: +peakMad.toFixed(4),
          maxTileJump: +maxTileJump.toFixed(4),
          jumpRatio: +jumpRatio.toFixed(2),
          maxRelInnov: +maxRelInnov.toFixed(3),
          peakFrame,
          responsive,
        });
        if (!responsive) {
          diagnostics.push({
            code: 'V1B_AV_EVENT_FROZEN_VISUAL',
            severity: 'major',
            layer: 'L3_drawing',
            eventId: ev.eventId,
            frame: ev.frame,
            peakMad: +peakMad.toFixed(4),
            maxTileJump: +maxTileJump.toFixed(4),
            jumpRatio: +jumpRatio.toFixed(2),
            message: movingCamera
              ? `Dynamic audio-bound event "${ev.eventId}" at f=${ev.frame} shows no localized visual acceleration above background camera motion (maxTileJump=${maxTileJump.toFixed(4)}, jumpRatio=${jumpRatio.toFixed(2)}x)`
              : `Dynamic audio-bound event "${ev.eventId}" at f=${ev.frame} has frozen visual frames (peakMad=${peakMad.toFixed(4)} < ${avResponseMinMad})`,
          });
        }
      }
    }

    const motionNonZero = m.slice(1);
    const ok = diagnostics.length === 0;
    return {
      ok,
      verdict: ok ? 'pass' : 'fail',
      totalFrames,
      flickerCount: flickers.length,
      flickers,
      stepJitterCount: stepJitterClusters.length,
      stepJitterClusters,
      undeclaredStepFrames,
      avEventResponses,
      signalSummary: {
        medianMad: +temporalMedian(motionNonZero).toFixed(3),
        maxMad: +(motionNonZero.length ? Math.max(...motionNonZero) : 0).toFixed(2),
      },
      diagnostics,
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// Backward-compatible export preserved for callers expecting verifyV1RenderedVideo
export async function verifyV1RenderedVideo(mediaPath, options = {}) {
  return verifyV1Temporal(mediaPath, options);
}

export async function verifyV1RenderedAudio(projectDir, mediaPath, options = {}) {
  const direction = options.direction ?? readJSON(join(projectDir, 'direction.json'));
  const audioActive = hasStoryboardAudio(direction?.storyboard);
  const absMedia = resolve(mediaPath);
  const diagnostics = [];
  const warnings = [];

  if (!existsSync(absMedia)) {
    diagnostics.push({
      code: 'V1B_MEDIA_MISSING',
      severity: 'critical',
      layer: 'L2_audio',
      message: `Rendered media file not found: ${absMedia}`,
    });
    return { ok: false, verdict: 'fail', audioActive, diagnostics, warnings };
  }

  const probe = probeMedia(absMedia);
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const hasVideo = streams.some(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const hasAudio = streams.some(s => s.codec_type === 'audio');
  const formatNames = String(probe?.format?.format_name ?? '').split(',');
  const isWavOnly = options.mode === 'wav' || (!hasVideo && formatNames.includes('wav'));

  let mediaCheck = null;
  if (!isWavOnly) {
    const taskForMedia = {
      delivery: {
        ...direction.brief.delivery,
        audio_required: audioActive || Boolean(direction.brief.delivery?.audio_required),
      },
    };
    mediaCheck = checkMedia(taskForMedia, probe, { checkAudioDuration: audioActive });
    if (mediaCheck.verdict !== 'pass') {
      diagnostics.push({
        code: 'V1B_MEDIA_CONTRACT_FAILED',
        severity: 'critical',
        layer: 'L2_audio',
        mediaCheck,
        message: `Final media metadata / A-V duration check failed (${mediaCheck.diagnostics.map(d => d.field).join(', ')})`,
      });
    }
  }

  let videoCheck = null;
  if (!isWavOnly && hasVideo && options.checkVideoFlicker !== false) {
    const fps = direction?.brief?.delivery?.fps ?? 30;
    const temporalCtx = extractTemporalContext(direction);
    videoCheck = await verifyV1Temporal(absMedia, {
      fps,
      declaredFrames: temporalCtx.declaredFrames,
      declaredEventFrames: temporalCtx.declaredEventFrames,
      declaredFreezeRanges: temporalCtx.declaredFreezeRanges,
      dynamicAvEvents: temporalCtx.dynamicAvEvents,
      checkStepJitter: options.checkStepJitter !== false,
      checkAvEventResponse: options.checkAvEventResponse !== false,
    });
    if (!videoCheck.ok) {
      diagnostics.push(...videoCheck.diagnostics);
    }
  }

  if (!audioActive) {
    const ok = diagnostics.length === 0;
    return { ok, verdict: ok ? 'pass' : 'fail', audioActive: false, mode: isWavOnly ? 'wav' : 'mp4', mediaCheck, videoCheck, diagnostics, warnings };
  }

  if (!hasAudio) {
    diagnostics.push({
      code: 'V1B_AUDIO_STREAM_MISSING',
      severity: 'critical',
      layer: 'L2_audio',
      message: 'Delivered media file contains no audio stream',
    });
    return { ok: false, verdict: 'fail', audioActive: true, mode: isWavOnly ? 'wav' : 'mp4', mediaCheck, diagnostics, warnings };
  }

  const mixPublicPath = direction.compiledAudioReceipt?.mixPublicPath;
  const mixDiskPath = mixPublicPath ? join(projectDir, mixPublicPath) : null;
  if (!mixDiskPath || !existsSync(mixDiskPath)) {
    diagnostics.push({
      code: 'V1B_REF_MIX_MISSING',
      severity: 'critical',
      layer: 'L2_audio',
      message: `Ground-truth mix WAV not found in project: ${mixPublicPath}`,
    });
    return { ok: false, verdict: 'fail', audioActive: true, mode: isWavOnly ? 'wav' : 'mp4', mediaCheck, diagnostics, warnings };
  }

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-v1b-'));
  try {
    const decodedWav = join(tmp, 'decoded.wav');
    execFf(
      'ffmpeg',
      [
        '-y',
        '-nostdin',
        '-v',
        'error',
        '-i',
        absMedia,
        '-map',
        '0:a:0',
        '-ac',
        '2',
        '-ar',
        String(CANONICAL_SAMPLE_RATE),
        '-c:a',
        'pcm_s16le',
        '-f',
        'wav',
        decodedWav,
      ],
      { timeout: 30000 }
    );

    const refPcm = decodeWavPcm16(readFileSync(mixDiskPath));
    const actPcm = decodeWavPcm16(readFileSync(decodedWav));

    const left = compareStereoChannel(refPcm.left, actPcm.left, CANONICAL_SAMPLE_RATE);
    const right = compareStereoChannel(refPcm.right, actPcm.right, CANONICAL_SAMPLE_RATE);

    // Threshold enforcement per channel (L and R independently!)
    for (const [chName, m] of [['left', left], ['right', right]]) {
      if (isWavOnly) {
        if (Math.abs(m.sampleLag) > 2) {
          diagnostics.push({
            code: 'V1B_AUDIO_LAG_EXCEEDED',
            severity: 'critical',
            layer: 'L2_audio',
            channel: chName,
            sampleLag: m.sampleLag,
            message: `WAV ${chName} channel lag ${m.sampleLag} samples exceeds +-2 samples`,
          });
        }
        if (m.waveformCorr < 0.9999 || m.envCorr < 0.9999) {
          diagnostics.push({
            code: 'V1B_AUDIO_CORR_FAILED',
            severity: 'critical',
            layer: 'L2_audio',
            channel: chName,
            waveformCorr: m.waveformCorr,
            envCorr: m.envCorr,
            message: `WAV ${chName} channel correlation below 0.9999 (waveform=${m.waveformCorr}, env=${m.envCorr})`,
          });
        }
        if (m.waveformSnrDb < 60) {
          diagnostics.push({
            code: 'V1B_AUDIO_SNR_FAILED',
            severity: 'critical',
            layer: 'L2_audio',
            channel: chName,
            waveformSnrDb: m.waveformSnrDb,
            message: `WAV ${chName} channel SNR ${m.waveformSnrDb} dB < 60 dB`,
          });
        }
      } else {
        if (Math.abs(m.lagMs) > 2.0) {
          diagnostics.push({
            code: 'V1B_AUDIO_LAG_EXCEEDED',
            severity: 'critical',
            layer: 'L2_audio',
            channel: chName,
            lagMs: m.lagMs,
            message: `MP4 ${chName} channel lag ${m.lagMs} ms exceeds +-2.0 ms`,
          });
        }
        if (m.waveformCorr < 0.995 || m.envCorr < 0.99) {
          diagnostics.push({
            code: 'V1B_AUDIO_CORR_FAILED',
            severity: 'critical',
            layer: 'L2_audio',
            channel: chName,
            waveformCorr: m.waveformCorr,
            envCorr: m.envCorr,
            message: `MP4 ${chName} channel correlation below gate (waveform=${m.waveformCorr} < 0.995 or env=${m.envCorr} < 0.99)`,
          });
        }
        if (m.waveformSnrDb < 20) {
          diagnostics.push({
            code: 'V1B_AUDIO_SNR_FAILED',
            severity: 'critical',
            layer: 'L2_audio',
            channel: chName,
            waveformSnrDb: m.waveformSnrDb,
            message: `MP4 ${chName} channel SNR ${m.waveformSnrDb} dB < 20 dB`,
          });
        } else if (m.waveformSnrDb < 25) {
          warnings.push({
            code: 'V1B_AUDIO_LOW_SNR_WARN',
            severity: 'warning',
            channel: chName,
            waveformSnrDb: m.waveformSnrDb,
            message: `MP4 ${chName} channel SNR ${m.waveformSnrDb} dB is between 20 and 25 dB (likely broadband noise/transients)`,
          });
        }
      }
    }

    // Native 48kHz stereo health checks (non-silence, zero clipping, smooth head/tail edge)
    const rmsDbfsL = rmsDbfs(actPcm.left);
    const rmsDbfsR = rmsDbfs(actPcm.right);
    if (Math.max(rmsDbfsL, rmsDbfsR) < -60) {
      diagnostics.push({
        code: 'V1B_AUDIO_SILENT',
        severity: 'critical',
        layer: 'L2_audio',
        rmsDbfsL,
        rmsDbfsR,
        message: `Rendered audio is effectively silent (L=${rmsDbfsL} dBFS, R=${rmsDbfsR} dBFS < -60 dBFS)`,
      });
    }

    const clippedRunsL = countClippedRuns(actPcm.left);
    const clippedRunsR = countClippedRuns(actPcm.right);
    if (clippedRunsL > 0 || clippedRunsR > 0) {
      diagnostics.push({
        code: 'V1B_AUDIO_CLIPPING',
        severity: 'critical',
        layer: 'L2_audio',
        clippedRunsL,
        clippedRunsR,
        message: `Detected 48kHz stereo clipping (>=3 consecutive samples >=32766): L=${clippedRunsL}, R=${clippedRunsR}`,
      });
    }

    const edgeN = Math.min(8, actPcm.frames);
    let headEdgePeak = 0;
    let tailEdgePeak = 0;
    for (let i = 0; i < edgeN; i++) {
      headEdgePeak = Math.max(headEdgePeak, Math.abs(actPcm.left[i]), Math.abs(actPcm.right[i]));
      const ti = actPcm.frames - 1 - i;
      tailEdgePeak = Math.max(tailEdgePeak, Math.abs(actPcm.left[ti]), Math.abs(actPcm.right[ti]));
    }
    if (headEdgePeak > 0.15 || tailEdgePeak > 0.15) {
      diagnostics.push({
        code: 'V1B_AUDIO_EDGE_POP',
        severity: 'major',
        layer: 'L2_audio',
        headEdgePeak: +headEdgePeak.toFixed(4),
        tailEdgePeak: +tailEdgePeak.toFixed(4),
        message: `Hard audio edge detected (headEdgePeak=${headEdgePeak.toFixed(3)}, tailEdgePeak=${tailEdgePeak.toFixed(3)} > 0.15)`,
      });
    }

    const ok = diagnostics.length === 0;
    return {
      ok,
      verdict: ok ? 'pass' : 'fail',
      audioActive: true,
      mode: isWavOnly ? 'wav' : 'mp4',
      mediaCheck,
      videoCheck,
      channels: { left, right },
      health: {
        rmsDbfsL,
        rmsDbfsR,
        clippedRunsL,
        clippedRunsR,
        headEdgePeak: +headEdgePeak.toFixed(4),
        tailEdgePeak: +tailEdgePeak.toFixed(4),
        refSamples: refPcm.frames,
        decodedSamples: actPcm.frames,
      },
      warnings,
      diagnostics,
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ============================================================================
// Unified V1 Orchestrator
// ============================================================================
export async function runV1Verification(
  projectDir,
  {
    frames = null,
    maxFrames = 16,
    maxProbes = 3,
    probes = null,
    chromePath,
    stopOnIntegrityFailure = true,
    scanAllAudioFrames = true,
  } = {}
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
      audioCounterfactual: null,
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
      scanAllAudioFrames,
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

    const audioCounterfactual = verifyV1AudioCounterfactual(integrity.direction, integrity.compiled);

    // Clean internal helper map from returned dom object
    const { _allSamplesMap, ...cleanDom } = dom;
    const diagnostics = [
      ...integrity.diagnostics,
      ...cleanDom.diagnostics,
      ...counterfactual.diagnostics,
      ...audioCounterfactual.diagnostics,
    ];
    const ok = integrity.ok && cleanDom.ok && counterfactual.ok && audioCounterfactual.ok;

    return {
      ok,
      verdict: ok ? 'pass' : 'fail',
      frames: targetFrames,
      integrity,
      dom: cleanDom,
      counterfactual,
      audioCounterfactual,
      diagnostics,
    };
  } finally {
    await sharedBrowser.close();
  }
}
