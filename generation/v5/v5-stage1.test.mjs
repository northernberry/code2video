// Code2Video v5 Step 1 — Unit & Adversarial Negative-Case Tests for Spatiotemporal Compiler Operators
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTemporalSignal } from './temporal-signal.mjs';
import { analyzeAudioStems, compareAsrTranscript, fftRadix2 } from './audio-signal.mjs';
import { evaluateFrameGeometryStl, segmentVsBox, signedBoxMargin } from './geometry-stl.mjs';
import { evaluateLexicographicGate } from './v2-blind-pack.mjs';

function makeSyntheticVideo(frameCount, fps, width, height, frameDrawer) {
  const frameBytes = width * height * 3;
  const data = Buffer.alloc(frameCount * frameBytes);
  for (let f = 0; f < frameCount; f++) {
    const base = f * frameBytes;
    frameDrawer(f, data, base, width, height);
  }
  return { width, height, fps, frameCount, frameBytes, data };
}

function drawTexturedScene(data, base, width, height, shift = 0, dark = false) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = base + (y * width + x) * 3;
      const stripe = ((x + shift) % 12 < 6) ^ (y % 12 < 6);
      const v = dark ? (stripe ? 30 : 75) : (stripe ? 120 : 210);
      data[o] = v;
      data[o + 1] = dark ? v + 10 : v - 20;
      data[o + 2] = dark ? v + 30 : v;
    }
  }
}

test('Temporal operator: accepts smooth textured video and REJECTS transient 2-frame white flash', () => {
  const clean = makeSyntheticVideo(90, 30, 64, 36, (f, data, base, w, h) => {
    drawTexturedScene(data, base, w, h, f % 12, f >= 45);
  });
  const resClean = analyzeTemporalSignal(clean, { declaredCutSecs: [1.5] });
  assert.equal(resClean.summary.majorCount, 0, 'clean scene should have 0 major temporal defects');

  // Inject 2-frame near-white blank flash right at f44-f45 (1.47s)
  const flashed = makeSyntheticVideo(90, 30, 64, 36, (f, data, base, w, h) => {
    if (f === 44 || f === 45) {
      data.fill(252, base, base + w * h * 3);
    } else {
      drawTexturedScene(data, base, w, h, f % 12, f >= 46);
    }
  });
  const resFlash = analyzeTemporalSignal(flashed);
  assert.ok(
    resFlash.defects.some((d) => d.code === 'FLASH_WHITE_VOID' && Math.abs(d.timeSec - 1.5) < 0.2),
    `Expected FLASH_WHITE_VOID near 1.5s, got: ${JSON.stringify(resFlash.defects)}`
  );
});

test('Temporal operator: detects Level-4 clip seam discontinuity when splice jumps abruptly', () => {
  const spliced = makeSyntheticVideo(90, 30, 64, 36, (f, data, base, w, h) => {
    drawTexturedScene(data, base, w, h, 0, f >= 45 && f < 70);
  });
  const res = analyzeTemporalSignal(spliced, {
    clipSeams: [{ id: 'clip_cat_jump', inSec: 1.5, outSec: 2.33 }],
  });
  assert.ok(
    res.defects.some((d) => d.code === 'CLIP_SEAM_DISCONTINUITY' && d.clipId === 'clip_cat_jump'),
    `Expected CLIP_SEAM_DISCONTINUITY, got: ${JSON.stringify(res.defects)}`
  );
});

test('STFT speech-band operator: passes clean ducked stems and REJECTS local SFX masking 1 kHz speech', () => {
  const sr = 48000;
  const durSec = 3.0;
  const n = sr * durSec;
  const vL = new Float32Array(n);
  const vR = new Float32Array(n);
  const nvCleanL = new Float32Array(n);
  const nvCleanR = new Float32Array(n);
  const nvBadL = new Float32Array(n);
  const nvBadR = new Float32Array(n);

  // Voice speaks continuously from 0.5s to 2.5s at 900 Hz (inside 300-3400 Hz speech band), ~-18 dBFS
  for (let i = Math.floor(0.5 * sr); i < Math.floor(2.5 * sr); i++) {
    const s = 0.14 * Math.sin((2 * Math.PI * 900 * i) / sr);
    vL[i] = s;
    vR[i] = s;
  }
  // Clean SFX: soft -38 dBFS bed (SNR ~ +20 dB)
  for (let i = 0; i < n; i++) {
    const s = 0.012 * Math.sin((2 * Math.PI * 1100 * i) / sr);
    nvCleanL[i] = s;
    nvCleanR[i] = s;
    nvBadL[i] = s;
    nvBadR[i] = s;
  }
  // Bad SFX: sustained 320ms syllable-scale burst at 1.40s-1.72s at 1200 Hz (amplitude 0.30 -> SNR ~ -6.6 dB!)
  for (let i = Math.floor(1.4 * sr); i < Math.floor(1.72 * sr); i++) {
    const s = 0.30 * Math.sin((2 * Math.PI * 1200 * i) / sr);
    nvBadL[i] = s;
    nvBadR[i] = s;
  }

  const resClean = analyzeAudioStems({
    sampleRate: sr,
    voice: { left: vL, right: vR, sampleRate: sr },
    nonVoice: { left: nvCleanL, right: nvCleanR, sampleRate: sr },
    narrations: [{ id: 'n1', startSec: 0.5, endSec: 2.5, text: 'hydrogel expands' }],
  });
  assert.equal(resClean.defects.length, 0, `Clean stems should have 0 defects, got ${JSON.stringify(resClean.defects)}`);
  assert.ok(resClean.worstSpeechBandSnrDb > 15, `Expected clean SNR > 15 dB, got ${resClean.worstSpeechBandSnrDb}`);

  const resBad = analyzeAudioStems({
    sampleRate: sr,
    voice: { left: vL, right: vR, sampleRate: sr },
    nonVoice: { left: nvBadL, right: nvBadR, sampleRate: sr },
    narrations: [{ id: 'n1', startSec: 0.5, endSec: 2.5, text: 'hydrogel expands' }],
  });
  assert.ok(
    resBad.defects.some((d) => d.code === 'AUDIO_SPEECH_MASKING' && d.severity === 'major' && Math.abs(d.timeSec - 1.46) < 0.15),
    `Expected major AUDIO_SPEECH_MASKING near 1.46s, got ${JSON.stringify(resBad.defects)}`
  );
});

test('ASR transcript verifier: passes exact match and REJECTS garbled words ("segment uh")', () => {
  const ok = compareAsrTranscript('joint H1 locks cleanly before joint H2', 'Joint H1 locks cleanly before joint H2.');
  assert.equal(ok.passed, true);
  assert.equal(ok.wer, 0);

  const bad = compareAsrTranscript('segment A remains anchored flat', 'segment uh remains anchored flat');
  assert.equal(bad.passed, false);
  assert.ok(bad.mismatches.some((m) => m.expected === 'a' && m.observed === 'uh'));
});

test('Geometry STL operator: zero false positives on enclosing badge & diagonal AABB miss; catches real collisions', () => {
  // Clean frame: text strictly inside badge rect + faint background grid + diagonal beam whose AABB overlaps text box WITHOUT polygon touching it!
  const cleanSnap = {
    frame: 100,
    timeSec: 3.33,
    width: 1920,
    height: 1080,
    texts: [
      { text: '+38% Active Hydrogel', box: [400, 300, 220, 28], zIndex: 10 },
      { text: 'H2', box: [820, 220, 32, 24], zIndex: 11 },
    ],
    lines: [
      { tag: 'line', label: 'grid_x', strokeWidth: 1, isBackgroundGrid: true, segments: [[[450, 0], [450, 1080]]], zIndex: 1 },
    ],
    shapes: [
      // Legitimate badge container enclosing '+38% Active Hydrogel'
      { tag: 'rect', label: 'badge_bg', box: [388, 292, 244, 44], zIndex: 5, isBackground: false },
      // Diagonal beam from (700, 180) to (900, 380) — AABB is [700,180,200,200] which includes H2=[820,220,32,24],
      // but actual narrow rotated beam passes ~50px below-left of H2!
      {
        tag: 'rect',
        label: 'diag_beam',
        box: [700, 180, 200, 200],
        polygon: [[700, 190], [710, 180], [900, 370], [890, 380]],
        strokeWidth: 2,
        zIndex: 8,
        isBackground: false,
      },
    ],
    bones: [],
    svgNans: [],
  };
  const cleanRes = evaluateFrameGeometryStl(cleanSnap);
  assert.equal(cleanRes.findings.length, 0, `Clean frame had false positives: ${JSON.stringify(cleanRes.findings)}`);

  // Dirty frame: (1,1) collides with H2 + dashed INITIAL L line slices badge + rotated beam hits +58° + viewport clip + NaN
  const dirtySnap = {
    frame: 630,
    timeSec: 21.0,
    width: 1920,
    height: 1080,
    texts: [
      { text: '(1, 1)', box: [820, 220, 48, 24], zIndex: 12 },
      { text: 'H2', box: [830, 222, 32, 24], zIndex: 11 },
      { text: '+38% Active Hydrogel', box: [400, 300, 220, 28], zIndex: 10 },
      { text: '+58°', box: [960, 400, 48, 24], zIndex: 15 },
      { text: 'CLIPPED', box: [1900, 50, 80, 24], zIndex: 16 },
    ],
    lines: [
      { tag: 'line', label: 'initial_L_dashed', strokeWidth: 2, isBackgroundGrid: false, segments: [[[500, 200], [500, 500]]], zIndex: 6 },
    ],
    shapes: [
      {
        tag: 'rect',
        label: 'segment_C',
        box: [950, 390, 180, 32],
        polygon: [[950, 395], [1130, 395], [1130, 418], [950, 418]],
        strokeWidth: 2,
        zIndex: 9,
        isBackground: false,
      },
    ],
    bones: [],
    svgNans: [{ tag: 'path', attr: 'd', value: 'M 0 NaN L 100 100' }],
  };
  const dirtyRes = evaluateFrameGeometryStl(dirtySnap);
  const codes = new Set(dirtyRes.findings.map((f) => f.code));
  assert.ok(codes.has('STL_TEXT_TEXT_COLLISION'), 'must catch (1,1) vs H2');
  assert.ok(codes.has('STL_TEXT_LINE_COLLISION'), 'must catch dashed line slicing +38% badge');
  assert.ok(codes.has('STL_TEXT_GEOMETRY_COLLISION'), 'must catch segment C colliding with +58°');
  assert.ok(codes.has('STL_VIEWPORT_CLIP'), 'must catch viewport clipped text');
  assert.ok(codes.has('SVG_NAN_ATTRIBUTE'), 'must catch SVG NaN');
});

test('Geometry STL Painter-Order & Transition-Layer: opaque pill hides underlying line; cross-layer wipes do not false-fire', () => {
  // Case A: dashed line (z=5) is painted BEHIND opaque pill (z=8) which encloses text (z=10) -> 0 defects!
  const covered = evaluateFrameGeometryStl({
    frame: 300, timeSec: 10, width: 1920, height: 1080,
    texts: [{ text: '+38% Active Hydrogel', box: [400, 300, 220, 28], zIndex: 10, layerId: null }],
    lines: [{ tag: 'line', label: 'ref_line', strokeWidth: 2, isBackgroundGrid: false, segments: [[[500, 200], [500, 500]]], zIndex: 5, layerId: null }],
    shapes: [{ tag: 'rect', label: 'opaque_pill', box: [388, 292, 244, 44], fillAlpha: 1.0, zIndex: 8, layerId: null, isBackground: false }],
  });
  assert.equal(covered.findings.length, 0, `Opaque pill should occlude line behind it: ${JSON.stringify(covered.findings)}`);

  // Case B: dashed line (z=12) is painted ON TOP OF opaque pill (z=8) and text (z=10) -> MUST catch collision!
  const uncovered = evaluateFrameGeometryStl({
    frame: 300, timeSec: 10, width: 1920, height: 1080,
    texts: [{ text: '+38% Active Hydrogel', box: [400, 300, 220, 28], zIndex: 10, layerId: null }],
    lines: [{ tag: 'line', label: 'ref_line', strokeWidth: 2, isBackgroundGrid: false, segments: [[[500, 200], [500, 500]]], zIndex: 12, layerId: null }],
    shapes: [{ tag: 'rect', label: 'opaque_pill', box: [388, 292, 244, 44], fillAlpha: 1.0, zIndex: 8, layerId: null, isBackground: false }],
  });
  assert.ok(uncovered.findings.some((f) => f.code === 'STL_TEXT_LINE_COLLISION'), 'Line painted ABOVE pill/text must be caught');

  // Case C: two titles in different cross-dissolve/wipe transition layers -> 0 defects!
  const wipe = evaluateFrameGeometryStl({
    frame: 195, timeSec: 6.5, width: 1920, height: 1080,
    texts: [
      { text: 'Scene 1 Title', box: [100, 80, 300, 40], zIndex: 5, layerId: 'layer_1' },
      { text: 'Scene 2 Title', box: [100, 80, 300, 40], zIndex: 15, layerId: 'layer_2' },
    ],
  });
  assert.equal(wipe.findings.length, 0, 'Cross-layer transition overlap must not false-fire');
});

test('Lexicographic Gate: enforces Tier 1 before Tier 2 and blocks missing or failing V2 audit', () => {
  const s1Bad = { temporal: { defects: [{ code: 'FLASH_WHITE_VOID', severity: 'major' }] }, audio: { defects: [] }, geometry: { defects: [] } };
  const s1Good = { temporal: { defects: [] }, audio: { defects: [] }, geometry: { defects: [{ code: 'STL_TEXT_LINE_COLLISION', severity: 'minor' }] } };

  const g1 = evaluateLexicographicGate(s1Bad, { defects: [] });
  assert.equal(g1.passed, false);
  assert.equal(g1.blockingTier, 'TIER_1_DETERMINISTIC_COMPILER');

  const g2 = evaluateLexicographicGate(s1Good, null);
  assert.equal(g2.passed, false);
  assert.equal(g2.blockingTier, 'TIER_2_PENDING_V2_AUDIT');

  const g3 = evaluateLexicographicGate(s1Good, { defects: [{ severity: 'critical', description: 'broken arm' }] });
  assert.equal(g3.passed, false);
  assert.equal(g3.blockingTier, 'TIER_2_BLIND_VIDEO_AUDIT');

  const g4 = evaluateLexicographicGate(s1Good, { defects: [{ severity: 'minor', description: 'slight padding' }] });
  assert.equal(g4.passed, true);
  assert.equal(g4.blockingTier, null);
});
