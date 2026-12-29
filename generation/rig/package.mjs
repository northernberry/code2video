// Thin packaging wrapper for the Layer 1 (storyboard) + Layer 2 (rig + optional audio) + Layer 3 (Route A Scene.jsx) pipeline.
// Produces standard project.json, entry.jsx (passing frame, beat, style, rig, and independent read-only audio prop),
// unified direction.json with SHA-256 hashes, and optional generatedAssets binary channel (public/audio/*.wav) strictly
// separated from frozen task-owner brief.assets.

import { readFileSync } from 'node:fs';
import { digest } from '../../src/contracts.mjs';
import { publicAuthorBrief, checkAuthorResponse } from '../../src/author.mjs';
import { checkStoryboard, auditRigAgainstStoryboard } from './storyboard.mjs';
import { compileRig } from './compile.mjs';
import { DEFAULT_ENGINE, getEngineAdapter, resolveEngine } from './engines/index.mjs';
import {
  AUDIO_EVENT_PREFIX,
  compileAudioPlan,
  deriveAudioPlan,
  expectedAudioAnchorEvents,
  hasStoryboardAudio,
  mixAudioPlan,
  validateAudioPlan,
} from './audio.mjs';

function pkgError(code, message, detail = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.detail = detail;
  return err;
}

export function rigProjectFiles(brief, storyboard, rigPlan, sceneCode, options = {}) {
  const opts = options ?? {};
  const audioActive = hasStoryboardAudio(storyboard);
  if (audioActive && (brief?.requirements ?? []).some(r => r?.rule?.type === 'audio_clip')) {
    throw pkgError(
      'C2V_AUDIO_CLIP_RULE_UNSUPPORTED',
      'v0.1 single-mix rig audio pipeline does not support individual audio_clip contract rules'
    );
  }
  checkStoryboard(brief, storyboard);
  const compiled = compileRig(rigPlan);
  auditRigAgainstStoryboard(storyboard, rigPlan, compiled);
  if (typeof sceneCode !== 'string' || !sceneCode.trim()) {
    throw new Error('Missing trusted scene');
  }

  const { width, height, fps, frame_count: frames } = brief.delivery;
  const engine = resolveEngine(opts.engine ?? storyboard.engine ?? DEFAULT_ENGINE);
  const engineAdapter = getEngineAdapter(engine);
  const compileSrc = readFileSync(new URL('./compile.mjs', import.meta.url), 'utf8');
  const wrappersSrc = readFileSync(new URL('./wrappers.mjs', import.meta.url), 'utf8');
  const engineRuntimeSrc = engineAdapter.runtimeFile
    ? readFileSync(engineAdapter.runtimeFile.sourcePath, 'utf8')
    : null;
  const publicBrief = publicAuthorBrief(brief);

  const briefJson = JSON.stringify(publicBrief);
  const storyboardJson = JSON.stringify(storyboard);
  const rigPlanJson = JSON.stringify(rigPlan);

  const hashes = {
    brief: digest(briefJson),
    storyboard: digest(storyboardJson),
    rigPlan: digest(rigPlanJson),
    compiler: digest(compileSrc),
    wrappers: digest(wrappersSrc),
    ...(engineAdapter.runtimeFile && engineRuntimeSrc !== null
      ? { [engineAdapter.runtimeFile.hashKey]: digest(engineRuntimeSrc) }
      : {}),
  };

  let audioSection = null;
  let audioCompilerSrc = null;
  let generatedAssets = null;
  let audioMix = null;
  let compiledAudio = null;

  if (audioActive) {
    const { audioManifest, audioPlan: rawAudioPlan, sourceBuffers } = opts;
    if (!audioManifest || !sourceBuffers) {
      throw pkgError('C2V_AUDIO_PACK_MISSING', 'Audio-active storyboard requires audioManifest and sourceBuffers in rigProjectFiles options');
    }
    // Verify materialized aud_* events in rigPlan match audioManifest identically
    const expectedAnchors = expectedAudioAnchorEvents(audioManifest);
    const actualAudEvents = (rigPlan.events ?? []).filter(ev => typeof ev.id === 'string' && ev.id.startsWith(AUDIO_EVENT_PREFIX));
    const expectedMap = new Map(expectedAnchors.map(a => [a.id, a.at]));
    if (actualAudEvents.length !== expectedAnchors.length ||
        actualAudEvents.some(ev => !expectedMap.has(ev.id) || ev.at !== expectedMap.get(ev.id))) {
      throw pkgError(
        'C2V_AUDIO_ANCHOR_MISMATCH',
        'rigPlan aud_* events must be materialized via bindAudioEvents(rigPlan, audioManifest) before packaging'
      );
    }

    const audioPlan = rawAudioPlan ?? deriveAudioPlan(storyboard, rigPlan, audioManifest, opts.audioOverrides);
    validateAudioPlan(storyboard, rigPlan, audioPlan, audioManifest);
    compiledAudio = compileAudioPlan(compiled, audioPlan, audioManifest, storyboard.beats);
    audioMix = mixAudioPlan(compiledAudio, audioManifest, sourceBuffers);
    audioCompilerSrc = readFileSync(new URL('./audio.mjs', import.meta.url), 'utf8');

    // Separate binary generatedAssets channel (strict path mutual exclusion with brief.assets!)
    const frozenPaths = new Set((brief.assets ?? []).map(a => a.path));
    generatedAssets = {};
    for (const asset of Object.values(audioManifest.assets ?? {})) {
      const buf = sourceBuffers[asset.publicPath] ?? sourceBuffers[asset.source] ?? sourceBuffers[asset.id];
      if (!Buffer.isBuffer(buf)) {
        throw pkgError('C2V_AUDIO_BUFFER_MISSING', `Missing source buffer for "${asset.id}" (${asset.publicPath})`);
      }
      if (digest(buf) !== asset.sha256) {
        throw pkgError('C2V_AUDIO_HASH_MISMATCH', `Source buffer SHA-256 mismatch for "${asset.id}"`);
      }
      if (frozenPaths.has(asset.source) || frozenPaths.has(asset.publicPath)) {
        throw pkgError('C2V_AUDIO_ASSET_COLLISION', `Generated asset collides with frozen brief.assets: ${asset.source}`);
      }
      generatedAssets[asset.publicPath] = buf;
    }
    if (frozenPaths.has(audioMix.mixRelPath) || frozenPaths.has(audioMix.mixPublicPath)) {
      throw pkgError('C2V_AUDIO_ASSET_COLLISION', `Generated mix collides with frozen brief.assets: ${audioMix.mixRelPath}`);
    }
    generatedAssets[audioMix.mixPublicPath] = audioMix.mixWav;

    hashes.audioManifest = digest(JSON.stringify(audioManifest));
    hashes.audioPlan = digest(JSON.stringify(audioPlan));
    hashes.audioCompiler = digest(audioCompilerSrc);
    hashes.mixWav = audioMix.mixSha256;

    audioSection = {
      audioManifest,
      audioPlan,
      compiledAudioReceipt: {
        receiptOnly: true,
        note: 'Receipt only — verifier must independently recompute audioPlan and mix from rigPlan, audioManifest, and audio.mjs.',
        mixSource: audioMix.mixRelPath,
        mixPublicPath: audioMix.mixPublicPath,
        mixSha256: audioMix.mixSha256,
        totalSamples: audioMix.totalSamples,
        events: { ...compiledAudio.events },
        clips: compiledAudio.clips.map(c => ({
          id: c.id,
          cueId: c.cueId,
          bus: c.bus,
          assetId: c.assetId,
          masterIn: c.masterIn,
          masterOut: c.masterOut,
          durationFrames: c.durationFrames,
        })),
        stats: audioMix.stats,
      },
    };
  }

  // Optional preloaded 3D GLB binary assets declared in rigPlan.assets (trusted runtime preload, SHA-256 verified)
  let glbManifest = null;
  if (Array.isArray(rigPlan?.assets) && rigPlan.assets.length > 0) {
    const glbBuffers = opts.glbBuffers ?? {};
    const frozenPaths = new Set((brief.assets ?? []).map(a => a.path));
    if (!generatedAssets) generatedAssets = {};
    glbManifest = {};
    for (const a of rigPlan.assets) {
      const publicPath = a.path.startsWith('public/') ? a.path : `public/${a.path}`;
      const relPath = a.path.startsWith('public/') ? a.path.slice(7) : a.path;
      const buf = glbBuffers[a.id] ?? glbBuffers[relPath] ?? glbBuffers[publicPath];
      if (!Buffer.isBuffer(buf)) {
        throw pkgError('C2V_GLB_BUFFER_MISSING', `Missing binary buffer for GLB asset "${a.id}" (${relPath})`);
      }
      if (frozenPaths.has(relPath) || frozenPaths.has(publicPath)) {
        throw pkgError('C2V_GLB_ASSET_COLLISION', `GLB asset "${a.id}" collides with frozen brief.assets: ${relPath}`);
      }
      const sha = digest(buf);
      generatedAssets[publicPath] = buf;
      glbManifest[a.id] = { id: a.id, path: relPath, publicPath, bytes: buf.length, sha256: sha };
    }
    hashes.glbAssets = digest(JSON.stringify(glbManifest));
  }

  const direction = {
    version: 'rig-direction-v1',
    ...(engine !== DEFAULT_ENGINE ? { engine } : {}),
    brief: publicBrief,
    storyboard,
    rigPlan,
    ...(audioSection ?? {}),
    ...(glbManifest ? { glbManifest } : {}),
    hashes,
    compiledEvents: {
      receiptOnly: true,
      note: 'Receipt only — verifier must independently recompute events from rigPlan and compiler.',
      events: { ...compiled.events },
    },
    ...(compiled.hasEditorial
      ? {
          editorialReceipt: {
            receiptOnly: true,
            worldFrames: compiled.worldFrames,
            editFrames: compiled.frames,
            cutFrames: [...compiled.editorial.cutFrames],
            freezeRanges: compiled.editorial.freezeRanges.map(r => [...r]),
            worldEvents: { ...compiled.worldEvents },
          },
        }
      : {}),
  };

  const spec = { id: 'FirstDraft', width, height, fps, durationInFrames: frames };
  let entry;
  if (!audioActive) {
    // 100% bit-identical to pre-audio silent entry.jsx
    entry =
      "import React from 'react';\n" +
      "import { registerRoot, Composition, useCurrentFrame } from 'remotion';\n" +
      "import { compileRig } from './rig-compile.js';\n" +
      "import Scene from './Scene.jsx';\n" +
      "import direction from './direction.json';\n" +
      `const spec = ${JSON.stringify(spec)};\n` +
      'const sampleRig = compileRig(direction.rigPlan);\n' +
      'function Draft() {\n' +
      '  const frame = useCurrentFrame();\n' +
      '  const beat = direction.storyboard.beats.find(b => frame >= b.start && frame < b.end);\n' +
      '  return <Scene frame={frame} beat={beat} style={direction.storyboard.style} rig={sampleRig(frame)} />;\n' +
      '}\n' +
      'registerRoot(() => <Composition {...spec} component={Draft} />);\n';
  } else {
    // Inline mix source & compact audio envelope directly as immutable literals inside entry.jsx
    // (cannot be mutated by Scene.jsx importing shared direction.json).
    const schedById = new Map((opts.audioManifest?.narrationSchedule ?? []).map(n => [n.id, n]));
    const wordSpans = [];
    for (const c of compiledAudio.clips) {
      if (c.bus !== 'narration') continue;
      const sched = schedById.get(c.cueId);
      if (!Array.isArray(sched?.words) || sched.words.length === 0) continue;
      const shift = c.masterIn - (sched.masterIn ?? c.masterIn);
      for (const w of sched.words) {
        wordSpans.push({
          cueId: c.cueId,
          index: w.index,
          text: w.text,
          startFrame: w.startFrame + shift,
          endFrame: w.endFrame + shift,
        });
      }
    }
    const inlineAudioMeta = {
      mixSrc: audioMix.mixRelPath,
      frames,
      events: compiledAudio.events,
      clips: compiledAudio.clips.map(c => ({
        cueId: c.cueId,
        bus: c.bus,
        masterIn: c.masterIn,
        masterOut: c.masterOut,
      })),
      ...(wordSpans.length ? { words: wordSpans } : {}),
      envelopeBase64: audioMix.envelopeBase64,
    };
    entry =
      "import React from 'react';\n" +
      "import { registerRoot, Composition, useCurrentFrame, Audio, staticFile } from 'remotion';\n" +
      "import { compileRig } from './rig-compile.js';\n" +
      "import Scene from './Scene.jsx';\n" +
      "import direction from './direction.json';\n" +
      `const spec = ${JSON.stringify(spec)};\n` +
      `const AUDIO_META = Object.freeze(${JSON.stringify(inlineAudioMeta)});\n` +
      'const _envRaw = (() => {\n' +
      '  const b = atob(AUDIO_META.envelopeBase64);\n' +
      '  const u = new Uint8Array(b.length);\n' +
      '  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);\n' +
      '  return u;\n' +
      '})();\n' +
      'function readAudioFrame(frame) {\n' +
      '  const f = Math.max(0, Math.min(AUDIO_META.frames - 1, frame));\n' +
      '  const d = (idx) => { const x = _envRaw[f * 4 + idx] / 255; return +(x * x).toFixed(4); };\n' +
      '  const activeCues = [];\n' +
      '  let speaking = false;\n' +
      '  for (const c of AUDIO_META.clips) {\n' +
      '    if (f >= c.masterIn && f < c.masterOut) {\n' +
      '      activeCues.push(c.cueId);\n' +
      '      if (c.bus === "narration") speaking = true;\n' +
      '    }\n' +
      '  }\n' +
      '  let activeWord = null;\n' +
      '  if (Array.isArray(AUDIO_META.words)) {\n' +
      '    for (const w of AUDIO_META.words) {\n' +
      '      if (f >= w.startFrame && f < w.endFrame) { activeWord = w; break; }\n' +
      '    }\n' +
      '  }\n' +
      '  return Object.freeze({\n' +
      '    rms: d(0),\n' +
      '    busRms: Object.freeze({ narration: d(1), sfx: d(2), bgm: d(3) }),\n' +
      '    speaking,\n' +
      '    activeCues: Object.freeze(activeCues),\n' +
      '    activeWord,\n' +
      '    words: AUDIO_META.words ?? Object.freeze([]),\n' +
      '    events: AUDIO_META.events,\n' +
      '  });\n' +
      '}\n' +
      'const sampleRig = compileRig(direction.rigPlan);\n' +
      'function Draft() {\n' +
      '  const frame = useCurrentFrame();\n' +
      '  const beat = direction.storyboard.beats.find(b => frame >= b.start && frame < b.end);\n' +
      '  return (\n' +
      '    <>\n' +
      '      <Scene frame={frame} beat={beat} style={direction.storyboard.style} rig={sampleRig(frame)} audio={readAudioFrame(frame)} />\n' +
      '      <Audio src={staticFile(AUDIO_META.mixSrc)} volume={1} />\n' +
      '    </>\n' +
      '  );\n' +
      '}\n' +
      'registerRoot(() => <Composition {...spec} component={Draft} />);\n';
  }

  const files = {
    'entry.jsx': entry,
    'Scene.jsx': sceneCode,
    'direction.json': JSON.stringify(direction),
    'rig-compile.js': compileSrc,
    'rig-wrappers.js': wrappersSrc,
    ...(engineAdapter.runtimeFile && engineRuntimeSrc !== null
      ? { [engineAdapter.runtimeFile.fileName]: engineRuntimeSrc }
      : {}),
    ...(audioCompilerSrc ? { 'rig-audio.js': audioCompilerSrc } : {}),
  };

  return {
    project: {
      version: 1,
      entry: 'entry.jsx',
      composition: 'FirstDraft',
      ...(brief.assets?.length || (generatedAssets && Object.keys(generatedAssets).length) ? { publicDir: 'public' } : {}),
    },
    files,
    ...(generatedAssets ? { generatedAssets } : {}),
    ...(audioMix ? { audioMix } : {}),
    editable: ['Scene.jsx'],
  };
}

// Only the task owner supplies executable requirements.
// Open creative briefs use rigProjectFiles without constructing a verifier contract.
export function packageRigScene(brief, storyboard, rigPlan, sceneCode, options = {}) {
  const { width, height, fps, frame_count: frames } = brief.delivery;
  const rules = brief.requirements ?? [];
  if (!rules.length) throw new Error('No approved rules: cannot issue a contract');
  const objects = rules
    .filter(r => ['visible_interval', 'visible_windows'].includes(r.rule.type))
    .map(r => r.rule.id);
  const packed = rigProjectFiles(brief, storyboard, rigPlan, sceneCode, options);
  const response = {
    project: packed.project,
    files: packed.files,
    editable: packed.editable,
    coverage: Object.fromEntries(rules.map((r, i) => [r.id, i])),
    contract: {
      version: '0.1-frame',
      master_clock: { fps, frames },
      stage: { width, height },
      objects,
      constraints: rules.map(r => r.rule),
      declared_overlaps: brief.declared_overlaps ?? [],
    },
  };
  checkAuthorResponse(brief, response);
  return {
    ...response,
    ...(packed.generatedAssets ? { generatedAssets: packed.generatedAssets } : {}),
    ...(packed.audioMix ? { audioMix: packed.audioMix } : {}),
  };
}
