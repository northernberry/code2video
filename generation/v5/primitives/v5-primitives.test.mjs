// Code2Video v5 Step 2 — Unit & Positive/Negative Verification Tests for Thin Opt-In Primitives
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mixStemsWithSidechain } from './audio-stems.mjs';
import { buildLocalitySpec, createRippleTimeline, editRippleSection, getActiveLayersAtFrame } from './ripple-clock.mjs';
import { placeLabelAvoid, solveTwoBoneIK } from './layout-ik.mjs';
import { analyzeAudioStems, loadStemsFromManifest } from '../audio-signal.mjs';
import { evaluateFrameGeometryStl } from '../geometry-stl.mjs';

test('audio-stems primitive: sidechain ducking eliminates speech masking caught by STFT verifier', () => {
  const sr = 48000;
  const dur = 3.0;
  const n = sr * dur;
  // Synthetic 900 Hz speech active from 0.4s..2.6s
  const vL = new Float32Array(n);
  const vR = new Float32Array(n);
  for (let i = Math.floor(0.4 * sr); i < Math.floor(2.6 * sr); i++) {
    const s = 0.14 * Math.sin((2 * Math.PI * 900 * i) / sr);
    vL[i] = s; vR[i] = s;
  }
  // Loud 1200 Hz sustained SFX (350ms) right on top of speech at 1.2s..1.55s
  const sL = new Float32Array(Math.floor(0.35 * sr));
  const sR = new Float32Array(Math.floor(0.35 * sr));
  for (let i = 0; i < sL.length; i++) {
    const s = 0.35 * Math.sin((2 * Math.PI * 1200 * i) / sr);
    sL[i] = s; sR[i] = s;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'c2v-v5-stems-'));
  try {
    // 1. NEGATIVE CONTROL: sidechain OFF -> Step 1 STFT operator MUST catch major AUDIO_SPEECH_MASKING!
    const noDuck = mixStemsWithSidechain({
      voiceClips: [{ id: 'v1', text: 'hydrogel expands', startSec: 0, pcm: { left: vL, right: vR, sampleRate: sr } }],
      sfxClips: [{ id: 'pop', startSec: 1.2, gainDb: 0, pcm: { left: sL, right: sR, sampleRate: sr } }],
      durationSec: dur,
      sidechain: false,
      outDir: join(tmp, 'noduck'),
    });
    const resBad = analyzeAudioStems(loadStemsFromManifest(noDuck.files.manifestPath));
    assert.ok(
      resBad.defects.some((d) => d.code === 'AUDIO_SPEECH_MASKING' && d.severity === 'major'),
      `Expected masking without sidechain, got ${JSON.stringify(resBad)}`
    );

    // 2. POSITIVE CASE: sidechain ON (-18 dB) -> Step 1 STFT operator MUST pass with 0 masking defects & SNR >= 10 dB!
    const ducked = mixStemsWithSidechain({
      voiceClips: [{ id: 'v1', text: 'hydrogel expands', startSec: 0, pcm: { left: vL, right: vR, sampleRate: sr } }],
      sfxClips: [{ id: 'pop', startSec: 1.2, gainDb: 0, pcm: { left: sL, right: sR, sampleRate: sr } }],
      durationSec: dur,
      sidechain: true,
      sfxDuckDb: -22,
      outDir: join(tmp, 'ducked'),
    });
    const resGood = analyzeAudioStems(loadStemsFromManifest(ducked.files.manifestPath));
    assert.equal(resGood.defects.length, 0, `Expected 0 masking defects with sidechain, got ${JSON.stringify(resGood.defects)}`);
    assert.ok(resGood.worstSpeechBandSnrDb >= 10, `Expected SNR >= 10 dB, got ${resGood.worstSpeechBandSnrDb}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ripple-clock primitive: editing one section preserves exact 0-frame delta on untouched sections & solid crossfades', () => {
  const t1 = createRippleTimeline([
    { id: 'intro', durationSec: 6.0 },
    { id: 'mechanism', durationSec: 8.0, overlapInFrames: 12 },
    { id: 'fold', durationSec: 7.0, overlapInFrames: 12 },
    { id: 'summary', durationSec: 4.0, overlapInFrames: 12 },
  ], { fps: 30 });

  // Expand 'mechanism' from 8.0s -> 11.5s (+105 frames)
  const t2 = editRippleSection(t1, 'mechanism', { durationSec: 11.5 });
  assert.equal(t2.byId.intro.durationFrames, t1.byId.intro.durationFrames);
  assert.equal(t2.byId.fold.durationFrames, t1.byId.fold.durationFrames);
  assert.equal(t2.byId.summary.durationFrames, t1.byId.summary.durationFrames);
  assert.equal(t2.totalFrames - t1.totalFrames, 105);

  // During overlap window between intro & mechanism, outgoing stays solid (opacity 1.0) underneath incoming -> ZERO white flash!
  const midOverlapF = t2.byId.mechanism.startFrame + 6;
  const layers = getActiveLayersAtFrame(t2, midOverlapF);
  assert.equal(layers.length, 2);
  assert.equal(layers[0].role, 'outgoing');
  assert.equal(layers[0].opacity, 1.0);
  assert.equal(layers[1].role, 'incoming');
  assert.ok(layers[1].opacity > 0.2 && layers[1].opacity < 0.8);

  const loc = buildLocalitySpec(t1, t2, ['mechanism']);
  assert.deepEqual(loc.untouchedSections.map((s) => s.id), ['intro', 'fold', 'summary']);
});

test('layout-ik primitive: placeLabelAvoid clears rotating beam collision verified by STL checker', () => {
  const beamSeg = [[900, 420], [1080, 320]];
  const h2Placed = placeLabelAvoid(
    [900, 420],
    [32, 24],
    [{ segment: beamSeg, strokeWidth: 22 }],
    { width: 1920, height: 1080, pad: 20 },
    { preferredAngleDeg: 135, minRadius: 28 }
  );
  const anglePlaced = placeLabelAvoid(
    [900, 420],
    [54, 24],
    [{ segment: beamSeg, strokeWidth: 22 }, { box: h2Placed.box }],
    { width: 1920, height: 1080, pad: 20 },
    { preferredAngleDeg: -45, minRadius: 28 }
  );
  assert.ok(h2Placed.marginPx >= 8, `Expected H2 clearance >= 8px, got ${h2Placed.marginPx}px`);
  assert.ok(anglePlaced.marginPx >= 8, `Expected +58° clearance >= 8px, got ${anglePlaced.marginPx}px`);

  // Cross-verify BOTH placed labels with Step 1 STL evaluator!
  const stl = evaluateFrameGeometryStl({
    frame: 660, timeSec: 22.0, width: 1920, height: 1080,
    texts: [
      { text: 'H2', box: h2Placed.box, zIndex: 10 },
      { text: '+58°', box: anglePlaced.box, zIndex: 11 },
    ],
    lines: [{ tag: 'line', label: 'seg_C', strokeWidth: 22, isBackgroundGrid: false, segments: [beamSeg], zIndex: 8 }],
  });
  assert.equal(stl.findings.length, 0, `STL verifier should report 0 collisions after placeLabelAvoid: ${JSON.stringify(stl.findings)}`);
});

test('layout-ik primitive: solveTwoBoneIK strictly preserves bone lengths even for 3x out-of-range targets', () => {
  const len1 = 80;
  const len2 = 75;
  // Target 450px away (3x total arm length — like FV Shot 13 trying to pet across a huge table!)
  const ik = solveTwoBoneIK([100, 200], [550, 200], len1, len2, -1);
  assert.equal(ik.clamped, true);
  assert.ok(Math.abs(ik.lengths.upper - len1) < 0.05, `Upper arm stretched: ${ik.lengths.upper}`);
  assert.ok(Math.abs(ik.lengths.lower - len2) < 0.05, `Lower arm stretched: ${ik.lengths.lower}`);
  const reach = Math.hypot(ik.hand[0] - 100, ik.hand[1] - 200);
  assert.ok(reach <= len1 + len2 + 0.01, `Hand exceeded max physical reach: ${reach}`);
});
