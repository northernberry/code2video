// Step 3: Scope-Locked Causal Surgical Editing Engine & Differential Edit Verification (V-Edit).
// Generalizes V3 L3-only repair into a unified, cryptographically scope-locked editing paradigm across:
//   - L3_visual        (mutable: Scene.jsx only; locked: brief, storyboard, rigPlan, audioManifest, audioPlan, mixWav)
//   - L2_rig           (mutable: rigPlan only; locked: brief, storyboard, audioManifest, Scene.jsx [0 bytes touched!])
//   - L2_audio         (mutable: audioOverrides / sfxPresets / narrationText; locked: brief, non-audio rigPlan, Scene.jsx)
//   - L1_copy_style    (mutable: storyboard style & beat copy; locked: brief, projectStoryboardForL2, rigPlan, audio, Scene.jsx)
//   - Compound scopes  (L2_rig+L2_audio, L2_rig+L3_visual, L2_audio+L3_visual, L2_rig+L2_audio+L3_visual)
//
// Zero modifications to compile.mjs or package.mjs; never mutates baseProjectDir.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { digest } from '../../src/contracts.mjs';
import { compileRig, diagnoseRig } from './compile.mjs';
import { auditRigAgainstStoryboard, projectStoryboardForL2 } from './storyboard.mjs';
import {
  AUDIO_EVENT_PREFIX,
  assertNoHandDeclaredAudioEvents,
  bindAudioEvents,
  compileAudioPlan,
  deriveAudioPlan,
  hasStoryboardAudio,
  mixAudioPlan,
  validateAudioPlan,
} from './audio.mjs';
import {
  AUDIO_ASSET_VERSION,
  measureCanonicalWav,
  resolveAudioManifest,
  synthesizePreset,
} from './audio-assets.mjs';
import { rigProjectFiles } from './package.mjs';
import {
  openProjectCaptureSession,
  resolveChromePath,
  runV1Verification,
  verifyV1Integrity,
} from './verify/v1-whitebox.mjs';

export const EDIT_SCOPES = Object.freeze({
  L3_visual: Object.freeze({
    mutable: Object.freeze(['sceneCode']),
    locked: Object.freeze(['brief', 'storyboard', 'rigPlan', 'audioManifest', 'audioPlan', 'mixWav']),
  }),
  L2_rig: Object.freeze({
    mutable: Object.freeze(['rigPatch']),
    locked: Object.freeze(['brief', 'storyboard', 'audioManifest', 'scene']),
  }),
  L2_audio: Object.freeze({
    mutable: Object.freeze(['audioOverrides', 'sfxPresets', 'narrationText']),
    locked: Object.freeze(['brief', 'rigPlanNonAudio', 'scene']),
  }),
  L1_copy_style: Object.freeze({
    mutable: Object.freeze(['storyboardCopyStyle']),
    locked: Object.freeze(['brief', 'l2Projection', 'rigPlan', 'audioManifest', 'audioPlan', 'mixWav', 'scene']),
  }),
  'L2_rig+L2_audio': Object.freeze({
    mutable: Object.freeze(['rigPatch', 'audioOverrides', 'sfxPresets', 'narrationText']),
    locked: Object.freeze(['brief', 'scene']),
  }),
  'L2_rig+L3_visual': Object.freeze({
    mutable: Object.freeze(['rigPatch', 'sceneCode']),
    locked: Object.freeze(['brief', 'storyboard', 'audioManifest']),
  }),
  'L2_audio+L3_visual': Object.freeze({
    mutable: Object.freeze(['audioOverrides', 'sfxPresets', 'narrationText', 'sceneCode']),
    locked: Object.freeze(['brief', 'rigPlanNonAudio']),
  }),
  L2_editorial: Object.freeze({
    mutable: Object.freeze(['editorialPatch']),
    locked: Object.freeze(['brief', 'storyboard', 'rigPlanWorld', 'audioManifest', 'scene']),
  }),
  'L2_editorial+L2_audio': Object.freeze({
    mutable: Object.freeze(['editorialPatch', 'audioOverrides', 'sfxPresets', 'narrationText']),
    locked: Object.freeze(['brief', 'rigPlanWorld', 'scene']),
  }),
  'L2_editorial+L3_visual': Object.freeze({
    mutable: Object.freeze(['editorialPatch', 'sceneCode']),
    locked: Object.freeze(['brief', 'storyboard', 'rigPlanWorld', 'audioManifest']),
  }),
  'L2_rig+L2_audio+L3_visual': Object.freeze({
    mutable: Object.freeze(['rigPatch', 'editorialPatch', 'audioOverrides', 'sfxPresets', 'narrationText', 'sceneCode']),
    locked: Object.freeze(['brief']),
  }),
});

const PATCH_PAYLOAD_KEYS = ['rigPatch', 'editorialPatch', 'audioOverrides', 'sfxPresets', 'narrationText', 'storyboardCopyStyle', 'sceneCode'];
const SAFE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function editError(code, message, detail = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.detail = detail;
  return err;
}

function stripAudioEvents(rigPlan) {
  const cloned = structuredClone(rigPlan);
  cloned.events = (cloned.events ?? []).filter(
    ev => !(typeof ev?.id === 'string' && ev.id.startsWith(AUDIO_EVENT_PREFIX))
  );
  return cloned;
}

function loadSourceBuffersFromProject(projectDir, audioManifest) {
  const out = {};
  if (!audioManifest?.assets) return out;
  for (const asset of Object.values(audioManifest.assets)) {
    const full = join(projectDir, asset.publicPath);
    if (!existsSync(full)) {
      throw editError('V3_EDIT_ASSET_MISSING', `Missing packaged audio asset on disk: ${asset.publicPath}`, {
        assetId: asset.id,
        publicPath: asset.publicPath,
      });
    }
    const buf = readFileSync(full);
    out[asset.publicPath] = buf;
    out[asset.source] = buf;
    out[asset.id] = buf;
  }
  return out;
}

function hashDirectory(rootDir) {
  const out = {};
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = relative(rootDir, full).split(sep).join('/');
        out[rel] = digest(readFileSync(full));
      }
    }
  }
  walk(rootDir);
  return out;
}

function loadGlbBuffersFromProject(projectDir, glbManifest) {
  const out = {};
  if (!glbManifest || typeof glbManifest !== 'object') return out;
  for (const meta of Object.values(glbManifest)) {
    const full = join(projectDir, meta.publicPath);
    if (!existsSync(full)) {
      throw editError('V3_EDIT_ASSET_MISSING', `Missing packaged GLB asset on disk: ${meta.publicPath}`, {
        assetId: meta.id,
        publicPath: meta.publicPath,
      });
    }
    const buf = readFileSync(full);
    out[meta.id] = buf;
    out[meta.path] = buf;
    out[meta.publicPath] = buf;
  }
  return out;
}

function stripEditorial(rigPlan) {
  const cloned = structuredClone(rigPlan);
  delete cloned.editorial;
  return cloned;
}

function computeArtifactFingerprints(direction, sceneCode) {
  const nonAudioRig = direction?.rigPlan ? stripAudioEvents(direction.rigPlan) : null;
  const worldRig = nonAudioRig ? stripEditorial(nonAudioRig) : null;
  const l2Proj = direction?.storyboard ? projectStoryboardForL2(direction.storyboard) : null;
  return {
    brief: direction?.brief ? digest(JSON.stringify(direction.brief)) : null,
    storyboard: direction?.storyboard ? digest(JSON.stringify(direction.storyboard)) : null,
    l2Projection: l2Proj ? digest(JSON.stringify(l2Proj)) : null,
    rigPlan: direction?.rigPlan ? digest(JSON.stringify(direction.rigPlan)) : null,
    rigPlanNonAudio: nonAudioRig ? digest(JSON.stringify(nonAudioRig)) : null,
    rigPlanWorld: worldRig ? digest(JSON.stringify(worldRig)) : null,
    audioManifest: direction?.audioManifest ? digest(JSON.stringify(direction.audioManifest)) : null,
    audioPlan: direction?.audioPlan ? digest(JSON.stringify(direction.audioPlan)) : null,
    mixWav: direction?.hashes?.mixWav ?? null,
    scene: typeof sceneCode === 'string' ? digest(sceneCode) : null,
  };
}

// ============================================================================
// 1. Project Edit Inspection Manifest (Read-Only View for Surgical Edit Planner)
// ============================================================================
export function inspectProjectForEdit(projectDir) {
  const integrity = verifyV1Integrity(projectDir);
  if (!integrity.ok) {
    throw editError(
      'V3_EDIT_INVALID_BASE',
      `Base project failed V1 integrity check (${integrity.diagnostics.length} issue(s))`,
      { diagnostics: integrity.diagnostics }
    );
  }
  const { direction, compiled } = integrity;
  const sceneCode = readFileSync(join(projectDir, 'Scene.jsx'), 'utf8');
  const rawRig = stripAudioEvents(direction.rigPlan);

  let audioSummary = null;
  if (direction.audioManifest && direction.audioPlan) {
    const compiledAudio = compileAudioPlan(compiled, direction.audioPlan, direction.audioManifest, direction.storyboard.beats);
    audioSummary = {
      narrationSchedule: direction.audioManifest.narrationSchedule,
      bgm: direction.storyboard.audio?.bgm ?? null,
      clips: compiledAudio.clips.map(c => ({
        id: c.id,
        cueId: c.cueId,
        bus: c.bus,
        assetId: c.assetId,
        trigger: c.trigger,
        masterIn: c.masterIn,
        masterOut: c.masterOut,
        durationFrames: c.durationFrames,
        gainDb: c.gainDb,
        preset: direction.audioManifest.assets?.[c.assetId]?.provenance?.preset ?? null,
      })),
    };
  }

  return {
    version: 'c2v-edit-manifest-v1',
    engine: direction.engine ?? 'svg',
    clock: {
      fps: direction.brief.delivery.fps,
      frames: direction.brief.delivery.frame_count,
      durationSec: +(direction.brief.delivery.frame_count / direction.brief.delivery.fps).toFixed(2),
    },
    brief: direction.brief.brief,
    beats: (direction.storyboard.beats ?? []).map(b => ({
      id: b.id,
      start: b.start,
      end: b.end,
      copy: b.copy ?? '',
      narration: b.narration ?? null,
      events: b.events ?? [],
      present: b.present ?? [],
    })),
    style: direction.storyboard.style ?? null,
    rig: {
      entities: (rawRig.entities ?? []).map(e => ({
        id: e.id,
        rest: e.rest,
        x: e.x,
        y: e.y,
        z: e.z ?? 0,
        rotX: e.rotX ?? 0,
        rotY: e.rotY ?? 0,
        rotation: e.rotation ?? 0,
        visible: e.visible !== false,
        state: e.state ?? null,
      })),
      drivers: rawRig.drivers ?? [],
      relations: rawRig.relations ?? [],
      events: rawRig.events ?? [],
      compiledEvents: { ...compiled.events },
      camera: rawRig.camera ?? null,
      editorial: rawRig.editorial ?? null,
    },
    audio: audioSummary,
    sceneStats: {
      lines: sceneCode.split('\n').length,
      bytes: Buffer.byteLength(sceneCode, 'utf8'),
      sha256: digest(sceneCode),
    },
    editableScopes: Object.keys(EDIT_SCOPES),
  };
}

// ============================================================================
// 2. Declarative ID-Keyed Patch Appliers (Zero Fragile Array Indices)
// ============================================================================
function patchByIdList(list, mapPatch, idField = 'id') {
  if (!mapPatch || typeof mapPatch !== 'object') return list;
  const out = structuredClone(list ?? []);
  const byId = new Map(out.map((item, idx) => [item[idField], idx]));
  for (const [id, patch] of Object.entries(mapPatch)) {
    if (!patch || typeof patch !== 'object') continue;
    if (patch._delete === true) {
      if (byId.has(id)) {
        out[byId.get(id)] = null;
        byId.delete(id);
      }
      continue;
    }
    const cleanPatch = { ...patch };
    delete cleanPatch._delete;
    if (byId.has(id)) {
      const idx = byId.get(id);
      const cur = out[idx];
      const merged = { ...cur, ...cleanPatch };
      // Deep-merge nested rest / anchors maps when patched
      if (cleanPatch.rest && cur.rest) merged.rest = { ...cur.rest, ...cleanPatch.rest };
      if (cleanPatch.anchors && cur.anchors) merged.anchors = { ...cur.anchors, ...cleanPatch.anchors };
      // Allow explicit field removal with null on optional keys like stopEvent/easing
      for (const [k, v] of Object.entries(cleanPatch)) {
        if (v === null && (k === 'stopEvent' || k === 'startEvent' || k === 'easing' || k === 'offset')) {
          delete merged[k];
        }
      }
      out[idx] = merged;
    } else {
      out.push({ [idField]: id, ...cleanPatch });
      byId.set(id, out.length - 1);
    }
  }
  return out.filter(Boolean);
}

export function applyRigPatch(baseRawRig, rigPatch) {
  const next = structuredClone(baseRawRig);
  if (!rigPatch || typeof rigPatch !== 'object') return next;
  if (rigPatch.entities) next.entities = patchByIdList(next.entities, rigPatch.entities);
  if (rigPatch.drivers) next.drivers = patchByIdList(next.drivers, rigPatch.drivers);
  if (rigPatch.relations) next.relations = patchByIdList(next.relations, rigPatch.relations);
  if (rigPatch.events) next.events = patchByIdList(next.events, rigPatch.events);
  if (Array.isArray(rigPatch.stateChanges)) {
    next.stateChanges = structuredClone(rigPatch.stateChanges);
  } else if (rigPatch.stateChanges && Array.isArray(rigPatch.stateChanges.append)) {
    next.stateChanges = [...(next.stateChanges ?? []), ...structuredClone(rigPatch.stateChanges.append)];
  }
  if (rigPatch.camera && typeof rigPatch.camera === 'object') {
    const cam = structuredClone(next.camera ?? {});
    const { drivers: camDrvPatch, ...camScalars } = rigPatch.camera;
    Object.assign(cam, structuredClone(camScalars));
    if (camDrvPatch) {
      cam.drivers = Array.isArray(camDrvPatch)
        ? structuredClone(camDrvPatch)
        : patchByIdList(cam.drivers ?? [], camDrvPatch);
    }
    next.camera = cam;
  }
  if (rigPatch.editorial !== undefined) {
    next.editorial = rigPatch.editorial === null ? undefined : structuredClone(rigPatch.editorial);
    if (next.editorial === undefined) delete next.editorial;
  }
  assertNoHandDeclaredAudioEvents(next);
  return next;
}

export function applyEditorialPatch(baseRawRig, editorialPatch) {
  const next = structuredClone(baseRawRig);
  if (editorialPatch === null) {
    delete next.editorial;
    return next;
  }
  if (!editorialPatch || typeof editorialPatch !== 'object') return next;
  if (editorialPatch._replace === true) {
    const clean = structuredClone(editorialPatch);
    delete clean._replace;
    next.editorial = clean;
    return next;
  }
  const ed = structuredClone(next.editorial ?? {});
  if (editorialPatch.worldFrames !== undefined) ed.worldFrames = editorialPatch.worldFrames;
  if (editorialPatch.cameras && typeof editorialPatch.cameras === 'object') {
    ed.cameras = structuredClone(ed.cameras ?? {});
    for (const [cid, cPatch] of Object.entries(editorialPatch.cameras)) {
      if (cPatch === null || cPatch?._delete === true) {
        delete ed.cameras[cid];
      } else {
        const cur = ed.cameras[cid] ?? {};
        const { drivers: drvPatch, ...rest } = cPatch;
        const merged = { ...cur, ...structuredClone(rest) };
        if (drvPatch !== undefined) {
          merged.drivers = Array.isArray(drvPatch)
            ? structuredClone(drvPatch)
            : patchByIdList(cur.drivers ?? [], drvPatch);
        }
        ed.cameras[cid] = merged;
      }
    }
  }
  if (Array.isArray(editorialPatch.shots)) {
    ed.shots = structuredClone(editorialPatch.shots);
  } else if (editorialPatch.shots && typeof editorialPatch.shots === 'object') {
    ed.shots = patchByIdList(ed.shots ?? [], editorialPatch.shots);
  }
  next.editorial = ed;
  return next;
}

export function applyScenePatch(baseSceneCode, scenePatch) {
  if (typeof scenePatch === 'string') return scenePatch;
  if (!scenePatch || typeof scenePatch !== 'object' || !Array.isArray(scenePatch.edits)) {
    throw editError('V3_EDIT_INVALID_SCENE_PATCH', 'sceneCode must be a string or { edits: [{ target, replacement }] }');
  }
  let code = baseSceneCode;
  for (let i = 0; i < scenePatch.edits.length; i++) {
    const { target, replacement } = scenePatch.edits[i] ?? {};
    if (typeof target !== 'string' || !target.length || typeof replacement !== 'string') {
      throw editError('V3_EDIT_INVALID_SCENE_PATCH', `Invalid scene edit entry at index ${i}`);
    }
    const idx = code.indexOf(target);
    if (idx < 0) {
      throw editError('V3_EDIT_SCENE_TARGET_NOT_FOUND', `Scene patch target #${i} not found in Scene.jsx`, {
        index: i,
        targetPreview: target.slice(0, 120),
      });
    }
    if (code.indexOf(target, idx + 1) >= 0) {
      throw editError('V3_EDIT_SCENE_TARGET_AMBIGUOUS', `Scene patch target #${i} matched multiple occurrences; provide more context`, {
        index: i,
        targetPreview: target.slice(0, 120),
      });
    }
    code = code.slice(0, idx) + replacement + code.slice(idx + target.length);
  }
  return code;
}

export function applyStoryboardCopyStylePatch(baseStoryboard, patch) {
  const next = structuredClone(baseStoryboard);
  if (!patch || typeof patch !== 'object') return next;
  if (patch.style && typeof patch.style === 'object') {
    next.style = structuredClone(next.style ?? {});
    for (const [k, v] of Object.entries(patch.style)) {
      if (k === 'palette' && v && typeof v === 'object' && !Array.isArray(v)) {
        next.style.palette = { ...(next.style.palette ?? {}), ...structuredClone(v) };
      } else {
        next.style[k] = structuredClone(v);
      }
    }
  }
  if (patch.beats && typeof patch.beats === 'object') {
    const byId = new Map((next.beats ?? []).map(b => [b.id, b]));
    for (const [bid, bPatch] of Object.entries(patch.beats)) {
      const b = byId.get(bid);
      if (!b) throw editError('V3_EDIT_UNKNOWN_BEAT', `Unknown beat "${bid}" in storyboardCopyStyle patch`);
      for (const k of Object.keys(bPatch ?? {})) {
        if (k !== 'copy') {
          throw editError(
            'V3_EDIT_SCOPE_VIOLATION',
            `L1_copy_style beat patch may only modify "copy" (attempted "${k}" on beat "${bid}")`,
            { beatId: bid, field: k }
          );
        }
      }
      if (typeof bPatch.copy === 'string') b.copy = bPatch.copy;
    }
  }
  return next;
}

function buildEffectiveAudioOverrides(baseAudioPlan, baseManifest, audioOverrides = {}) {
  // Preserve existing clip triggers/gains from baseAudioPlan so sequential edits compose cleanly!
  const narMap = {};
  const cueMap = {};
  let bgm = {};

  for (const clip of baseAudioPlan?.clips ?? []) {
    if (clip.bus === 'narration') {
      const entry = { gainDb: clip.gainDb };
      if (clip.trigger?.event !== undefined) {
        entry.event = clip.trigger.event;
        if (clip.trigger.offsetFrames) entry.offsetFrames = clip.trigger.offsetFrames;
      } else if (clip.trigger?.beat !== undefined) {
        entry.beat = clip.trigger.beat;
        entry.edge = clip.trigger.edge;
        if (clip.trigger.offsetFrames) entry.offsetFrames = clip.trigger.offsetFrames;
      } else if (Number.isInteger(clip.trigger?.frame)) {
        const sched = (baseManifest?.narrationSchedule ?? []).find(n => n.id === clip.cueId);
        if (!sched || clip.trigger.frame !== sched.masterIn) {
          entry.frame = clip.trigger.frame;
        }
      }
      narMap[clip.cueId] = entry;
    } else if (clip.bus === 'sfx') {
      const entry = { gainDb: clip.gainDb, duckBgm: clip.duckBgm };
      if (clip.trigger?.event !== undefined) entry.event = clip.trigger.event;
      if (clip.trigger?.beat !== undefined) {
        entry.beat = clip.trigger.beat;
        entry.edge = clip.trigger.edge;
      }
      if (clip.trigger?.offsetFrames) entry.offsetFrames = clip.trigger.offsetFrames;
      if (clip.editorialOccurrence !== undefined) entry.editorialOccurrence = clip.editorialOccurrence;
      if (clip.editorialSpeedPitch !== undefined) entry.editorialSpeedPitch = clip.editorialSpeedPitch;
      if (clip.modulateByEntity !== undefined) entry.modulateByEntity = clip.modulateByEntity;
      if (clip.physicsModulation !== undefined) entry.physicsModulation = structuredClone(clip.physicsModulation);
      cueMap[clip.cueId] = entry;
    } else if (clip.bus === 'bgm') {
      bgm = { gainDb: clip.gainDb, duckDb: clip.duckDb, loop: clip.loop };
    }
  }

  for (const [nid, ov] of Object.entries(audioOverrides?.narration ?? {})) {
    const prev = { ...(narMap[nid] ?? {}) };
    // Clear old trigger keys when a new trigger kind is explicitly specified
    if (ov.event !== undefined || ov.beat !== undefined || ov.frame !== undefined) {
      delete prev.event;
      delete prev.beat;
      delete prev.edge;
      delete prev.frame;
      delete prev.offsetFrames;
    }
    narMap[nid] = { ...prev, ...ov };
  }
  for (const [cid, ov] of Object.entries(audioOverrides?.cues ?? {})) {
    const prev = { ...(cueMap[cid] ?? {}) };
    if (ov.event !== undefined || ov.beat !== undefined) {
      delete prev.event;
      delete prev.beat;
      delete prev.edge;
      delete prev.offsetFrames;
    }
    cueMap[cid] = { ...prev, ...ov };
  }
  if (audioOverrides?.bgm) {
    bgm = { ...bgm, ...audioOverrides.bgm };
  }

  const masterTargetLufs = Number.isFinite(audioOverrides?.masterTargetLufs)
    ? audioOverrides.masterTargetLufs
    : (Number.isFinite(baseAudioPlan?.masterTargetLufs) ? baseAudioPlan.masterTargetLufs : undefined);

  return {
    narration: narMap,
    cues: cueMap,
    bgm,
    ...(masterTargetLufs !== undefined ? { masterTargetLufs } : {}),
  };
}

// ============================================================================
// 3. Deterministic Causal Diff Calculator (Base vs Edited Rig & Audio)
// ============================================================================
export function computeCausalDiff(baseCompiled, editedCompiled, baseCompiledAudio, editedCompiledAudio, baseMix = null, editedMix = null) {
  const frames = Math.min(baseCompiled.frames, editedCompiled.frames);
  const eventShifts = {};
  const allEvIds = new Set([...Object.keys(baseCompiled.events ?? {}), ...Object.keys(editedCompiled.events ?? {})]);
  for (const id of [...allEvIds].sort()) {
    const a = baseCompiled.events?.[id] ?? null;
    const b = editedCompiled.events?.[id] ?? null;
    if (a !== b) {
      eventShifts[id] = {
        before: a,
        after: b,
        deltaFrames: Number.isInteger(a) && Number.isInteger(b) ? b - a : null,
      };
    }
  }

  const base0 = baseCompiled(0);
  const edit0 = editedCompiled(0);
  const allEntityIds = [...new Set([...Object.keys(base0.entities ?? {}), ...Object.keys(edit0.entities ?? {})])].sort();
  const entityDeltas = {};
  for (const id of allEntityIds) {
    entityDeltas[id] = {
      maxPosPx: 0,
      maxSizePx: 0,
      maxRotDeg: 0,
      visibilityChanged: false,
      stateChanged: false,
      changedFramesCount: 0,
      firstChangedFrame: null,
      lastChangedFrame: null,
    };
  }

  const rigAffectedFrames = [];
  const audioOnlyAffectedFrames = [];
  const unaffectedFrames = [];
  let cameraChangedFramesCount = 0;
  let cameraFirstChanged = null;
  let cameraLastChanged = null;

  const baseEnv = baseMix?.envelopeBase64 ? Buffer.from(baseMix.envelopeBase64, 'base64') : null;
  const editEnv = editedMix?.envelopeBase64 ? Buffer.from(editedMix.envelopeBase64, 'base64') : null;

  for (let f = 0; f < frames; f++) {
    const sb = baseCompiled(f);
    const se = editedCompiled(f);
    let frameRigChanged = false;

    for (const id of allEntityIds) {
      const a = sb.entities?.[id];
      const b = se.entities?.[id];
      const rec = entityDeltas[id];
      if (!a || !b) {
        frameRigChanged = true;
        rec.visibilityChanged = true;
        rec.changedFramesCount += 1;
        if (rec.firstChangedFrame === null) rec.firstChangedFrame = f;
        rec.lastChangedFrame = f;
        continue;
      }
      const dPos = Math.hypot((a.x ?? 0) - (b.x ?? 0), (a.y ?? 0) - (b.y ?? 0), (a.z ?? 0) - (b.z ?? 0));
      const dSize = Math.max(
        Math.abs((a.w ?? 0) - (b.w ?? 0)),
        Math.abs((a.h ?? 0) - (b.h ?? 0)),
        Math.abs((a.d ?? 0) - (b.d ?? 0))
      );
      const dRot = Math.max(
        Math.abs((a.rotX ?? 0) - (b.rotX ?? 0)),
        Math.abs((a.rotY ?? 0) - (b.rotY ?? 0)),
        Math.abs((a.rotation ?? 0) - (b.rotation ?? 0))
      );
      const visDiff = (a.visible !== false) !== (b.visible !== false);
      const stateDiff = (a.state ?? null) !== (b.state ?? null);
      if (dPos > 1e-4 || dSize > 1e-4 || dRot > 1e-4 || visDiff || stateDiff) {
        frameRigChanged = true;
        rec.maxPosPx = Math.max(rec.maxPosPx, +dPos.toFixed(4));
        rec.maxSizePx = Math.max(rec.maxSizePx, +dSize.toFixed(4));
        rec.maxRotDeg = Math.max(rec.maxRotDeg, +dRot.toFixed(4));
        if (visDiff) rec.visibilityChanged = true;
        if (stateDiff) rec.stateChanged = true;
        rec.changedFramesCount += 1;
        if (rec.firstChangedFrame === null) rec.firstChangedFrame = f;
        rec.lastChangedFrame = f;
      }
    }

    // Compare declarative camera
    const cb = sb.camera ?? null;
    const ce = se.camera ?? null;
    if (Boolean(cb) !== Boolean(ce)) {
      frameRigChanged = true;
      cameraChangedFramesCount += 1;
      if (cameraFirstChanged === null) cameraFirstChanged = f;
      cameraLastChanged = f;
    } else if (cb && ce) {
      const vecDiff = (u, v) => {
        if (!u && !v) return false;
        if (!u || !v) return true;
        const ux = Array.isArray(u) ? u[0] : u.x;
        const uy = Array.isArray(u) ? u[1] : u.y;
        const uz = Array.isArray(u) ? u[2] : u.z;
        const vx = Array.isArray(v) ? v[0] : v.x;
        const vy = Array.isArray(v) ? v[1] : v.y;
        const vz = Array.isArray(v) ? v[2] : v.z;
        return Math.abs((ux ?? 0) - (vx ?? 0)) > 1e-4
          || Math.abs((uy ?? 0) - (vy ?? 0)) > 1e-4
          || Math.abs((uz ?? 0) - (vz ?? 0)) > 1e-4;
      };
      const cDiff =
        Math.abs((cb.fov ?? 0) - (ce.fov ?? 0)) > 1e-4 ||
        vecDiff(cb.position, ce.position) ||
        vecDiff(cb.target, ce.target);
      if (cDiff) {
        frameRigChanged = true;
        cameraChangedFramesCount += 1;
        if (cameraFirstChanged === null) cameraFirstChanged = f;
        cameraLastChanged = f;
      }
    }

    // Compare editorial shot metadata (shotId, worldFrame, hudOnly, pip, transition)
    const eb = sb.editorial ?? null;
    const ee = se.editorial ?? null;
    if (Boolean(eb) !== Boolean(ee)) {
      frameRigChanged = true;
    } else if (eb && ee) {
      const edDiff =
        eb.shotId !== ee.shotId ||
        Math.abs((eb.worldFrame ?? 0) - (ee.worldFrame ?? 0)) > 1e-3 ||
        Boolean(eb.hudOnly) !== Boolean(ee.hudOnly) ||
        JSON.stringify(eb.pip?.rect ?? null) !== JSON.stringify(ee.pip?.rect ?? null) ||
        eb.pip?.camera !== ee.pip?.camera ||
        (eb.transition?.progress ?? 1) !== (ee.transition?.progress ?? 1);
      if (edDiff) frameRigChanged = true;
    }

    // Compare read-only per-frame audio envelope (in case Scene.jsx draws an audio RMS meter!)
    let frameEnvChanged = false;
    if (baseEnv && editEnv && f * 4 + 3 < baseEnv.length && f * 4 + 3 < editEnv.length) {
      for (let k = 0; k < 4; k++) {
        if (Math.abs(baseEnv[f * 4 + k] - editEnv[f * 4 + k]) > 1) {
          frameEnvChanged = true;
          break;
        }
      }
    }

    if (frameRigChanged) rigAffectedFrames.push(f);
    else if (frameEnvChanged) audioOnlyAffectedFrames.push(f);
    else unaffectedFrames.push(f);
  }

  // Audio clip diff
  const audioDiff = {
    mixChanged: Boolean(baseMix?.mixSha256 && editedMix?.mixSha256 && baseMix.mixSha256 !== editedMix.mixSha256),
    narrationShifts: [],
    sfxShifts: [],
    bgmChanged: false,
  };
  const baseClipMap = new Map((baseCompiledAudio?.clips ?? []).map(c => [c.id, c]));
  const editClipMap = new Map((editedCompiledAudio?.clips ?? []).map(c => [c.id, c]));
  for (const id of new Set([...baseClipMap.keys(), ...editClipMap.keys()])) {
    const a = baseClipMap.get(id);
    const b = editClipMap.get(id);
    if (!a || !b) continue;
    const changed =
      a.masterIn !== b.masterIn ||
      a.masterOut !== b.masterOut ||
      a.assetId !== b.assetId ||
      a.source !== b.source ||
      a.gainDb !== b.gainDb;
    if (!changed) continue;
    const item = {
      id,
      cueId: b.cueId,
      beforeIn: a.masterIn,
      afterIn: b.masterIn,
      deltaFrames: b.masterIn - a.masterIn,
      beforeOut: a.masterOut,
      afterOut: b.masterOut,
      assetChanged: a.source !== b.source,
      gainChanged: a.gainDb !== b.gainDb,
    };
    if (b.bus === 'narration') audioDiff.narrationShifts.push(item);
    else if (b.bus === 'sfx') audioDiff.sfxShifts.push(item);
    else if (b.bus === 'bgm') audioDiff.bgmChanged = true;
  }

  const changedEntities = Object.entries(entityDeltas)
    .filter(([, d]) => d.changedFramesCount > 0)
    .map(([id]) => id);
  const unchangedEntities = Object.entries(entityDeltas)
    .filter(([, d]) => d.changedFramesCount === 0)
    .map(([id]) => id);

  return {
    frames,
    eventShifts,
    changedEntities,
    unchangedEntities,
    entityDeltas,
    camera: {
      changedFramesCount: cameraChangedFramesCount,
      firstChangedFrame: cameraFirstChanged,
      lastChangedFrame: cameraLastChanged,
    },
    rigAffectedFrames,
    audioOnlyAffectedFrames,
    unaffectedFrames,
    audioDiff,
  };
}

// ============================================================================
// 4. Surgical Edit Executor (Scope-Locked Causal Patching -> Isolated Snapshot)
// ============================================================================
export function applySurgicalEdit(baseProjectDir, editSpec, workDir, options = {}) {
  const { editLabel = 'surgical-edit-1', ttsMode = null, kokoroPython = null, kokoroModelDir = null } = options;
  if (typeof editLabel !== 'string' || !SAFE_LABEL_RE.test(editLabel)) {
    throw editError('V3_EDIT_INVALID_LABEL', `Invalid editLabel: ${editLabel}`);
  }
  if (!editSpec || typeof editSpec !== 'object') {
    throw editError('V3_EDIT_INVALID_SPEC', 'Expected editSpec object');
  }
  const scope = editSpec.scope;
  const scopePolicy = EDIT_SCOPES[scope];
  if (!scopePolicy) {
    throw editError('V3_EDIT_UNKNOWN_SCOPE', `Unknown edit scope "${scope}". Allowed: ${Object.keys(EDIT_SCOPES).join(', ')}`);
  }

  // 1. Strict upfront scope gate: reject ANY payload key outside EDIT_SCOPES[scope].mutable!
  const allowedMutable = new Set(scopePolicy.mutable);
  const unauthorizedPayloadKeys = [];
  for (const k of PATCH_PAYLOAD_KEYS) {
    if (editSpec[k] !== undefined && editSpec[k] !== null && !allowedMutable.has(k)) {
      unauthorizedPayloadKeys.push(k);
    }
  }
  if (unauthorizedPayloadKeys.length > 0) {
    return {
      ok: false,
      gateVerdict: 'rejected',
      scope,
      editLabel,
      snapshotDir: null,
      scopeLockOk: false,
      violations: unauthorizedPayloadKeys.map(k => ({
        code: 'V3_EDIT_SCOPE_VIOLATION',
        severity: 'critical',
        scope,
        field: k,
        message: `Edit payload key "${k}" is forbidden under scope "${scope}" (allowed: ${scopePolicy.mutable.join(', ')})`,
      })),
    };
  }

  // 2. Verify frozen base project integrity on disk
  const baseIntegrity = verifyV1Integrity(baseProjectDir);
  if (!baseIntegrity.ok) {
    throw editError('V3_EDIT_INVALID_BASE', 'Base project failed V1 integrity check', {
      diagnostics: baseIntegrity.diagnostics,
    });
  }
  const baseDirection = baseIntegrity.direction;
  const baseSceneCode = readFileSync(join(baseProjectDir, 'Scene.jsx'), 'utf8');
  const baseFingerprints = computeArtifactFingerprints(baseDirection, baseSceneCode);
  const baseFileHashes = hashDirectory(baseProjectDir);
  const audioActive = hasStoryboardAudio(baseDirection.storyboard);

  // 3. Apply strictly scoped mutations
  const brief = structuredClone(baseDirection.brief);
  let nextStoryboard = structuredClone(baseDirection.storyboard);
  let nextRawRig = stripAudioEvents(baseDirection.rigPlan);
  let nextSceneCode = baseSceneCode;
  let nextAudioManifest = baseDirection.audioManifest ? structuredClone(baseDirection.audioManifest) : null;
  let nextSourceBuffers = audioActive ? loadSourceBuffersFromProject(baseProjectDir, nextAudioManifest) : null;
  const nextGlbBuffers = baseDirection.glbManifest ? loadGlbBuffersFromProject(baseProjectDir, baseDirection.glbManifest) : null;
  let nextAudioPlan = baseDirection.audioPlan ? structuredClone(baseDirection.audioPlan) : null;

  if (editSpec.storyboardCopyStyle) {
    nextStoryboard = applyStoryboardCopyStylePatch(nextStoryboard, editSpec.storyboardCopyStyle);
  }
  if (editSpec.rigPatch) {
    nextRawRig = applyRigPatch(nextRawRig, editSpec.rigPatch);
  }
  if (editSpec.editorialPatch !== undefined) {
    nextRawRig = applyEditorialPatch(nextRawRig, editSpec.editorialPatch);
  }
  if (editSpec.sceneCode) {
    nextSceneCode = applyScenePatch(baseSceneCode, editSpec.sceneCode);
  }

  // Optional surgical single-cue SFX preset swap (touches ONLY that 1 cue WAV!)
  if (audioActive && editSpec.sfxPresets && typeof editSpec.sfxPresets === 'object') {
    const fps = brief.delivery.fps;
    for (const [cueId, spec] of Object.entries(editSpec.sfxPresets)) {
      const assetId = `sfx_${cueId}`;
      const existing = nextAudioManifest.assets?.[assetId];
      if (!existing) {
        throw editError('V3_EDIT_UNKNOWN_CUE', `Unknown SFX cue "${cueId}" in sfxPresets`);
      }
      const preset = typeof spec === 'string' ? spec : spec?.preset;
      const durationSec = typeof spec === 'object' ? spec?.durationSec : undefined;
      const seed = typeof spec === 'object' ? (spec?.seed ?? cueId) : cueId;
      const wavBuf = synthesizePreset(preset, { durationSec, seed });
      const measured = measureCanonicalWav(wavBuf, fps);
      const shortSha = measured.sha256.slice(0, 8);
      const relPath = `audio/src-${assetId}-${shortSha}.wav`;
      const publicPath = `public/${relPath}`;
      // Remove old buffer path key if different
      delete nextSourceBuffers[existing.publicPath];
      delete nextSourceBuffers[existing.source];
      nextSourceBuffers[publicPath] = wavBuf;
      nextSourceBuffers[relPath] = wavBuf;
      nextSourceBuffers[assetId] = wavBuf;
      nextAudioManifest.assets[assetId] = {
        id: assetId,
        source: relPath,
        publicPath,
        ...measured,
        provenance: {
          provider: 'synth',
          version: AUDIO_ASSET_VERSION,
          preset,
          seed,
          surgicalEdit: editLabel,
        },
      };
    }
  }

  // Optional surgical single-beat narration text re-synthesis (touches ONLY that 1 narration WAV!)
  if (audioActive && editSpec.narrationText && typeof editSpec.narrationText === 'object') {
    for (const [narId, textSpec] of Object.entries(editSpec.narrationText)) {
      const beat = (nextStoryboard.beats ?? []).find(b => b.narration?.id === narId);
      if (!beat) {
        throw editError('V3_EDIT_UNKNOWN_NARRATION', `Unknown narration "${narId}" in narrationText`);
      }
      const newText = typeof textSpec === 'string' ? textSpec : textSpec?.text;
      if (typeof newText !== 'string' || !newText.trim()) {
        throw editError('V3_EDIT_INVALID_SPEC', `Empty narration text for "${narId}"`);
      }
      beat.narration = { ...beat.narration, text: newText.trim() };
      // Resolve ONLY this single beat via a minimal 1-beat storyboard to preserve untouched WAVs byte-for-byte!
      const singleSb = {
        ...nextStoryboard,
        audio: undefined,
        beats: [structuredClone(beat)],
      };
      const resolved = resolveAudioManifest(brief, singleSb, { ttsMode, kokoroPython, kokoroModelDir });
      const newSched = resolved.manifest.narrationSchedule[0];
      const newMeta = resolved.manifest.assets[newSched.assetId];
      const newBuf = resolved.assetBuffers[newMeta.publicPath];
      const oldMeta = nextAudioManifest.assets[newSched.assetId];
      if (oldMeta) {
        delete nextSourceBuffers[oldMeta.publicPath];
        delete nextSourceBuffers[oldMeta.source];
      }
      nextSourceBuffers[newMeta.publicPath] = newBuf;
      nextSourceBuffers[newMeta.source] = newBuf;
      nextSourceBuffers[newMeta.id] = newBuf;
      nextAudioManifest.assets[newMeta.id] = newMeta;
      const sIdx = nextAudioManifest.narrationSchedule.findIndex(n => n.id === narId);
      if (sIdx >= 0) nextAudioManifest.narrationSchedule[sIdx] = newSched;
    }
  }

  // 4. Deterministic downstream causal propagation
  const nextBoundRig = audioActive ? bindAudioEvents(nextRawRig, nextAudioManifest) : nextRawRig;
  const diag = diagnoseRig(nextBoundRig);
  if (!diag.ok) {
    return {
      ok: false,
      gateVerdict: 'rejected',
      scope,
      editLabel,
      snapshotDir: null,
      scopeLockOk: true,
      violations: diag.diagnostics.map(d => ({
        code: d.code,
        severity: 'critical',
        layer: 'L2_relation',
        message: d.message,
        detail: d,
      })),
    };
  }
  const nextCompiled = compileRig(nextBoundRig);
  auditRigAgainstStoryboard(nextStoryboard, nextBoundRig, nextCompiled);

  let baseCompiledAudio = null;
  let baseMix = null;
  let nextCompiledAudio = null;
  let nextMix = null;
  if (audioActive) {
    const baseBuffers = loadSourceBuffersFromProject(baseProjectDir, baseDirection.audioManifest);
    baseCompiledAudio = compileAudioPlan(
      baseIntegrity.compiled,
      baseDirection.audioPlan,
      baseDirection.audioManifest,
      baseDirection.storyboard.beats
    );
    baseMix = mixAudioPlan(baseCompiledAudio, baseDirection.audioManifest, baseBuffers);

    const effectiveOverrides = buildEffectiveAudioOverrides(
      baseDirection.audioPlan,
      nextAudioManifest,
      editSpec.audioOverrides ?? {}
    );
    nextAudioPlan = deriveAudioPlan(nextStoryboard, nextBoundRig, nextAudioManifest, effectiveOverrides);
    validateAudioPlan(nextStoryboard, nextBoundRig, nextAudioPlan, nextAudioManifest);
    nextCompiledAudio = compileAudioPlan(nextCompiled, nextAudioPlan, nextAudioManifest, nextStoryboard.beats);
    nextMix = mixAudioPlan(nextCompiledAudio, nextAudioManifest, nextSourceBuffers);
  }

  // 5. Repackage into isolated workDir/<editLabel>/ (NEVER mutates baseProjectDir!)
  const packed = rigProjectFiles(brief, nextStoryboard, nextBoundRig, nextSceneCode, {
    ...(audioActive
      ? {
          audioManifest: nextAudioManifest,
          audioPlan: nextAudioPlan,
          sourceBuffers: nextSourceBuffers,
        }
      : {}),
    ...(nextGlbBuffers ? { glbBuffers: nextGlbBuffers } : {}),
  });

  const snapshotDir = join(workDir, editLabel);
  if (existsSync(snapshotDir)) rmSync(snapshotDir, { recursive: true, force: true });
  mkdirSync(snapshotDir, { recursive: true });
  writeFileSync(join(snapshotDir, 'project.json'), JSON.stringify(packed.project, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(packed.files)) {
    const full = join(snapshotDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  for (const [rel, buf] of Object.entries(packed.generatedAssets ?? {})) {
    const full = join(snapshotDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, buf);
  }

  // 6. Hard Cryptographic Scope Byte-Lock Check (disk-verified!)
  const diskDirection = JSON.parse(readFileSync(join(snapshotDir, 'direction.json'), 'utf8'));
  const diskSceneCode = readFileSync(join(snapshotDir, 'Scene.jsx'), 'utf8');
  const nextFingerprints = computeArtifactFingerprints(diskDirection, diskSceneCode);
  const nextFileHashes = hashDirectory(snapshotDir);

  const lockViolations = [];
  for (const lockedKey of scopePolicy.locked) {
    if (baseFingerprints[lockedKey] !== nextFingerprints[lockedKey]) {
      lockViolations.push({
        code: 'V3_EDIT_LOCK_VIOLATION',
        severity: 'critical',
        scope,
        lockedArtifact: lockedKey,
        expected: baseFingerprints[lockedKey],
        actual: nextFingerprints[lockedKey],
        message: `Locked artifact "${lockedKey}" mutated under scope "${scope}"`,
      });
    }
  }
  if (scopePolicy.locked.includes('scene') && baseFileHashes['Scene.jsx'] !== nextFileHashes['Scene.jsx']) {
    lockViolations.push({
      code: 'V3_EDIT_LOCK_VIOLATION',
      severity: 'critical',
      scope,
      lockedArtifact: 'Scene.jsx',
      message: `Scene.jsx bytes changed under scope "${scope}"`,
    });
  }

  const causalDiff = computeCausalDiff(
    baseIntegrity.compiled,
    nextCompiled,
    baseCompiledAudio,
    nextCompiledAudio,
    baseMix,
    nextMix
  );

  const anyChanged =
    baseFingerprints.storyboard !== nextFingerprints.storyboard ||
    baseFingerprints.rigPlan !== nextFingerprints.rigPlan ||
    baseFingerprints.audioManifest !== nextFingerprints.audioManifest ||
    baseFingerprints.audioPlan !== nextFingerprints.audioPlan ||
    baseFingerprints.mixWav !== nextFingerprints.mixWav ||
    baseFingerprints.scene !== nextFingerprints.scene;

  return {
    ok: lockViolations.length === 0,
    gateVerdict: lockViolations.length === 0 ? 'packaged' : 'rejected',
    scope,
    editLabel,
    snapshotDir,
    scopeLockOk: lockViolations.length === 0,
    noOp: !anyChanged,
    sceneBytesTouched: baseFileHashes['Scene.jsx'] === nextFileHashes['Scene.jsx'] ? 0 : Math.abs(diskSceneCode.length - baseSceneCode.length) || 1,
    lockedArtifactsVerified: [...scopePolicy.locked],
    baseFingerprints,
    nextFingerprints,
    causalDiff,
    violations: lockViolations,
  };
}

// ============================================================================
// 5. Differential Edit Verification Gate (V-Edit: V1-A + Chrome Pixel Preservation)
// ============================================================================
function pickEvenly(arr, count) {
  if (!arr.length || count <= 0) return [];
  if (arr.length <= count) return [...arr];
  const out = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.round((i * (arr.length - 1)) / Math.max(1, count - 1));
    if (!out.includes(arr[idx])) out.push(arr[idx]);
  }
  return out;
}

async function computeImageMadAndDiffSheet(browser, baseMap, editMap, frameMeta, outPngPath = null) {
  const page = await browser.newPage();
  try {
    const res = await page.evaluate(
      async ({ baseImgs, editImgs, frames, makeSheet }) => {
        async function loadImg(src) {
          const img = new Image();
          img.src = src;
          await img.decode();
          return img;
        }
        const results = [];
        const loadedPairs = [];
        const cA = document.createElement('canvas');
        const cB = document.createElement('canvas');
        const ctxA = cA.getContext('2d', { willReadFrequently: true });
        const ctxB = cB.getContext('2d', { willReadFrequently: true });

        for (const item of frames) {
          const fKey = String(item.frame);
          const imgA = await loadImg(baseImgs[fKey]);
          const imgB = await loadImg(editImgs[fKey]);
          const w = Math.min(imgA.width, imgB.width);
          const h = Math.min(imgA.height, imgB.height);
          cA.width = w; cA.height = h;
          cB.width = w; cB.height = h;
          ctxA.drawImage(imgA, 0, 0, w, h);
          ctxB.drawImage(imgB, 0, 0, w, h);
          const dA = ctxA.getImageData(0, 0, w, h).data;
          const dB = ctxB.getImageData(0, 0, w, h).data;
          let sumAbs = 0;
          let changedPixels = 0;
          const totalPx = w * h;
          for (let i = 0; i < dA.length; i += 4) {
            const diff = (Math.abs(dA[i] - dB[i]) + Math.abs(dA[i + 1] - dB[i + 1]) + Math.abs(dA[i + 2] - dB[i + 2])) / 3;
            sumAbs += diff;
            if (diff > 2) changedPixels += 1;
          }
          const mad = +(sumAbs / totalPx).toFixed(4);
          const changedRatio = +(changedPixels / totalPx).toFixed(5);
          results.push({ ...item, mad, changedRatio });
          loadedPairs.push({ ...item, mad, changedRatio, imgA, imgB });
        }

        let sheetBase64 = null;
        if (makeSheet && loadedPairs.length > 0) {
          const tileW = 640, tileH = 360, headerH = 32, pad = 12;
          const sheetW = pad * 3 + tileW * 2;
          const sheetH = pad + loadedPairs.length * (tileH + headerH + pad);
          const sc = document.createElement('canvas');
          sc.width = sheetW;
          sc.height = sheetH;
          const sctx = sc.getContext('2d');
          sctx.fillStyle = '#0f141d';
          sctx.fillRect(0, 0, sheetW, sheetH);
          loadedPairs.forEach((p, idx) => {
            const y0 = pad + idx * (tileH + headerH + pad);
            sctx.fillStyle = '#182130';
            sctx.fillRect(pad, y0, tileW * 2 + pad, headerH);
            sctx.fillStyle = p.role === 'unaffected' ? '#38bdf8' : '#f59e0b';
            sctx.font = 'bold 14px monospace';
            sctx.fillText(
              `[${p.role.toUpperCase()}] f=${p.frame}  MAD=${p.mad.toFixed(4)}  changedPx=${(p.changedRatio * 100).toFixed(2)}%   LEFT: BASE  |  RIGHT: EDITED`,
              pad + 12,
              y0 + 21
            );
            sctx.drawImage(p.imgA, pad, y0 + headerH, tileW, tileH);
            sctx.drawImage(p.imgB, pad * 2 + tileW, y0 + headerH, tileW, tileH);
          });
          sheetBase64 = sc.toDataURL('image/png').split(',')[1];
        }
        return { results, sheetBase64 };
      },
      {
        baseImgs: Object.fromEntries(baseMap.entries()),
        editImgs: Object.fromEntries(editMap.entries()),
        frames: frameMeta,
        makeSheet: Boolean(outPngPath),
      }
    );
    if (outPngPath && res.sheetBase64) {
      mkdirSync(dirname(outPngPath), { recursive: true });
      writeFileSync(outPngPath, Buffer.from(res.sheetBase64, 'base64'));
    }
    return res.results;
  } finally {
    await page.close();
  }
}

export async function verifySurgicalEdit(baseProjectDir, editResult, options = {}) {
  const {
    v1Options = { maxFrames: 12, maxProbes: 4 },
    maxControlFrames = 3,
    maxTargetFrames = 3,
    explicitControlFrames = null,
    explicitTargetFrames = null,
    maxUnaffectedMad = 0.08,
    requireTargetChange = true,
    diffSheetPath = null,
  } = options;

  if (!editResult?.ok || !editResult.snapshotDir) {
    return {
      ok: false,
      gateVerdict: 'rejected',
      v1Ok: false,
      preservationOk: false,
      targetEffectOk: false,
      violations: editResult?.violations ?? [],
    };
  }

  // 1. Full V1-A regression verification on the edited snapshot
  const v1 = await runV1Verification(editResult.snapshotDir, v1Options);

  // 2. Select unaffected control frames & target affected frames cleanly per scope semantics
  const diff = editResult.causalDiff;
  const sceneLocked = editResult.lockedArtifactsVerified?.includes('scene');
  let autoControlPool = sceneLocked ? diff.unaffectedFrames : [];
  let autoTargetPool = diff.rigAffectedFrames;

  // For L1_copy_style editing specific beat copy (without global style mutation), untouched beats MUST remain pixel-identical!
  if (editResult.scope === 'L1_copy_style') {
    const baseDir = JSON.parse(readFileSync(join(baseProjectDir, 'direction.json'), 'utf8'));
    const nextDir = JSON.parse(readFileSync(join(editResult.snapshotDir, 'direction.json'), 'utf8'));
    const styleChanged = digest(JSON.stringify(baseDir.storyboard.style ?? null)) !== digest(JSON.stringify(nextDir.storyboard.style ?? null));
    if (styleChanged) {
      autoControlPool = [];
      autoTargetPool = Array.from({ length: diff.frames }, (_, f) => f);
    } else {
      const changedRanges = [];
      const bMap = new Map((baseDir.storyboard.beats ?? []).map(b => [b.id, b]));
      for (const nb of nextDir.storyboard.beats ?? []) {
        const ob = bMap.get(nb.id);
        if (!ob || ob.copy !== nb.copy) changedRanges.push([nb.start, nb.end]);
      }
      autoControlPool = [];
      autoTargetPool = [];
      for (let f = 0; f < diff.frames; f++) {
        if (changedRanges.some(([s, e]) => f >= s && f < e)) autoTargetPool.push(f);
        else autoControlPool.push(f);
      }
    }
  } else if (!sceneLocked && autoTargetPool.length === 0) {
    autoTargetPool = Array.from({ length: diff.frames }, (_, f) => f);
  }

  const controlFrames = Array.isArray(explicitControlFrames)
    ? explicitControlFrames
    : pickEvenly(autoControlPool, maxControlFrames);
  const targetFrames = Array.isArray(explicitTargetFrames)
    ? explicitTargetFrames
    : pickEvenly(
        autoTargetPool.length ? autoTargetPool : [Math.floor(diff.frames * 0.5)],
        maxTargetFrames
      );

  const frameMeta = [
    ...controlFrames.map(frame => ({ frame, role: 'unaffected' })),
    ...targetFrames.filter(f => !controlFrames.includes(f)).map(frame => ({ frame, role: 'target' })),
  ].sort((a, b) => a.frame - b.frame);

  const allFrames = frameMeta.map(m => m.frame);
  const basePngs = new Map();
  const editPngs = new Map();
  let pixelChecks = [];

  if (allFrames.length > 0) {
    const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
    try {
      const sessBase = await openProjectCaptureSession(baseProjectDir, { browser });
      try {
        await sessBase.captureFrames(allFrames, {
          inspectFrame: async (page, frame) => {
            const png = await page.screenshot({ type: 'png' });
            basePngs.set(String(frame), 'data:image/png;base64,' + png.toString('base64'));
            return {};
          },
        });
      } finally {
        await sessBase.close();
      }
      const sessEdit = await openProjectCaptureSession(editResult.snapshotDir, { browser });
      try {
        await sessEdit.captureFrames(allFrames, {
          inspectFrame: async (page, frame) => {
            const png = await page.screenshot({ type: 'png' });
            editPngs.set(String(frame), 'data:image/png;base64,' + png.toString('base64'));
            return {};
          },
        });
      } finally {
        await sessEdit.close();
      }
      pixelChecks = await computeImageMadAndDiffSheet(browser, basePngs, editPngs, frameMeta, diffSheetPath);
    } finally {
      await browser.close();
    }
  }
  const unaffectedChecks = pixelChecks.filter(c => c.role === 'unaffected');
  const targetChecks = pixelChecks.filter(c => c.role === 'target');

  const maxObservedUnaffectedMad = unaffectedChecks.length
    ? Math.max(...unaffectedChecks.map(c => c.mad))
    : 0;
  const maxObservedTargetMad = targetChecks.length
    ? Math.max(...targetChecks.map(c => c.mad))
    : 0;

  const violations = [...(v1.diagnostics ?? [])];

  // Preservation assertion: every unaffected frame must remain bit-identical (within WebGL sub-LSB tolerance)
  const preservationOk = unaffectedChecks.every(c => c.mad <= maxUnaffectedMad);
  if (!preservationOk) {
    for (const bad of unaffectedChecks.filter(c => c.mad > maxUnaffectedMad)) {
      violations.push({
        code: 'V3_EDIT_PRESERVATION_REGRESSION',
        severity: 'critical',
        frame: bad.frame,
        mad: bad.mad,
        threshold: maxUnaffectedMad,
        message: `Unaffected control frame ${bad.frame} drifted unexpectedly (MAD=${bad.mad} > ${maxUnaffectedMad})`,
      });
    }
  }

  // Target-effect assertion: edit must measurably change pixels (for visual/rig/copy scopes) or audio mix (for L2_audio)
  let targetEffectOk = true;
  if (requireTargetChange) {
    if (editResult.scope === 'L2_audio') {
      targetEffectOk = Boolean(diff.audioDiff.mixChanged);
      if (!targetEffectOk) {
        violations.push({
          code: 'V3_EDIT_NO_AUDIO_EFFECT',
          severity: 'major',
          message: 'L2_audio edit produced identical audio mix SHA-256 (no audible effect)',
        });
      }
    } else {
      targetEffectOk = maxObservedTargetMad > 0.01 || Boolean(diff.audioDiff.mixChanged);
      if (!targetEffectOk) {
        violations.push({
          code: 'V3_EDIT_NO_VISIBLE_EFFECT',
          severity: 'major',
          maxObservedTargetMad,
          message: `Edit under scope "${editResult.scope}" produced zero measurable visual/audio change (maxTargetMad=${maxObservedTargetMad})`,
        });
      }
    }
  }

  const ok = Boolean(editResult.scopeLockOk && v1.ok && preservationOk && targetEffectOk);
  return {
    ok,
    gateVerdict: ok ? 'pass' : 'fail',
    scope: editResult.scope,
    editLabel: editResult.editLabel,
    scopeLockOk: editResult.scopeLockOk,
    sceneBytesTouched: editResult.sceneBytesTouched,
    v1Ok: v1.ok,
    preservationOk,
    targetEffectOk,
    maxObservedUnaffectedMad,
    maxObservedTargetMad,
    pixelChecks,
    diffSheetPath: diffSheetPath && existsSync(diffSheetPath) ? diffSheetPath : null,
    causalDiff: diff,
    v1,
    violations,
  };
}
