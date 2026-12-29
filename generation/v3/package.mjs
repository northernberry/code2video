// Code2Video v3.0: Unconstrained Modular Multi-File Packager + AST Determinism Firewall.
// - Accepts ANY multi-file React/Remotion/HTML/SVG/Three.js project tree (zero 1-file monolith lock!).
// - Injects frozen read-only `clock` (compiled STN timeline), `contract`, `audio` prop, and thin `c2v` hooks.
// - Provides optional deterministic libraries (`lib/rig-solve.js`, `lib/rig-three.js`) on demand.
// - Enforces multi-file AST determinism firewall (no Math.random, no Date.now, no network, no rogue <Audio>).

import { parse as babelParse } from '@babel/parser';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../../src/contracts.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RIG_DIR = join(THIS_DIR, '..', 'rig');

const BANNED_MEDIA_JSX = new Set(['Audio', 'Html5Audio', 'Video', 'OffthreadVideo', 'audio', 'video']);
const BANNED_NETWORK_GLOBALS = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon']);
const BANNED_MEDIA_CTORS = new Set(['Audio', 'AudioContext', 'webkitAudioContext', 'OfflineAudioContext']);
const BANNED_MEDIA_IMPORTS = new Set(['@remotion/media']);
const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']);
const BUILTIN_LIB_FILES = new Set(['lib/rig-solve.js', 'lib/rig-three.js']);

function walkSourceFiles(rootDir) {
  const out = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.') || ent.name === 'public') continue;
      const full = join(dir, ent.name);
      const rel = relative(rootDir, full).split(sep).join('/');
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && SOURCE_EXTS.has(extname(ent.name))) {
        if (rel === 'entry.jsx' || rel === 'c2v-runtime.js' || BUILTIN_LIB_FILES.has(rel)) continue;
        out.push({ rel, full });
      }
    }
  }
  walk(rootDir);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'tokens' || key === 'comments') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === 'string') walkAst(item, visit);
      }
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visit);
    }
  }
}

/**
 * Multi-file AST determinism & media-firewall audit across ALL user modules in a modular project.
 * Fast (~10-40ms total), replaces v2.0's slow 2500-frame browser audioClearance loop.
 */
export function auditModularAstFirewall(projectOrFiles, options = {}) {
  const allowMediaTags = Boolean(options.allowMediaTags); // true ONLY in standalone naive_v1 mode
  const disallowRawUseCurrentFrame = Boolean(options.disallowRawUseCurrentFrame);
  const entries = [];
  if (typeof projectOrFiles === 'string') {
    for (const f of walkSourceFiles(projectOrFiles)) {
      entries.push({ file: f.rel, code: readFileSync(f.full, 'utf8') });
    }
  } else if (projectOrFiles && typeof projectOrFiles === 'object') {
    for (const [file, code] of Object.entries(projectOrFiles)) {
      if (SOURCE_EXTS.has(extname(file)) && file !== 'entry.jsx' && file !== 'c2v-runtime.js' && !BUILTIN_LIB_FILES.has(file)) {
        entries.push({ file, code: String(code) });
      }
    }
  }

  const getPropName = (memberExpr) => {
    if (!memberExpr || memberExpr.type !== 'MemberExpression') return null;
    if (!memberExpr.computed && memberExpr.property?.type === 'Identifier') return memberExpr.property.name;
    if (memberExpr.computed && memberExpr.property?.type === 'StringLiteral') return memberExpr.property.value;
    return null;
  };

  const diagnostics = [];
  for (const { file, code } of entries) {
    let ast;
    try {
      ast = babelParse(code, {
        sourceType: 'module',
        plugins: ['jsx', 'typescript', 'importMeta', 'topLevelAwait', 'optionalChaining', 'nullishCoalescingOperator'],
      });
    } catch (err) {
      diagnostics.push({
        code: 'V1_AST_PARSE_ERROR',
        severity: 'critical',
        file,
        message: `Failed to parse ${file}: ${err.message}`,
      });
      continue;
    }

    const remotionNamespaces = new Set();
    walkAst(ast, (n) => {
      // 1. Disallow Math.random() / Math['random']() / globalThis.Math.random()
      if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression') {
        const prop = getPropName(n.callee);
        const obj = n.callee.object;
        const objName = obj?.type === 'Identifier' ? obj.name : getPropName(obj);
        if (objName === 'Math' && prop === 'random') {
          diagnostics.push({
            code: 'V1_AST_NONDETERMINISTIC_RANDOM',
            severity: 'critical',
            file,
            line: n.loc?.start?.line ?? null,
            message: `Math.random() forbidden in ${file}; use a deterministic seeded PRNG.`,
          });
        }
        // 2. Disallow Date.now() & performance.now()
        if ((objName === 'Date' || objName === 'performance') && prop === 'now') {
          diagnostics.push({
            code: 'V1_AST_NONDETERMINISTIC_DATE',
            severity: 'critical',
            file,
            line: n.loc?.start?.line ?? null,
            message: `${objName}.now() forbidden in ${file}; derive all time from clock.`,
          });
        }
        // 3. Disallow globalThis.fetch / window.fetch / navigator.sendBeacon / *.fetch()
        if (prop && BANNED_NETWORK_GLOBALS.has(prop)) {
          diagnostics.push({
            code: 'V1_AST_NETWORK_FORBIDDEN',
            severity: 'critical',
            file,
            line: n.loc?.start?.line ?? null,
            message: `Network call ".${prop}()" forbidden in ${file}.`,
          });
        }
      }

      // Disallow bare Date() or new Date() (no args -> wall clock)
      if (
        (n.type === 'NewExpression' && n.callee?.name === 'Date' && (n.arguments?.length ?? 0) === 0) ||
        (n.type === 'CallExpression' && n.callee?.name === 'Date')
      ) {
        diagnostics.push({
          code: 'V1_AST_NONDETERMINISTIC_DATE',
          severity: 'critical',
          file,
          line: n.loc?.start?.line ?? null,
          message: `Wall-clock Date call forbidden in ${file}; derive all time from clock.`,
        });
      }

      // Disallow eval(), new Function(), dynamic import()
      if (n.type === 'CallExpression' && (n.callee?.name === 'eval' || n.callee?.type === 'Import')) {
        diagnostics.push({
          code: 'V1_AST_DYNAMIC_CODE_FORBIDDEN',
          severity: 'critical',
          file,
          line: n.loc?.start?.line ?? null,
          message: `Dynamic eval/import forbidden in ${file}.`,
        });
      }
      if (n.type === 'NewExpression' && n.callee?.name === 'Function') {
        diagnostics.push({
          code: 'V1_AST_DYNAMIC_CODE_FORBIDDEN',
          severity: 'critical',
          file,
          line: n.loc?.start?.line ?? null,
          message: `new Function() forbidden in ${file}.`,
        });
      }

      // Disallow direct network calls/constructors
      if (
        (n.type === 'CallExpression' && BANNED_NETWORK_GLOBALS.has(n.callee?.name)) ||
        (n.type === 'NewExpression' && BANNED_NETWORK_GLOBALS.has(n.callee?.name))
      ) {
        diagnostics.push({
          code: 'V1_AST_NETWORK_FORBIDDEN',
          severity: 'critical',
          file,
          line: n.loc?.start?.line ?? null,
          message: `Network API "${n.callee?.name}" forbidden in ${file}.`,
        });
      }

      // Disallow new Audio() / new AudioContext() outside standalone mode
      if (!allowMediaTags && n.type === 'NewExpression') {
        const cname = n.callee?.type === 'Identifier' ? n.callee.name : getPropName(n.callee);
        if (cname && BANNED_MEDIA_CTORS.has(cname)) {
          diagnostics.push({
            code: 'V1_AST_ROGUE_MEDIA_CTOR',
            severity: 'critical',
            file,
            line: n.loc?.start?.line ?? null,
            message: `new ${cname}() forbidden in scene module ${file}.`,
          });
        }
      }

      // 4. Disallow rogue <Audio>/<audio>/<Video>/<video> & <R.Audio> mounts outside entry.jsx
      if (!allowMediaTags && n.type === 'JSXOpeningElement') {
        const tag = n.name?.type === 'JSXIdentifier' ? n.name.name : n.name?.property?.name;
        const nsObj = n.name?.type === 'JSXMemberExpression' ? n.name.object?.name : null;
        if (BANNED_MEDIA_JSX.has(tag) || (nsObj && remotionNamespaces.has(nsObj) && BANNED_MEDIA_JSX.has(tag))) {
          diagnostics.push({
            code: 'V1_AST_ROGUE_MEDIA_TAG',
            severity: 'critical',
            file,
            line: n.loc?.start?.line ?? null,
            message: `<${tag}> forbidden in scene module ${file}; audio is deterministically mounted by entry.jsx.`,
          });
        }
      }
      if (n.type === 'ImportDeclaration') {
        const src = n.source?.value;
        if (!allowMediaTags && BANNED_MEDIA_IMPORTS.has(src)) {
          diagnostics.push({
            code: 'V1_AST_ROGUE_MEDIA_IMPORT',
            severity: 'critical',
            file,
            line: n.loc?.start?.line ?? null,
            message: `Import from "${src}" forbidden in ${file}.`,
          });
        }
        if (src === 'remotion') {
          for (const sp of n.specifiers ?? []) {
            if (sp.type === 'ImportNamespaceSpecifier' && sp.local?.name) {
              remotionNamespaces.add(sp.local.name);
            }
            const imp = sp.imported?.name;
            if (!allowMediaTags && BANNED_MEDIA_JSX.has(imp)) {
              diagnostics.push({
                code: 'V1_AST_ROGUE_MEDIA_IMPORT',
                severity: 'critical',
                file,
                line: n.loc?.start?.line ?? null,
                message: `Importing ${imp} from "remotion" is forbidden in ${file}; audio is mounted by entry.jsx.`,
              });
            }
            if (disallowRawUseCurrentFrame && imp === 'useCurrentFrame') {
              diagnostics.push({
                code: 'V1_AST_RAW_USE_CURRENT_FRAME',
                severity: 'major',
                file,
                line: n.loc?.start?.line ?? null,
                message: `Importing raw useCurrentFrame() in ${file} bypasses virtual frame N loop checking; read frame/clock prop instead.`,
              });
            }
          }
        }
      }
    });
  }

  return {
    ok: diagnostics.length === 0,
    filesChecked: entries.map(e => e.file),
    diagnostics,
  };
}

/**
 * Generate the deterministic Remotion entry.jsx wrapping a modular v3.0 project.
 * Supports:
 *  - Deterministic Audio mount from public/audio/mix.wav when audioManifest.active === true
 *  - Symbolic read-only `clock`, `beat`, `style`, `contract`, `audio`, and thin `c2v` hooks
 *  - Virtual frame N evaluation via globalThis.__C2V_VIRTUAL_FRAME__ for seamless loop continuity checks!
 */
export function buildV3EntryJsx({ width, height, fps, totalFrames, hasAudio, sceneImport = './Scene.jsx' }) {
  return `import React, { useEffect, useState } from 'react';
import { Composition, registerRoot, useCurrentFrame${hasAudio ? ', Audio, staticFile' : ''} } from 'remotion';
import Scene from '${sceneImport}';
import direction from './v3-direction.json';
import { createClockView, createC2VHooks } from './c2v-runtime.js';

function RootComposition() {
  const remotionFrame = useCurrentFrame();
  // Synchronous re-render trigger for V1 counterfactual text ablation (Canvas/WebGL c2v.isTextAblated()!)
  const [, setAblationTick] = useState(0);
  useEffect(() => {
    const onToggle = () => setAblationTick(t => t + 1);
    if (typeof window !== 'undefined') {
      window.addEventListener('__c2v-ablation-toggle', onToggle);
      return () => window.removeEventListener('__c2v-ablation-toggle', onToggle);
    }
  }, []);

  const override = typeof globalThis !== 'undefined' && Number.isFinite(globalThis.__C2V_VIRTUAL_FRAME__)
    ? globalThis.__C2V_VIRTUAL_FRAME__
    : null;
  const frame = override !== null ? override : remotionFrame;
  const clock = createClockView(direction.timeline, frame);
  const c2v = createC2VHooks(frame);
  const env = direction.audioManifest?.envelopes;
  const idx = Math.max(0, Math.min(direction.timeline.totalFrames - 1, Math.floor(frame)));
  const audio = direction.audioManifest?.active
    ? {
        active: true,
        rms: env?.frameRms?.[idx] ?? 0,
        speaking: Boolean(env?.frameSpeaking?.[idx]),
        narrations: direction.audioManifest.narrations ?? [],
        sfx: direction.audioManifest.sfx ?? [],
      }
    : null;

  return (
    <div
      id="c2v-stage-root"
      data-c2v-frame={String(frame)}
      data-c2v-beat={clock.beatId}
      style={{ position: 'relative', width: ${width}, height: ${height}, overflow: 'hidden', background: '#000' }}
    >
      ${hasAudio ? `<Audio src={staticFile('audio/mix.wav')} />` : ''}
      <Scene
        frame={frame}
        clock={clock}
        beat={clock.beat}
        style={direction.contract.style}
        contract={direction.contract}
        audio={audio}
        c2v={c2v}
      />
    </div>
  );
}

registerRoot(() => (
  <Composition
    id="Main"
    component={RootComposition}
    width={${width}}
    height={${height}}
    fps={${fps}}
    durationInFrames={${totalFrames}}
  />
));
`;
}

/**
 * Package a modular v3.0 project directory (or file map) with contract, compiled STN timeline,
 * deterministic audio mix, c2v-runtime.js, and optional lib/ deterministic helpers.
 */
export function packageV3Project({
  srcFiles, // either absolute source dir path OR { 'Scene.jsx': '...', 'HudOverlay.jsx': '...' }
  outDir,
  contract,
  timeline,
  audioManifest,
  wavBuffers = {},
  includeOptionalLibs = true,
}) {
  mkdirSync(outDir, { recursive: true });

  // 1. Collect & copy all modular user source files + preserve binary public/ assets and non-colliding user lib/ files
  const userFileMap = {};
  const binaryStaticAssets = {};
  if (typeof srcFiles === 'string') {
    function copyTree(curDir) {
      for (const ent of readdirSync(curDir, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
        const full = join(curDir, ent.name);
        const rel = relative(srcFiles, full).split(sep).join('/');
        if (ent.isDirectory()) {
          copyTree(full);
        } else if (ent.isFile()) {
          if (rel === 'entry.jsx' || rel === 'v3-direction.json' || rel === 'c2v-runtime.js' || BUILTIN_LIB_FILES.has(rel)) continue;
          if (rel.startsWith('public/') || !SOURCE_EXTS.has(extname(rel)) && extname(rel) !== '.json' && extname(rel) !== '.css') {
            binaryStaticAssets[rel] = readFileSync(full);
          } else {
            userFileMap[rel] = readFileSync(full, 'utf8');
          }
        }
      }
    }
    copyTree(srcFiles);
  } else if (srcFiles && typeof srcFiles === 'object') {
    for (const [rel, content] of Object.entries(srcFiles)) {
      const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
      if (Buffer.isBuffer(content)) binaryStaticAssets[norm] = content;
      else userFileMap[norm] = String(content);
    }
  }

  if (!userFileMap['Scene.jsx'] && !userFileMap['Scene.tsx']) {
    throw new Error('C2V_V3_MISSING_SCENE: Modular project must contain a root Scene.jsx exporting default function Scene');
  }

  // 2. Run multi-file AST determinism firewall BEFORE writing output
  const astAudit = auditModularAstFirewall(userFileMap, {
    disallowRawUseCurrentFrame: Boolean(contract?.delivery?.seamlessLoop),
  });
  if (!astAudit.ok) {
    return { ok: false, stage: 'ast_firewall', astAudit, outDir };
  }

  // 3. Write all user modular files + preserved static/binary assets
  const fileHashes = {};
  for (const [rel, content] of Object.entries(userFileMap)) {
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, 'utf8');
    fileHashes[rel] = digest(content);
  }
  for (const [rel, buf] of Object.entries(binaryStaticAssets)) {
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
  }

  // 4. Write c2v-runtime.js and optional deterministic libraries (rig-solve, rig-three)
  const runtimeSrc = readFileSync(join(THIS_DIR, 'runtime.mjs'), 'utf8');
  writeFileSync(join(outDir, 'c2v-runtime.js'), runtimeSrc, 'utf8');

  if (includeOptionalLibs) {
    const libDir = join(outDir, 'lib');
    mkdirSync(libDir, { recursive: true });
    const compilePath = join(RIG_DIR, 'compile.mjs');
    const threePath = join(RIG_DIR, 'three-stage.mjs');
    if (existsSync(compilePath)) writeFileSync(join(libDir, 'rig-solve.js'), readFileSync(compilePath, 'utf8'), 'utf8');
    if (existsSync(threePath)) writeFileSync(join(libDir, 'rig-three.js'), readFileSync(threePath, 'utf8'), 'utf8');
  }

  // 5. Write generated audio assets (public/audio/mix.wav etc.)
  for (const [rel, buf] of Object.entries(wavBuffers)) {
    if (!Buffer.isBuffer(buf)) continue;
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
  }

  // 6. Write frozen v3-direction.json & deterministic entry.jsx & project.json
  const width = Number(contract.delivery.width);
  const height = Number(contract.delivery.height);
  const fps = Number(timeline.fps ?? contract.delivery.fps ?? 30);
  const totalFrames = Number(timeline.totalFrames);
  const hasAudio = Boolean(audioManifest?.active && wavBuffers['public/audio/mix.wav']);

  const direction = {
    version: 'c2v-v3-direction',
    contract,
    timeline,
    audioManifest: audioManifest ?? { active: false, mode: 'silent' },
    hashes: {
      contract: digest(JSON.stringify(contract)),
      timeline: digest(JSON.stringify(timeline)),
      userFiles: fileHashes,
    },
  };
  writeFileSync(join(outDir, 'v3-direction.json'), JSON.stringify(direction, null, 2), 'utf8');

  const sceneImport = userFileMap['Scene.jsx'] ? './Scene.jsx' : './Scene.tsx';
  const entrySrc = buildV3EntryJsx({ width, height, fps, totalFrames, hasAudio, sceneImport });
  writeFileSync(join(outDir, 'entry.jsx'), entrySrc, 'utf8');

  const projectJson = {
    version: 'c2v-project-v3',
    engine: contract.engine,
    compositionId: 'Main',
    entry: 'entry.jsx',
    width,
    height,
    fps,
    durationInFrames: totalFrames,
    hasAudio,
    userFiles: Object.keys(userFileMap).sort(),
  };
  writeFileSync(join(outDir, 'project.json'), JSON.stringify(projectJson, null, 2), 'utf8');

  return {
    ok: true,
    outDir,
    project: projectJson,
    astAudit,
    hashes: direction.hashes,
  };
}
