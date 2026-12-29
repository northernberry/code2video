// Comprehensive Unit + Adversarial Negative + Real Headless Chromium Integration Tests for Code2Video v3.0.
// Covers:
//  1. Shared Foley Taxonomy (chalk_stroke, pencil_stroke, paper_rustle, ambient_room) + acoustic policy negative rejection
//  2. Exact Integer-Frame STN Solver (initial L1 optimum, distance-weighted incremental re-solve, IIS conflict cycle,
//     silent beats, BPM exact grid pins, code minDur feedback, fixed-duration 5-step fallback chain)
//  3. Contract Validation + Independent Cross-Check Gate (positive & negative rejection)
//  4. Modular Multi-File Packaging + AST Determinism Firewall (rejects hidden Math.random & rogue <Audio>)
//  5. retime() & invertRetime() local time-warping utility
//  6. Real Headless Chromium V1-Monitor (positive pass + empirical per-frame timing + 5 adversarial negative tests:
//     W0053 blank-text ablation lie, HTML overflow/overlap, premature spoiler leak, vacuous clause mutation-kill,
//     loop duplicate-frame stutter rejection!)
//  7. V2-Blind validator + V3 Incremental Audio Repair + Lexicographic Monotonic Snapshot Guard.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FOLEY_FAMILIES,
  decodeWavPcm16,
  getPresetFamily,
  measureCanonicalWav,
  resolvePresetForBgm,
  resolvePresetForCue,
  synthesizePreset,
} from '../rig/audio-assets.mjs';
import {
  bpmBeatToFrame,
  compileContractTimeline,
  createStn,
  solveContractTimelineWithFallback,
} from './stn.mjs';
import {
  buildV3AudioAndTimeline,
  resolveTimeExpr,
  validateContract,
  validateObligationCrossCheck,
} from './contract.mjs';
import { createClockView, invertRetime, retime } from './runtime.mjs';
import { auditModularAstFirewall, packageV3Project } from './package.mjs';
import {
  evaluateAcousticPolicy,
  evaluateEditStlClause,
  runMutationKillCheck,
  runV1Monitor,
} from './v1-monitor.mjs';
import {
  applyIncrementalAudioRepair,
  compareSnapshotsLexicographic,
  routeV3SurgicalActions,
  validateV2BlindAudit,
} from './v2-v3.mjs';
import {
  aggregateDualPassRanks,
  balancedLatinSquareOrder,
  enforceBudgetCap,
  FOUR_ARMS,
  summarizeFourArmEval,
} from './eval-4arm-harness.mjs';

// ============================================================================
// 1. Shared Foley Taxonomy & Acoustic Policy Gate
// ============================================================================
test('Shared Foley taxonomy synthesizes non-clipped 48kHz WAVs and enforces acoustic family policy', () => {
  for (const preset of ['chalk_stroke', 'pencil_stroke', 'paper_rustle', 'ambient_room']) {
    const buf = synthesizePreset(preset, { durationSec: 0.4 });
    const m = measureCanonicalWav(buf, 30);
    assert.equal(m.sampleRate, 48000);
    assert.equal(m.channels, 2);
    assert.ok(m.peakDbfs <= -0.5, `${preset} clipped: ${m.peakDbfs}`);
    assert.ok(m.activeRmsDbfs > -42, `${preset} too quiet: ${m.activeRmsDbfs}`);
  }
  assert.equal(getPresetFamily('chalk_stroke'), 'friction');
  assert.equal(getPresetFamily('chime'), 'tonal');
  assert.ok(FOLEY_FAMILIES.friction.includes('pencil_stroke'));
  // P1-3 regressions: ambient_room BGM & family-name cue resolution
  assert.equal(resolvePresetForBgm({ style: 'ambient_room' }), 'ambient_room');
  assert.equal(resolvePresetForCue({ kind: 'friction' }), 'chalk_stroke');
  assert.equal(resolvePresetForCue({ kind: 'mechanical' }), 'studio_detent');

  const baseContract = {
    delivery: { audio_required: true },
    audioPolicy: { mode: 'narration_and_sfx', allowedSfxFamilies: ['friction'] },
  };
  const goodAudio = {
    active: true,
    mixMetrics: { peakDbfs: -2.0, activeRmsDbfs: -20.0 },
    sfx: [{ id: 's1', preset: 'chalk_stroke', family: 'friction', startFrame: 30, endFrame: 42 }],
  };
  const badAudio = {
    active: true,
    mixMetrics: { peakDbfs: -2.0, activeRmsDbfs: -20.0 },
    sfx: [{ id: 's2', preset: 'chime', family: 'tonal', startFrame: 60, endFrame: 78 }],
  };
  assert.equal(evaluateAcousticPolicy(baseContract, goodAudio).ok, true);
  const badRes = evaluateAcousticPolicy(baseContract, badAudio);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.diagnostics[0].code, 'V1_AUDIO_DISALLOWED_SFX_FAMILY');
});

// ============================================================================
// 2. Integer-Frame STN Solver (Positive, Incremental, Conflict Cycle, Fallback)
// ============================================================================
test('STN solves exact integer L1 optimal schedule for narrated, silent, BPM-pinned, and incremental re-voiced contracts', () => {
  // Exact BPM grid pin (128 BPM at 30fps: beat 4 = 1.875s -> 56f, beat 8 = 3.75s -> 113f; no cumulative float drift!)
  assert.equal(bpmBeatToFrame(4, 128, 30), 56);
  assert.equal(bpmBeatToFrame(8, 128, 30), 113);

  // Silent contract (audio_required=false, zero narrations)
  const silentContract = {
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [10, 10], frame_count: 300, audio_required: false },
    beats: [
      { id: 'b1', summary: 'intro', visualDur: { minSec: 2, prefSec: 3, maxSec: 6 } },
      { id: 'b2', summary: 'body', visualDur: { minSec: 3, prefSec: 4, maxSec: 6 }, pinEndSec: 7.0 },
      { id: 'b3', summary: 'hold', visualDur: { minSec: 3, prefSec: 3, maxSec: 3 } },
    ],
  };
  const sRes = compileContractTimeline(silentContract, {});
  assert.equal(sRes.ok, true);
  assert.equal(sRes.totalFrames, 300);
  assert.equal(sRes.beatMap.b2.endFrame, 210);
  assert.equal(sRes.beatMap.b3.durationFrames, 90);

  // Narrated flexible contract + incremental distance-weighted L1 re-solve
  const flexContract = {
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [15, 25], audio_required: true },
    beats: [
      { id: 'b1', summary: 'intro', visualDur: { minSec: 2, prefSec: 5, maxSec: 8 }, narration: { id: 'n1', text: 'First beat' } },
      { id: 'b2', summary: 'mid', visualDur: { minSec: 2, prefSec: 5, maxSec: 9 }, narration: { id: 'n2', text: 'Second beat' } },
      { id: 'b3', summary: 'end', visualDur: { minSec: 3, prefSec: 6, maxSec: 9 }, narration: { id: 'n3', text: 'Third beat' } },
    ],
  };
  const m1 = {
    n1: { durationFrames: 90, durationSec: 3.0, onsetFrame: 2, offsetFrame: 88 },
    n2: { durationFrames: 90, durationSec: 3.0, onsetFrame: 2, offsetFrame: 88 },
    n3: { durationFrames: 90, durationSec: 3.0, onsetFrame: 2, offsetFrame: 88 },
  };
  const t1 = compileContractTimeline(flexContract, m1);
  assert.equal(t1.ok, true);
  assert.equal(t1.beatMap.b1.durationFrames, 150);
  assert.equal(t1.beatMap.b2.durationFrames, 150);
  assert.equal(t1.beatMap.b3.durationFrames, 180);

  // Edit ONLY n1 so it becomes 140 frames (~4.67s) -> b1 expands cleanly while untouched elastic beats preserve exact durations (v4.1 Axiom 1)!
  const m2 = { ...m1, n1: { durationFrames: 140, durationSec: 4.67, onsetFrame: 2, offsetFrame: 138 } };
  const t2 = compileContractTimeline(flexContract, m2, { prevTimeline: t1, changedBeatIds: ['b1'] });
  assert.equal(t2.ok, true);
  assert.ok(t2.beatMap.b1.endFrame >= t2.narMap.n1.endFrame + 14);
  assert.equal(t2.beatMap.b2.durationFrames, t1.beatMap.b2.durationFrames);
  assert.equal(t2.beatMap.b3.durationFrames, t1.beatMap.b3.durationFrames);

  // Code-registered minDur feedback expands b2 safely
  const tMinDur = compileContractTimeline(flexContract, m1, { minDurByBeat: { b2: 240 } });
  assert.equal(tMinDur.ok, true);
  assert.ok(tMinDur.beatMap.b2.durationFrames >= 240);
});

test('STN extracts exact negative conflict cycle (IIS) and executes fixed-duration fallback chain', () => {
  // Direct negative-cycle IIS test
  const stn = createStn('t0');
  stn.addInterval('t0', 'a', 100, 100, { label: 'pin_a_100', softness: 0 });
  stn.addInterval('a', 'b', 80, 200, { label: 'min_ab_80', softness: 30 });
  stn.addInterval('t0', 'b', 0, 150, { label: 'cap_b_150', softness: 5 });
  const bad = stn.solve();
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'C2V_STN_INFEASIBLE');
  assert.equal(bad.deficitFrames, 30);
  assert.ok(bad.conflictCycle.length >= 2);
  assert.equal(bad.relaxationOrder[0].label.startsWith('min_ab_80'), true);

  // Fixed-duration fallback chain: slightly tight narration solved via compress_pause or rate_scale_1.12 or allow_jl_cut!
  const tightFixed = {
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [6, 6], frame_count: 180, audio_required: true },
    beats: [
      { id: 'b1', summary: 'first', visualDur: { minSec: 2, prefSec: 3, maxSec: 3 }, pinEndSec: 3.0, narration: { id: 'n1', text: 'Tight narration' } },
      { id: 'b2', summary: 'second', visualDur: { minSec: 3, prefSec: 3, maxSec: 3 } },
    ],
  };
  // 84f narration + 3f lead + 14f pause = 101f > 90f pinned beat -> standard fails, compress_pause (84+2+5=91>90) fails, rate_scale_1.12 (75+2+5=82<=90) succeeds!
  const fbRes = solveContractTimelineWithFallback(tightFixed, {
    n1: { durationFrames: 84, durationSec: 2.8, onsetFrame: 1, offsetFrame: 83 },
  });
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.fallbackStepUsed, 'rate_scale_1.12');
  assert.equal(fbRes.rateScaleApplied, 1.12);

  // Even tighter (110f narration inside 90f pinned beat, followed by silent 90f b2) -> J/L-cut resolves cleanly!
  const jlRes = solveContractTimelineWithFallback(tightFixed, {
    n1: { durationFrames: 110, durationSec: 3.67, onsetFrame: 1, offsetFrame: 109 },
  });
  assert.equal(jlRes.ok, true);
  assert.equal(jlRes.fallbackStepUsed, 'allow_jl_cut');

  // Impossibly huge narration (240f inside 180f total video) -> cleanly exhausts with relaxationOrder guidance!
  const exhRes = solveContractTimelineWithFallback(tightFixed, {
    n1: { durationFrames: 240, durationSec: 8.0, onsetFrame: 1, offsetFrame: 239 },
  });
  assert.equal(exhRes.ok, false);
  assert.equal(exhRes.code, 'C2V_STN_FALLBACK_EXHAUSTED');
  assert.ok(exhRes.guidance.includes('Shorten'));

  // P0-2 regression: buildV3AudioAndTimeline re-synthesizing at 1.12x must NEVER double-divide by 1.12^2!
  const tightRateContract = {
    version: 'c2v-contract-v3',
    engine: 'svg',
    delivery: { width: 640, height: 360, fps: 30, duration_s: [5, 5], frame_count: 150, audio_required: true },
    style: { principle: 'Clean', accent: '#18F2B2' },
    audioPolicy: { mode: 'narration_and_sfx' },
    beats: [
      { id: 'b1', summary: 'first', visualDur: { minSec: 1.5, prefSec: 2.5, maxSec: 2.5 }, pinEndSec: 2.5, narration: { id: 'n1', text: 'One two three four five six seven.' } },
      { id: 'b2', summary: 'second', visualDur: { minSec: 2.5, prefSec: 2.5, maxSec: 2.5 } },
    ],
    obligations: [{ id: 'P0_1', priority: 'P0', quote: 'test', modalities: ['speech'], beatIds: ['b1'] }],
  };
  const builtRate = buildV3AudioAndTimeline(tightRateContract, { ttsMode: 'mock' });
  assert.equal(builtRate.ok, true);
  assert.equal(builtRate.timeline.rateScaleApplied, 1.12);
  // Narration duration inside compiled timeline MUST match the ACTUAL 1.12x WAV measured frames (not shrunk again by 1.12!)
  const actualWavDur = builtRate.audioManifest.assets.nar_n1.offsetFrame - builtRate.audioManifest.assets.nar_n1.onsetFrame + 1;
  const scheduledDur = builtRate.timeline.narMap.n1.endFrame - builtRate.timeline.narMap.n1.onsetFrame;
  assert.ok(Math.abs(scheduledDur - actualWavDur) <= 2, `Double-scaling detected! scheduled=${scheduledDur} vs actual1.12x=${actualWavDur}`);

  // P0-7 regression: Seamless loop mix.wav must be C0 continuous across N-1 -> 0 AND NOT duplicate head/tail!
  const loopAudioContract = {
    version: 'c2v-contract-v3',
    engine: 'svg',
    delivery: { width: 640, height: 360, fps: 30, duration_s: [2, 2], frame_count: 60, audio_required: true, seamlessLoop: true },
    style: { principle: 'Clean', accent: '#18F2B2' },
    audioPolicy: { mode: 'sfx_or_music_only', bgm: { style: 'warm_pad', gainDb: -14 } },
    beats: [{ id: 'b1', summary: 'loop', visualDur: { minSec: 2, prefSec: 2, maxSec: 2 }, narration: { id: 'ignored_nar', text: 'Should be ignored in sfx_or_music_only' } }],
    obligations: [],
  };
  const builtLoopAudio = buildV3AudioAndTimeline(loopAudioContract, { ttsMode: 'mock' });
  assert.equal(builtLoopAudio.ok, true);
  assert.equal(builtLoopAudio.audioManifest.narrations.length, 0, 'sfx_or_music_only must ignore narration');
  const lpcm = decodeWavPcm16(builtLoopAudio.mixWav);
  const seamDiff = Math.abs(lpcm.left[lpcm.frames - 1] - lpcm.left[0]);
  assert.ok(seamDiff < 0.02, `Audio loop seam click detected: |s[N-1]-s[0]|=${seamDiff}`);
  // Verify head and tail are NOT identical duplicate copies
  let headTailDiff = 0;
  for (let i = 0; i < 400; i++) headTailDiff += Math.abs(lpcm.left[i] - lpcm.left[lpcm.frames - 400 + i]);
  assert.ok(headTailDiff > 0.01, 'Seamless loop audio must not duplicate tail segment into head!');
});

// ============================================================================
// 3. Contract Validation & Independent Cross-Check Gate
// ============================================================================
test('Contract validator enforces verbatim P0 quotes, P1 linkage, and independent cross-check', () => {
  const rawBrief = 'Display the final summary banner for 4 seconds. Do not reveal C = 36 before Step 3.';
  const delivery = { width: 1920, height: 1080, fps: 30, duration_s: [10, 12], audio_required: false };
  const validContract = {
    version: 'c2v-contract-v3',
    engine: 'svg',
    delivery,
    style: { principle: 'Clean vector pedagogy', accent: '#18F2B2' },
    audioPolicy: { mode: 'silent' },
    beats: [{ id: 'b1', summary: 'Main beat', visualDur: { minSec: 10, prefSec: 10, maxSec: 12 } }],
    obligations: [
      {
        id: 'P0_1',
        priority: 'P0',
        quote: 'Display the final summary banner for 4 seconds.',
        modalities: ['visual', 'timing'],
        beatIds: ['b1'],
        clauses: [{ id: 'c_hold', clock: 'edit', temporal: 'G', window: ['t_end-4s', 't_end'], atom: { kind: 'visible', target: 'banner' } }],
      },
      { id: 'P1_1', priority: 'P1', supportsP0: ['P0_1'], summary: 'Warm dark theme', beatIds: ['b1'] },
    ],
  };
  assert.equal(validateContract(rawBrief, delivery, validContract).ok, true);

  // Negative: hallucinated P0 quote rejected!
  const badQuote = structuredClone(validContract);
  badQuote.obligations[0].quote = 'This sentence was never in the prompt';
  const r1 = validateContract(rawBrief, delivery, badQuote);
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some(e => e.code === 'C2V_CONTRACT_P0_QUOTE_MISMATCH'));

  // Negative: independent cross-check detects missed obligation
  const ccBad = validateObligationCrossCheck({
    verdict: 'fail',
    missingObligations: [{ quote: 'Do not reveal C = 36 before Step 3.', modalities: ['text'] }],
    unformalizedHardClauses: [],
  });
  assert.equal(ccBad.ok, false);
  assert.equal(validateObligationCrossCheck({ verdict: 'pass', missingObligations: [{ quote: 'x' }], unformalizedHardClauses: [] }).ok, false);
  assert.equal(validateObligationCrossCheck({ verdict: 'pass', missingObligations: [], unformalizedHardClauses: [] }).ok, true);

  // P1-5 regression: resolveTimeExpr handles hyphenated IDs and bare seconds literals!
  const mockTl = { fps: 30, totalFrames: 300, nodes: { t0: 0, t_end: 300, 'beat.reveal-1.start': 120 } };
  assert.equal(resolveTimeExpr('beat.reveal-1.start', mockTl), 120);
  assert.equal(resolveTimeExpr('beat.reveal-1.start-2s', mockTl), 60);
  assert.equal(resolveTimeExpr('4s', mockTl), 120);
});

// ============================================================================
// 4. retime() Utility & Multi-File AST Determinism Firewall
// ============================================================================
test('retime() and invertRetime() handle slow-mo, freeze-frame, periodic loop, and reject invalid rates', () => {
  const segs = [
    { editStart: 0, editEnd: 60, rate: 1.0 },
    { editStart: 60, editEnd: 120, rate: 0.25 }, // world 60 -> 75
    { editStart: 120, editEnd: 150, rate: 0 }, // freeze at world 75
    { editStart: 150, editEnd: 210, rate: 1.0 }, // world 75 -> 135
  ];
  assert.equal(retime(30, segs).worldFrame, 30);
  assert.equal(retime(100, segs).worldFrame, 70);
  assert.equal(retime(135, segs).worldFrame, 75);
  assert.equal(retime(170, segs).worldFrame, 95);
  // Smallest preimage on freeze frame
  assert.equal(invertRetime(75, segs), 120);
  assert.throws(() => retime(10, [{ editStart: 0, editEnd: 30, rate: 0.1 }]));

  // P1-5 regression: editFrame BEFORE first warped segment or in inter-segment gap advances at 1:1 (never freezes!)
  const lateWarp = [{ editStart: 60, editEnd: 120, rate: 0.5 }];
  assert.equal(retime(20, lateWarp).worldFrame, 20);
  assert.equal(retime(90, lateWarp).worldFrame, 75);
  assert.equal(retime(140, lateWarp).worldFrame, 110);
});

test('Multi-file AST firewall passes clean modular project and rejects TS/lowercase-audio/globalThis.fetch/eval/useCurrentFrame bypasses', () => {
  const cleanFiles = {
    'Scene.jsx': `import React from 'react'; import { step } from './physics.js'; export default function Scene({ frame }) { return <div>{step(frame)}</div>; }`,
    'physics.js': `export function step(f) { return f * 2; }`,
  };
  assert.equal(auditModularAstFirewall(cleanFiles).ok, true);

  const badRandom = { ...cleanFiles, 'physics.ts': `export function step(f: number): number { return f + Math['random'](); }` };
  const rRand = auditModularAstFirewall(badRandom);
  assert.equal(rRand.ok, false);
  assert.equal(rRand.diagnostics[0].code, 'V1_AST_NONDETERMINISTIC_RANDOM');

  const badAudio = { ...cleanFiles, 'HudOverlay.tsx': `import React from 'react'; export default function H(){ return <audio src="x.wav"/>; }` };
  const rAud = auditModularAstFirewall(badAudio);
  assert.equal(rAud.ok, false);
  assert.ok(rAud.diagnostics.some(d => d.code === 'V1_AST_ROGUE_MEDIA_TAG'));

  const badNet = { ...cleanFiles, 'net.js': `export function f() { return globalThis.fetch('https://evil.test'); }` };
  assert.equal(auditModularAstFirewall(badNet).ok, false);

  const badEval = { ...cleanFiles, 'ev.js': `export function f() { return eval('1+1'); }` };
  assert.equal(auditModularAstFirewall(badEval).ok, false);

  const badCtor = { ...cleanFiles, 'snd.js': `export function f() { return new Audio('x.wav'); }` };
  assert.equal(auditModularAstFirewall(badCtor).ok, false);

  const badLoopFrame = { ...cleanFiles, 'Child.jsx': `import { useCurrentFrame } from 'remotion'; export default function C(){ return useCurrentFrame(); }` };
  assert.equal(auditModularAstFirewall(badLoopFrame, { disallowRawUseCurrentFrame: true }).ok, false);
});

// ============================================================================
// 5. Real Headless Chromium V1-Monitor: Positive + 5 Adversarial Negative Cases + Empirical Timing!
// ============================================================================
test('Real Chromium V1-Monitor passes clean modular scene, measures timing, and catches blank-text, overflow, spoiler, vacuous, and duplicate-loop bugs', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'c2v-v3-e2e-'));
  try {
    const rawBrief = 'Keep the summary banner visible in the second half. Do not reveal C = 36 before beat 2. Loop smoothly.';
    const contract = {
      version: 'c2v-contract-v3',
      engine: 'svg',
      delivery: { width: 640, height: 360, fps: 30, duration_s: [2, 2], frame_count: 60, audio_required: false, seamlessLoop: false },
      style: { principle: 'Crisp dark board', accent: '#18F2B2' },
      audioPolicy: { mode: 'silent' },
      beats: [
        { id: 'b1', summary: 'setup', visualDur: { minSec: 1, prefSec: 1, maxSec: 1 }, pinEndSec: 1.0 },
        { id: 'b2', summary: 'reveal', visualDur: { minSec: 1, prefSec: 1, maxSec: 1 } },
      ],
      obligations: [
        {
          id: 'P0_HOLD',
          priority: 'P0',
          quote: 'Keep the summary banner visible in the second half.',
          modalities: ['visual', 'text', 'timing'],
          beatIds: ['b2'],
          clauses: [
            { id: 'c_banner_vis', clock: 'edit', temporal: 'G', window: ['beat.b2.start', 'beat.b2.end'], atom: { kind: 'visible', target: 'summary_banner', textContains: 'C = 36' } },
          ],
        },
        {
          id: 'P0_NOSPOIL',
          priority: 'P0',
          quote: 'Do not reveal C = 36 before beat 2.',
          modalities: ['text', 'timing'],
          beatIds: ['b1'],
          clauses: [
            { id: 'c_no_spoiler', clock: 'edit', temporal: 'G', window: ['beat.b1.start', 'beat.b2.start'], atom: { kind: 'not_visible', forbiddenText: 'C = 36' } },
          ],
        },
        {
          id: 'P0_LOOP',
          priority: 'P0',
          quote: 'Loop smoothly.',
          modalities: ['visual', 'timing'],
          beatIds: ['b1', 'b2'],
          clauses: [
            { id: 'c_phys', clock: 'world', temporal: 'G', window: ['t0', 't_end'], atom: { kind: 'value', subtype: 'physics_world', module: './physics.js', exportFn: 'checkInvariants', maxResidual: 1e-4 } },
          ],
        },
        {
          id: 'P1_META',
          priority: 'P1',
          supportsP0: ['P0_LOOP'],
          summary: 'Amplitude increases range',
          beatIds: ['b1', 'b2'],
          metamorphic: { module: './physics.js', exportFn: 'evaluateMetamorphic', param: 'radius', low: 10, high: 40, direction: 'increasing' },
        },
      ],
    };

    const built = buildV3AudioAndTimeline(contract, { ttsMode: 'mock' });
    assert.equal(built.ok, true);

    const physicsJs = `
export function orbit(frame, totalFrames, radius = 40) {
  const theta = (2 * Math.PI * frame) / totalFrames;
  return { x: 320 + radius * Math.cos(theta), y: 180 + radius * Math.sin(theta), theta };
}
export function checkInvariants(frame, fps) {
  const p = orbit(frame, 60, 40);
  const r = Math.hypot(p.x - 320, p.y - 180);
  return { residual: Math.abs(r - 40), stateSample: +p.x.toFixed(2) };
}
export function evaluateMetamorphic({ radius }) {
  return 2 * Math.PI * radius;
}
`;
    const hudCleanJsx = `
import React from 'react';
export default function Hud({ clock }) {
  const showBanner = clock.frame >= clock.beats.b2.startFrame && clock.frame < clock.totalFrames;
  return (
    <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', fontFamily: 'sans-serif' }}>
      <div data-c2v-id="title_bar" style={{ position: 'absolute', top: 16, left: 20, color: '#F8FAFC', background: '#1E293B', padding: '6px 14px', borderRadius: 6, fontSize: 18, fontWeight: 700 }}>
        Orbit Demonstration
      </div>
      {showBanner && (
        <div data-c2v-id="summary_banner" style={{ position: 'absolute', bottom: 20, left: 20, color: '#0B1120', background: '#18F2B2', padding: '8px 16px', borderRadius: 6, fontSize: 20, fontWeight: 700 }}>
          Solved: C = 36
        </div>
      )}
    </div>
  );
}
`;
    const sceneCleanJsx = `
import React from 'react';
import Hud from './Hud.jsx';
import { orbit } from './physics.js';
export default function Scene({ frame, clock }) {
  const p = orbit(frame, clock.totalFrames, 55);
  return (
    <div style={{ position: 'relative', width: 640, height: 360, background: '#0F172A' }}>
      <svg width="640" height="360" style={{ display: 'block' }}>
        <circle cx="320" cy="180" r="55" fill="none" stroke="#334155" strokeWidth="2" />
        <circle cx={p.x} cy={p.y} r="14" fill="#38BDF8" />
      </svg>
      <Hud clock={clock} />
    </div>
  );
}
`;

    // --- POSITIVE CASE: Clean modular scene ---
    const cleanDir = join(tmpRoot, 'proj-clean');
    const pkgClean = packageV3Project({
      srcFiles: { 'Scene.jsx': sceneCleanJsx, 'Hud.jsx': hudCleanJsx, 'physics.js': physicsJs },
      outDir: cleanDir,
      contract,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
      wavBuffers: built.wavBuffers,
    });
    assert.equal(pkgClean.ok, true);

    const monClean = await runV1Monitor(cleanDir, { gridStepFrames: 10 });
    console.log('Empirical V1-Monitor timing (clean 640x360):', JSON.stringify(monClean.timing));
    assert.equal(monClean.ok, true, `Clean scene failed V1-Monitor: ${JSON.stringify({ clauses: monClean.clauseResults, p2: monClean.p2Diagnostics, loop: monClean.loopResult, mut: monClean.mutationGate })}`);
    assert.equal(monClean.mutationGate.ok, true);
    assert.ok(monClean.witnessFrames.some(w => w.clauseId === 'c_no_spoiler' && w.frame === 29), 'not_visible must forward pre-reveal boundary witness t*-1');
    assert.ok(monClean.timing.domMsPerFrame >= 0 && monClean.timing.ablationMsPerFrame > 0);

    // --- POSITIVE SEAMLESS LOOP + CANVAS c2v.text() ABLATION + STANDALONE naive_v1 MODE! ---
    const loopContract = structuredClone(contract);
    loopContract.delivery.seamlessLoop = true;
    loopContract.obligations = [
      {
        id: 'P0_LOOP_ONLY',
        priority: 'P0',
        quote: 'Loop smoothly.',
        modalities: ['visual', 'timing'],
        beatIds: ['b1', 'b2'],
        clauses: [
          { id: 'c_loop', clock: 'edit', temporal: 'G', window: ['t0', 't_end'], atom: { kind: 'value', subtype: 'loop_continuity', maxVirtualDiff: 0.01 } },
          { id: 'c_canvas_txt', clock: 'edit', temporal: 'F', window: ['t0', 't_end'], atom: { kind: 'visible', target: 'canvas_lbl', textContains: 'ORBIT' } },
        ],
      },
    ];
    const sceneCanvasLoop = `
import React, { useEffect, useRef } from 'react';
import { orbit } from './physics.js';
export default function Scene({ frame, clock, c2v }) {
  const ref = useRef(null);
  const p = orbit(frame, clock.totalFrames, 55);
  const ablated = c2v.isTextAblated();
  c2v.text('canvas_lbl', { text: 'ORBIT', box: [20, 16, 120, 32], opacity: 1, fontSize: 22 });
  useEffect(() => {
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#0F172A';
    ctx.fillRect(0, 0, 640, 360);
    ctx.beginPath();
    ctx.arc(p.x, p.y, 16, 0, Math.PI * 2);
    ctx.fillStyle = '#38BDF8';
    ctx.fill();
    if (!ablated) {
      ctx.fillStyle = '#F8FAFC';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText('ORBIT', 26, 40);
    }
  });
  return <canvas ref={ref} width={640} height={360} style={{ display: 'block' }} />;
}
`;
    const loopCleanDir = join(tmpRoot, 'proj-loop-canvas');
    packageV3Project({
      srcFiles: { 'Scene.jsx': sceneCanvasLoop, 'physics.js': physicsJs },
      outDir: loopCleanDir,
      contract: loopContract,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
      wavBuffers: built.wavBuffers,
    });
    const monLoopCanvas = await runV1Monitor(loopCleanDir, { gridStepFrames: 15 });
    assert.equal(monLoopCanvas.ok, true, `Canvas c2v.text() + seamless loop must pass V1-Monitor: ${JSON.stringify({ clauses: monLoopCanvas.clauseResults, loop: monLoopCanvas.loopResult, p2: monLoopCanvas.p2Diagnostics })}`);
    assert.equal(monLoopCanvas.loopResult.ok, true);

    // P0-1 regression: Standalone naive_v1 Remotion project (NO v3-direction.json!) runs runV1Monitor cleanly!
    const standaloneDir = join(tmpRoot, 'proj-standalone-naive');
    const { mkdirSync: mkd, writeFileSync: wf } = await import('node:fs');
    mkd(standaloneDir, { recursive: true });
    wf(join(standaloneDir, 'entry.jsx'), `
import React from 'react';
import { Composition, registerRoot, useCurrentFrame } from 'remotion';
function MainComp() {
  const f = useCurrentFrame();
  return <div style={{ width: 640, height: 360, background: '#0F172A', color: '#F8FAFC', fontSize: 24, fontWeight: 700, padding: 24 }}>Standalone Naive Frame {f}</div>;
}
registerRoot(() => <Composition id="StandaloneComp" component={MainComp} width={640} height={360} fps={30} durationInFrames={30} />);
`);
    const monStandalone = await runV1Monitor(standaloneDir, { gridStepFrames: 15 });
    assert.equal(monStandalone.mode, 'standalone');
    assert.equal(monStandalone.ok, true, `Standalone naive_v1 project must pass V1-Monitor: ${JSON.stringify(monStandalone.p2Diagnostics)}`);

    // --- NEGATIVE CASE 1: W0053 Blank-Text Lie with inherited border + F clause must NOT bypass ablation! ---
    const blankContract = structuredClone(contract);
    blankContract.obligations[0].clauses[0].temporal = 'F'; // Even F (Eventually) must FAIL on blank text!
    const hudBlankLie = hudCleanJsx.replace(
      `color: '#0B1120', background: '#18F2B2'`,
      `color: '#18F2B2', background: '#18F2B2', border: '2px solid'` // inherited border + invisible ink!
    );
    const blankDir = join(tmpRoot, 'proj-blank');
    packageV3Project({
      srcFiles: { 'Scene.jsx': sceneCleanJsx, 'Hud.jsx': hudBlankLie, 'physics.js': physicsJs },
      outDir: blankDir,
      contract: blankContract,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
      wavBuffers: built.wavBuffers,
    });
    const monBlank = await runV1Monitor(blankDir, { gridStepFrames: 15 });
    assert.equal(monBlank.ok, false);
    const bannerRes = monBlank.clauseResults.find(c => c.clauseId === 'c_banner_vis');
    assert.equal(bannerRes.ok, false, 'Counterfactual text-ablation MUST catch invisible text on BOTH G and F clauses even with inherited CSS border!');

    // --- NEGATIVE CASE 5: P0-5 3D frustum clip / near-clip / occlusion + safe-zone collision + missing target typo! ---
    const bad3dContract = structuredClone(contract);
    bad3dContract.obligations[1].clauses[0] = { id: 'c_typo_nv', clock: 'edit', temporal: 'G', window: ['beat.b1.start', 'beat.b2.start'], atom: { kind: 'not_visible', target: 'nonexistent_typo_id' } };
    const hud3dBad = `
import React from 'react';
export default function Hud({ clock }) {
  const showBanner = clock.frame >= clock.beats.b2.startFrame;
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: 'sans-serif' }}>
      <div data-c2v-safe-zone="top_title" style={{ position: 'absolute', top: 0, left: 0, width: 640, height: 80, color: '#F8FAFC', fontSize: 20 }}>Title Zone</div>
      <div data-c2v-id="hero_3d" data-c2v-raw-stage-box="-40,10,200,120" data-c2v-near-clipped="1" data-c2v-occluded-by="wall" style={{ position: 'absolute', top: 10, left: 10, width: 160, height: 100 }} />
      {showBanner && <div data-c2v-id="summary_banner" style={{ position: 'absolute', bottom: 20, left: 20, color: '#0B1120', background: '#18F2B2', padding: '8px 16px', fontSize: 20, fontWeight: 700 }}>Solved: C = 36</div>}
    </div>
  );
}
`;
    const bad3dDir = join(tmpRoot, 'proj-bad3d');
    packageV3Project({
      srcFiles: { 'Scene.jsx': sceneCleanJsx, 'Hud.jsx': hud3dBad, 'physics.js': physicsJs },
      outDir: bad3dDir,
      contract: bad3dContract,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
      wavBuffers: built.wavBuffers,
    });
    const monBad3d = await runV1Monitor(bad3dDir, { gridStepFrames: 20 });
    assert.equal(monBad3d.ok, false);
    const codes = new Set(monBad3d.p2Diagnostics.map(d => d.code));
    assert.ok(codes.has('V1_P2_3D_FRUSTUM_CLIP'));
    assert.ok(codes.has('V1_P2_3D_NEAR_CLIP'));
    assert.ok(codes.has('V1_P2_3D_OCCLUDED'));
    assert.ok(codes.has('V1_P2_SAFE_ZONE_COLLISION'));
    assert.ok(codes.has('V1_MISSING_DECLARED_TARGET'));

    // --- NEGATIVE CASE 2: Premature Anti-Spoiler Leak + HTML Overflow ---
    const hudSpoilerOverflow = `
import React from 'react';
export default function Hud({ clock }) {
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: 'sans-serif' }}>
      <div data-c2v-id="clipped_box" style={{ position: 'absolute', top: 16, left: 20, width: 60, height: 22, overflow: 'hidden', whiteSpace: 'nowrap', color: '#F8FAFC', background: '#1E293B', fontSize: 18 }}>
        Very Long Truncated Header Text That Overflows
      </div>
      <div data-c2v-id="summary_banner" style={{ position: 'absolute', bottom: 20, left: 20, color: '#0B1120', background: '#18F2B2', padding: '8px 16px', fontSize: 20, fontWeight: 700 }}>
        Early Leak: C = 36
      </div>
    </div>
  );
}
`;
    const spoilDir = join(tmpRoot, 'proj-spoil');
    packageV3Project({
      srcFiles: { 'Scene.jsx': sceneCleanJsx, 'Hud.jsx': hudSpoilerOverflow, 'physics.js': physicsJs },
      outDir: spoilDir,
      contract,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
      wavBuffers: built.wavBuffers,
    });
    const monSpoil = await runV1Monitor(spoilDir, { gridStepFrames: 15 });
    assert.equal(monSpoil.ok, false);
    assert.equal(monSpoil.clauseResults.find(c => c.clauseId === 'c_no_spoiler').ok, false);
    assert.ok(monSpoil.p2Diagnostics.some(d => d.code === 'V1_P2_HTML_OVERFLOW'));

    // --- NEGATIVE CASE 3: Fake Loop Stutter (frame(N-1) duplicates frame(0)!) ---
    const stutterContract = structuredClone(loopContract);
    stutterContract.obligations[0].clauses = [stutterContract.obligations[0].clauses[0]];
    const sceneStutterLoop = sceneCleanJsx.replace(
      `const p = orbit(frame, clock.totalFrames, 55);`,
      `const p = orbit(frame >= clock.totalFrames - 1 ? 0 : frame, clock.totalFrames - 1, 55);`
    ).replace(`<Hud clock={clock} />`, ``);
    const stutterDir = join(tmpRoot, 'proj-stutter');
    packageV3Project({
      srcFiles: { 'Scene.jsx': sceneStutterLoop, 'Hud.jsx': hudCleanJsx, 'physics.js': physicsJs },
      outDir: stutterDir,
      contract: stutterContract,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
      wavBuffers: built.wavBuffers,
    });
    const monStutter = await runV1Monitor(stutterDir, { gridStepFrames: 20 });
    assert.equal(monStutter.loopResult.notFrozenDup, false, `Loop check MUST reject duplicate frame(N-1)===frame(0) stutter: ${JSON.stringify(monStutter.loopResult)}`);
    assert.equal(monStutter.loopResult.ok, false);

    // --- NEGATIVE CASE 4: Vacuous Clause Caught by Mutation-Kill Anti-Vacuity Gate ---
    const emptyObs = new Map([[0, { targets: {}, allVisibleText: '' }]]);
    const vacuousRes = runMutationKillCheck(
      [{ id: 'c_vacuous_f', clock: 'edit', temporal: 'F', window: [0, 30], atom: { kind: 'not_visible', forbiddenText: 'IMPOSSIBLE' } }],
      // Even with a corrupted mutant map containing an extra untouched clean frame at f=15? No, test F over a 2-frame window where only one frame would be mutated if buggy;
      // specifically test a separated clause with <2 targets -> mutant has no pair -> cannot flip from positive to negative, OR test window outside sampled frames:
      emptyObs,
      built.timeline,
      contract
    );
    // Empty window always returns -1 -> let's test a genuinely vacuous clause (not_visible with empty forbiddenText & no target!)
    const vacuousEmptyTarget = runMutationKillCheck(
      [{ id: 'c_vacuous_noop', clock: 'edit', temporal: 'G', window: [0, 30], atom: { kind: 'not_visible', target: null, forbiddenText: '' } }],
      new Map([[0, { targets: {}, allVisibleText: '' }], [15, { targets: {}, allVisibleText: '' }]]),
      built.timeline,
      contract
    );
    assert.equal(vacuousEmptyTarget.ok, false, 'Mutation-kill gate MUST reject vacuous no-op clause!');
    assert.equal(vacuousEmptyTarget.results[0].code, 'V1_VACUOUS_CLAUSE');

    // --- RE-REVIEW REGRESSIONS R-1, R-2, R-3, R-4 ---
    // R-1: sfx_or_music_only with leftover b.narration must emit narration: null (no NaN frame in V1-Monitor!)
    // R-2: Transient F visible text appearing ONLY on mid-grid frame f=15 (not in [ws, mid, we]) must auto-ablate and PASS!
    // R-4: Scene.tsx (without Scene.jsx) must compile & generate `import Scene from './Scene.tsx'`!
    const r124Contract = {
      version: 'c2v-contract-v3',
      engine: 'svg',
      delivery: { width: 640, height: 360, fps: 30, duration_s: [2, 2], audio_required: true, seamlessLoop: false },
      style: { principle: 'Clean minimal', bg: '#0B1120', accent: '#18F2B2', ink: '#F8FAFC' },
      audioPolicy: { mode: 'sfx_or_music_only', allowedFoleyFamilies: ['mechanical'] },
      beats: [
        { id: 'b1', summary: 'Transient flash beat', visualDur: { minSec: 2, prefSec: 2, maxSec: 2 }, narration: { id: 'n_ignored', text: 'Ignored leftover narration' }, sfxCues: [{ id: 'c1', preset: 'studio_detent', atBeatOffsetSec: 0.2 }] },
      ],
      obligations: [
        {
          id: 'OB_FLASH',
          priority: 'P0',
          quote: 'flash badge',
          modalities: ['visual', 'text'],
          clauses: [{ id: 'c_flash_f', clock: 'edit', temporal: 'F', window: ['t0', 't_end'], atom: { kind: 'visible', target: 'flash_badge', textContains: 'FLASH' } }],
        },
      ],
    };
    const r124Built = buildV3AudioAndTimeline(r124Contract, { ttsMode: 'mock' });
    assert.equal(r124Built.ok, true);
    assert.equal(r124Built.timeline.beats[0].narration, null, 'R-1: non-narration mode must set beat.narration = null (never undefined frames!)');
    const sceneTsx = `
import React from 'react';
export default function Scene({ clock }: { clock: { frame: number } }) {
  const showFlash = clock.frame >= 14 && clock.frame <= 17; // hits grid frame 15 ONLY, misses 0, 29, 59!
  return (
    <div style={{ width: 640, height: 360, background: '#0B1120', position: 'relative', fontFamily: 'sans-serif' }}>
      {showFlash && (
        <div data-c2v-id="flash_badge" style={{ position: 'absolute', left: 220, top: 140, width: 200, height: 60, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#18F2B2', color: '#0B1120', fontSize: 28, fontWeight: 700 }}>
          FLASH
        </div>
      )}
    </div>
  );
}
`;
    const r124Dir = join(tmpRoot, 'proj-r124-tsx');
    const r124Pkg = packageV3Project({
      srcFiles: { 'Scene.tsx': sceneTsx },
      outDir: r124Dir,
      contract: r124Contract,
      timeline: r124Built.timeline,
      audioManifest: r124Built.audioManifest,
      wavBuffers: r124Built.wavBuffers,
    });
    assert.equal(r124Pkg.ok, true);
    assert.ok(readFileSync(join(r124Dir, 'entry.jsx'), 'utf8').includes("import Scene from './Scene.tsx'"), 'R-4: entry.jsx must import ./Scene.tsx when Scene.tsx is used');
    const monR124 = await runV1Monitor(r124Dir, { gridStepFrames: 15 });
    assert.equal(monR124.ok, true, `R-1/R-2/R-4 combined Scene.tsx + sfx_or_music_only + transient F clause must PASS: ${JSON.stringify({ clauses: monR124.clauseResults, p2: monR124.p2Diagnostics })}`);

    // R-3: separated(A, B) must exempt cross-dissolve & non-simultaneous sequential frames while still catching real overlap!
    const sepClause = { id: 'c_sep_r3', clock: 'edit', temporal: 'G', window: [0, 30], atom: { kind: 'separated', targets: ['card_a', 'card_b'] } };
    const sepTimeline = { fps: 30, totalFrames: 30, nodes: { t0: 0, t_end: 30 }, beats: [], beatMap: {} };
    const sepCrossDissolveMap = new Map([
      [0, { targets: { card_a: { box: [100, 100, 120, 60], inViewport: true, opacity: 1.0 } }, allVisibleText: '' }], // sequential: only card_a
      [15, { targets: { card_a: { box: [100, 100, 120, 60], inViewport: true, opacity: 0.45 }, card_b: { box: [110, 105, 120, 60], inViewport: true, opacity: 0.5 } }, allVisibleText: '' }], // cross-dissolve exempt!
      [25, { targets: { card_b: { box: [100, 100, 120, 60], inViewport: true, opacity: 1.0 } }, allVisibleText: '' }], // sequential: only card_b
    ]);
    const sepPass = evaluateEditStlClause(sepClause, sepCrossDissolveMap, sepTimeline, contract);
    assert.equal(sepPass.ok, true, `R-3: sequential + cross-dissolve separated frames must PASS (not invert to -1.0): ${JSON.stringify(sepPass)}`);
    const sepCollideMap = new Map([
      [15, { targets: { card_a: { box: [100, 100, 120, 60], inViewport: true, opacity: 1.0 }, card_b: { box: [110, 105, 120, 60], inViewport: true, opacity: 1.0 } }, allVisibleText: '' }],
    ]);
    const sepFail = evaluateEditStlClause(sepClause, sepCollideMap, sepTimeline, contract);
    assert.equal(sepFail.ok, false, 'R-3: solid overlapping targets must still FAIL separated check');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. V2 Validator + V3 Incremental Audio Repair + Lexicographic Monotonic Guard
// ============================================================================
test('V2 blind validator, V3 incremental audio repair, and lexicographic monotonic snapshot guard work cleanly', () => {
  const contract = {
    version: 'c2v-contract-v3',
    engine: 'svg',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [8, 16], audio_required: true },
    style: { principle: 'Clean', accent: '#18F2B2' },
    audioPolicy: { mode: 'narration_and_sfx', allowedSfxFamilies: ['friction'] },
    beats: [
      { id: 'b1', summary: 'first', visualDur: { minSec: 2, prefSec: 4, maxSec: 8 }, narration: { id: 'n1', text: 'Compare Tire Set A with B.' } },
      { id: 'b2', summary: 'second', visualDur: { minSec: 2, prefSec: 4, maxSec: 8 }, narration: { id: 'n2', text: 'Notice the five meter gap.' } },
    ],
    obligations: [
      { id: 'P0_1', priority: 'P0', quote: 'Compare Tire Set A', modalities: ['speech'], beatIds: ['b1'] },
    ],
  };

  // V2 validator rejects pass when P0 failed or independentBriefObligations omitted
  const badAudit = { verdict: 'pass', independentBriefObligations: [], obligationMatrix: [{ id: 'P0_1', priority: 'P0', status: 'fail' }], defects: [] };
  assert.equal(validateV2BlindAudit(badAudit, contract).ok, false);

  const failAudit = {
    verdict: 'fail',
    independentBriefObligations: [{ id: 'IND_1', quote: 'Compare Tire Set A', matchedContractP0: 'P0_1' }],
    obligationMatrix: [{ id: 'P0_1', priority: 'P0', status: 'pass', evidenceTimeSec: 1.2, note: 'ok' }],
    defects: [
      { id: 'D1', severity: 'minor', artifact: 'audio_clip', kind: 'static', frames: [45], observation: 'TTS says uh', expected: 'Clear Ay' },
    ],
  };
  assert.equal(validateV2BlindAudit(failAudit, contract).ok, true);
  const route = routeV3SurgicalActions(failAudit);
  assert.equal(route.needsRepair, true);
  assert.equal(route.hasAudioPatches, true);

  // Incremental audio repair reuses cache for untouched n2 and updates only n1!
  const cache = new Map();
  const initial = buildV3AudioAndTimeline(contract, { ttsMode: 'mock', existingAssetCache: cache });
  assert.equal(initial.ok, true);
  const n2HashBefore = initial.audioManifest.assets.nar_n2.sha256;
  const n1HashBefore = initial.audioManifest.assets.nar_n1.sha256;

  const patched = applyIncrementalAudioRepair(
    contract,
    initial.timeline,
    { n1: 'Compare Tire Set Ay clearly against Tire Set B.' },
    { ttsMode: 'mock', existingAssetCache: cache }
  );
  assert.equal(patched.ok, true);
  assert.deepEqual(patched.changedBeatIds, ['b1']);
  assert.equal(patched.audioManifest.assets.nar_n2.sha256, n2HashBefore, 'Untouched narration n2 must reuse exact cached WAV!');
  assert.notEqual(patched.audioManifest.assets.nar_n1.sha256, n1HashBefore);

  // V2 validator rejects pass when unmatched IND_* omitted or failed
  const badIndAudit = {
    verdict: 'pass',
    independentBriefObligations: [
      { id: 'IND_1', quote: 'Compare Tire Set A', matchedContractP0: 'P0_1' },
      { id: 'IND_2', quote: 'Missing rule', matchedContractP0: null },
    ],
    obligationMatrix: [{ id: 'P0_1', priority: 'P0', status: 'pass' }],
    defects: [],
  };
  assert.equal(validateV2BlindAudit(badIndAudit, contract).ok, false);

  // Unknown narrationId in audio patch fails explicitly (P1-4!)
  const badPatch = applyIncrementalAudioRepair(contract, initial.timeline, { nonexistent_nar: 'hi' }, { ttsMode: 'mock' });
  assert.equal(badPatch.ok, false);
  assert.equal(badPatch.code, 'C2V_V3_UNKNOWN_NARRATION_ID');

  // Lexicographic Monotonic Snapshot Guard (fixed-denominator contractP0PassCount + -independentFailedCount!)
  const snapV0 = { v1Ok: true, contractP0PassCount: 8, independentFailedCount: 1, majorCriticalCount: 1, minorCount: 3 };
  const snapV1Good = { v1Ok: true, contractP0PassCount: 8, independentFailedCount: 0, majorCriticalCount: 0, minorCount: 2 };
  const snapV2Regressed = { v1Ok: true, contractP0PassCount: 7, independentFailedCount: 0, majorCriticalCount: 0, minorCount: 0 };
  assert.equal(compareSnapshotsLexicographic(snapV0, snapV1Good).keep, 'next');
  assert.equal(compareSnapshotsLexicographic(snapV1Good, snapV2Regressed).keep, 'prev');
  assert.equal(compareSnapshotsLexicographic(snapV1Good, snapV2Regressed).regressed, true);
});

// ============================================================================
// 7. Balanced 4-Arm Harness (Latin-Square Slot Rotation, Dual-Pass Debias, Budget Caps)
// ============================================================================
test('Balanced 4-arm harness balances every arm across all 4 slots, cancels order bias, and enforces hard budget caps', () => {
  // Verify exact Latin-square balance over 12 tasks (3 blocks of 4): every arm appears in every slot EXACTLY 3 times!
  const counts = Object.fromEntries(FOUR_ARMS.map(a => [a, [0, 0, 0, 0]]));
  for (let k = 0; k < 12; k++) {
    const order = balancedLatinSquareOrder(k, FOUR_ARMS);
    assert.equal(new Set(order).size, 4);
    order.forEach((arm, slotIdx) => { counts[arm][slotIdx]++; });
  }
  for (const arm of FOUR_ARMS) {
    assert.deepEqual(counts[arm], [3, 3, 3, 3], `Arm ${arm} must appear exactly 3 times in every slot`);
  }

  // Dual-pass rank debiasing cancels slot-order flip cleanly into a tie
  const debiased = aggregateDualPassRanks(
    { naive: 1, ours_v3: 2, naive_v1: 3, vibevideoagent: 4 },
    { ours_v3: 1, naive: 2, naive_v1: 3, vibevideoagent: 4 }
  );
  assert.equal(debiased.finalRanks.naive, 1);
  assert.equal(debiased.finalRanks.ours_v3, 1);
  assert.equal(debiased.finalRanks.naive_v1, 3);
  assert.equal(debiased.orderStable, false);

  // Hard budget cap enforcement rejects D0091-style overrun (preRenderRetries=5)
  assert.equal(enforceBudgetCap({ arm: 'ours_v3', preRenderRetries: 3, repairRounds: 2 }).ok, true);
  assert.equal(enforceBudgetCap({ arm: 'ours_v3', preRenderRetries: 5, repairRounds: 2 }).ok, false);

  // 4-arm aggregator reports dual Strict/Eval L2, Zero-Defect Task Rate, Worst-Case Floor, StdDev & Pareto cost
  const summary = summarizeFourArmEval([
    {
      ranks: { naive: 2, vibevideoagent: 3, naive_v1: 2, ours_v3: 1 },
      arms: {
        naive: { l1PassRate: 1, l2Passed: 19, l2Evaluated: 20, l2Total: 20, majorDefects: 1, l3Mean: 4.3, renderCount: 3, wallSec: 900 },
        vibevideoagent: { l1PassRate: 1, l2Passed: 19, l2Evaluated: 19, l2Total: 20, majorDefects: 0, l3Mean: 4.4, renderCount: 6, wallSec: 1200 },
        naive_v1: { l1PassRate: 1, l2Passed: 20, l2Evaluated: 20, l2Total: 20, majorDefects: 0, l3Mean: 4.5, renderCount: 2, wallSec: 850 },
        ours_v3: { l1PassRate: 1, l2Passed: 20, l2Evaluated: 20, l2Total: 20, majorDefects: 0, l3Mean: 4.7, renderCount: 2, wallSec: 820 },
      },
    },
  ]);
  assert.equal(summary.arms.ours_v3.zeroDefectTaskRatePct, 100);
  assert.equal(summary.arms.naive.zeroDefectTaskRatePct, 0);
  assert.equal(summary.arms.vibevideoagent.zeroDefectTaskRatePct, 0, 'Task with unknown/unverified item (19/20) must NOT count as 100% zero-defect!');
  assert.equal(summary.arms.vibevideoagent.l2MicroEvalPct, 100);
  assert.equal(summary.arms.vibevideoagent.l2MicroStrictPct, 95);
  assert.deepEqual(summary.pairwise.naive_vs_ours_v3, [0, 1, 0]);
});
