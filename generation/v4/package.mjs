// Code2Video v4.0 — Step 2C: Clean Modular Remotion Packager (Zero Dummy Proxy Rules!).
// Packages unconstrained multi-file modular React/SVG/Canvas/Three.js scenes with:
//   - Multi-file Zero-Proxy Determinism Firewall
//   - Preservation of user `public/` assets and non-colliding `lib/` helpers
//   - Optional deterministic libraries (`lib/rig-solve.js`, `lib/rig-three.js`)
//   - Supports BOTH `Scene.jsx` and `Scene.tsx` dynamically!
//   - Exposes virtual frame N (`__C2V_VIRTUAL_FRAME__`) + `__c2v-ablation-toggle` for zero-proxy V1-Engine.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../../src/contracts.mjs';
import { SOURCE_EXTS, auditV4DeterminismFirewall } from './provenance-plugin.mjs';

const THIS_DIR = fileURLToPath(new URL('.', import.meta.url));
const RIG_DIR = fileURLToPath(new URL('../rig', import.meta.url));
const BUILTIN_LIB_FILES = new Set(['lib/rig-solve.js', 'lib/rig-three.js']);

/**
 * Canonical cryptographic content hash over EVERY live file on disk in a packaged project
 * (all code, styles, JSON, entry.jsx, v4-runtime.js, public/ binary assets & audio mixes, following symlinks).
 * Strips self-referential `v4-direction.json -> hashes.project` and ignores `project.json` metadata
 * so stamping `projectHash` is idempotent and any post-package edit on disk immediately invalidates the hash!
 */
export function computeLivePackagedHash(packagedDir) {
  const absRoot = resolve(packagedDir);
  const fileEntries = [];
  const visitedDirs = new Set();

  function walk(curDir) {
    let entries;
    try { entries = readdirSync(curDir); } catch { return; }
    for (const name of entries) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const full = join(curDir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      const rel = relative(absRoot, full).split(sep).join('/');
      if (st.isDirectory()) {
        const key = `${st.dev}:${st.ino}`;
        if (visitedDirs.has(key)) continue;
        visitedDirs.add(key);
        walk(full);
      } else if (st.isFile()) {
        if (rel === 'project.json') continue;
        if (rel === 'v4-direction.json') {
          try {
            const parsed = JSON.parse(readFileSync(full, 'utf8'));
            const cloned = { ...parsed, hashes: { ...(parsed.hashes ?? {}), project: null } };
            const h = createHash('sha256').update(JSON.stringify(cloned)).digest('hex');
            fileEntries.push(`${rel}:${h}`);
          } catch {
            const h = createHash('sha256').update(readFileSync(full)).digest('hex');
            fileEntries.push(`${rel}:${h}`);
          }
        } else {
          const h = createHash('sha256').update(readFileSync(full)).digest('hex');
          fileEntries.push(`${rel}:${h}`);
        }
      }
    }
  }

  walk(absRoot);
  fileEntries.sort();
  return digest(JSON.stringify(fileEntries));
}

export function buildV4EntryJsx({ width, height, fps, totalFrames, hasAudio, audioStaticRel = 'audio/mix.wav', sceneImport = './Scene.jsx' }) {
  return `import React, { useEffect, useState } from 'react';
import { Composition, registerRoot, useCurrentFrame${hasAudio ? ', Audio, staticFile' : ''} } from 'remotion';
import Scene from '${sceneImport}';
import direction from './v4-direction.json';
import { createV4ClockView, createV4Hooks } from './v4-runtime.js';

function RootComposition() {
  const remotionFrame = useCurrentFrame();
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
  const clock = createV4ClockView(direction.timeline, frame);
  const c2v = createV4Hooks(frame);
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
      data-c2v-beat-intent={clock.beatIntent}
      style={{ position: 'relative', width: ${width}, height: ${height}, overflow: 'hidden', background: '#000' }}
    >
      ${hasAudio ? `<Audio src={staticFile('${audioStaticRel}')} />` : ''}
      <Scene
        frame={frame}
        clock={clock}
        beat={clock.beat}
        plan={direction.plan}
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

export function packageV4Project({
  srcFiles, // directory path OR { 'Scene.jsx': '...', ... }
  outDir,
  plan,
  timeline,
  audioManifest,
  wavBuffers = {},
  includeOptionalLibs = true,
}) {
  mkdirSync(outDir, { recursive: true });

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
          if (rel === 'entry.jsx' || rel === 'v4-direction.json' || rel === 'v4-runtime.js' || BUILTIN_LIB_FILES.has(rel)) continue;
          if (rel.startsWith('public/') || (!SOURCE_EXTS.has(extname(rel)) && extname(rel) !== '.json' && extname(rel) !== '.css')) {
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
    throw new Error('V4_MISSING_SCENE: Modular project must contain Scene.jsx or Scene.tsx exporting default function Scene');
  }

  const astAudit = auditV4DeterminismFirewall(userFileMap, {
    disallowRawUseCurrentFrame: Boolean(plan?.delivery?.seamlessLoop),
  });
  if (!astAudit.ok) {
    return { ok: false, stage: 'determinism_firewall', astAudit, outDir };
  }

  // Clean stale packaged files when re-packaging into an existing target directory (never wipe in-place srcDir!)
  const absOut = resolve(outDir);
  const absSrc = typeof srcFiles === 'string' ? resolve(srcFiles) : null;
  if (existsSync(absOut) && absSrc !== absOut) {
    for (const ent of readdirSync(absOut)) {
      if (ent === 'node_modules' || ent.startsWith('.')) continue;
      rmSync(join(absOut, ent), { recursive: true, force: true });
    }
  }
  mkdirSync(absOut, { recursive: true });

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

  writeFileSync(join(outDir, 'v4-runtime.js'), readFileSync(join(THIS_DIR, 'runtime.mjs'), 'utf8'), 'utf8');

  if (includeOptionalLibs) {
    const libDir = join(outDir, 'lib');
    mkdirSync(libDir, { recursive: true });
    const compilePath = join(RIG_DIR, 'compile.mjs');
    const threePath = join(RIG_DIR, 'three-stage.mjs');
    if (existsSync(compilePath)) writeFileSync(join(libDir, 'rig-solve.js'), readFileSync(compilePath, 'utf8'), 'utf8');
    if (existsSync(threePath)) writeFileSync(join(libDir, 'rig-three.js'), readFileSync(threePath, 'utf8'), 'utf8');
  }

  for (const [rel, buf] of Object.entries(wavBuffers)) {
    if (!Buffer.isBuffer(buf)) continue;
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
  }

  const width = Number(plan.delivery.width);
  const height = Number(plan.delivery.height);
  const fps = Number(timeline.fps ?? plan.delivery.fps ?? 30);
  const totalFrames = Number(timeline.totalFrames);
  const mixRel = audioManifest?.mixPath || 'public/audio/mix.wav';
  const audioExistsInOut = existsSync(join(outDir, mixRel)) || Boolean(wavBuffers[mixRel]);
  const hasAudio = Boolean(audioManifest?.active && audioExistsInOut);
  const audioStaticRel = mixRel.replace(/^public\//, '');

  const planHash = digest(JSON.stringify(plan));
  const timelineHash = digest(JSON.stringify(timeline));
  const sortedUserHashes = Object.fromEntries(Object.keys(fileHashes).sort().map(k => [k, fileHashes[k]]));

  const direction = {
    version: 'c2v-v4-direction',
    plan,
    timeline,
    audioManifest: audioManifest ?? { active: false, mode: 'silent' },
    hashes: {
      project: null,
      plan: planHash,
      timeline: timelineHash,
      userFiles: sortedUserHashes,
    },
  };
  writeFileSync(join(outDir, 'v4-direction.json'), JSON.stringify(direction, null, 2), 'utf8');

  const sceneImport = userFileMap['Scene.jsx'] ? './Scene.jsx' : './Scene.tsx';
  writeFileSync(join(outDir, 'entry.jsx'), buildV4EntryJsx({ width, height, fps, totalFrames, hasAudio, audioStaticRel, sceneImport }), 'utf8');

  // Compute canonical content hash across ALL live files (including public/ assets, mix.wav, entry.jsx, direction)
  const projectHash = computeLivePackagedHash(outDir);
  direction.hashes.project = projectHash;
  writeFileSync(join(outDir, 'v4-direction.json'), JSON.stringify(direction, null, 2), 'utf8');

  const projectJson = {
    version: 'c2v-project-v4.1',
    engine: plan.engine ?? 'auto',
    compositionId: 'Main',
    entry: 'entry.jsx',
    projectHash,
    width,
    height,
    fps,
    durationInFrames: totalFrames,
    hasAudio,
    userFiles: Object.keys(userFileMap).sort(),
  };
  writeFileSync(join(outDir, 'project.json'), JSON.stringify(projectJson, null, 2), 'utf8');

  return { ok: true, outDir, projectHash, project: projectJson, astAudit };
}
