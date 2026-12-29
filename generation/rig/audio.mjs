// Deterministic L2 audio event binding, plan derivation/validation, compilation,
// and sample-exact 48kHz stereo offline mixdown into a single mix-<sha12>.wav.
// ZERO modifications to compile.mjs!

import { digest } from '../../src/contracts.mjs';
import { CANONICAL_CHANNELS, CANONICAL_SAMPLE_RATE, MAX_AUDIO_DURATION_S, decodeWavPcm16, encodeStereoWav16 } from './audio-assets.mjs';

export const AUDIO_EVENT_PREFIX = 'aud_';
export const DEFAULT_BUS_GAIN_DB = {
  narration: 0,
  sfx: -4,
  bgm: -14,
};
export const DEFAULT_DUCK_DB = -10;
export const DEFAULT_DUCK_ATTACK_MS = 80;
export const DEFAULT_DUCK_RELEASE_MS = 180;
export const MIX_CEILING_LINEAR = Math.pow(10, -1.5 / 20); // -1.5 dBFS (~0.8414)
export const NARRATION_TARGET_RMS_DBFS = -18;

const CUE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const BUSES = new Set(['narration', 'sfx', 'bgm']);

function audioError(code, message, detail = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.detail = detail;
  return err;
}

function dbToLinear(db) {
  return Math.pow(10, db / 20);
}

export function hasStoryboardAudio(storyboard) {
  if (!storyboard || typeof storyboard !== 'object') return false;
  if (storyboard.audio && typeof storyboard.audio === 'object') return true;
  return Array.isArray(storyboard.beats) && storyboard.beats.some(b => Boolean(b?.narration));
}

// ============================================================================
// Phase 2a Helper: Idempotent Materialization of aud_* Anchor Events
// ============================================================================
export function expectedAudioAnchorEvents(audioManifest) {
  const out = [];
  if (!audioManifest || !Array.isArray(audioManifest.narrationSchedule)) return out;
  const frames = audioManifest.frames;
  for (const n of audioManifest.narrationSchedule) {
    const startAt = n.masterIn;
    const onsetAt = n.onsetFrame;
    const endAt = n.endFrame;
    if (!Number.isInteger(startAt) || startAt < 0 || startAt >= frames ||
        !Number.isInteger(onsetAt) || onsetAt < 0 || onsetAt >= frames ||
        !Number.isInteger(endAt) || endAt < 0 || endAt >= frames) {
      throw audioError('C2V_AUDIO_ANCHOR_RANGE', `Audio anchor frames for "${n.id}" must lie in [0, ${frames})`);
    }
    out.push({ id: `${AUDIO_EVENT_PREFIX}${n.id}_start`, at: startAt });
    out.push({ id: `${AUDIO_EVENT_PREFIX}${n.id}_onset`, at: onsetAt });
    out.push({ id: `${AUDIO_EVENT_PREFIX}${n.id}_end`, at: endAt });
  }
  return out;
}

export function assertNoHandDeclaredAudioEvents(rigPlan) {
  for (const ev of rigPlan?.events ?? []) {
    if (typeof ev?.id === 'string' && ev.id.startsWith(AUDIO_EVENT_PREFIX)) {
      throw audioError(
        'C2V_AUDIO_RESERVED_EVENT',
        `Reserved audio event prefix "${AUDIO_EVENT_PREFIX}" cannot be hand-declared in rigPlan.events: "${ev.id}"`,
        { eventId: ev.id }
      );
    }
  }
}

// Idempotent: strips any prior aud_* entries and materializes fresh anchors from audioManifest.
// Run immediately on L2 arrival (before diagnoseRig / auditRigAgainstStoryboard / hashing).
export function bindAudioEvents(rigPlan, audioManifest) {
  if (!rigPlan || typeof rigPlan !== 'object') {
    throw audioError('C2V_AUDIO_INPUT', 'Expected rigPlan object for bindAudioEvents');
  }
  const cloned = structuredClone(rigPlan);
  const existing = (cloned.events ?? []).filter(ev => !(typeof ev?.id === 'string' && ev.id.startsWith(AUDIO_EVENT_PREFIX)));
  const anchors = expectedAudioAnchorEvents(audioManifest);
  const existingIds = new Set(existing.map(ev => ev.id));
  for (const a of anchors) {
    if (existingIds.has(a.id)) {
      throw audioError('C2V_AUDIO_RESERVED_EVENT', `Event ID collision on "${a.id}"`);
    }
  }
  cloned.events = [...existing, ...anchors];
  return cloned;
}

// ============================================================================
// Dynamic Realizer Graph Inspection (Anti-Fake-Event Enforcement)
// ============================================================================
export function classifyRigEvents(rigPlan) {
  const byId = new Map();
  for (const ev of rigPlan?.events ?? []) {
    byId.set(ev.id, ev);
  }
  const memo = new Map();
  function isDynamic(evId, stack = new Set()) {
    if (memo.has(evId)) return memo.get(evId);
    const ev = byId.get(evId);
    if (!ev || stack.has(evId)) return false;
    if (ev.on_contact || ev.on_release) {
      memo.set(evId, true);
      return true;
    }
    if (ev.after && typeof ev.after === 'object' && typeof ev.after.event === 'string') {
      stack.add(evId);
      const dyn = isDynamic(ev.after.event, stack);
      stack.delete(evId);
      memo.set(evId, dyn);
      return dyn;
    }
    memo.set(evId, false);
    return false;
  }
  const dynamicEvents = new Set();
  const staticEvents = new Set();
  for (const ev of rigPlan?.events ?? []) {
    if (isDynamic(ev.id)) dynamicEvents.add(ev.id);
    else staticEvents.add(ev.id);
  }
  return { byId, dynamicEvents, staticEvents };
}

function refTimeEventName(bound) {
  if (typeof bound !== 'string') return null;
  const plus = bound.indexOf('+');
  return plus > 0 ? bound.slice(0, plus) : bound;
}

export function findRealizersForL1Event(rigPlan, l1EventId) {
  const { dynamicEvents } = classifyRigEvents(rigPlan);
  const rigEvents = [];
  const dynamicRigEvents = [];
  const staticRigEvents = [];
  const dynamicDrivers = [];
  const dynamicRelations = [];

  for (const ev of rigPlan?.events ?? []) {
    if (!Array.isArray(ev.realizes) || !ev.realizes.includes(l1EventId)) continue;
    rigEvents.push(ev.id);
    if (dynamicEvents.has(ev.id)) dynamicRigEvents.push(ev.id);
    else staticRigEvents.push(ev.id);
  }

  for (const d of rigPlan?.drivers ?? []) {
    if (!Array.isArray(d.realizes) || !d.realizes.includes(l1EventId)) continue;
    // Only onset references (startEvent, when[0]) or an explicit stopEvent indicate
    // that this L1 event is dynamically realized; when[1] is merely the upper window
    // bound where a *subsequent* event terminates an earlier state (e.g., [0, ev_grasp]).
    const onset = Array.isArray(d.when) ? refTimeEventName(d.when[0]) : null;
    const refs = [refTimeEventName(d.startEvent), onset].filter(Boolean);
    if (refs.some(id => dynamicEvents.has(id))) dynamicDrivers.push(d.id);
  }

  for (const r of rigPlan?.relations ?? []) {
    if (!Array.isArray(r.realizes) || !r.realizes.includes(l1EventId)) continue;
    const onset = Array.isArray(r.when) ? refTimeEventName(r.when[0]) : null;
    if (onset && dynamicEvents.has(onset)) dynamicRelations.push(r.id);
  }

  return {
    rigEvents,
    dynamicRigEvents,
    staticRigEvents,
    dynamicDrivers,
    dynamicRelations,
    hasDynamicRealizer: dynamicRigEvents.length > 0 || dynamicDrivers.length > 0 || dynamicRelations.length > 0,
  };
}

// ============================================================================
// Deterministic Audio Plan Derivation & Validation (L1 + L2 -> audioPlan)
// ============================================================================
export function deriveAudioPlan(storyboard, rigPlan, audioManifest, overrides = {}) {
  const cuesOverride = overrides?.cues ?? {};
  const narOverride = overrides?.narration ?? {};
  const clips = [];

  // 1. Narration clips (default pinned to Phase-1 measured schedule; optional surgical event/frame/offset override)
  for (const nar of audioManifest?.narrationSchedule ?? []) {
    const ov = { ...(cuesOverride[nar.id] ?? {}), ...(narOverride[nar.id] ?? {}) };
    let trigger;
    if (ov.event !== undefined) {
      trigger = {
        event: ov.event,
        ...(Number.isInteger(ov.offsetFrames) && ov.offsetFrames !== 0 ? { offsetFrames: ov.offsetFrames } : {}),
      };
    } else if (ov.beat !== undefined) {
      trigger = {
        beat: ov.beat,
        edge: ov.edge ?? 'start',
        ...(Number.isInteger(ov.offsetFrames) && ov.offsetFrames !== 0 ? { offsetFrames: ov.offsetFrames } : {}),
      };
    } else if (Number.isInteger(ov.frame)) {
      trigger = { frame: ov.frame };
    } else {
      trigger = { frame: nar.masterIn + (Number.isInteger(ov.offsetFrames) ? ov.offsetFrames : 0) };
    }
    clips.push({
      id: `clip_nar_${nar.id}`,
      cueId: nar.id,
      bus: 'narration',
      assetId: nar.assetId,
      trigger,
      gainDb: ov.gainDb ?? DEFAULT_BUS_GAIN_DB.narration,
      duckBgm: true,
    });
  }

  // 2. BGM clip
  if (storyboard?.audio?.bgm && audioManifest?.bgmAssetId) {
    const ov = overrides?.bgm ?? {};
    clips.push({
      id: 'clip_bgm_main',
      cueId: 'bgm_main',
      bus: 'bgm',
      assetId: audioManifest.bgmAssetId,
      trigger: { frame: 0 },
      loop: ov.loop ?? true,
      gainDb: ov.gainDb ?? DEFAULT_BUS_GAIN_DB.bgm,
      duckOnSpeech: storyboard.audio.bgm.duckOnSpeech !== false,
      duckDb: ov.duckDb ?? DEFAULT_DUCK_DB,
    });
  }

  // 3. SFX clips derived deterministically from L1 storyboard.audio.cues + rigPlan realizes
  for (const cue of storyboard?.audio?.cues ?? []) {
    const ov = cuesOverride[cue.id] ?? {};
    const assetId = `sfx_${cue.id}`;
    let trigger = null;

    if (cue.event) {
      const realizers = findRealizersForL1Event(rigPlan, cue.event);
      if (ov.event) {
        trigger = { event: ov.event, ...(ov.offsetFrames ? { offsetFrames: ov.offsetFrames } : {}) };
      } else if (realizers.dynamicRigEvents.length > 0) {
        trigger = { event: realizers.dynamicRigEvents[0], ...(ov.offsetFrames ? { offsetFrames: ov.offsetFrames } : {}) };
      } else if (realizers.rigEvents.length > 0) {
        trigger = { event: realizers.rigEvents[0], ...(ov.offsetFrames ? { offsetFrames: ov.offsetFrames } : {}) };
      } else if (cue.beat) {
        // Fallback only if cue also declared a beat AND L1 event had no rig event realizer
        trigger = { beat: cue.beat, edge: 'start', ...(ov.offsetFrames ? { offsetFrames: ov.offsetFrames } : {}) };
      } else {
        throw audioError(
          'C2V_AUDIO_UNBOUND_CUE',
          `L1 audio cue "${cue.id}" references L1 event "${cue.event}", which has no realizing rigPlan.events entry`,
          { cueId: cue.id, l1Event: cue.event }
        );
      }
    } else if (cue.beat) {
      trigger = {
        beat: cue.beat,
        edge: ov.edge ?? 'start',
        ...(ov.offsetFrames ? { offsetFrames: ov.offsetFrames } : {}),
      };
    }

    clips.push({
      id: `clip_sfx_${cue.id}`,
      cueId: cue.id,
      bus: 'sfx',
      assetId,
      l1Event: cue.event ?? null,
      l1Beat: cue.beat ?? null,
      trigger,
      gainDb: ov.gainDb ?? DEFAULT_BUS_GAIN_DB.sfx,
      duckBgm: ov.duckBgm ?? false,
      ...(ov.editorialOccurrence !== undefined ? { editorialOccurrence: ov.editorialOccurrence } : {}),
      ...(ov.editorialSpeedPitch !== undefined ? { editorialSpeedPitch: ov.editorialSpeedPitch } : {}),
      ...(ov.modulateByEntity !== undefined ? { modulateByEntity: ov.modulateByEntity } : {}),
      ...(ov.physicsModulation !== undefined ? { physicsModulation: structuredClone(ov.physicsModulation) } : {}),
    });
  }

  const plan = {
    version: 'rig-audio-plan-v1',
    clips,
    ...(Number.isFinite(overrides?.masterTargetLufs) ? { masterTargetLufs: overrides.masterTargetLufs } : {}),
  };
  validateAudioPlan(storyboard, rigPlan, plan, audioManifest);
  return plan;
}

export function validateAudioPlan(storyboard, rigPlan, audioPlan, audioManifest) {
  if (!audioPlan || typeof audioPlan !== 'object' || audioPlan.version !== 'rig-audio-plan-v1' || !Array.isArray(audioPlan.clips)) {
    throw audioError('C2V_AUDIO_PLAN_SCHEMA', 'Invalid audioPlan structure');
  }
  const { byId: rigEventsById, dynamicEvents } = classifyRigEvents(rigPlan);
  const beatIds = new Set((storyboard?.beats ?? []).map(b => b.id));
  const seenIds = new Set();

  for (const clip of audioPlan.clips) {
    if (!clip || typeof clip !== 'object' || !CUE_ID_RE.test(clip.id || '') || seenIds.has(clip.id)) {
      throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Invalid or duplicate audio clip id: ${clip?.id}`);
    }
    seenIds.add(clip.id);
    if (!BUSES.has(clip.bus)) {
      throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Invalid bus "${clip.bus}" on clip "${clip.id}"`);
    }
    if (!audioManifest?.assets?.[clip.assetId]) {
      throw audioError('C2V_AUDIO_ASSET_MISSING', `Audio clip "${clip.id}" references unknown manifest asset "${clip.assetId}"`);
    }
    const tr = clip.trigger;
    if (!tr || typeof tr !== 'object') {
      throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Missing trigger on clip "${clip.id}"`);
    }
    const kindCount = ['event', 'beat', 'frame'].filter(k => tr[k] !== undefined).length;
    if (kindCount !== 1) {
      throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Clip "${clip.id}" trigger must specify exactly one of {event, beat, frame}`);
    }
    if (tr.offsetFrames !== undefined && !Number.isInteger(tr.offsetFrames)) {
      throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Clip "${clip.id}" offsetFrames must be an integer`);
    }
    if (tr.event !== undefined && !rigEventsById.has(tr.event)) {
      throw audioError('C2V_AUDIO_UNRESOLVED_EVENT', `Clip "${clip.id}" references unknown rig event "${tr.event}"`);
    }
    if (
      clip.bus === 'narration' &&
      tr.event !== undefined &&
      tr.event.startsWith(`${AUDIO_EVENT_PREFIX}${clip.cueId}_`)
    ) {
      throw audioError(
        'C2V_AUDIO_NARRATION_CYCLE',
        `Narration clip "${clip.id}" cannot trigger on its own audio anchor "${tr.event}"`
      );
    }
    if (tr.beat !== undefined) {
      if (!beatIds.has(tr.beat)) {
        throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Clip "${clip.id}" references unknown beat "${tr.beat}"`);
      }
      if (tr.edge !== 'start' && tr.edge !== 'end') {
        throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Clip "${clip.id}" beat trigger edge must be "start" or "end"`);
      }
    }
    if (tr.frame !== undefined && (!Number.isInteger(tr.frame) || tr.frame < 0)) {
      throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Clip "${clip.id}" frame trigger must be a non-negative integer`);
    }
  }

  // L1 -> L2 semantic cue binding enforcement (blocks hardcoded frame literals & fake static `at` events!)
  for (const cue of storyboard?.audio?.cues ?? []) {
    const matched = audioPlan.clips.filter(c => c.bus === 'sfx' && c.cueId === cue.id);
    if (!matched.length) {
      throw audioError('C2V_AUDIO_MISSING_CUE', `Storyboard audio cue "${cue.id}" is missing from audioPlan`);
    }
    for (const clip of matched) {
      if (cue.event) {
        if (clip.trigger.frame !== undefined) {
          throw audioError(
            'C2V_AUDIO_STATIC_REALIZER_FORBIDDEN',
            `Event-bound audio cue "${cue.id}" (L1 event "${cue.event}") cannot use absolute frame literal`,
            { cueId: cue.id, l1Event: cue.event }
          );
        }
        const realizers = findRealizersForL1Event(rigPlan, cue.event);
        if (clip.trigger.event !== undefined) {
          const evObj = rigEventsById.get(clip.trigger.event);
          if (!Array.isArray(evObj?.realizes) || !evObj.realizes.includes(cue.event)) {
            throw audioError(
              'C2V_AUDIO_UNBOUND_CUE',
              `Clip "${clip.id}" bound to rig event "${clip.trigger.event}" whose realizes does not include L1 event "${cue.event}"`,
              { cueId: cue.id, rigEvent: clip.trigger.event, l1Event: cue.event }
            );
          }
          if (realizers.hasDynamicRealizer && !dynamicEvents.has(clip.trigger.event)) {
            throw audioError(
              'C2V_AUDIO_STATIC_REALIZER_FORBIDDEN',
              `L1 event "${cue.event}" has dynamic realizers (${realizers.dynamicRigEvents.join(', ')}); cue "${cue.id}" cannot bind to static at-event "${clip.trigger.event}"`,
              { cueId: cue.id, l1Event: cue.event, rigEvent: clip.trigger.event, dynamicRealizers: realizers.dynamicRigEvents }
            );
          }
        } else if (realizers.hasDynamicRealizer) {
          throw audioError(
            'C2V_AUDIO_STATIC_REALIZER_FORBIDDEN',
            `L1 event "${cue.event}" has dynamic realizers; cue "${cue.id}" must bind to a dynamic rig event rather than a beat edge`,
            { cueId: cue.id, l1Event: cue.event }
          );
        }
      } else if (cue.beat && clip.trigger.beat !== cue.beat) {
        throw audioError(
          'C2V_AUDIO_UNBOUND_CUE',
          `Beat-bound audio cue "${cue.id}" expected beat "${cue.beat}", got "${clip.trigger.beat ?? 'non-beat'}"`
        );
      }
    }
  }
  return { ok: true };
}

// ============================================================================
// Pure Deterministic Audio Plan Compiler (O(1), Zero Side Effects)
// ============================================================================
export function compileAudioPlan(rigCompiled, audioPlan, audioManifest, beats) {
  if (!rigCompiled || !rigCompiled.events) {
    throw audioError('C2V_AUDIO_INPUT', 'Expected compiled rig for compileAudioPlan');
  }
  if (!audioManifest || !Number.isInteger(audioManifest.fps) || !Number.isInteger(audioManifest.frames)) {
    throw audioError('C2V_AUDIO_INPUT', 'Invalid audioManifest');
  }
  const { fps, frames } = audioManifest;
  if (frames / fps > MAX_AUDIO_DURATION_S) {
    throw audioError('C2V_AUDIO_DURATION_LIMIT', `Clip exceeds ${MAX_AUDIO_DURATION_S}s audio v0.1 cap`);
  }
  const beatMap = new Map((beats ?? []).map(b => [b.id, b]));
  const compiledClips = [];
  const resolvedEvents = {};
  const duckWindows = [];
  const narIntervals = [];

  for (const clip of audioPlan.clips ?? []) {
    const asset = audioManifest.assets?.[clip.assetId];
    if (!asset) {
      throw audioError('C2V_AUDIO_ASSET_MISSING', `Missing asset "${clip.assetId}" in manifest`);
    }
    const [num, den] = String(asset.time_base).split('/').map(BigInt);
    const sourceLimit = BigInt(asset.ticks) * num * BigInt(fps);

    const tr = clip.trigger;
    const offset = tr.offsetFrames ?? 0;

    // Dual-clock Editorial Shot Graph support:
    // - Narration & BGM live strictly on the edit clock (single occurrence).
    // - World-event-triggered SFX project through rigCompiled.editorial.eventOccurrences (supporting slow-mo & instant replays!).
    const triggerInstances = [];
    if (tr.event !== undefined) {
      if (rigCompiled.hasEditorial && !tr.event.startsWith(AUDIO_EVENT_PREFIX)) {
        const rawOccs = rigCompiled.editorial?.eventOccurrences?.[tr.event] ?? [];
        const audibleOccs = rawOccs.filter(o => o.audioMode !== 'mute_world_sfx');
        if (clip.bus === 'sfx') {
          const mode = clip.editorialOccurrence ?? 'all';
          const selectedOccs = mode === 'first' ? audibleOccs.slice(0, 1) : audibleOccs;
          for (let oi = 0; oi < selectedOccs.length; oi++) {
            const occ = selectedOccs[oi];
            triggerInstances.push({
              clipId: oi === 0 ? clip.id : `${clip.id}__occ${oi}`,
              baseFrame: occ.editFrame,
              editorialShotId: occ.shotId,
              editorialSpeed: occ.speed,
              worldEventFrame: occ.worldFrame,
            });
          }
        } else {
          const evFrame = rigCompiled.events[tr.event];
          if (!Number.isInteger(evFrame)) {
            throw audioError('C2V_AUDIO_UNRESOLVED_EVENT', `Rig event "${tr.event}" did not project onto any edit frame`);
          }
          const primaryOcc = audibleOccs[0] ?? rawOccs[0] ?? null;
          triggerInstances.push({
            clipId: clip.id,
            baseFrame: evFrame,
            editorialShotId: primaryOcc?.shotId ?? null,
            editorialSpeed: primaryOcc?.speed ?? 1,
            worldEventFrame: primaryOcc?.worldFrame ?? null,
          });
        }
      } else {
        const evFrame = rigCompiled.events[tr.event];
        if (!Number.isInteger(evFrame)) {
          throw audioError('C2V_AUDIO_UNRESOLVED_EVENT', `Rig event "${tr.event}" did not resolve to an integer frame`);
        }
        triggerInstances.push({ clipId: clip.id, baseFrame: evFrame, editorialShotId: null, editorialSpeed: 1, worldEventFrame: null });
      }
    } else if (tr.beat !== undefined) {
      const b = beatMap.get(tr.beat);
      if (!b) throw audioError('C2V_AUDIO_PLAN_SCHEMA', `Unknown beat "${tr.beat}" in compileAudioPlan`);
      const baseFrame = tr.edge === 'end' ? Math.max(b.start, b.end - 1) : b.start;
      triggerInstances.push({ clipId: clip.id, baseFrame, editorialShotId: null, editorialSpeed: 1, worldEventFrame: null });
    } else {
      triggerInstances.push({ clipId: clip.id, baseFrame: tr.frame, editorialShotId: null, editorialSpeed: 1, worldEventFrame: null });
    }

    for (const inst of triggerInstances) {
      const masterIn = inst.baseFrame + offset;
      if (!Number.isInteger(masterIn) || masterIn < 0 || masterIn >= frames) {
        throw audioError(
          'C2V_AUDIO_TIME_OUT_OF_RANGE',
          `Audio clip "${inst.clipId}" resolved masterIn=${masterIn} outside [0, ${frames})`,
          { clipId: inst.clipId, masterIn, frames }
        );
      }

      const srcIn = clip.srcIn ?? 0;
      const maxSrcFrames = Number((sourceLimit) / den);
      const desiredDuration = clip.bus === 'bgm' && clip.loop
        ? (frames - masterIn)
        : (clip.srcOut !== undefined ? clip.srcOut - srcIn : asset.durationFrames - srcIn);

      if (!clip.loop) {
        const requestedSrcOut = srcIn + desiredDuration;
        if (requestedSrcOut <= srcIn || BigInt(requestedSrcOut) * den > sourceLimit + den) {
          if (BigInt(srcIn) * den >= sourceLimit) {
            throw audioError('C2V_AUDIO_TRIM_OUT_OF_BOUNDS', `Clip "${inst.clipId}" srcIn=${srcIn} exceeds source duration`);
          }
        }
      }

      let masterOut;
      if (clip.bus === 'narration') {
        masterOut = masterIn + desiredDuration;
        if (masterOut > frames) {
          throw audioError('C2V_AUDIO_OVERFLOW', `Narration clip "${inst.clipId}" overflows film end (${masterOut} > ${frames})`);
        }
        narIntervals.push({ id: inst.clipId, masterIn, masterOut });
      } else {
        masterOut = Math.min(frames, masterIn + desiredDuration);
      }

      const durationFrames = masterOut - masterIn;
      if (durationFrames <= 0) {
        throw audioError('C2V_AUDIO_TIME_OUT_OF_RANGE', `Audio clip "${inst.clipId}" has zero duration`);
      }

      let modulation = null;
      if (clip.bus === 'sfx' && (clip.modulateByEntity || clip.physicsModulation)) {
        const pm = typeof clip.physicsModulation === 'object' && clip.physicsModulation
          ? clip.physicsModulation
          : { entity: clip.modulateByEntity };
        const entId = pm.entity ?? clip.modulateByEntity;
        if (typeof entId === 'string' && typeof rigCompiled === 'function') {
          const sampleF = Math.max(0, Math.min(frames - 1, masterIn > 0 ? masterIn - 1 : 0));
          const snap = rigCompiled(sampleF);
          const ent = snap?.entities?.[entId];
          if (ent) {
            const rawSpeed = Number.isFinite(ent.speed) ? ent.speed : 0;
            // Normalize out editorial time-stretch when measuring physical impact speed
            const speed = inst.editorialSpeed > 0 ? rawSpeed / inst.editorialSpeed : rawSpeed;
            const refSpeed = Number.isFinite(pm.refSpeed) && pm.refSpeed > 0.1 ? pm.refSpeed : 6.0;
            const speedRatio = Math.max(0.25, Math.min(2.5, speed / refSpeed));
            const gainFromSpeed = Math.max(-5, Math.min(3, 6 * Math.log2(speedRatio)));
            let gainFromDist = 0;
            let measuredDist = null;
            let lpfFromDist = 18000;
            if (snap?.camera?.position && ent.anchors?.center) {
              const cp = snap.camera.position;
              const ec = ent.anchors.center;
              measuredDist = Math.hypot(ec.x - cp.x, ec.y - cp.y, (ec.z ?? 0) - (cp.z ?? 0));
              const refDist = Number.isFinite(pm.refDistance) && pm.refDistance > 10 ? pm.refDistance : 1400;
              const dRatio = Math.max(0.5, Math.min(3.0, measuredDist / refDist));
              gainFromDist = Math.max(-6, Math.min(2, -4 * Math.log2(dRatio)));
              lpfFromDist = Math.max(2400, Math.min(18000, 14000 / Math.pow(dRatio, 0.75)));
            }
            const pitchSpan = Number.isFinite(pm.pitchRange) ? Math.min(0.15, Math.max(0, pm.pitchRange)) : 0.06;
            const pitchRate = +(1 + pitchSpan * Math.tanh(Math.log2(speedRatio))).toFixed(4);
            const lpfSpeed = Math.max(3200, Math.min(18000, 8500 * Math.pow(speedRatio, 0.5)));
            modulation = {
              entity: entId,
              measuredSpeed: +speed.toFixed(2),
              measuredDist: measuredDist !== null ? +measuredDist.toFixed(2) : null,
              gainDbOffset: +Math.max(-6, Math.min(3, gainFromSpeed + gainFromDist)).toFixed(3),
              lpfCutoffHz: +Math.min(lpfSpeed, lpfFromDist).toFixed(1),
              pitchRate,
            };
          }
        }
      }
      // Editorial slow-motion acoustic pitch & warmth scaling for world-event SFX
      if (clip.bus === 'sfx' && inst.editorialSpeed > 0 && inst.editorialSpeed < 0.9 && clip.editorialSpeedPitch !== false) {
        const slowPitch = Math.max(0.62, Math.min(1.0, Math.pow(inst.editorialSpeed, 0.35)));
        const slowLpf = Math.max(2600, Math.min(16000, 14000 * Math.pow(inst.editorialSpeed, 0.42)));
        modulation = {
          entity: modulation?.entity ?? null,
          measuredSpeed: modulation?.measuredSpeed ?? null,
          measuredDist: modulation?.measuredDist ?? null,
          gainDbOffset: modulation?.gainDbOffset ?? 0,
          lpfCutoffHz: +Math.min(modulation?.lpfCutoffHz ?? 18000, slowLpf).toFixed(1),
          pitchRate: +((modulation?.pitchRate ?? 1.0) * slowPitch).toFixed(4),
          editorialSpeed: inst.editorialSpeed,
        };
      }

      const compiled = {
        id: inst.clipId,
        cueId: clip.cueId,
        bus: clip.bus,
        assetId: clip.assetId,
        source: asset.source,
        l1Event: clip.l1Event ?? null,
        l1Beat: clip.l1Beat ?? null,
        trigger: structuredClone(tr),
        masterIn,
        masterOut,
        durationFrames,
        srcIn,
        srcOut: clip.loop ? maxSrcFrames : Math.min(maxSrcFrames, srcIn + durationFrames),
        loop: Boolean(clip.loop),
        gainDb: clip.gainDb ?? DEFAULT_BUS_GAIN_DB[clip.bus],
        duckOnSpeech: Boolean(clip.duckOnSpeech),
        duckDb: clip.duckDb ?? DEFAULT_DUCK_DB,
        duckBgm: Boolean(clip.duckBgm),
        ...(inst.editorialShotId ? { editorialShotId: inst.editorialShotId, editorialSpeed: inst.editorialSpeed, worldEventFrame: inst.worldEventFrame } : {}),
        ...(modulation ? { modulation } : {}),
      };
      compiledClips.push(compiled);
      if (resolvedEvents[clip.cueId] === undefined) resolvedEvents[clip.cueId] = masterIn;
      if (clip.bus === 'narration' || clip.duckBgm) {
        duckWindows.push({ startFrame: masterIn, endFrame: masterOut, cueId: clip.cueId, bus: clip.bus });
      }
    }
  }

  // Pairwise narration non-overlap check (order-independent so event-anchored narration shifts are checked safely)
  narIntervals.sort((a, b) => a.masterIn - b.masterIn || a.masterOut - b.masterOut);
  for (let i = 1; i < narIntervals.length; i++) {
    if (narIntervals[i].masterIn < narIntervals[i - 1].masterOut) {
      throw audioError(
        'C2V_AUDIO_OVERLAP',
        `Narration clip "${narIntervals[i].id}" overlaps "${narIntervals[i - 1].id}" (${narIntervals[i].masterIn} < ${narIntervals[i - 1].masterOut})`
      );
    }
  }

  return {
    version: 'rig-audio-compiled-v1',
    fps,
    frames,
    sampleRate: CANONICAL_SAMPLE_RATE,
    channels: CANONICAL_CHANNELS,
    clips: compiledClips,
    events: resolvedEvents,
    duckWindows,
    ...(Number.isFinite(audioPlan.masterTargetLufs) ? { masterTargetLufs: audioPlan.masterTargetLufs } : {}),
    summary: {
      clipCount: compiledClips.length,
      narrationCount: compiledClips.filter(c => c.bus === 'narration').length,
      sfxCount: compiledClips.filter(c => c.bus === 'sfx').length,
      bgmCount: compiledClips.filter(c => c.bus === 'bgm').length,
      timeline: compiledClips.map(c => ({
        id: c.id,
        cueId: c.cueId,
        bus: c.bus,
        masterIn: c.masterIn,
        masterOut: c.masterOut,
      })),
    },
  };
}

// ============================================================================
// Pure-Node ITU-R BS.1770-4 K-Weighted Integrated Loudness Measurement (48 kHz)
// ============================================================================
export function measureLoudnessLufs(left, right, sampleRate = CANONICAL_SAMPLE_RATE) {
  const n = left.length;
  if (!n || sampleRate !== 48000) return -120;
  // Exact ITU-R BS.1770-4 48kHz biquad coefficients: Stage 1 pre-filter shelf + Stage 2 RLB high-pass
  const b1 = [1.53512485958697, -2.69169618940638, 1.19839281085285];
  const a1 = [1.0, -1.69065929318241, 0.73248077421585];
  const b2 = [1.0, -2.0, 1.0];
  const a2 = [1.0, -1.99004745483398, 0.99007225036621];

  const applyBiquad = (src, b, a) => {
    const out = new Float64Array(src.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < src.length; i++) {
      const x0 = src[i];
      const y0 = b[0] * x0 + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2;
      out[i] = y0;
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    }
    return out;
  };

  const kL = applyBiquad(applyBiquad(left, b1, a1), b2, a2);
  const kR = applyBiquad(applyBiquad(right, b1, a1), b2, a2);

  const blockSamples = Math.round(0.400 * sampleRate); // 400ms
  const hopSamples = Math.round(0.100 * sampleRate);   // 75% overlap
  const blocks = [];
  for (let s = 0; s + blockSamples <= n; s += hopSamples) {
    let sumL = 0, sumR = 0;
    for (let i = s; i < s + blockSamples; i++) {
      sumL += kL[i] * kL[i];
      sumR += kR[i] * kR[i];
    }
    const z = (sumL + sumR) / blockSamples;
    const lufs = z > 1e-12 ? -0.691 + 10 * Math.log10(z) : -120;
    if (lufs > -70) blocks.push({ z, lufs });
  }
  if (blocks.length === 0) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += kL[i] * kL[i] + kR[i] * kR[i];
    const z = sum / Math.max(1, n);
    return z > 1e-12 ? +(-0.691 + 10 * Math.log10(z)).toFixed(2) : -120;
  }
  const absMeanZ = blocks.reduce((acc, b) => acc + b.z, 0) / blocks.length;
  const relThresh = -0.691 + 10 * Math.log10(absMeanZ) - 10;
  const gated = blocks.filter(b => b.lufs >= relThresh);
  const finalZ = (gated.length ? gated : blocks).reduce((acc, b) => acc + b.z, 0) / (gated.length || blocks.length);
  return finalZ > 1e-12 ? +(-0.691 + 10 * Math.log10(finalZ)).toFixed(2) : -120;
}

// ============================================================================
// Pure-Node 48kHz Stereo Sample-Exact Offline Mixdown
// ============================================================================
export function mixAudioPlan(compiledAudio, audioManifest, sourceBuffers, options = {}) {
  const { fps, frames, sampleRate } = compiledAudio;
  const totalSamples = Math.round((frames / fps) * sampleRate);
  if (totalSamples <= 0) {
    throw audioError('C2V_AUDIO_MIX', 'Total samples must be positive');
  }

  const busL = {
    narration: new Float64Array(totalSamples),
    sfx: new Float64Array(totalSamples),
    bgm: new Float64Array(totalSamples),
  };
  const busR = {
    narration: new Float64Array(totalSamples),
    sfx: new Float64Array(totalSamples),
    bgm: new Float64Array(totalSamples),
  };

  // Precompute sample-exact cosine ducking gain curve for BGM
  const bgmDuckCurve = new Float64Array(totalSamples).fill(1.0);
  const attackSamples = Math.round((DEFAULT_DUCK_ATTACK_MS / 1000) * sampleRate);
  const releaseSamples = Math.round((DEFAULT_DUCK_RELEASE_MS / 1000) * sampleRate);

  const bgmClip = compiledAudio.clips.find(c => c.bus === 'bgm' && c.duckOnSpeech);
  const duckMinLin = bgmClip ? dbToLinear(bgmClip.duckDb ?? DEFAULT_DUCK_DB) : dbToLinear(DEFAULT_DUCK_DB);
  for (const w of compiledAudio.duckWindows ?? []) {
    const s0 = Math.round((w.startFrame / fps) * sampleRate);
    const s1 = Math.round((w.endFrame / fps) * sampleRate);
    const a0 = Math.max(0, s0 - attackSamples);
    const r1 = Math.min(totalSamples, s1 + releaseSamples);
    for (let i = a0; i < r1; i++) {
      let g = duckMinLin;
      if (i < s0 && attackSamples > 0) {
        const u = (i - a0) / (s0 - a0);
        g = 1 - (1 - duckMinLin) * 0.5 * (1 - Math.cos(Math.PI * u));
      } else if (i >= s1 && releaseSamples > 0) {
        const u = (i - s1) / Math.max(1, r1 - s1);
        g = duckMinLin + (1 - duckMinLin) * 0.5 * (1 - Math.cos(Math.PI * u));
      }
      if (g < bgmDuckCurve[i]) bgmDuckCurve[i] = g;
    }
  }

  const clipFadeSamples = Math.round(0.010 * sampleRate); // 10ms anti-click
  const xfadeSamples = Math.round(0.060 * sampleRate); // 60ms BGM loop crossfade

  for (const clip of compiledAudio.clips) {
    const asset = audioManifest.assets[clip.assetId];
    const wavBuf = sourceBuffers[asset.publicPath] ?? sourceBuffers[asset.source] ?? sourceBuffers[clip.assetId];
    if (!Buffer.isBuffer(wavBuf)) {
      throw audioError('C2V_AUDIO_BUFFER_MISSING', `Missing PCM WAV buffer for asset "${clip.assetId}" (${asset.publicPath})`);
    }
    const pcm = decodeWavPcm16(wavBuf);
    if (pcm.sampleRate !== sampleRate) {
      throw audioError('C2V_AUDIO_SAMPLE_RATE', `Asset "${clip.assetId}" sampleRate ${pcm.sampleRate} !== ${sampleRate}`);
    }

    // Bus loudness normalization for narration (unweighted active RMS -> -18 dBFS, clamped +-12 dB)
    let normGain = 1.0;
    if (clip.bus === 'narration' && Number.isFinite(asset.activeRmsDbfs) && asset.activeRmsDbfs > -60) {
      const deltaDb = Math.max(-12, Math.min(12, NARRATION_TARGET_RMS_DBFS - asset.activeRmsDbfs));
      normGain = dbToLinear(deltaDb);
    }
    const mod = clip.modulation ?? null;
    const modGainLin = mod && Number.isFinite(mod.gainDbOffset) ? dbToLinear(mod.gainDbOffset) : 1.0;
    const clipGain = dbToLinear(clip.gainDb) * normGain * modGainLin;
    const dstStart = Math.round((clip.masterIn / fps) * sampleRate);
    const dstEnd = Math.min(totalSamples, Math.round((clip.masterOut / fps) * sampleRate));
    const dstLen = dstEnd - dstStart;
    if (dstLen <= 0) continue;

    const srcStart = Math.round((clip.srcIn / fps) * sampleRate);
    let srcL = pcm.left;
    let srcR = pcm.right;
    let srcAvail = Math.max(0, pcm.frames - srcStart);
    if (srcAvail <= 0) continue;

    // Optional deterministic L2 physical parameter modulation (micro-pitch resampling + 1-pole LPF)
    if (mod && !clip.loop) {
      const rate = Number.isFinite(mod.pitchRate) ? Math.max(0.85, Math.min(1.18, mod.pitchRate)) : 1.0;
      const outLen = Math.max(1, Math.min(dstLen, Math.floor(srcAvail / rate)));
      const modL = new Float64Array(outLen);
      const modR = new Float64Array(outLen);
      const cutHz = Number.isFinite(mod.lpfCutoffHz) ? Math.max(800, Math.min(20000, mod.lpfCutoffHz)) : 20000;
      const alpha = cutHz >= 19500 ? 1.0 : Math.min(1.0, (2 * Math.PI * cutHz) / (2 * Math.PI * cutHz + sampleRate));
      let fl = 0, fr = 0;
      for (let j = 0; j < outLen; j++) {
        const pos = srcStart + j * rate;
        const i0 = Math.floor(pos);
        const frac = pos - i0;
        const i1 = Math.min(pcm.frames - 1, i0 + 1);
        const sL = pcm.left[i0] * (1 - frac) + pcm.left[i1] * frac;
        const sR = pcm.right[i0] * (1 - frac) + pcm.right[i1] * frac;
        fl += alpha * (sL - fl);
        fr += alpha * (sR - fr);
        modL[j] = fl;
        modR[j] = fr;
      }
      srcL = modL;
      srcR = modR;
      srcAvail = outLen;
    }

    const targetL = busL[clip.bus];
    const targetR = busR[clip.bus];
    const applyDuck = clip.bus === 'bgm' && clip.duckOnSpeech;

    if (clip.loop && srcAvail < dstLen) {
      // Sample-exact seamless crossfaded looping strictly within pcm.frames
      const xf = Math.min(xfadeSamples, Math.floor(srcAvail / 4));
      const stride = Math.max(1, srcAvail - xf);
      let cursor = 0;
      while (cursor < dstLen) {
        const segLen = Math.min(srcAvail, dstLen - cursor);
        for (let j = 0; j < segLen; j++) {
          const outIdx = dstStart + cursor + j;
          if (outIdx >= totalSamples) break;
          let segEnv = 1;
          if (cursor > 0 && xf > 0 && j < xf) {
            segEnv = 0.5 * (1 - Math.cos((Math.PI * j) / xf));
          }
          if (cursor + srcAvail < dstLen && xf > 0 && j >= srcAvail - xf) {
            const u = (j - (srcAvail - xf)) / xf;
            segEnv *= 0.5 * (1 + Math.cos(Math.PI * u));
          }
          const edgeDistStart = cursor + j;
          const edgeDistEnd = dstLen - 1 - (cursor + j);
          const fSamp = Math.min(clipFadeSamples, Math.floor(dstLen / 2));
          if (fSamp > 0 && edgeDistStart < fSamp) segEnv *= 0.5 * (1 - Math.cos((Math.PI * edgeDistStart) / fSamp));
          if (fSamp > 0 && edgeDistEnd < fSamp) segEnv *= 0.5 * (1 - Math.cos((Math.PI * edgeDistEnd) / fSamp));
          const g = clipGain * segEnv * (applyDuck ? bgmDuckCurve[outIdx] : 1);
          targetL[outIdx] += pcm.left[srcStart + j] * g;
          targetR[outIdx] += pcm.right[srcStart + j] * g;
        }
        cursor += stride;
      }
    } else {
      const readBase = mod ? 0 : srcStart;
      const copyLen = Math.min(dstLen, srcAvail);
      const fSamp = Math.min(clipFadeSamples, Math.floor(copyLen / 2));
      for (let j = 0; j < copyLen; j++) {
        const outIdx = dstStart + j;
        let env = 1;
        if (fSamp > 0 && j < fSamp) env = 0.5 * (1 - Math.cos((Math.PI * j) / fSamp));
        else if (fSamp > 0 && j >= copyLen - fSamp) env = 0.5 * (1 - Math.cos((Math.PI * (copyLen - 1 - j)) / fSamp));
        const g = clipGain * env * (applyDuck ? bgmDuckCurve[outIdx] : 1);
        targetL[outIdx] += srcL[readBase + j] * g;
        targetR[outIdx] += srcR[readBase + j] * g;
      }
    }
  }

  // Sum buses + master head/tail 20ms cosine fade
  const mixL = new Float64Array(totalSamples);
  const mixR = new Float64Array(totalSamples);
  const masterFade = Math.min(Math.round(0.020 * sampleRate), Math.floor(totalSamples / 2));
  for (let i = 0; i < totalSamples; i++) {
    let f = 1;
    if (masterFade > 0 && i < masterFade) f = 0.5 * (1 - Math.cos((Math.PI * i) / masterFade));
    else if (masterFade > 0 && i >= totalSamples - masterFade) f = 0.5 * (1 - Math.cos((Math.PI * (totalSamples - 1 - i)) / masterFade));
    mixL[i] = (busL.narration[i] + busL.sfx[i] + busL.bgm[i]) * f;
    mixR[i] = (busR.narration[i] + busR.sfx[i] + busR.bgm[i]) * f;
  }

  // Optional pure-Node ITU-R BS.1770 K-weighted LUFS mastering makeup (opt-in; 0 bit change when unset!)
  const targetLufs = options?.masterTargetLufs ?? compiledAudio.masterTargetLufs ?? null;
  if (Number.isFinite(targetLufs)) {
    const preLufs = measureLoudnessLufs(mixL, mixR, sampleRate);
    if (preLufs > -60) {
      const makeupDb = Math.max(-8, Math.min(8, targetLufs - preLufs));
      const makeupLin = dbToLinear(makeupDb);
      for (let i = 0; i < totalSamples; i++) {
        mixL[i] *= makeupLin;
        mixR[i] *= makeupLin;
      }
    }
  }

  // Windowed smooth soft limiter (-1.5 dBFS ceiling, 5ms lookahead smoothing, avoids global crushing)
  const lookSamples = Math.round(0.005 * sampleRate); // 240 samples
  const peakEnv = new Float64Array(totalSamples);
  // Sliding window max (O(N) monotonic deque)
  const deque = new Int32Array(totalSamples);
  let head = 0, tail = 0;
  for (let i = 0; i < totalSamples; i++) {
    const m = Math.max(Math.abs(mixL[i]), Math.abs(mixR[i]));
    while (tail > head) {
      const idx = deque[tail - 1];
      const prevM = Math.max(Math.abs(mixL[idx]), Math.abs(mixR[idx]));
      if (prevM <= m) tail--;
      else break;
    }
    deque[tail++] = i;
    while (head < tail && deque[head] < i - lookSamples) head++;
    const winIdx = deque[head];
    peakEnv[i] = Math.max(Math.abs(mixL[winIdx]), Math.abs(mixR[winIdx]));
  }
  // Smooth release & apply gain reduction only where peakEnv > MIX_CEILING_LINEAR
  let smoothGain = 1.0;
  let limiterEngagedSamples = 0;
  const relCoeff = Math.exp(-1 / (0.040 * sampleRate)); // 40ms smooth release
  const attCoeff = Math.exp(-1 / (0.002 * sampleRate)); // 2ms fast attack
  for (let i = 0; i < totalSamples; i++) {
    const desired = peakEnv[i] > MIX_CEILING_LINEAR ? MIX_CEILING_LINEAR / peakEnv[i] : 1.0;
    if (desired < smoothGain) smoothGain = desired + (smoothGain - desired) * attCoeff;
    else smoothGain = desired + (smoothGain - desired) * relCoeff;
    const g = Math.min(1.0, smoothGain);
    if (g < 0.999) limiterEngagedSamples++;
    mixL[i] = Math.max(-MIX_CEILING_LINEAR, Math.min(MIX_CEILING_LINEAR, mixL[i] * g));
    mixR[i] = Math.max(-MIX_CEILING_LINEAR, Math.min(MIX_CEILING_LINEAR, mixR[i] * g));
  }

  // Compute compact per-frame 4-channel Uint8 RMS envelope [total, narration, sfx, bgm]
  const envBytes = Buffer.alloc(frames * 4);
  const spf = sampleRate / fps;
  const frameRmsByte = (arrL, arrR, s0, s1) => {
    let sq = 0;
    const n = Math.max(1, s1 - s0);
    for (let i = s0; i < s1; i++) {
      const m = 0.5 * (arrL[i] + arrR[i]);
      sq += m * m;
    }
    const r = Math.sqrt(sq / n);
    // Compress gently onto [0..255] via sqrt perceptual curve
    return Math.max(0, Math.min(255, Math.round(Math.min(1, Math.sqrt(r)) * 255)));
  };
  for (let f = 0; f < frames; f++) {
    const s0 = Math.floor(f * spf);
    const s1 = Math.min(totalSamples, Math.floor((f + 1) * spf));
    envBytes[f * 4 + 0] = frameRmsByte(mixL, mixR, s0, s1);
    envBytes[f * 4 + 1] = frameRmsByte(busL.narration, busR.narration, s0, s1);
    envBytes[f * 4 + 2] = frameRmsByte(busL.sfx, busR.sfx, s0, s1);
    envBytes[f * 4 + 3] = frameRmsByte(busL.bgm, busR.bgm, s0, s1);
  }

  const mixWav = encodeStereoWav16(mixL, mixR, sampleRate);
  const mixSha256 = digest(mixWav);
  const mixRelPath = `audio/mix-${mixSha256.slice(0, 12)}.wav`;
  const mixPublicPath = `public/${mixRelPath}`;

  let peakLin = 0, sqTotal = 0;
  for (let i = 0; i < totalSamples; i++) {
    const m = Math.max(Math.abs(mixL[i]), Math.abs(mixR[i]));
    if (m > peakLin) peakLin = m;
    const mono = 0.5 * (mixL[i] + mixR[i]);
    sqTotal += mono * mono;
  }
  const rmsLin = Math.sqrt(sqTotal / totalSamples);
  const toDbfs = (v) => v <= 1e-9 ? -120 : +(20 * Math.log10(v)).toFixed(2);
  const integratedLufs = measureLoudnessLufs(mixL, mixR, sampleRate);

  return {
    mixWav,
    mixSha256,
    mixRelPath,
    mixPublicPath,
    bytes: mixWav.length,
    totalSamples,
    envelopeBase64: envBytes.toString('base64'),
    stats: {
      peakDbfs: toDbfs(peakLin),
      rmsDbfs: toDbfs(rmsLin),
      integratedLufs,
      limiterEngagedSamples,
      duckWindowCount: compiledAudio.duckWindows.length,
    },
  };
}
