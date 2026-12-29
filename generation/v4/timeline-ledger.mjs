// Code2Video v4.0 — Step 1: Elastic Segment Skeleton, Turn-Versioned Requirement Ledger,
// and Bidirectional Temporal-Acoustic Compiler (On-Demand STN + Closed-Loop BS.1770 Mixing).
//
// Core Design Principles:
//   - Zero Turn-1 790-line rewrite tax: clean beats[] with explicit `intent: "animate" | "hold"`
//     so freeze detection cleanly separates dead-frozen animation beats from legal ending holds!
//   - Turn-Versioned Requirement Ledger (`active | superseded`) anchored to `beatIds` / `componentHint`
//     (NOT fragile hardcoded frame numbers -> survives duration & narration edits cleanly!).
//   - On-Demand STN + Incremental WAV Cache: skips TTS/STN bloat on silent/fixed-frame scenes;
//     activates exact integer-frame L1 minimal-perturbation solve when speech or elastic edits exist.
//   - Closed-Loop BS.1770 Loudness Auto-Normalizer + Soft Peak Limiter: eliminates blind gainDb
//     lock-in (e.g. W0074 -29.36 LUFS) while capping true peak safely <= -1.2 dBTP!

import { digest } from '../../src/contracts.mjs';
import {
  CANONICAL_SAMPLE_RATE,
  decodeWavPcm16,
  encodeStereoWav16,
  getPresetFamily,
  measureCanonicalWav,
  resolvePresetForBgm,
  resolvePresetForCue,
  synthesizeKokoroOnnxWav,
  synthesizeMockSpeech,
  synthesizePreset,
} from '../rig/audio-assets.mjs';
import { measureLoudnessLufs } from '../rig/audio.mjs';
import { compileContractTimeline, computeEffectiveOverlapFrames, solveContractTimelineWithFallback } from '../v3/stn.mjs';
import { resolveTimeExpr } from '../v3/contract.mjs';

export const V4_PLAN_VERSION = 'c2v-plan-v4';
export const VALID_BEAT_INTENTS = Object.freeze(['animate', 'hold']);
export const VALID_LEDGER_STATUSES = Object.freeze(['active', 'superseded']);
export const VALID_AUDIO_MODES = Object.freeze(['narration_and_sfx', 'sfx_only', 'sfx_or_music_only', 'external_track', 'silent']);

/**
 * Validate a minimal v4 plan (delivery + beats with animate/hold intent + turn-versioned ledger).
 * Deliberately lightweight: ZERO hand-written 3D whitebox proxy clauses required!
 */
export function validateV4Plan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') {
    return { ok: false, errors: [{ code: 'V4_PLAN_TYPE', message: 'Plan must be a JSON object' }] };
  }
  if (plan.version !== V4_PLAN_VERSION) {
    errors.push({ code: 'V4_PLAN_VERSION', message: `Expected version "${V4_PLAN_VERSION}", got "${plan.version}"` });
  }
  const d = plan.delivery;
  if (!d || !Number.isInteger(d.width) || d.width < 128 || !Number.isInteger(d.height) || d.height < 128) {
    errors.push({ code: 'V4_DELIVERY_DIMS', message: 'delivery.width and delivery.height must be positive integers >= 128' });
  }
  if (!d || !Number.isFinite(d.fps) || d.fps <= 0) {
    errors.push({ code: 'V4_DELIVERY_FPS', message: 'delivery.fps must be positive' });
  }
  const rawAudioMode = plan.audioPolicy?.mode;
  if (rawAudioMode !== undefined && !VALID_AUDIO_MODES.includes(rawAudioMode)) {
    errors.push({ code: 'V4_AUDIO_MODE', message: `audioPolicy.mode must be one of ${VALID_AUDIO_MODES.join(', ')}; got "${rawAudioMode}"` });
  }
  const effectiveAudioMode = rawAudioMode ?? (d?.audio_required ? 'narration_and_sfx' : 'silent');
  if (d?.audio_required === true && effectiveAudioMode === 'silent') {
    errors.push({ code: 'V4_AUDIO_REQUIRED', message: 'delivery.audio_required is true, so audioPolicy.mode cannot be "silent"' });
  }

  const beats = Array.isArray(plan.beats) ? plan.beats : [];
  if (!beats.length) {
    errors.push({ code: 'V4_BEATS_EMPTY', message: 'plan.beats[] must contain at least one segment' });
  }
  const beatIds = new Set();
  const narIds = new Set();
  const sfxIds = new Set();
  let sumMinSec = 0;
  let sumOverlapSec = 0;
  const fpsVal = Number(d?.fps ?? 30);
  const beatMinFs = beats.map(b => {
    const minSec = Number.isFinite(b.visualDur?.minSec) ? b.visualDur.minSec : (Number.isFinite(b.minDurSec) ? b.minDurSec : (Number.isFinite(b.minSec) ? b.minSec : 1.0));
    return Math.max(1, Math.ceil(Math.max(0, minSec) * fpsVal));
  });
  for (let bi = 0; bi < beats.length; bi++) {
    const b = beats[bi];
    if (!b?.id || !/^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/.test(b.id)) {
      errors.push({ code: 'V4_BEAT_ID', message: `Invalid beat id "${b?.id}"` });
      continue;
    }
    if (beatIds.has(b.id)) errors.push({ code: 'V4_BEAT_DUP', message: `Duplicate beat id "${b.id}"` });
    beatIds.add(b.id);
    if (b.intent !== undefined && !VALID_BEAT_INTENTS.includes(b.intent)) {
      errors.push({ code: 'V4_BEAT_INTENT', message: `beats[${b.id}].intent must be "animate" or "hold"` });
    }
    const minSec = Number.isFinite(b.visualDur?.minSec) ? b.visualDur.minSec : (Number.isFinite(b.minDurSec) ? b.minDurSec : (Number.isFinite(b.minSec) ? b.minSec : 1.0));
    sumMinSec += Math.max(0, minSec);
    if (b.transitionIn !== undefined && b.transitionIn !== null) {
      if (typeof b.transitionIn !== 'object') {
        errors.push({ code: 'V4_TRANSITION_TYPE', message: `beats[${b.id}].transitionIn must be an object` });
      } else {
        const rawOvF = Number.isInteger(b.transitionIn.overlapFrames)
          ? b.transitionIn.overlapFrames
          : (Number.isFinite(b.transitionIn.durationSec) ? Math.round(b.transitionIn.durationSec * fpsVal) : 0);
        if (rawOvF < 0) {
          errors.push({ code: 'V4_TRANSITION_NEG', message: `beats[${b.id}].transitionIn overlap cannot be negative` });
        } else if (bi === 0 && rawOvF > 0) {
          errors.push({ code: 'V4_TRANSITION_FIRST_BEAT', message: `First beat "${b.id}" cannot declare transitionIn overlap > 0` });
        } else if (rawOvF > 0) {
          const effOvF = computeEffectiveOverlapFrames(beatMinFs[bi - 1], beatMinFs[bi], b.transitionIn, fpsVal);
          sumOverlapSec += effOvF / Math.max(1, fpsVal);
        }
      }
    }
    if (b.narration) {
      if (!b.narration.id || typeof b.narration.id !== 'string') {
        errors.push({ code: 'V4_NAR_ID', message: `beats[${b.id}].narration must have a string id` });
      } else if (narIds.has(b.narration.id)) {
        errors.push({ code: 'V4_NAR_DUP', message: `Duplicate narration id "${b.narration.id}"` });
      } else {
        narIds.add(b.narration.id);
      }
      if (!b.narration.text || typeof b.narration.text !== 'string' || !b.narration.text.trim()) {
        errors.push({ code: 'V4_NAR_TEXT', message: `beats[${b.id}].narration.text must be non-empty` });
      }
    }
    for (const cue of b.sfxCues ?? []) {
      if (!cue?.id || typeof cue.id !== 'string') {
        errors.push({ code: 'V4_SFX_ID', message: `beats[${b.id}].sfxCues item must have a string id` });
      } else if (sfxIds.has(cue.id)) {
        errors.push({ code: 'V4_SFX_DUP', message: `Duplicate sfxCue id "${cue.id}"` });
      } else {
        sfxIds.add(cue.id);
      }
    }
  }
  if (d?.durationMode === 'fixed' && Number.isFinite(d.durationTargetSec) && (sumMinSec - sumOverlapSec) > d.durationTargetSec + 1e-6) {
    errors.push({
      code: 'V4_FIXED_DUR_INFEASIBLE',
      message: `Fixed durationTargetSec=${d.durationTargetSec}s is shorter than net sum of beat min durations (${(sumMinSec - sumOverlapSec).toFixed(2)}s)`,
    });
  }

  const ledger = Array.isArray(plan.ledger) ? plan.ledger : [];
  const ledgerIds = new Set();
  for (const item of ledger) {
    if (!item?.id) {
      errors.push({ code: 'V4_LEDGER_ID', message: 'Every ledger item must have an id' });
      continue;
    }
    if (ledgerIds.has(item.id)) errors.push({ code: 'V4_LEDGER_DUP', message: `Duplicate ledger id "${item.id}"` });
    ledgerIds.add(item.id);
    const st = item.status ?? 'active';
    if (!VALID_LEDGER_STATUSES.includes(st)) {
      errors.push({ code: 'V4_LEDGER_STATUS', message: `ledger[${item.id}].status must be "active" or "superseded"` });
    }
    if (st === 'superseded' && !item.supersededBy) {
      errors.push({ code: 'V4_LEDGER_SUPERSEDE', message: `Superseded ledger item "${item.id}" must declare supersededBy` });
    }
    if (!item.text || typeof item.text !== 'string' || !item.text.trim()) {
      errors.push({ code: 'V4_LEDGER_TEXT', message: `ledger[${item.id}].text is required` });
    }
    for (const bid of item.beatIds ?? []) {
      if (!beatIds.has(bid)) {
        errors.push({ code: 'V4_LEDGER_BEAT_REF', message: `ledger[${item.id}] references unknown beat "${bid}"` });
      }
    }
  }
  for (const item of ledger) {
    if (item?.status === 'superseded' && item.supersededBy) {
      if (item.supersededBy === item.id || !ledgerIds.has(item.supersededBy)) {
        errors.push({
          code: 'V4_LEDGER_SUPERSEDE_TARGET',
          message: `Superseded ledger item "${item.id}" references invalid supersededBy "${item.supersededBy}"`,
        });
      }
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    summary: {
      turn: Number(plan.turn ?? 1),
      beats: beats.length,
      activeLedgerCount: ledger.filter(x => (x?.status ?? 'active') === 'active').length,
      supersededLedgerCount: ledger.filter(x => x?.status === 'superseded').length,
      planHash: digest(JSON.stringify(plan)),
    },
  };
}

/**
 * Apply an incremental Turn-k patch to an existing v4 plan:
 *   - Preserves historical ledger items (marks overridden ones `superseded` with `supersededBy` instead of silently deleting!)
 *   - Appends new active ledger entries tagged with `turn`
 *   - Applies targeted beat edits / narration updates / beat insertions while tracking `changedBeatIds` for STN L1 locality!
 *
 * @param {object} prevPlan
 * @param {object} patch - { turn?, addLedger?: [], supersedeLedger?: { [oldId]: newId }, beatUpdates?: { [beatId]: partial }, addBeats?: [{ afterBeatId?, beat }], narrationUpdates?: { [narId]: newText }, deliveryPatch?: {} }
 */
export function applyTurnLedgerPatch(prevPlan, patch = {}) {
  const next = structuredClone(prevPlan);
  const nextTurn = Number.isInteger(patch.turn) ? patch.turn : Number(next.turn ?? 1) + 1;
  next.turn = nextTurn;
  next.ledger = Array.isArray(next.ledger) ? next.ledger : [];
  next.beats = Array.isArray(next.beats) ? next.beats : [];

  if (patch.deliveryPatch && typeof patch.deliveryPatch === 'object') {
    next.delivery = { ...next.delivery, ...patch.deliveryPatch };
  }

  const changedBeatIds = new Set();

  // 1. Apply targeted beat updates
  if (patch.beatUpdates && typeof patch.beatUpdates === 'object') {
    for (const [bid, upd] of Object.entries(patch.beatUpdates)) {
      const idx = next.beats.findIndex(b => b.id === bid);
      if (idx < 0) throw new Error(`V4_PATCH_UNKNOWN_BEAT: Unknown beat "${bid}" in beatUpdates`);
      next.beats[idx] = { ...next.beats[idx], ...upd, id: bid };
      changedBeatIds.add(bid);
    }
  }

  // 2. Insert new beats if requested
  for (const ins of patch.addBeats ?? []) {
    if (!ins?.beat?.id) continue;
    let insertAt = next.beats.length;
    if (ins.afterBeatId) {
      const afterIdx = next.beats.findIndex(b => b.id === ins.afterBeatId);
      if (afterIdx < 0) throw new Error(`V4_PATCH_UNKNOWN_AFTER_BEAT: Unknown afterBeatId "${ins.afterBeatId}"`);
      insertAt = afterIdx + 1;
    }
    next.beats.splice(insertAt, 0, structuredClone(ins.beat));
    changedBeatIds.add(ins.beat.id);
  }

  // 3. Apply targeted narration text updates
  if (patch.narrationUpdates && typeof patch.narrationUpdates === 'object') {
    const found = new Set();
    for (const b of next.beats) {
      if (b.narration?.id && Object.hasOwn(patch.narrationUpdates, b.narration.id)) {
        b.narration.text = patch.narrationUpdates[b.narration.id];
        changedBeatIds.add(b.id);
        found.add(b.narration.id);
      }
    }
    const unknown = Object.keys(patch.narrationUpdates).filter(k => !found.has(k));
    if (unknown.length > 0) {
      throw new Error(`V4_PATCH_UNKNOWN_NARRATION: Unknown narrationId(s): ${unknown.join(', ')}`);
    }
  }

  // 4. Mark superseded historical ledger items (explicit non-monotonic conflict resolution!)
  const supersedeMap = patch.supersedeLedger ?? {};
  const matchedSupersede = new Set();
  for (const item of next.ledger) {
    if (Object.hasOwn(supersedeMap, item.id)) {
      item.status = 'superseded';
      item.supersededBy = supersedeMap[item.id];
      item.supersededAtTurn = nextTurn;
      matchedSupersede.add(item.id);
      for (const bid of item.beatIds ?? []) changedBeatIds.add(bid);
    }
  }
  const unknownSupersede = Object.keys(supersedeMap).filter(k => !matchedSupersede.has(k));
  if (unknownSupersede.length > 0) {
    throw new Error(`V4_PATCH_UNKNOWN_SUPERSEDE: Unknown ledger id(s) in supersedeLedger: ${unknownSupersede.join(', ')}`);
  }

  // 5. Append new active ledger entries anchored to beats/components
  for (const raw of patch.addLedger ?? []) {
    if (!raw?.id || !raw?.text) continue;
    next.ledger.push({
      id: raw.id,
      turn: nextTurn,
      status: 'active',
      text: raw.text,
      modalities: Array.isArray(raw.modalities) ? raw.modalities : ['visual'],
      beatIds: Array.isArray(raw.beatIds) ? raw.beatIds : [],
      componentHint: raw.componentHint ?? null,
      originQuote: raw.originQuote ?? raw.text,
    });
    for (const bid of raw.beatIds ?? []) changedBeatIds.add(bid);
  }

  // Track which beats are explicitly declared untouched in this turn for Edit-Locality Proof!
  const editedBeats = [...changedBeatIds];
  const untouchedBeats = next.beats.map(b => b.id).filter(id => !changedBeatIds.has(id));

  return {
    plan: next,
    turn: nextTurn,
    editedBeatIds: editedBeats,
    untouchedBeatIds: untouchedBeats,
  };
}

/**
 * Closed-Loop BS.1770 Loudness Auto-Normalizer + Soft-Knee Sample-Peak Limiter (48kHz dBFS).
 * Eliminates open-loop blind gainDb failures (e.g. W0074 -29.36 LUFS) while strictly preventing clipping
 * even on sparse transient clicks (`rawLufs <= -70`) or when `limitOnly: true`!
 */
export function normalizeMixClosedLoop(left, right, sampleRate = CANONICAL_SAMPLE_RATE, {
  targetLufs = -16.0,
  targetPeakDb = -1.2,
  maxBoostDb = 16.0,
  maxCutDb = -18.0,
  limitOnly = false,
} = {}) {
  const n = Math.min(left.length, right.length);
  let rawPeak = 0;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(left[i])) left[i] = 0;
    if (!Number.isFinite(right[i])) right[i] = 0;
    const p = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (p > rawPeak) rawPeak = p;
  }
  const rawLufs = measureLoudnessLufs(left, right, sampleRate);
  const rawPeakDb = rawPeak > 1e-9 ? 20 * Math.log10(rawPeak) : -120;

  if (rawPeak < 1e-6) {
    return {
      appliedGainDb: 0,
      before: { integratedLufs: null, peakDbfs: +rawPeakDb.toFixed(2), peakDb: +rawPeakDb.toFixed(2) },
      after: { integratedLufs: null, peakDbfs: +rawPeakDb.toFixed(2), peakDb: +rawPeakDb.toFixed(2) },
      limitedSamples: 0,
    };
  }

  const canGainAdjust = !limitOnly && Number.isFinite(rawLufs) && rawLufs > -70;
  const gainDb = canGainAdjust ? Math.max(maxCutDb, Math.min(maxBoostDb, targetLufs - rawLufs)) : 0;
  const linearGain = Math.pow(10, gainDb / 20);
  const peakCeiling = Math.pow(10, targetPeakDb / 20); // ~0.871 for -1.2 dBFS
  const kneeStart = peakCeiling * 0.85;
  let limitedSamples = 0;

  for (let i = 0; i < n; i++) {
    let l = left[i] * linearGain;
    let r = right[i] * linearGain;
    const m = Math.max(Math.abs(l), Math.abs(r));
    if (m > kneeStart) {
      const excess = (m - kneeStart) / Math.max(1e-6, peakCeiling - kneeStart);
      const shaped = kneeStart + (peakCeiling - kneeStart) * Math.tanh(excess);
      const scale = shaped / m;
      l *= scale;
      r *= scale;
      limitedSamples++;
    }
    left[i] = l;
    right[i] = r;
  }

  const postLufs = measureLoudnessLufs(left, right, sampleRate);
  let postPeak = 0;
  for (let i = 0; i < n; i++) {
    const p = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (p > postPeak) postPeak = p;
  }
  const postPeakDb = postPeak > 1e-9 ? 20 * Math.log10(postPeak) : -120;

  return {
    appliedGainDb: +gainDb.toFixed(2),
    before: {
      integratedLufs: Number.isFinite(rawLufs) && rawLufs > -119 ? +rawLufs.toFixed(2) : null,
      peakDbfs: +rawPeakDb.toFixed(2),
      peakDb: +rawPeakDb.toFixed(2),
    },
    after: {
      integratedLufs: Number.isFinite(postLufs) && postLufs > -119 ? +postLufs.toFixed(2) : null,
      peakDbfs: +postPeakDb.toFixed(2),
      peakDb: +postPeakDb.toFixed(2),
    },
    limitedSamples,
  };
}

/**
 * Prepare TTS-ready spoken text while keeping verbatim `nar.text` untouched for captions/ledger.
 * Honors explicit `nar.spokenText` override verbatim (for planner-supplied phonetic hints);
 * otherwise normalizes whitespace cleanly with zero domain-specific semantic mutation.
 */
export function prepareSpokenText(nar) {
  if (!nar || typeof nar !== 'object') return '';
  if (typeof nar.spokenText === 'string' && nar.spokenText.trim()) {
    return nar.spokenText.replace(/\s+/g, ' ').trim();
  }
  return String(nar.text ?? '').replace(/\s+/g, ' ').trim();
}

function normalizePlanForStn(plan, { audioMeasurements = {}, minDurByBeat = {}, fps = 30, prevTimeline = null, changedBeatIds = [] } = {}) {
  const norm = structuredClone(plan);
  norm.delivery = { ...(norm.delivery ?? {}) };
  const isFixed = norm.delivery.durationMode === 'fixed' && Number.isFinite(Number(norm.delivery.durationTargetSec));
  const targetSec = Number(norm.delivery.durationTargetSec);
  const audioMode = norm.audioPolicy?.mode ?? (norm.delivery?.audio_required ? 'narration_and_sfx' : 'silent');
  const narActive = audioMode === 'narration_and_sfx';
  const changedSet = new Set(changedBeatIds ?? []);
  const prevBeatMap = prevTimeline?.beatMap ?? {};

  // Pass 1: Compute per-beat base floors & exact clamped overlaps identical to stn.mjs!
  const rawBeats = norm.beats ?? [];
  const metaList = rawBeats.map((b) => {
    const vd = { ...(b.visualDur ?? {}) };
    const minSec = Number.isFinite(vd.minSec) ? vd.minSec : (Number.isFinite(b.minDurSec) ? b.minDurSec : (Number.isFinite(b.minSec) ? b.minSec : undefined));
    const maxSec = Number.isFinite(vd.maxSec) ? vd.maxSec : (Number.isFinite(b.maxDurSec) ? b.maxDurSec : (Number.isFinite(b.maxSec) ? b.maxSec : undefined));
    const prefSec = Number.isFinite(vd.prefSec)
      ? vd.prefSec
      : (Number.isFinite(b.prefDurSec)
        ? b.prefDurSec
        : (Number.isFinite(b.prefSec)
          ? b.prefSec
          : (Number.isFinite(minSec) && Number.isFinite(maxSec) ? (minSec + maxSec) / 2 : minSec)));

    const codeMinSec = Number.isInteger(minDurByBeat[b.id]) ? minDurByBeat[b.id] / fps : 0;
    let rawSpeechSec = 0;
    if (narActive && b.narration?.id && audioMeasurements[b.narration.id]) {
      const m = audioMeasurements[b.narration.id];
      const offsetF = Math.max(1, (m.offsetFrame ?? (m.durationFrames - 1)) + 1);
      rawSpeechSec = (offsetF / fps) + 0.65;
    }
    const prevB = prevBeatMap[b.id];
    const prevDurSec = prevB && Number.isFinite(prevB.durationFrames) ? prevB.durationFrames / fps : 0;
    const isUntouched = Boolean(prevB && changedSet.size > 0 && !changedSet.has(b.id));
    const effMinF = Math.max(
      1,
      Math.ceil(Math.max(minSec ?? 1.0, codeMinSec, rawSpeechSec, isUntouched ? prevDurSec : 0) * fps)
    );
    return { b, vd, minSec, maxSec, prefSec, codeMinSec, rawSpeechSec, prevDurSec, isUntouched, effMinF };
  });

  const effOverlapFs = metaList.map((m, bi) => (
    bi === 0 ? 0 : computeEffectiveOverlapFrames(metaList[bi - 1].effMinF, m.effMinF, m.b.transitionIn, fps)
  ));
  const sumOverlapSec = effOverlapFs.reduce((a, f) => a + f, 0) / Math.max(1, fps);

  let sumMin = 0;
  let sumMax = 0;
  let allHaveMax = true;

  norm.beats = metaList.map((m, bi) => {
    const { b, vd, minSec, prefSec, codeMinSec, rawSpeechSec, prevDurSec, isUntouched } = m;
    let maxSec = m.maxSec;
    const inOverlapSec = effOverlapFs[bi] / Math.max(1, fps);
    // Sequential speech requires room for incoming transition overlap when previous beat also spoke!
    const prevSpoke = bi > 0 && narActive && Boolean(metaList[bi - 1].b.narration?.id);
    const speechMinSec = rawSpeechSec > 0 ? rawSpeechSec + (prevSpoke ? inOverlapSec : 0) : 0;

    // In elastic mode, auto-widen guessed maxSec so real TTS duration + overlap, registerMinDur, or untouched prevDur never crashes/clips STN!
    if (!isFixed && Number.isFinite(maxSec)) {
      const requiredMin = Math.max(minSec ?? 0, codeMinSec, speechMinSec, isUntouched ? prevDurSec : 0);
      if (requiredMin > maxSec) maxSec = +(requiredMin + 0.25).toFixed(3);
    }

    if (Number.isFinite(minSec)) vd.minSec = minSec;
    if (Number.isFinite(maxSec)) vd.maxSec = maxSec;
    if (Number.isFinite(prefSec)) vd.prefSec = prefSec;
    sumMin += Number.isFinite(minSec) ? minSec : 1.0;
    if (Number.isFinite(maxSec)) sumMax += maxSec;
    else allHaveMax = false;
    return { ...b, visualDur: vd };
  });

  // In fixed mode, if beats' guessed upper bounds sum below fixed targetSec + sumOverlapSec, proportionally widen beat maxSec!
  if (isFixed && targetSec > 0 && allHaveMax && sumMax > 0 && (sumMax - sumOverlapSec) < targetSec) {
    const scale = (targetSec + sumOverlapSec + 0.5) / sumMax;
    sumMax = 0;
    for (const b of norm.beats) {
      if (Number.isFinite(b.visualDur.maxSec)) {
        b.visualDur.maxSec = +(b.visualDur.maxSec * scale).toFixed(3);
        sumMax += b.visualDur.maxSec;
      }
    }
  }

  if (!Array.isArray(norm.delivery.duration_s) && !Number.isInteger(norm.delivery.frame_count)) {
    if (isFixed && targetSec > 0) {
      norm.delivery.duration_s = [targetSec, targetSec];
    } else {
      const lo = Math.max(0.5, sumMin - sumOverlapSec);
      const hi = allHaveMax
        ? Math.max(lo, sumMax - sumOverlapSec)
        : Math.max(lo, Number.isFinite(targetSec) ? targetSec * 2 : 120, 120);
      norm.delivery.duration_s = [lo, hi];
    }
  } else if (!isFixed && Array.isArray(norm.delivery.duration_s) && prevTimeline) {
    // In elastic multi-turn edits, widen duration_s[1] upward on expansion AND relax duration_s[0] downward on shortening
    // so untouched beats never get squeezed or stretched!
    const requiredTotal = Math.max(
      0.5,
      norm.beats.reduce((acc, b, bi) => {
        const pb = prevBeatMap[b.id];
        if (pb && changedSet.size > 0 && !changedSet.has(b.id)) return acc + pb.durationFrames / fps;
        const m = narActive && b.narration?.id ? audioMeasurements[b.narration.id] : null;
        const prevSpoke = bi > 0 && narActive && Boolean(norm.beats[bi - 1].narration?.id);
        const sp = m ? ((m.offsetFrame ?? (m.durationFrames - 1)) + 1) / fps + 0.75 + (prevSpoke ? effOverlapFs[bi] / fps : 0) : 0;
        return acc + Math.max(b.visualDur?.minSec ?? 1.0, sp);
      }, 0) - sumOverlapSec
    );
    const lowerTotal = Math.max(0.5, sumMin - sumOverlapSec);
    let nextLo = Number(norm.delivery.duration_s[0]);
    let nextHi = Number(norm.delivery.duration_s[1]);
    if (lowerTotal < nextLo) nextLo = +lowerTotal.toFixed(3);
    if (requiredTotal > nextHi) nextHi = +(requiredTotal + 1.0).toFixed(3);
    norm.delivery.duration_s = [Math.min(nextLo, nextHi), nextHi];
  }
  return norm;
}

/**
 * Compile a v4 plan into an integer-frame timeline (with explicit beat `intent: "animate" | "hold"`
 * and sample-accurate `cues` map) + closed-loop normalized 48kHz stereo audio mix!
 */
export function compileV4Plan(plan, options = {}) {
  const fps = Number(plan?.delivery?.fps ?? 30);
  const ttsMode = options.ttsMode ?? 'kokoro_onnx';
  const cache = options.existingAssetCache ?? new Map();
  const audioMode = plan.audioPolicy?.mode ?? (plan.delivery?.audio_required ? 'narration_and_sfx' : 'silent');

  const wavBuffers = {};
  const audioMeasurements = {};
  const assetRegistry = {};
  let cacheHits = 0;
  let synthesizedCount = 0;

  function synthSpeechClip(nar, rateScale = 1.0) {
    const lang = nar.language ?? 'en';
    const speaker = nar.speaker ?? null;
    const spokenText = prepareSpokenText(nar);
    const key = digest(JSON.stringify({
      id: nar.id,
      text: nar.text,
      spokenText,
      language: lang,
      speaker,
      rateScale,
      ttsMode,
    }));
    if (cache.has(key)) {
      cacheHits++;
      return cache.get(key);
    }
    synthesizedCount++;
    let wav;
    let provenance;
    if (ttsMode === 'mock') {
      wav = synthesizeMockSpeech(spokenText, { rateFactor: rateScale });
      provenance = { provider: 'mock', rateFactor: rateScale, language: lang, speaker, spokenText };
    } else {
      const res = synthesizeKokoroOnnxWav(spokenText, {
        language: lang,
        voice: speaker ?? undefined,
        rateFactor: rateScale,
      });
      wav = res.wav;
      provenance = { ...res.provenance, provider: ttsMode, rateFactor: rateScale, language: lang, speaker, spokenText };
    }
    const measured = measureCanonicalWav(wav, fps);
    const entry = { key, wav, measured, provenance, language: lang, speaker, rateScale, ttsMode, spokenText };
    cache.set(key, entry);
    return entry;
  }

  // Pass 1: Synthesize narrations only when audioMode === 'narration_and_sfx'
  if (audioMode === 'narration_and_sfx') {
    for (const b of plan.beats ?? []) {
      if (!b.narration?.id) continue;
      const entry = synthSpeechClip(b.narration, 1.0);
      audioMeasurements[b.narration.id] = entry.measured;
      const pubPath = `public/audio/nar_${b.narration.id}.wav`;
      wavBuffers[pubPath] = entry.wav;
      assetRegistry[`nar_${b.narration.id}`] = {
        id: `nar_${b.narration.id}`,
        kind: 'narration',
        beatId: b.id,
        narrationId: b.narration.id,
        text: b.narration.text,
        spokenText: entry.spokenText ?? prepareSpokenText(b.narration),
        language: entry.language ?? b.narration.language ?? 'en',
        speaker: entry.speaker ?? b.narration.speaker ?? null,
        rateScale: entry.rateScale ?? 1.0,
        ttsMode: entry.ttsMode ?? ttsMode,
        publicPath: pubPath,
        sha256: entry.measured.sha256,
        durationSec: entry.measured.durationSec,
        durationFrames: entry.measured.durationFrames,
        onsetFrame: entry.measured.onsetFrame,
        offsetFrame: entry.measured.offsetFrame,
        provenance: entry.provenance,
      };
    }
  }

  // Normalize plan AFTER Pass-1 TTS measurement so elastic bounds cleanly accommodate real speech, minDur & untouched prevDur!
  const stnPlan = normalizePlanForStn(plan, {
    audioMeasurements,
    minDurByBeat: options.minDurByBeat ?? {},
    fps,
    prevTimeline: options.prevTimeline ?? null,
    changedBeatIds: options.changedBeatIds ?? [],
  });

  // Solve exact integer-frame STN (reuses v3 battle-tested TU L1 solver!)
  let timeline = solveContractTimelineWithFallback(stnPlan, audioMeasurements, {
    prevTimeline: options.prevTimeline ?? null,
    changedBeatIds: options.changedBeatIds ?? [],
    minDurByBeat: options.minDurByBeat ?? {},
  });
  if (!timeline.ok) {
    return { ok: false, timeline, audioManifest: null, mixWav: null, wavBuffers, cacheStats: { hits: cacheHits, synthesized: synthesizedCount } };
  }

  // Re-synthesize at appliedRate <= 1.12 if fixed-duration fallback accelerated speech (strictly re-solved at rateScale: 1.0!)
  if (audioMode === 'narration_and_sfx' && timeline.rateScaleApplied > 1.001) {
    const appliedRate = timeline.rateScaleApplied;
    const prevStep = timeline.fallbackStepUsed;
    const prevHist = timeline.fallbackHistory;
    for (const b of plan.beats ?? []) {
      if (!b.narration?.id) continue;
      const entry = synthSpeechClip(b.narration, appliedRate);
      audioMeasurements[b.narration.id] = entry.measured;
      const pubPath = `public/audio/nar_${b.narration.id}.wav`;
      wavBuffers[pubPath] = entry.wav;
      assetRegistry[`nar_${b.narration.id}`] = {
        id: `nar_${b.narration.id}`,
        kind: 'narration',
        beatId: b.id,
        narrationId: b.narration.id,
        text: b.narration.text,
        spokenText: entry.spokenText ?? prepareSpokenText(b.narration),
        language: entry.language ?? b.narration.language ?? 'en',
        speaker: entry.speaker ?? b.narration.speaker ?? null,
        rateScale: appliedRate,
        ttsMode: entry.ttsMode ?? ttsMode,
        publicPath: pubPath,
        sha256: entry.measured.sha256,
        durationSec: entry.measured.durationSec,
        durationFrames: entry.measured.durationFrames,
        onsetFrame: entry.measured.onsetFrame,
        offsetFrame: entry.measured.offsetFrame,
        provenance: entry.provenance,
      };
    }
    let resolved = compileContractTimeline(stnPlan, audioMeasurements, {
      prevTimeline: options.prevTimeline ?? null,
      changedBeatIds: options.changedBeatIds ?? [],
      minDurByBeat: options.minDurByBeat ?? {},
      pauseSec: timeline.pauseSecApplied,
      leadSec: 0.05,
      rateScale: 1.0,
      allowJlCut: timeline.jlCutApplied,
    });
    if (!resolved.ok && !timeline.jlCutApplied) {
      resolved = compileContractTimeline(stnPlan, audioMeasurements, {
        prevTimeline: options.prevTimeline ?? null,
        changedBeatIds: options.changedBeatIds ?? [],
        minDurByBeat: options.minDurByBeat ?? {},
        pauseSec: timeline.pauseSecApplied,
        leadSec: 0.05,
        rateScale: 1.0,
        allowJlCut: true,
      });
    }
    if (!resolved.ok) {
      return { ok: false, timeline: { ...resolved, rateScaleApplied: appliedRate }, audioManifest: null, mixWav: null, wavBuffers };
    }
    resolved.rateScaleApplied = appliedRate;
    resolved.fallbackStepUsed = prevStep;
    resolved.fallbackHistory = prevHist;
    for (const cb of resolved.beats) {
      if (cb.narration) cb.narration.rateScale = appliedRate;
    }
    timeline = resolved;
  }

  // Attach explicit `intent: 'animate' | 'hold'` onto every compiled beat so V1-Engine freeze detection has ZERO false positives!
  const intentByBeat = Object.fromEntries((plan.beats ?? []).map(b => [b.id, b.intent ?? 'animate']));
  for (const cb of timeline.beats) {
    cb.intent = intentByBeat[cb.id] ?? 'animate';
  }

  // Mix 48kHz stereo audio + record sample-accurate cue table + closed-loop BS.1770 auto-normalization
  // When audioMode === 'external_track', preserve the user-supplied soundtrack WAV byte-for-byte without remix/gain edits!
  if (audioMode === 'external_track') {
    const extRel = String(plan.audioPolicy?.externalAudioPath || 'public/soundtrack.wav').replace(/^\/+/, '');
    const extBuf = options.externalAudioBuffer || null;
    if (extBuf) wavBuffers[extRel] = extBuf;
    const frameRms = new Array(timeline.totalFrames).fill(0);
    const frameSpeaking = new Array(timeline.totalFrames).fill(false);
    timeline.cues = {};
    const audioManifest = {
      version: 'c2v-audio-v4',
      mode: 'external_track',
      active: true,
      mixPath: extRel,
      mixMetrics: null,
      loudnessNorm: null,
      narrations: [],
      sfx: [],
      bgm: [],
      assets: {},
      envelopes: { frameRms, frameSpeaking },
    };
    return {
      ok: true,
      timeline,
      audioManifest,
      mixWav: extBuf,
      wavBuffers,
      cacheStats: { hits: 0, synthesized: 0 },
    };
  }

  const totalSamples = Math.round((timeline.totalFrames / fps) * CANONICAL_SAMPLE_RATE);
  const left = new Float64Array(totalSamples);
  const right = new Float64Array(totalSamples);
  const sfxPlacements = [];
  const bgmPlacements = [];
  const narPlacements = [];
  const cueMap = {}; // cueId -> { frame, sample, sec }

  if (audioMode !== 'silent') {
    const duckMask = new Float32Array(totalSamples);

    if (audioMode === 'narration_and_sfx') {
      for (const cb of timeline.beats) {
        if (!cb.narration) continue;
        const asset = assetRegistry[`nar_${cb.narration.id}`];
        if (!asset) continue;
        const pcm = decodeWavPcm16(wavBuffers[asset.publicPath]);
        const startSample = Math.round((cb.narration.startFrame / fps) * CANONICAL_SAMPLE_RATE);
        const gain = Math.pow(10, Number(plan.audioPolicy?.narrationGainDb ?? 0) / 20);
        const n = Math.min(pcm.frames, Math.max(0, totalSamples - startSample));
        for (let i = 0; i < n; i++) {
          left[startSample + i] += pcm.left[i] * gain;
          right[startSample + i] += pcm.right[i] * gain;
          duckMask[startSample + i] = 1.0;
        }
        narPlacements.push({
          id: cb.narration.id,
          beatId: cb.id,
          startFrame: cb.narration.startFrame,
          onsetFrame: cb.narration.onsetFrame,
          endFrame: cb.narration.endFrame,
          text: cb.narration.text,
        });
      }
    }

    for (const b of plan.beats ?? []) {
      const cb = timeline.beatMap[b.id];
      for (const cue of b.sfxCues ?? []) {
        const preset = cue.preset || resolvePresetForCue({ kind: cue.kind ?? cue.family ?? 'detent' });
        const family = getPresetFamily(preset);
        const durSec = Number.isFinite(cue.durationSec) ? cue.durationSec : undefined;
        const wav = synthesizePreset(preset, { durationSec: durSec, seed: `${b.id}:${cue.id}` });
        const measured = measureCanonicalWav(wav, fps);
        const pubPath = `public/audio/sfx_${cue.id}.wav`;
        wavBuffers[pubPath] = wav;
        assetRegistry[`sfx_${cue.id}`] = {
          id: `sfx_${cue.id}`,
          kind: 'sfx',
          preset,
          family,
          beatId: b.id,
          publicPath: pubPath,
          sha256: measured.sha256,
          durationSec: measured.durationSec,
        };

        let atFrame = cb.startFrame;
        if (cue.atExpr) atFrame = resolveTimeExpr(cue.atExpr, timeline);
        else if (cue.atSpeech === 'onset' && cb.narration) atFrame = cb.narration.onsetFrame;
        else if (cue.atSpeech === 'end' && cb.narration) atFrame = cb.narration.endFrame;
        else if (Number.isFinite(cue.atBeatOffsetSec)) {
          atFrame = Math.min(timeline.totalFrames - 1, cb.startFrame + Math.round(cue.atBeatOffsetSec * fps));
        }
        const phaseOffsetFrames = Number.isFinite(cue.phaseOffsetFrames) ? Math.round(cue.phaseOffsetFrames) : 0;
        const triggerFrame = Math.max(0, Math.min(timeline.totalFrames - 1, atFrame + phaseOffsetFrames));
        const startSample = Math.max(0, Math.min(totalSamples - 1, Math.round((triggerFrame / fps) * CANONICAL_SAMPLE_RATE)));
        const gain = Math.pow(10, Number(cue.gainDb ?? -6) / 20);
        const pcm = decodeWavPcm16(wav);
        const n = Math.min(pcm.frames, Math.max(0, totalSamples - startSample));
        for (let i = 0; i < n; i++) {
          left[startSample + i] += pcm.left[i] * gain;
          right[startSample + i] += pcm.right[i] * gain;
        }
        sfxPlacements.push({ id: cue.id, beatId: b.id, preset, family, frame: triggerFrame, sample: startSample, sec: +(triggerFrame / fps).toFixed(4) });
        cueMap[cue.id] = { frame: triggerFrame, sample: startSample, sec: +(triggerFrame / fps).toFixed(4) };
      }
    }

    if (plan.audioPolicy?.bgm && plan.audioPolicy.bgm.style) {
      const bgmPreset = resolvePresetForBgm({ style: plan.audioPolicy.bgm.style });
      const isSeamless = Boolean(plan.delivery?.seamlessLoop);
      const bgmDur = isSeamless ? Math.max(1, timeline.totalFrames / fps) : Math.max(2, Math.min(30, timeline.totalFrames / fps));
      const bgmWav = synthesizePreset(bgmPreset, { durationSec: bgmDur, seed: `bgm:${bgmPreset}` });
      const pcm = decodeWavPcm16(bgmWav);
      const baseGain = Math.pow(10, Number(plan.audioPolicy.bgm.gainDb ?? -18) / 20);
      const duckGain = Math.pow(10, Number(plan.audioPolicy.bgm.duckDb ?? -10) / 20);
      const fadeSamples = Math.min(Math.round(0.3 * CANONICAL_SAMPLE_RATE), Math.floor(totalSamples / 4));
      for (let i = 0; i < totalSamples; i++) {
        const srcIdx = i % pcm.frames;
        const duck = duckMask[i] > 0.5 ? duckGain : 1.0;
        let env = 1.0;
        if (!isSeamless) {
          if (i < fadeSamples) env = i / fadeSamples;
          else if (i > totalSamples - fadeSamples) env = (totalSamples - i) / fadeSamples;
        }
        left[i] += pcm.left[srcIdx] * baseGain * duck * env;
        right[i] += pcm.right[srcIdx] * baseGain * duck * env;
      }
      bgmPlacements.push({ preset: bgmPreset, family: getPresetFamily(bgmPreset), gainDb: plan.audioPolicy.bgm.gainDb ?? -18 });
    }

    if (plan.delivery?.seamlessLoop) {
      const seamSamples = Math.min(Math.round(0.05 * CANONICAL_SAMPLE_RATE), Math.floor(totalSamples / 8));
      const midL = 0.5 * (left[0] + left[totalSamples - 1]);
      const midR = 0.5 * (right[0] + right[totalSamples - 1]);
      for (let i = 0; i < seamSamples; i++) {
        const alpha = (i + 1) / seamSamples;
        const ti = totalSamples - seamSamples + i;
        left[ti] = left[ti] * (1 - alpha) + midL * alpha;
        right[ti] = right[ti] * (1 - alpha) + midR * alpha;
        const beta = i / seamSamples;
        left[i] = midL * (1 - beta) + left[i] * beta;
        right[i] = midR * (1 - beta) + right[i] * beta;
      }
    }
  }

  // Closed-loop BS.1770 loudness normalization (or safety soft-knee limiting only when autoLoudness === false)
  let loudnessNorm = null;
  if (audioMode !== 'silent') {
    const defaultTarget = audioMode === 'narration_and_sfx' ? -16.0 : -18.0;
    const targetLufs = Number.isFinite(plan.audioPolicy?.targetLufs) ? plan.audioPolicy.targetLufs : defaultTarget;
    loudnessNorm = normalizeMixClosedLoop(left, right, CANONICAL_SAMPLE_RATE, {
      targetLufs,
      limitOnly: plan.audioPolicy?.autoLoudness === false,
    });
  }

  const mixWav = audioMode !== 'silent' ? encodeStereoWav16(left, right, CANONICAL_SAMPLE_RATE) : null;
  const mixMeasured = mixWav ? measureCanonicalWav(mixWav, fps) : null;
  if (mixWav) wavBuffers['public/audio/mix.wav'] = mixWav;

  const frameRms = new Array(timeline.totalFrames).fill(0);
  const frameSpeaking = new Array(timeline.totalFrames).fill(false);
  if (audioMode !== 'silent') {
    const spf = CANONICAL_SAMPLE_RATE / fps;
    for (let f = 0; f < timeline.totalFrames; f++) {
      const s0 = Math.floor(f * spf);
      const s1 = Math.min(totalSamples, Math.floor((f + 1) * spf));
      let sq = 0;
      for (let i = s0; i < s1; i++) {
        const m = 0.5 * (left[i] + right[i]);
        sq += m * m;
      }
      frameRms[f] = s1 > s0 ? +Math.sqrt(sq / (s1 - s0)).toFixed(4) : 0;
      frameSpeaking[f] = narPlacements.some(p => f >= p.onsetFrame && f <= p.endFrame);
    }
  }

  timeline.cues = cueMap;

  const audioManifest = {
    version: 'c2v-audio-v4',
    mode: audioMode,
    active: audioMode !== 'silent',
    mixPath: mixWav ? 'public/audio/mix.wav' : null,
    mixMetrics: mixMeasured,
    loudnessNorm,
    narrations: narPlacements,
    sfx: sfxPlacements,
    bgm: bgmPlacements,
    assets: assetRegistry,
    envelopes: { frameRms, frameSpeaking },
  };

  return {
    ok: true,
    timeline,
    audioManifest,
    mixWav,
    wavBuffers,
    cacheStats: { hits: cacheHits, synthesized: synthesizedCount },
  };
}
