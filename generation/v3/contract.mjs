// Code2Video v3.0: Priority-Stratified Executable Video Contract (VideoSpec v3).
// - P0: Verbatim brief obligations (substring-verified against prompt.raw.txt, hard gate)
// - P1: Director & art constitution + optional metamorphic relations (advisory to V2, NOT hard pre-render gate!)
// - P2: Universal audiovisual axioms (auto-injected into V1-Monitor)
// - Minimal STL fragment: 3 atoms { visible / not_visible, separated, value } x { G, F } with explicit clock ('edit' | 'world')
// - Independent second-extractor cross-check validator (anti-omission & anti-soft-channel-evasion).

import { digest } from '../../src/contracts.mjs';
import {
  CANONICAL_SAMPLE_RATE,
  FOLEY_FAMILIES,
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
import { compileContractTimeline, solveContractTimelineWithFallback } from './stn.mjs';

export const V3_CONTRACT_VERSION = 'c2v-contract-v3';
export const VALID_ENGINES = Object.freeze(['svg', 'three']);
export const VALID_MODALITIES = Object.freeze(['visual', 'text', 'speech', 'sfx', 'timing']);
export const VALID_ATOM_KINDS = Object.freeze(['visible', 'not_visible', 'separated', 'value']);
export const VALID_CLOCKS = Object.freeze(['edit', 'world']);
export const VALID_TEMPORALS = Object.freeze(['G', 'F']);
export const VALID_AUDIO_MODES = Object.freeze(['silent', 'narration_and_sfx', 'sfx_or_music_only']);

function contractErr(code, message, detail = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.detail = detail;
  return err;
}

/**
 * Normalize whitespace/punctuation lightly ONLY when checking verbatim brief quotes?
 * NO: require exact substring match after normalizing CRLF -> LF and collapsing runs of whitespace.
 */
function normalizeSpace(s) {
  return String(s ?? '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

/**
 * Resolve a symbolic time expression against a compiled STN timeline into an exact integer frame.
 * Supported forms:
 *   - integer frame (e.g. 840)
 *   - "t0" | "t_end"
 *   - "beat.<id>.start" | "beat.<id>.end"
 *   - "nar.<id>.start" | "nar.<id>.onset" | "nar.<id>.end"
 *   - "<symbol>+<int>" | "<symbol>-<int>" (frame offset)
 *   - "<symbol>+<float>s" | "<symbol>-<float>s" (second offset, rounded to int frame)
 */
export function resolveTimeExpr(expr, timeline) {
  if (Number.isInteger(expr)) return Math.max(0, Math.min(timeline.totalFrames, expr));
  if (typeof expr !== 'string' || !expr.trim()) {
    throw contractErr('C2V_TIME_EXPR_INVALID', `Invalid timeExpr: ${JSON.stringify(expr)}`);
  }
  const s = expr.trim();
  // Exact symbol match first (prevents greedy/lazy splitting of hyphenated IDs like "beat.reveal-1.start"!)
  if (Object.hasOwn(timeline.nodes ?? {}, s)) {
    return Math.max(0, Math.min(timeline.totalFrames, timeline.nodes[s]));
  }
  // Bare seconds literal e.g. "4s" or "28.5s" or bare integer string "840"
  const bareSec = s.match(/^(\d+(?:\.\d+)?)s$/);
  if (bareSec) {
    return Math.max(0, Math.min(timeline.totalFrames, Math.round(Number(bareSec[1]) * timeline.fps)));
  }
  if (/^\d+$/.test(s)) {
    return Math.max(0, Math.min(timeline.totalFrames, Number(s)));
  }
  // Trailing +/- offset from an exact known symbol or integer
  const m = s.match(/^([A-Za-z0-9_.-]+)([+-])(\d+(?:\.\d+)?)(s)?$/);
  if (!m) {
    throw contractErr('C2V_TIME_EXPR_INVALID', `Unparseable timeExpr: "${s}"`);
  }
  const [, sym, sign, magStr, isSec] = m;
  let base;
  if (/^\d+$/.test(sym)) {
    base = Number(sym);
  } else if (Object.hasOwn(timeline.nodes ?? {}, sym)) {
    base = timeline.nodes[sym];
  } else {
    throw contractErr('C2V_TIME_EXPR_UNKNOWN_SYMBOL', `Unknown timeline symbol "${sym}" in "${s}"`, {
      available: Object.keys(timeline.nodes ?? {}).slice(0, 20),
    });
  }
  const raw = Number(magStr);
  let delta = isSec ? Math.round(raw * timeline.fps) : Math.round(raw);
  if (sign === '-') delta = -delta;
  return Math.max(0, Math.min(timeline.totalFrames, base + delta));
}

/**
 * Validate a v3.0 contract.json strictly against the raw brief & delivery spec.
 */
export function validateContract(rawBriefText, delivery, contract) {
  const errors = [];
  const warnings = [];
  const push = (code, msg, detail = {}) => errors.push({ code, message: msg, ...detail });

  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return { ok: false, errors: [{ code: 'C2V_CONTRACT_INVALID', message: 'Contract must be a JSON object' }], warnings };
  }

  if (contract.version && contract.version !== V3_CONTRACT_VERSION) {
    push('C2V_CONTRACT_VERSION', `Expected version "${V3_CONTRACT_VERSION}", got "${contract.version}"`);
  }
  if (!VALID_ENGINES.includes(contract.engine)) {
    push('C2V_CONTRACT_ENGINE', `engine must be one of ${VALID_ENGINES.join('|')}, got ${JSON.stringify(contract.engine)}`);
  }

  // Style / Art Constitution (P1 guidance)
  const style = contract.style;
  if (!style || typeof style !== 'object') {
    push('C2V_CONTRACT_STYLE_MISSING', 'style art constitution is required');
  } else {
    if (!style.principle || typeof style.principle !== 'string') push('C2V_CONTRACT_STYLE_PRINCIPLE', 'style.principle required');
    if (!style.accent || !/^#[0-9A-Fa-f]{6}$/.test(style.accent)) push('C2V_CONTRACT_STYLE_ACCENT', 'style.accent must be #RRGGBB');
  }

  // Beats
  const beats = Array.isArray(contract.beats) ? contract.beats : [];
  if (!beats.length) push('C2V_CONTRACT_NO_BEATS', 'beats[] must be a non-empty array');
  const beatIds = new Set();
  const narIds = new Set();
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    if (!b || typeof b.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,48}$/.test(b.id)) {
      push('C2V_CONTRACT_BEAT_ID', `beats[${i}].id invalid: ${JSON.stringify(b?.id)}`);
      continue;
    }
    if (beatIds.has(b.id)) push('C2V_CONTRACT_BEAT_DUP', `Duplicate beat id "${b.id}"`);
    beatIds.add(b.id);
    if (!b.summary || typeof b.summary !== 'string') push('C2V_CONTRACT_BEAT_SUMMARY', `beats[${b.id}].summary required`);
    if (b.narration) {
      const nid = b.narration.id;
      if (!nid || typeof nid !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,48}$/.test(nid)) {
        push('C2V_CONTRACT_NAR_ID', `beats[${b.id}].narration.id invalid`);
      } else if (narIds.has(nid)) {
        push('C2V_CONTRACT_NAR_DUP', `Duplicate narration id "${nid}"`);
      } else {
        narIds.add(nid);
      }
      if (typeof b.narration.text !== 'string' || !b.narration.text.trim()) {
        push('C2V_CONTRACT_NAR_TEXT', `beats[${b.id}].narration.text must be non-empty string`);
      }
    }
  }

  // Audio Policy (note: audio_required === false does NOT forbid optional audio!)
  const audioMode = contract.audioPolicy?.mode ?? (delivery?.audio_required ? 'narration_and_sfx' : 'silent');
  if (!VALID_AUDIO_MODES.includes(audioMode)) {
    push('C2V_CONTRACT_AUDIO_MODE', `audioPolicy.mode must be one of ${VALID_AUDIO_MODES.join('|')}`);
  }
  if (delivery?.audio_required && audioMode === 'silent') {
    push('C2V_CONTRACT_AUDIO_REQUIRED', 'delivery.audio_required is true, so audioPolicy.mode cannot be "silent"');
  }
  if (Array.isArray(contract.audioPolicy?.allowedSfxFamilies)) {
    for (const fam of contract.audioPolicy.allowedSfxFamilies) {
      if (!Object.hasOwn(FOLEY_FAMILIES, fam)) {
        push('C2V_CONTRACT_SFX_FAMILY', `Unknown Foley family "${fam}" (valid: ${Object.keys(FOLEY_FAMILIES).join(', ')})`);
      }
    }
  }

  // Obligations (P0 verbatim brief quotes + P1 advisory commitments)
  const normBrief = normalizeSpace(rawBriefText);
  const obligations = Array.isArray(contract.obligations) ? contract.obligations : [];
  const p0Ids = new Set();
  const obIds = new Set();
  const clauseIds = new Set();

  for (let i = 0; i < obligations.length; i++) {
    const ob = obligations[i];
    if (!ob || typeof ob.id !== 'string' || !ob.id.trim()) {
      push('C2V_CONTRACT_OB_ID', `obligations[${i}].id required`);
      continue;
    }
    if (obIds.has(ob.id)) push('C2V_CONTRACT_OB_DUP', `Duplicate obligation id "${ob.id}"`);
    obIds.add(ob.id);

    if (ob.priority !== 'P0' && ob.priority !== 'P1') {
      push('C2V_CONTRACT_OB_PRIORITY', `obligations[${ob.id}].priority must be "P0" or "P1"`);
      continue;
    }
    if (ob.priority === 'P0') {
      p0Ids.add(ob.id);
      const q = normalizeSpace(ob.quote);
      if (!q || q.length < 4) {
        push('C2V_CONTRACT_P0_QUOTE', `P0 obligation "${ob.id}" requires verbatim quote from prompt.raw.txt`);
      } else if (normBrief && !normBrief.includes(q)) {
        push('C2V_CONTRACT_P0_QUOTE_MISMATCH', `P0 obligation "${ob.id}" quote not found verbatim in prompt.raw.txt`, {
          id: ob.id,
          quote: ob.quote,
        });
      }
      const mods = Array.isArray(ob.modalities) ? ob.modalities : [];
      if (!mods.length || mods.some(m => !VALID_MODALITIES.includes(m))) {
        push('C2V_CONTRACT_P0_MODALITY', `P0 obligation "${ob.id}" must declare valid modalities[]`);
      }
    } else {
      // P1 is advisory to V2 (NOT hard pre-render gate) and must link to >=1 P0
      if (!Array.isArray(ob.supportsP0) || ob.supportsP0.length === 0) {
        push('C2V_CONTRACT_P1_LINK', `P1 commitment "${ob.id}" must cite at least one P0 id in supportsP0[]`);
      }
      if (Array.isArray(ob.clauses) && ob.clauses.some(c => c.hardGate === true)) {
        warnings.push({
          code: 'C2V_CONTRACT_P1_HARDGATE_IGNORED',
          message: `P1 commitment "${ob.id}" cannot enter pre-render hard gate by default (advisory to V2 to prevent Goodharting).`,
        });
      }
    }

    if (Array.isArray(ob.beatIds)) {
      for (const bid of ob.beatIds) {
        if (!beatIds.has(bid)) {
          push('C2V_CONTRACT_OB_BEAT', `Obligation "${ob.id}" references unknown beatId "${bid}"`);
        }
      }
    }

    // Validate 3-atom x {G, F} STL clauses on P0 (and optional advisory clauses on P1)
    for (const cl of ob.clauses ?? []) {
      if (!cl || typeof cl.id !== 'string' || !cl.id.trim()) {
        push('C2V_CLAUSE_ID', `Clause in "${ob.id}" missing id`);
        continue;
      }
      if (clauseIds.has(cl.id)) push('C2V_CLAUSE_DUP', `Duplicate clause id "${cl.id}"`);
      clauseIds.add(cl.id);

      const clock = cl.clock ?? (cl.atom?.kind === 'value' && (cl.atom?.subtype === 'physics_world' || cl.atom?.subtype === 'metamorphic') ? 'world' : 'edit');
      if (!VALID_CLOCKS.includes(clock)) push('C2V_CLAUSE_CLOCK', `Clause "${cl.id}" invalid clock "${clock}"`);
      if (!VALID_TEMPORALS.includes(cl.temporal)) push('C2V_CLAUSE_TEMPORAL', `Clause "${cl.id}" temporal must be "G" or "F"`);
      if (!Array.isArray(cl.window) || cl.window.length !== 2) {
        push('C2V_CLAUSE_WINDOW', `Clause "${cl.id}" must specify window: [startExpr, endExpr]`);
      }
      if (!cl.atom || !VALID_ATOM_KINDS.includes(cl.atom.kind)) {
        push('C2V_CLAUSE_ATOM', `Clause "${cl.id}" atom.kind must be one of ${VALID_ATOM_KINDS.join('|')}`);
      } else {
        if (cl.atom.kind === 'visible') {
          if (!cl.atom.target) push('C2V_CLAUSE_VISIBLE_TARGET', `Clause "${cl.id}" visible atom requires target`);
          if (cl.atom.minContrast !== undefined && (!Number.isFinite(cl.atom.minContrast) || cl.atom.minContrast <= 1)) {
            push('C2V_CLAUSE_VISIBLE_CONTRAST', `Clause "${cl.id}" minContrast must be > 1`);
          }
        }
        if (cl.atom.kind === 'not_visible' && !cl.atom.target && !cl.atom.forbiddenText) {
          push('C2V_CLAUSE_NOT_VISIBLE_TARGET', `Clause "${cl.id}" not_visible atom requires target or forbiddenText`);
        }
        if (cl.atom.kind === 'value') {
          if (!cl.atom.subtype) {
            push('C2V_CLAUSE_VALUE_SUBTYPE', `Clause "${cl.id}" value atom requires subtype (physics_world | metamorphic | acoustic_policy | loop_continuity)`);
          } else if ((cl.atom.subtype === 'physics_world' || cl.atom.subtype === 'metamorphic') && typeof cl.atom.module !== 'string') {
            push('C2V_CLAUSE_VALUE_MODULE', `Clause "${cl.id}" subtype "${cl.atom.subtype}" requires module path`);
          }
        }
      }
    }
  }

  if (p0Ids.size === 0) {
    push('C2V_CONTRACT_NO_P0', 'At least one P0 verbatim brief obligation is required');
  }
  for (const ob of obligations) {
    if (ob.priority === 'P1' && Array.isArray(ob.supportsP0)) {
      for (const ref of ob.supportsP0) {
        if (!p0Ids.has(ref)) {
          push('C2V_CONTRACT_P1_BAD_REF', `P1 "${ob.id}" references unknown P0 "${ref}"`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      engine: contract.engine,
      beats: beats.length,
      narrations: narIds.size,
      p0Count: p0Ids.size,
      p1Count: obligations.length - p0Ids.size,
      hardClauseCount: obligations
        .filter(o => o.priority === 'P0')
        .reduce((acc, o) => acc + (o.clauses?.length ?? 0), 0),
      audioMode,
      contractHash: digest(JSON.stringify(contract)),
    },
  };
}

/**
 * Validate the independent second-extractor obligation cross-check output (Opus 5.5 §3 & §5).
 * The second extractor reads ONLY raw prompt.raw.txt + contract.json and checks every brief clause
 * for missing P0 obligations or unformalized timing/order/count hard requirements.
 */
export function validateObligationCrossCheck(crossCheckReport) {
  if (!crossCheckReport || typeof crossCheckReport !== 'object') {
    return { ok: false, errors: ['Cross-check report must be a JSON object'] };
  }
  const missing = Array.isArray(crossCheckReport.missingObligations) ? crossCheckReport.missingObligations : [];
  const unformalized = Array.isArray(crossCheckReport.unformalizedHardClauses) ? crossCheckReport.unformalizedHardClauses : [];
  const verdict = crossCheckReport.verdict;
  const errors = [];
  if (verdict !== 'pass' && verdict !== 'fail') {
    errors.push(`Invalid cross-check verdict "${verdict}" (expected "pass" or "fail")`);
  }
  if (verdict === 'pass' && (missing.length > 0 || unformalized.length > 0)) {
    errors.push('Cross-check verdict cannot be "pass" when missingObligations or unformalizedHardClauses is non-empty');
  }
  const ok = errors.length === 0 && verdict === 'pass' && missing.length === 0 && unformalized.length === 0;
  return {
    ok,
    verdict,
    missingObligations: missing,
    unformalizedHardClauses: unformalized,
    errors,
  };
}

/**
 * Synthesize Phase-1 audio assets (incremental cache supported!) and compile the STN timeline + deterministic mix.wav.
 *
 * @param {object} contract
 * @param {object} options - { ttsMode?: 'kokoro_onnx'|'mock', existingAssetCache?: Map<hash, {wav, measured}>, prevTimeline?, changedBeatIds?, minDurByBeat? }
 */
export function buildV3AudioAndTimeline(contract, options = {}) {
  const fps = Number(contract?.delivery?.fps ?? 30);
  const ttsMode = options.ttsMode ?? 'kokoro_onnx';
  const cache = options.existingAssetCache ?? new Map();
  const audioMode = contract.audioPolicy?.mode ?? (contract.delivery?.audio_required ? 'narration_and_sfx' : 'silent');

  const wavBuffers = {}; // publicPath -> Buffer
  const audioMeasurements = {}; // narId -> measurement
  const assetRegistry = {}; // id -> metadata
  let cacheHits = 0;
  let synthesizedCount = 0;

  function synthSpeechClip(nar, rateScale = 1.0) {
    const key = digest(JSON.stringify({ id: nar.id, text: nar.text, language: nar.language ?? 'en', speaker: nar.speaker ?? null, rateScale, ttsMode }));
    if (cache.has(key)) {
      cacheHits++;
      return cache.get(key);
    }
    synthesizedCount++;
    let wav;
    let provenance;
    if (ttsMode === 'mock') {
      wav = synthesizeMockSpeech(nar.text, { rateFactor: rateScale });
      provenance = { provider: 'mock', rateFactor: rateScale };
    } else {
      const res = synthesizeKokoroOnnxWav(nar.text, {
        language: nar.language ?? 'en',
        voice: nar.speaker ?? undefined,
        rateFactor: rateScale,
      });
      wav = res.wav;
      provenance = res.provenance;
    }
    const measured = measureCanonicalWav(wav, fps);
    const entry = { key, wav, measured, provenance };
    cache.set(key, entry);
    return entry;
  }

  // Pass 1: Synthesize all narrations at natural 1.0x speed ONLY when audioMode === 'narration_and_sfx'
  if (audioMode === 'narration_and_sfx') {
    for (const b of contract.beats ?? []) {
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

  // Solve STN with ordered fallback chain
  let timeline = solveContractTimelineWithFallback(contract, audioMeasurements, {
    prevTimeline: options.prevTimeline ?? null,
    changedBeatIds: options.changedBeatIds ?? [],
    minDurByBeat: options.minDurByBeat ?? {},
  });

  if (!timeline.ok) {
    return {
      ok: false,
      timeline,
      audioManifest: null,
      mixWav: null,
      wavBuffers,
    };
  }

  // P0-2 fix: If fallback required rateScale > 1.0 (strict cap <= 1.12x), re-synthesize narrations at exact
  // appliedRate and re-solve STRICTLY with rateScale: 1.0 (NEVER divide already-sped-up WAVs by 1.12 again!).
  if (audioMode === 'narration_and_sfx' && timeline.rateScaleApplied > 1.001) {
    const appliedRate = timeline.rateScaleApplied;
    const prevFallbackStep = timeline.fallbackStepUsed;
    const prevFallbackHistory = timeline.fallbackHistory ?? [];
    for (const b of contract.beats ?? []) {
      if (!b.narration?.id) continue;
      const entry = synthSpeechClip(b.narration, appliedRate);
      audioMeasurements[b.narration.id] = entry.measured;
      const pubPath = `public/audio/nar_${b.narration.id}.wav`;
      wavBuffers[pubPath] = entry.wav;
      assetRegistry[`nar_${b.narration.id}`] = {
        ...assetRegistry[`nar_${b.narration.id}`],
        sha256: entry.measured.sha256,
        durationSec: entry.measured.durationSec,
        durationFrames: entry.measured.durationFrames,
        onsetFrame: entry.measured.onsetFrame,
        offsetFrame: entry.measured.offsetFrame,
        provenance: entry.provenance,
      };
    }
    let resolved = compileContractTimeline(contract, audioMeasurements, {
      prevTimeline: options.prevTimeline ?? null,
      changedBeatIds: options.changedBeatIds ?? [],
      minDurByBeat: options.minDurByBeat ?? {},
      pauseSec: timeline.pauseSecApplied,
      leadSec: 0.05,
      rateScale: 1.0,
      allowJlCut: timeline.jlCutApplied,
    });
    let finalStep = prevFallbackStep;
    if (!resolved.ok && !timeline.jlCutApplied) {
      // If real TTS compressed slightly less than linear 1/1.12, allow one upgrade to J/L-cut at rateScale: 1.0!
      resolved = compileContractTimeline(contract, audioMeasurements, {
        prevTimeline: options.prevTimeline ?? null,
        changedBeatIds: options.changedBeatIds ?? [],
        minDurByBeat: options.minDurByBeat ?? {},
        pauseSec: timeline.pauseSecApplied,
        leadSec: 0.05,
        rateScale: 1.0,
        allowJlCut: true,
      });
      finalStep = 'allow_jl_cut';
    }
    if (!resolved.ok) {
      return {
        ok: false,
        timeline: { ...resolved, fallbackHistory: prevFallbackHistory, rateScaleApplied: appliedRate },
        audioManifest: null,
        mixWav: null,
        wavBuffers,
      };
    }
    // Preserve true appliedRate metadata on timeline and beats!
    resolved.rateScaleApplied = appliedRate;
    resolved.fallbackStepUsed = finalStep;
    resolved.fallbackHistory = prevFallbackHistory;
    for (const cb of resolved.beats) {
      if (cb.narration) cb.narration.rateScale = appliedRate;
    }
    timeline = resolved;
  }

  // Synthesize SFX cues & optional BGM, then deterministically mix into 48kHz stereo public/audio/mix.wav
  const totalSamples = Math.round((timeline.totalFrames / fps) * CANONICAL_SAMPLE_RATE);
  const left = new Float64Array(totalSamples);
  const right = new Float64Array(totalSamples);
  const sfxPlacements = [];
  const bgmPlacements = [];
  const narPlacements = [];

  if (audioMode !== 'silent') {
    const duckMask = new Float32Array(totalSamples); // 1.0 during active speech

    // 1. Mix narrations & record duck mask (only in narration_and_sfx mode)
    if (audioMode === 'narration_and_sfx') {
      for (const cb of timeline.beats) {
        if (!cb.narration) continue;
        const asset = assetRegistry[`nar_${cb.narration.id}`];
        if (!asset) continue;
        const buf = wavBuffers[asset.publicPath];
        const pcm = decodeWavPcm16(buf);
        const startSample = Math.round((cb.narration.startFrame / fps) * CANONICAL_SAMPLE_RATE);
        const gain = Math.pow(10, Number(contract.audioPolicy?.narrationGainDb ?? 0) / 20);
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

    // 2. Mix SFX cues
    for (const b of contract.beats ?? []) {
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
        if (cue.atExpr) {
          atFrame = resolveTimeExpr(cue.atExpr, timeline);
        } else if (cue.atSpeech === 'onset' && cb.narration) {
          atFrame = cb.narration.onsetFrame;
        } else if (cue.atSpeech === 'end' && cb.narration) {
          atFrame = cb.narration.endFrame;
        } else if (Number.isFinite(cue.atBeatOffsetSec)) {
          atFrame = Math.min(timeline.totalFrames - 1, cb.startFrame + Math.round(cue.atBeatOffsetSec * fps));
        }

        const pcm = decodeWavPcm16(wav);
        const startSample = Math.round((atFrame / fps) * CANONICAL_SAMPLE_RATE);
        const gainDb = Number.isFinite(cue.gainDb) ? cue.gainDb : -12;
        const gain = Math.pow(10, gainDb / 20);
        const n = Math.min(pcm.frames, Math.max(0, totalSamples - startSample));
        for (let i = 0; i < n; i++) {
          left[startSample + i] += pcm.left[i] * gain;
          right[startSample + i] += pcm.right[i] * gain;
        }
        sfxPlacements.push({
          id: cue.id,
          beatId: b.id,
          preset,
          family,
          startFrame: atFrame,
          endFrame: Math.min(timeline.totalFrames, atFrame + measured.durationFrames),
          gainDb,
        });
      }
    }

    // 3. Mix optional BGM with smooth speech ducking (exact duration for seamlessLoop to prevent modulo phase tear!)
    if (contract.audioPolicy?.bgm && contract.audioPolicy.bgm.style) {
      const bgmCfg = contract.audioPolicy.bgm;
      const preset = bgmCfg.preset || resolvePresetForBgm(bgmCfg);
      const bgmDur = contract.delivery?.seamlessLoop
        ? Math.max(1.0, timeline.durationSec)
        : Math.max(4.0, Math.min(24.0, timeline.durationSec));
      const wav = synthesizePreset(preset, { durationSec: bgmDur, seed: `bgm:${preset}` });
      const pcm = decodeWavPcm16(wav);
      const baseGainDb = Number.isFinite(bgmCfg.gainDb) ? bgmCfg.gainDb : -20;
      const duckDb = Number.isFinite(bgmCfg.duckDb) ? Math.abs(bgmCfg.duckDb) : 9;
      const baseGain = Math.pow(10, baseGainDb / 20);
      const duckGain = Math.pow(10, (baseGainDb - duckDb) / 20);
      let curGain = baseGain;
      const alpha = 1 / (0.12 * CANONICAL_SAMPLE_RATE);
      for (let i = 0; i < totalSamples; i++) {
        const targetG = duckMask[i] > 0.5 ? duckGain : baseGain;
        curGain += (targetG - curGain) * alpha;
        const srcIdx = i % pcm.frames;
        left[i] += pcm.left[srcIdx] * curGain;
        right[i] += pcm.right[srcIdx] * curGain;
      }
      bgmPlacements.push({ preset, family: getPresetFamily(preset), baseGainDb, duckDb });
    }

    // P0-7 fix: True C0-continuous seamless loop boundary seam (NO duplicate 30ms head/tail copy!)
    // Smoothly ramps tail [N-fadeN .. N-1] toward seam midpoint (mL, mR) and ramps head [0 .. fadeN-1] from (mL, mR)
    // back to original waveform so N-fadeN, N-1 -> 0, and fadeN are all C0 continuous with zero replay stutter!
    if (contract.delivery?.seamlessLoop && totalSamples > 8) {
      const fadeN = Math.min(Math.round(0.025 * CANONICAL_SAMPLE_RATE), Math.floor(totalSamples / 4));
      const mL = 0.5 * (left[0] + left[totalSamples - 1]);
      const mR = 0.5 * (right[0] + right[totalSamples - 1]);
      for (let i = 0; i < fadeN; i++) {
        const wTail = (i + 1) / fadeN; // 0 -> 1 approaching N-1
        const tIdx = totalSamples - fadeN + i;
        left[tIdx] = left[tIdx] * (1 - wTail) + mL * wTail;
        right[tIdx] = right[tIdx] * (1 - wTail) + mR * wTail;

        const wHead = i / fadeN; // 0 -> 1 leaving 0
        left[i] = mL * (1 - wHead) + left[i] * wHead;
        right[i] = mR * (1 - wHead) + right[i] * wHead;
      }
    }

    const ceil = Math.pow(10, -1.5 / 20);
    for (let i = 0; i < totalSamples; i++) {
      left[i] = Math.abs(left[i]) > ceil ? Math.sign(left[i]) * (ceil + (1 - ceil) * Math.tanh((Math.abs(left[i]) - ceil) / (1 - ceil))) : left[i];
      right[i] = Math.abs(right[i]) > ceil ? Math.sign(right[i]) * (ceil + (1 - ceil) * Math.tanh((Math.abs(right[i]) - ceil) / (1 - ceil))) : right[i];
    }
  }

  const mixWav = audioMode !== 'silent' ? encodeStereoWav16(left, right, CANONICAL_SAMPLE_RATE) : null;
  const mixMeasured = mixWav ? measureCanonicalWav(mixWav, fps) : null;
  if (mixWav) wavBuffers['public/audio/mix.wav'] = mixWav;

  // Compute per-frame RMS envelopes for read-only Scene audio prop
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

  const audioManifest = {
    version: 'c2v-audio-v3',
    mode: audioMode,
    active: audioMode !== 'silent',
    mixPath: mixWav ? 'public/audio/mix.wav' : null,
    mixMetrics: mixMeasured,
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
