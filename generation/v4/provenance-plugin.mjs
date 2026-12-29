// Code2Video v4.0 — Step 2A: Automatic Build-Time Source Provenance (Zero Coder Cooperation!)
// + Zero-Proxy Determinism Firewall + Unified Webpack Override (Provenance + Three.js Engine Hook).
//
// Core Design:
//   - Parses user JSX/TSX via @babel/parser and injects `data-c2v-src="<relPath>:<line>"` onto
//     DOM/SVG intrinsic elements using reverse byte-offset splicing (ZERO line-number shift!).
//   - NEVER modifies R3F/Three.js lowercase primitives or React components, and NEVER requires
//     coders to write fake `data-c2v-id` proxy divs!
//   - Composes cleanly on top of repoWebpackOverride so it runs transparently on BOTH v4 projects
//     AND ANY existing standalone Remotion project during zero-generation historical replay!

import { parse as babelParse } from '@babel/parser';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoWebpackOverride } from '../rig/verify/v1-whitebox.mjs';

const THIS_DIR = fileURLToPath(new URL('.', import.meta.url));
const PROVENANCE_LOADER = join(THIS_DIR, 'provenance-loader.cjs');
const THREE_HOOK_LOADER = join(THIS_DIR, 'three-hook-loader.cjs');

export const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']);

// Strict whitelist of standard HTML & SVG intrinsic tags (never collides with R3F `<mesh>` / `<boxGeometry>`!)
export const DOM_SVG_INTRINSIC_TAGS = new Set([
  'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'section', 'header', 'footer', 'main', 'article', 'aside', 'nav',
  'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'figure', 'figcaption', 'label', 'code', 'pre', 'strong', 'em', 'small', 'sup', 'sub',
  'b', 'i', 'u', 'mark', 'kbd', 'blockquote',
  'canvas', 'img', 'svg', 'g', 'path', 'rect', 'circle', 'ellipse',
  'line', 'polyline', 'polygon', 'text', 'tspan', 'foreignObject',
]);

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, visitor);
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visitor);
    }
  }
}

/**
 * Inject `data-c2v-src="<relPath>:<line>"` onto every intrinsic DOM/SVG JSX element.
 * Pure reverse byte-offset insertion: preserves exact line numbers 1-to-1!
 */
export function injectJsxProvenance(sourceCode, relFilePath) {
  if (!sourceCode || typeof sourceCode !== 'string') return sourceCode;
  let ast;
  try {
    ast = babelParse(sourceCode, {
      sourceType: 'module',
      plugins: ['jsx', 'typescript'],
      errorRecovery: true,
    });
  } catch {
    return sourceCode;
  }

  const normPath = String(relFilePath || 'Scene.jsx').replace(/\\/g, '/').replace(/^\/+/, '');
  const insertions = []; // { offset, text }

  walkAst(ast, (node) => {
    if (node.type !== 'JSXOpeningElement') return;
    if (node.name?.type !== 'JSXIdentifier') return;
    if (!DOM_SVG_INTRINSIC_TAGS.has(node.name.name)) return;
    if (!Number.isInteger(node.name.end) || !node.loc?.start?.line) return;
    const hasSrc = (node.attributes ?? []).some(
      a => a.type === 'JSXAttribute' && a.name?.type === 'JSXIdentifier' && a.name.name === 'data-c2v-src'
    );
    if (hasSrc) return;
    const safeLoc = `${normPath}:${node.loc.start.line}`.replace(/"/g, "'");
    insertions.push({ offset: node.name.end, text: ` data-c2v-src="${safeLoc}"` });
  });

  if (!insertions.length) return sourceCode;
  insertions.sort((a, b) => b.offset - a.offset);
  let out = sourceCode;
  for (const ins of insertions) {
    out = out.slice(0, ins.offset) + ins.text + out.slice(ins.offset);
  }
  return out;
}

const RESOLVE_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs'];
const TS_ESM_REMAP = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.jsx', '.ts', '.js'],
  '.mjs': ['.mts', '.ts', '.tsx', '.mjs'],
  '.cjs': ['.cts', '.ts', '.cjs'],
};

function resolveLocalModule(fromFileAbs, spec) {
  if (!spec || typeof spec !== 'string' || !spec.startsWith('.')) return null;
  const cleanSpec = spec.replace(/[?#].*$/, '');
  const base = resolve(dirname(fromFileAbs), cleanSpec);
  if (existsSync(base) && statSync(base).isFile()) {
    return SOURCE_EXTS.has(extname(base)) ? base : null;
  }
  const specExt = extname(cleanSpec);
  if (specExt && TS_ESM_REMAP[specExt]) {
    const stem = base.slice(0, -specExt.length);
    for (const altExt of TS_ESM_REMAP[specExt]) {
      const cand = stem + altExt;
      if (existsSync(cand) && statSync(cand).isFile() && SOURCE_EXTS.has(extname(cand))) return cand;
    }
  }
  for (const ext of RESOLVE_EXTS) {
    const cand = base + ext;
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  if (existsSync(base) && statSync(base).isDirectory()) {
    for (const ext of RESOLVE_EXTS) {
      const cand = join(base, 'index' + ext);
      if (existsSync(cand) && statSync(cand).isFile()) return cand;
    }
  }
  return null;
}

function normalizePosixRel(rel) {
  const parts = String(rel).replace(/\\/g, '/').replace(/^\.\//, '').split('/');
  const out = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}

function resolveLocalModuleInMap(fromRel, spec, codeMap) {
  if (!spec || typeof spec !== 'string' || !spec.startsWith('.')) return null;
  const cleanSpec = spec.replace(/[?#].*$/, '');
  const fromDir = fromRel.includes('/') ? fromRel.slice(0, fromRel.lastIndexOf('/')) : '';
  const base = normalizePosixRel(fromDir ? `${fromDir}/${cleanSpec}` : cleanSpec);
  if (Object.prototype.hasOwnProperty.call(codeMap, base) && SOURCE_EXTS.has(extname(base))) {
    return base;
  }
  const specExt = extname(cleanSpec);
  if (specExt && TS_ESM_REMAP[specExt]) {
    const stem = base.slice(0, -specExt.length);
    for (const altExt of TS_ESM_REMAP[specExt]) {
      const cand = stem + altExt;
      if (Object.prototype.hasOwnProperty.call(codeMap, cand) && SOURCE_EXTS.has(extname(cand))) return cand;
    }
  }
  for (const ext of RESOLVE_EXTS) {
    const cand = base + ext;
    if (Object.prototype.hasOwnProperty.call(codeMap, cand)) return cand;
  }
  for (const ext of RESOLVE_EXTS) {
    const cand = `${base}/index${ext}`;
    if (Object.prototype.hasOwnProperty.call(codeMap, cand)) return cand;
  }
  return null;
}

function extractRelativeImportSpecs(code) {
  const specs = [];
  let ast;
  try {
    ast = babelParse(code, { sourceType: 'module', plugins: ['jsx', 'typescript'], errorRecovery: true });
  } catch {
    return specs;
  }
  walkAst(ast, (node) => {
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source?.value) {
      specs.push(node.source.value);
    } else if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'Identifier' &&
      node.callee.name === 'require' &&
      node.arguments?.[0]?.type === 'StringLiteral'
    ) {
      specs.push(node.arguments[0].value);
    }
  });
  return specs;
}

function collectProjectSourceFiles(dirOrMap, options = {}) {
  const skipRels = new Set(['entry.jsx', 'c2v-runtime.js', 'v4-runtime.js', 'lib/rig-solve.js', 'lib/rig-three.js']);
  if (typeof dirOrMap === 'string') {
    const absRoot = resolve(dirOrMap);
    const out = {};
    const entryCandidates = [
      options.entryRel,
      'entry.jsx', 'entry.tsx', 'entry.js',
      'src/index.jsx', 'src/index.tsx', 'src/index.ts', 'src/index.js',
      'index.jsx', 'index.tsx', 'index.ts', 'index.js',
    ].filter(Boolean);
    const foundEntryRel = entryCandidates.find(rel => existsSync(join(absRoot, rel)) && statSync(join(absRoot, rel)).isFile());

    // Reachable import-graph traversal from entry point: automatically excludes unimported Node CLI/render scripts!
    if (foundEntryRel) {
      const visited = new Set();
      const queue = [resolve(absRoot, foundEntryRel)];
      while (queue.length > 0) {
        const curAbs = queue.shift();
        const normAbs = resolve(curAbs);
        if (visited.has(normAbs)) continue;
        const rel = relative(absRoot, normAbs).split(sep).join('/');
        if (rel.startsWith('..') || rel.includes('node_modules/')) continue;
        visited.add(normAbs);
        if (!existsSync(normAbs) || !statSync(normAbs).isFile()) continue;
        if (!SOURCE_EXTS.has(extname(normAbs))) continue;
        const code = readFileSync(normAbs, 'utf8');
        if (!skipRels.has(rel)) {
          out[rel] = code;
        }
        for (const spec of extractRelativeImportSpecs(code)) {
          const nextAbs = resolveLocalModule(normAbs, spec);
          if (nextAbs && !visited.has(resolve(nextAbs))) {
            queue.push(nextAbs);
          }
        }
      }
      return out;
    }

    // Fallback directory walk only when no entry file exists (still skips scripts/ and root render*.mjs helpers)
    function walk(cur) {
      for (const ent of readdirSync(cur, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name.startsWith('.') || ent.name === 'public' || ent.name === 'scripts') continue;
        const full = join(cur, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile() && SOURCE_EXTS.has(extname(ent.name))) {
          const rel = relative(absRoot, full).split(sep).join('/');
          if (skipRels.has(rel) || /^render[^/]*\.(m?js|cjs)$/.test(rel)) continue;
          out[rel] = readFileSync(full, 'utf8');
        }
      }
    }
    walk(absRoot);
    return out;
  }

  // In-memory map: filter strictly to SOURCE_EXTS (never parse .json/.css!) and traverse reachable graph from entry when present!
  if (dirOrMap && typeof dirOrMap === 'object') {
    const codeMap = {};
    for (const [k, v] of Object.entries(dirOrMap)) {
      const rel = normalizePosixRel(k);
      if (!SOURCE_EXTS.has(extname(rel))) continue;
      codeMap[rel] = String(v);
    }
    const entryCandidates = [
      options.entryRel ? normalizePosixRel(options.entryRel) : null,
      'entry.jsx', 'entry.tsx', 'entry.js',
      'Scene.jsx', 'Scene.tsx', 'Scene.js', 'Scene.ts',
      'src/index.jsx', 'src/index.tsx', 'src/index.ts', 'src/index.js',
      'index.jsx', 'index.tsx', 'index.ts', 'index.js',
    ].filter(Boolean);
    const foundEntry = entryCandidates.find(rel => Object.prototype.hasOwnProperty.call(codeMap, rel));
    if (foundEntry) {
      const out = {};
      const visited = new Set();
      const queue = [foundEntry];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (visited.has(cur)) continue;
        visited.add(cur);
        const code = codeMap[cur];
        if (code === undefined) continue;
        if (!skipRels.has(cur)) out[cur] = code;
        for (const spec of extractRelativeImportSpecs(code)) {
          const next = resolveLocalModuleInMap(cur, spec, codeMap);
          if (next && !visited.has(next)) queue.push(next);
        }
      }
      return out;
    }
    return codeMap;
  }
  return {};
}

/**
 * Zero-Proxy Determinism Firewall (v4.1):
 * Audits ONLY the import-reachable scene module graph (excluding external Node build/render scripts & non-JS assets).
 * Blocks non-determinism (Math.random, Date.now, new Date(), performance.now), dynamic code execution
 * (eval, new Function, dynamic import), external network calls (fetch, XMLHttpRequest, WebSocket, sendBeacon),
 * and rogue <Audio>/<Video> tags in v4-managed projects.
 */
export function auditV4DeterminismFirewall(dirOrMap, {
  allowMediaTags = false,
  disallowRawUseCurrentFrame = false,
  entryRel = null,
} = {}) {
  const files = collectProjectSourceFiles(dirOrMap, { entryRel });
  const diagnostics = [];

  for (const [rel, code] of Object.entries(files)) {
    if (!SOURCE_EXTS.has(extname(rel))) continue;
    let ast;
    try {
      ast = babelParse(code, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
    } catch (err) {
      diagnostics.push({ code: 'V4_AST_PARSE_ERROR', file: rel, message: String(err?.message || err) });
      continue;
    }

    const remotionNamespaces = new Set();
    walkAst(ast, (node) => {
      if (node.type === 'ImportDeclaration' && node.source?.value === 'remotion') {
        for (const spec of node.specifiers ?? []) {
          if (spec.type === 'ImportNamespaceSpecifier' && spec.local?.name) {
            remotionNamespaces.add(spec.local.name);
          }
          if (!allowMediaTags && spec.type === 'ImportSpecifier' && (spec.imported?.name === 'Audio' || spec.imported?.name === 'Video')) {
            diagnostics.push({ code: 'V4_AST_FORBIDDEN_MEDIA', file: rel, line: node.loc?.start?.line, message: `Forbidden Remotion <${spec.imported.name}> import inside scene module` });
          }
        }
      }
      if (node.type === 'ImportExpression') {
        diagnostics.push({ code: 'V4_AST_DYNAMIC_IMPORT', file: rel, line: node.loc?.start?.line, message: 'Dynamic import() is disallowed for deterministic packaging' });
      }
      if (node.type === 'JSXOpeningElement') {
        const name = node.name;
        if (!allowMediaTags) {
          if (name?.type === 'JSXIdentifier' && /^(Audio|Video|audio|video)$/.test(name.name)) {
            diagnostics.push({ code: 'V4_AST_FORBIDDEN_MEDIA', file: rel, line: node.loc?.start?.line, message: `Forbidden <${name.name}> tag inside scene module` });
          } else if (name?.type === 'JSXMemberExpression' && remotionNamespaces.has(name.object?.name) && /^(Audio|Video)$/.test(name.property?.name ?? '')) {
            diagnostics.push({ code: 'V4_AST_FORBIDDEN_MEDIA', file: rel, line: node.loc?.start?.line, message: `Forbidden <${name.object.name}.${name.property.name}> inside scene module` });
          }
        }
      }
      if (node.type === 'CallExpression') {
        const c = node.callee;
        if (c?.type === 'Identifier' && /^(fetch|eval)$/.test(c.name)) {
          diagnostics.push({ code: 'V4_AST_NONDETERMINISTIC', file: rel, line: node.loc?.start?.line, message: `Forbidden call ${c.name}()` });
        }
        if (c?.type === 'Identifier' && c.name === 'Date') {
          diagnostics.push({ code: 'V4_AST_NONDETERMINISTIC', file: rel, line: node.loc?.start?.line, message: 'Forbidden Date() call' });
        }
        if (disallowRawUseCurrentFrame && c?.type === 'Identifier' && c.name === 'useCurrentFrame') {
          diagnostics.push({ code: 'V4_AST_RAW_FRAME', file: rel, line: node.loc?.start?.line, message: 'Read frame from injected `clock.frame` instead of raw useCurrentFrame() in seamless-loop mode' });
        }
        if (c?.type === 'MemberExpression') {
          const obj = c.object?.name;
          const prop = c.computed ? c.property?.value : c.property?.name;
          if (obj === 'Math' && prop === 'random') {
            diagnostics.push({ code: 'V4_AST_NONDETERMINISTIC', file: rel, line: node.loc?.start?.line, message: 'Forbidden Math.random() — use deterministic seeded PRNG' });
          }
          if ((obj === 'Date' && prop === 'now') || (obj === 'performance' && prop === 'now')) {
            diagnostics.push({ code: 'V4_AST_NONDETERMINISTIC', file: rel, line: node.loc?.start?.line, message: `Forbidden ${obj}.${prop}()` });
          }
          if (prop === 'fetch' || prop === 'sendBeacon') {
            diagnostics.push({ code: 'V4_AST_NETWORK', file: rel, line: node.loc?.start?.line, message: `Forbidden network call *.${prop}()` });
          }
        }
      }
      if (node.type === 'NewExpression' && node.callee?.type === 'Identifier') {
        const n = node.callee.name;
        if (['Date', 'Function', 'XMLHttpRequest', 'WebSocket', 'EventSource'].includes(n) || (!allowMediaTags && ['Audio', 'AudioContext', 'webkitAudioContext'].includes(n))) {
          diagnostics.push({ code: 'V4_AST_NONDETERMINISTIC', file: rel, line: node.loc?.start?.line, message: `Forbidden new ${n}()` });
        }
      }
    });
  }

  return {
    ok: diagnostics.length === 0,
    filesChecked: Object.keys(files).sort(),
    diagnostics,
  };
}

/**
 * Create a Remotion Webpack override that automatically injects:
 *   1. Build-time JSX `data-c2v-src="File.jsx:line"` provenance on user DOM/SVG elements (zero coder effort!)
 *   2. Non-invasive Three.js WebGLRenderer.prototype.render engine hook (active ONLY when __C2V_DIAG_ENABLED__ === true!)
 */
export function createV4WebpackOverride(projectDir, {
  injectProvenance = true,
  hookThree = true,
} = {}) {
  const absProjectDir = resolve(projectDir);
  const realProjectDir = existsSync(absProjectDir) ? realpathSync(absProjectDir) : absProjectDir;
  const includeDirs = [...new Set([absProjectDir, realProjectDir])];
  return (config) => {
    const base = repoWebpackOverride(config);
    const extraRules = [];

    if (injectProvenance) {
      extraRules.push({
        test: /\.[jt]sx?$/,
        enforce: 'pre',
        include: includeDirs,
        exclude: [/node_modules/, /entry\.jsx$/, /c2v-runtime\.js$/, /v4-runtime\.js$/],
        use: [{ loader: PROVENANCE_LOADER, options: { projectDir: realProjectDir } }],
      });
    }

    if (hookThree) {
      extraRules.push({
        test: /[\\/]three[\\/]build[\\/]three\.(module\.js|cjs)$/,
        enforce: 'post',
        use: [{ loader: THREE_HOOK_LOADER }],
      });
    }

    return {
      ...base,
      module: {
        ...base.module,
        rules: [...(base.module?.rules ?? []), ...extraRules],
      },
    };
  };
}
