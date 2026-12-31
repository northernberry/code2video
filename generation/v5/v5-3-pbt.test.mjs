// Code2Video v5.3 — Positive & Negative Adversarial Unit Tests
// Verifies every Carbon-audited P0 & P1 requirement:
//   1. AC-aware sustained digital clipping vs clean drum/peak transients
//   2. Psychoacoustic >=250ms speech masking (exempting 20ms clicks & 300ms-spaced click pairs)
//   3. Zero-FP Tier-0 true-invariant property gate (4 invariants + opt-in strict locality)
//   4. Geometry STL Blink stack-order relations, polygon backing surfaces, HUD-occludes-curve & subject-area ratio
//   5. Screen-pixel micro-text contrast filter + spatial-bucketed numeric template dedup
//   6. Silent-when-healthy Witness Router, dynamic (10 - K_witness) Iso-Token blind pack, Turn-2 diff heatmap,
//      neutral invisible-physics telemetry, and monotonic incumbent rollback.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { encodePngRgba } from './diffusion-tool.mjs';
import { analyzeAudioStems, detectSustainedClipping } from './audio-signal.mjs';
import { analyzeTemporalSignal } from './temporal-signal.mjs';
import { aggregateGeometryTimeline, evaluateFrameGeometryStl, scanProjectGeometryStl } from './geometry-stl.mjs';
import { evaluateTextContrastOnFrame, scanVideoTextContrast } from './text-contrast.mjs';
import { proveMultiTurnLocality } from './locality-proof.mjs';
import { encodeStereoWav16 } from '../rig/audio-assets.mjs';
import {
  buildNeutralTelemetryLines,
  buildV53BlindPack,
  evaluateTier0Invariants,
  evaluateV53Gate,
  selectIncumbentBest,
  selectWitnessCandidates,
} from './v2-blind-pack.mjs';
import { resolveMediaTools } from './media-utils.mjs';
import { decodePngRgba } from '../v3/v1-monitor.mjs';
import { runVerifyPipeline } from './cli.mjs';

function makeSyntheticVideo(frameCount, fps, width, height, drawer) {
  const frameBytes = width * height * 3;
  const data = Buffer.alloc(frameCount * frameBytes);
  for (let f = 0; f < frameCount; f++) {
    drawer(f, data, f * frameBytes, width, height);
  }
  return { width, height, fps, frameCount, frameBytes, data };
}

function makeTestMp4(outPath, { bgRgb = [17, 34, 51], durSec = 2, fps = 30, width = 320, height = 180, moving = true } = {}) {
  const { ffmpeg, env } = resolveMediaTools();
  const frameCount = Math.round(durSec * fps);
  const fDir = mkdtempSync(join(tmpdir(), 'c2v-mp4-'));
  try {
    for (let f = 0; f < frameCount; f++) {
      const rgba = new Uint8Array(width * height * 4);
      for (let p = 0; p < width * height; p++) {
        rgba[p * 4] = bgRgb[0];
        rgba[p * 4 + 1] = bgRgb[1];
        rgba[p * 4 + 2] = bgRgb[2];
        rgba[p * 4 + 3] = 255;
      }
      if (moving) {
        const bx = (f * 6) % Math.max(1, width - 40);
        for (let y = 60; y < 100; y++) {
          for (let x = bx; x < bx + 40; x++) {
            const o = (y * width + x) * 4;
            rgba[o] = 46; rgba[o + 1] = 230; rgba[o + 2] = 214; rgba[o + 3] = 255;
          }
        }
      }
      writeFileSync(join(fDir, `f_${String(f).padStart(4, '0')}.png`), encodePngRgba(width, height, rgba));
    }
    execFileSync(
      ffmpeg,
      ['-y', '-v', 'error', '-framerate', String(fps), '-i', join(fDir, 'f_%04d.png'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', outPath],
      { env }
    );
  } finally {
    rmSync(fDir, { recursive: true, force: true });
  }
}

test('AC-aware severe clipping detector: catches overdriven 440Hz AC square-wave & 15ms DC flatline, ignores clean drum peak', () => {
  const sr = 48000;
  const n = sr; // 1.0s

  // Negative 1: clean -1.2 dBTP drum transient + isolated 2-sample spike at 0.9995
  const cleanL = new Float32Array(n);
  const cleanR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const s = 0.85 * Math.exp(-t * 30) * Math.sin(2 * Math.PI * 180 * t);
    cleanL[i] = s;
    cleanR[i] = s;
  }
  cleanL[500] = 0.9995;
  cleanL[501] = 0.9995;
  const resClean = detectSustainedClipping(cleanL, cleanR, sr);
  assert.equal(resClean.detected, false, `Clean audio should not trigger severe clipping: ${JSON.stringify(resClean)}`);

  // Positive 1: hard-overdriven 440Hz AC sine (+14 dB gain -> flat-top plateaus every half-cycle, zero-crossing every 1.13ms!)
  const acClipL = new Float32Array(n);
  const acClipR = new Float32Array(n);
  for (let i = Math.floor(0.2 * sr); i < Math.floor(0.32 * sr); i++) {
    const s = Math.max(-1, Math.min(1, 5.0 * Math.sin((2 * Math.PI * 440 * i) / sr)));
    acClipL[i] = s;
    acClipR[i] = s;
  }
  const resAc = detectSustainedClipping(acClipL, acClipR, sr);
  assert.equal(resAc.detected, true, `Overdriven 440Hz AC clipping must trigger Tier-0: ${JSON.stringify(resAc)}`);
  assert.ok(resAc.maxPlateausIn50ms >= 8, `Expected >=8 plateaus in 50ms, got ${resAc.maxPlateausIn50ms}`);

  // Positive 2: 15ms DC flatline at 1.0
  const dcL = new Float32Array(n);
  const dcR = new Float32Array(n);
  for (let i = 1000; i < 1000 + Math.round(0.015 * sr); i++) dcL[i] = 1.0;
  const resDc = detectSustainedClipping(dcL, dcR, sr);
  assert.equal(resDc.detected, true);
  assert.ok(resDc.dcRuns >= 1);
});

test('Psychoacoustic audio masking (>=250ms, <=35ms bridge): exempts 20ms Newton clicks & 300ms-spaced pair, catches 350ms sustained masking', () => {
  const sr = 48000;
  const n = 3 * sr;
  const vL = new Float32Array(n);
  const vR = new Float32Array(n);
  for (let i = Math.floor(0.4 * sr); i < Math.floor(2.6 * sr); i++) {
    const s = 0.14 * Math.sin((2 * Math.PI * 900 * i) / sr);
    vL[i] = s; vR[i] = s;
  }

  // Two crisp 20ms metallic clicks spaced 300ms apart (1.00s and 1.30s — old 350ms bridge falsely merged them!)
  const clickL = new Float32Array(n);
  const clickR = new Float32Array(n);
  for (const t0 of [1.0, 1.3]) {
    const s0 = Math.floor(t0 * sr);
    for (let k = 0; k < Math.floor(0.08 * sr); k++) {
      const t = k / sr;
      const v = 0.35 * Math.exp(-t * 48) * Math.sin(2 * Math.PI * 1400 * t);
      clickL[s0 + k] += v;
      clickR[s0 + k] += v;
    }
  }
  const resClicks = analyzeAudioStems({
    sampleRate: sr,
    voice: { left: vL, right: vR, sampleRate: sr },
    nonVoice: { left: clickL, right: clickR, sampleRate: sr },
    narrations: [{ id: 'n1', startSec: 0.4, endSec: 2.6, text: 'conservation of momentum' }],
  });
  assert.equal(resClicks.sustainedMaskedEvents.length, 0, `20ms clicks 300ms apart must NOT trigger sustained masking: ${JSON.stringify(resClicks.sustainedMaskedEvents)}`);
  assert.equal(resClicks.defects.filter((d) => d.code === 'AUDIO_SPEECH_MASKING').length, 0);

  // Sustained 350ms loud SFX masking speech (1.00s - 1.35s)
  const badL = new Float32Array(n);
  const badR = new Float32Array(n);
  for (let i = Math.floor(1.0 * sr); i < Math.floor(1.35 * sr); i++) {
    const v = 0.32 * Math.sin((2 * Math.PI * 1100 * i) / sr);
    badL[i] = v; badR[i] = v;
  }
  const resBad = analyzeAudioStems({
    sampleRate: sr,
    voice: { left: vL, right: vR, sampleRate: sr },
    nonVoice: { left: badL, right: badR, sampleRate: sr },
    narrations: [{ id: 'n1', startSec: 0.4, endSec: 2.6, text: 'conservation of momentum' }],
  });
  assert.equal(resBad.sustainedMaskedEvents.length, 1);
  assert.ok(resBad.sustainedMaskedEvents[0].maskedDurationSec >= 0.25);
});

test('Temporal whole-video degeneracy & static intervals: protects minimalist dark-bg small text, catches 100% blank/static, logs factual >=1.5s pauses', () => {
  // Minimalist dark-navy frame (#070914) with small bright white "1+1=2" block (~2% of pixels, moving slightly)
  const minimalDark = makeSyntheticVideo(60, 30, 80, 45, (f, data, base, w, h) => {
    for (let p = 0; p < w * h; p++) {
      data[base + p * 3] = 7;
      data[base + p * 3 + 1] = 9;
      data[base + p * 3 + 2] = 20;
    }
    const ox = 34 + Math.floor(f / 10);
    for (let y = 20; y < 24; y++) {
      for (let x = ox; x < ox + 12; x++) {
        const o = base + (y * w + x) * 3;
        data[o] = 245; data[o + 1] = 250; data[o + 2] = 255;
      }
    }
  });
  const resMin = analyzeTemporalSignal(minimalDark);
  assert.equal(resMin.wholeVideoDegeneracy.wholeVideoBlank, false, 'Minimalist dark text frame must NOT trigger wholeVideoBlank');
  assert.equal(resMin.wholeVideoDegeneracy.wholeVideoStatic, false);
  assert.equal(resMin.anomalyWindows.length, 0, 'Healthy video must have 0 anomalyWindows (silent router!)');

  // 100% solid blank canvas
  const allBlank = makeSyntheticVideo(30, 30, 64, 36, (_f, data, base, w, h) => {
    data.fill(10, base, base + w * h * 3);
  });
  const resBlank = analyzeTemporalSignal(allBlank);
  assert.equal(resBlank.wholeVideoDegeneracy.wholeVideoBlank, true);
  assert.equal(resBlank.wholeVideoDegeneracy.wholeVideoStatic, true);

  // Moving for 0.5s, then 2.0s static pause (should NOT be wholeVideoStatic, SHOULD record factual staticInterval)
  const localPause = makeSyntheticVideo(90, 30, 64, 36, (f, data, base, w, h) => {
    const shift = f < 20 ? f * 2 : 40;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = base + (y * w + x) * 3;
        const on = ((x + shift) % 10) < 5;
        data[o] = on ? 200 : 20;
        data[o + 1] = on ? 180 : 30;
        data[o + 2] = on ? 220 : 50;
      }
    }
  });
  const resPause = analyzeTemporalSignal(localPause);
  assert.equal(resPause.wholeVideoDegeneracy.wholeVideoStatic, false);
  assert.ok(resPause.staticIntervals.length >= 1 && resPause.staticIntervals[0].durationSec >= 1.5);
});

test('Tier-0 true-invariant gate: enforces 4 zero-FP invariants + 3-state audioMode + opt-in locality; NEVER blocks on soft heuristics', () => {
  const baseHealthy = {
    media: { width: 1280, height: 720, fps: 30, frameCount: 300, durationSec: 10.0, hasAudio: false },
    temporal: { wholeVideoDegeneracy: { wholeVideoBlank: false, wholeVideoStatic: false }, defects: [{ code: 'FLASH_WHITE_VOID', severity: 'major', timeSec: 1.5 }] },
    audio: { mode: 'silent', peakDbfs: -120, severeClipping: { detected: false }, defects: [{ code: 'AUDIO_SPEECH_MASKING', severity: 'major', timeSec: 2.0 }] },
    geometry: {
      pageErrors: [],
      consoleErrors: [],
      defects: [
        { code: 'STL_SUBJECT_CLIPPED_VIEWPORT', severity: 'critical', worstTimeSec: 0.2 },
        { code: 'STL_TEXT_GEOMETRY_COLLISION', severity: 'major', worstTimeSec: 9.2 },
      ],
    },
    textContrast: { defects: [{ code: 'STL_TEXT_LOW_CONTRAST', severity: 'major', timeSec: 1.0 }] },
    locality: { passed: false, defects: [{ code: 'LOCALITY_PIXEL_DRIFT', severity: 'major', message: 'MAD=0.01' }] },
  };

  // Soft heuristics & non-opt-in locality must ALL pass Tier-0!
  const t0Pass = evaluateTier0Invariants(baseHealthy, {
    contract: { expectedWidth: 1280, expectedHeight: 720, expectedFps: 30, expectedDurationSec: 10, audioMode: 'silent' },
  });
  assert.equal(t0Pass.passed, true, `Soft heuristics must NOT block Tier-0: ${JSON.stringify(t0Pass.failures)}`);

  // Opt-in strict locality contract DOES block
  const t0StrictLoc = evaluateTier0Invariants(baseHealthy, {
    contract: { expectedWidth: 1280, expectedHeight: 720, expectedFps: 30, expectedDurationSec: 10, audioMode: 'silent', strictLocalityContract: true },
  });
  assert.equal(t0StrictLoc.passed, false);
  assert.ok(t0StrictLoc.failures.some((f) => f.code === 'TIER0_STRICT_LOCALITY_DRIFT'));

  // Three-state audioMode: non_speech_audio passes with 0 speech windows & peak -12 dBFS (P01 music case!)
  const musicReport = {
    ...baseHealthy,
    media: { ...baseHealthy.media, hasAudio: true },
    audio: { mode: 'exact_stems_stft', activeSpeechWindows: 0, peakDbfs: -12, severeClipping: { detected: false } },
  };
  assert.equal(evaluateTier0Invariants(musicReport, { contract: { audioMode: 'non_speech_audio' } }).passed, true);
  // Same track FAILS speech_required!
  const speechFail = evaluateTier0Invariants(musicReport, { contract: { audioMode: 'speech_required' } });
  assert.equal(speechFail.passed, false);
  assert.ok(speechFail.failures.some((f) => f.code === 'TIER0_MISSING_SPEECH'));
  // Same track FAILS silent!
  const silentFail = evaluateTier0Invariants(musicReport, { contract: { audioMode: 'silent' } });
  assert.equal(silentFail.passed, false);
  assert.ok(silentFail.failures.some((f) => f.code === 'TIER0_UNEXPECTED_AUDIO'));

  // WebGL consoleError + SVG_NAN_ATTRIBUTE block Tier-0
  const crashReport = {
    ...baseHealthy,
    geometry: {
      pageErrors: [],
      consoleErrors: ['THREE.WebGLProgram: Shader Error 1282'],
      defects: [{ code: 'SVG_NAN_ATTRIBUTE', severity: 'critical', message: 'rect[x="NaN"]' }],
    },
  };
  const crashRes = evaluateTier0Invariants(crashReport);
  assert.equal(crashRes.passed, false);
  assert.ok(crashRes.failures.some((f) => f.code === 'TIER0_RUNTIME_PAGE_OR_WEBGL_ERROR'));
  assert.ok(crashRes.failures.some((f) => f.code === 'TIER0_SVG_NAN_ATTRIBUTE'));
});

test('Geometry STL v5.3: excuses 3D prism backing polygon & CSS z-index HUD text; catches true foreground cover & HUD occluding curve', () => {
  // 1. P02 "DESIGNER" (8 chars) printed on 3D prism polygon BEHIND text -> 0 collisions!
  const prismSnap = {
    frame: 279,
    timeSec: 9.3,
    width: 1280,
    height: 720,
    texts: [{ text: 'DESIGNER', box: [540, 320, 200, 44], zIndex: 20 }],
    shapes: [{
      tag: 'polygon',
      label: 'prism_face',
      box: [460, 290, 360, 104],
      polygon: [[480, 290], [800, 290], [820, 394], [460, 394]],
      fillAlpha: 0.85,
      zIndex: 10,
      isBackground: false,
    }],
  };
  const prismRes = evaluateFrameGeometryStl(prismSnap);
  assert.equal(prismRes.findings.filter((f) => f.code === 'STL_TEXT_GEOMETRY_COLLISION').length, 0, '3D prism face behind text must NOT false-fire');

  // 2. HTML HUD written earlier in DOM (zIndex=3) but stacked IN FRONT via CSS z-index (stackRelations='text_in_front') -> 0 false occlusions!
  const cssStackSnap = {
    frame: 10,
    timeSec: 0.33,
    width: 1280,
    height: 720,
    texts: [{ text: 'LIVE HUD', box: [60, 40, 120, 24], zIndex: 3 }],
    shapes: [{ tag: 'rect', label: 'svg_bg_card', box: [40, 25, 200, 60], fillAlpha: 0.9, zIndex: 50, isBackground: false }],
    stackRelations: { textShape: { '0:0': 'text_in_front' } },
  };
  assert.equal(evaluateFrameGeometryStl(cssStackSnap).findings.length, 0);

  // 3. True foreground shape IN FRONT of text -> MUST detect STL_TEXT_OCCLUDED
  const trueCoverSnap = {
    ...cssStackSnap,
    stackRelations: { textShape: { '0:0': 'obs_in_front' } },
  };
  assert.ok(evaluateFrameGeometryStl(trueCoverSnap).findings.some((f) => f.code === 'STL_TEXT_OCCLUDED'));

  // 4. P06 blind spot fix: Opaque HUD card covering orbit curve -> MUST detect STL_HUD_OCCLUDES_CURVE,
  //    while small HUD grazing only 4% of a subject must NOT trigger STL_HUD_OCCLUDES_SUBJECT
  const hudCurveSnap = {
    frame: 135,
    timeSec: 4.5,
    width: 1280,
    height: 720,
    texts: [{ text: 'dt = 1.0s', box: [700, 220, 90, 22], zIndex: 30 }],
    hudPanels: [{ label: 'dt = 1.0s', box: [680, 200, 160, 70], bgAlpha: 0.9, zIndex: 25 }],
    lines: [{
      tag: 'path',
      label: 'kepler_orbit',
      strokeWidth: 3,
      isBackgroundGrid: false,
      areaRatio: 0.2,
      zIndex: 10,
      segments: [[[640, 235], [760, 235]], [[760, 235], [880, 235]]],
    }],
    subjects: [{ id: 'orbit_system', isEnvironment: false, box: [400, 250, 400, 300] }], // inter = 120*20 / 120000 = 2% < 15%
  };
  const hudRes = evaluateFrameGeometryStl(hudCurveSnap);
  assert.ok(hudRes.findings.some((f) => f.code === 'STL_HUD_OCCLUDES_CURVE'), `Expected STL_HUD_OCCLUDES_CURVE, got ${JSON.stringify(hudRes.findings)}`);
  assert.equal(hudRes.findings.filter((f) => f.code === 'STL_HUD_OCCLUDES_SUBJECT').length, 0, '2% subject graze must NOT false-fire HUD occludes subject');
});

test('Text contrast v5.3: skips <=12px decorative micro-text unless in brief; keeps scaled SVG heading; dedups numeric timestamps by spatial bucket', () => {
  const width = 320;
  const height = 180;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 18; rgba[i + 1] = 24; rgba[i + 2] = 36; rgba[i + 3] = 255;
  }
  // Faint low-contrast text pixels (RGB 30, 40, 55 -> contrast ~1.3:1)
  const paintText = (x0, y0, w, h) => {
    for (let y = y0 + 2; y < y0 + h - 2; y++) {
      for (let x = x0 + 2; x < x0 + w - 2; x += 2) {
        const o = (y * width + x) * 4;
        rgba[o] = 32; rgba[o + 1] = 44; rgba[o + 2] = 62;
      }
    }
  };
  paintText(10, 160, 100, 10); // 10px decorative footer
  paintText(40, 30, 160, 24);  // 24px main heading (coordHeight=90 -> sy=2!)

  const res = evaluateTextContrastOnFrame({
    width,
    height,
    rgba,
    coordWidth: 320,
    coordHeight: 180,
    briefText: 'Display heading MAIN TITLE',
    texts: [
      { text: 'T+08.15S // 30FPS', box: [10, 160, 100, 10], fontSizePx: 10, opacity: 1 },
      { text: 'MAIN TITLE', box: [40, 30, 160, 24], fontSizePx: 22, opacity: 1 },
    ],
  });
  assert.equal(res.findings.length, 1, `Expected only MAIN TITLE (footer skipped), got ${JSON.stringify(res.findings)}`);
  assert.equal(res.findings[0].text, 'MAIN TITLE');
});

test('v5.3 Silent Witness Router, Dynamic Iso-Token (10 - K_witness) Pack, Turn-2 Diff Heatmap, & Monotonic Incumbent Rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c2v-v53-test-'));
  try {
    const mp4v1 = join(dir, 'v1.mp4');
    const mp4v2 = join(dir, 'v2.mp4');
    makeTestMp4(mp4v1, { bgRgb: [17, 34, 51], durSec: 2.0, moving: true });
    makeTestMp4(mp4v2, { bgRgb: [51, 34, 17], durSec: 2.0, moving: true });

    // 0. Numeric timestamp dedup across multiple frames in scanVideoTextContrast (3 timestamps -> 1 finding, separate corner kept)
    const contrastRes = scanVideoTextContrast({
      mp4Path: mp4v1,
      briefText: 'Display T+01.00S',
      geometry: {
        width: 320,
        height: 180,
        textSamples: [
          { frame: 5, timeSec: 0.2, texts: [{ text: 'T+00.20S', box: [20, 20, 90, 22], fontSizePx: 18, opacity: 1 }, { text: '0', box: [240, 140, 40, 22], fontSizePx: 18, opacity: 1 }] },
          { frame: 25, timeSec: 0.9, texts: [{ text: 'T+00.90S', box: [20, 20, 90, 22], fontSizePx: 18, opacity: 1 }] },
          { frame: 45, timeSec: 1.5, texts: [{ text: 'T+01.50S', box: [20, 20, 90, 22], fontSizePx: 18, opacity: 1 }] },
        ],
      },
    });
    assert.equal(contrastRes.defects.length, 1, `Dynamic timestamps at same spatial bucket must dedup to 1 defect (and 1-char "0" filtered): ${JSON.stringify(contrastRes.defects)}`);

    // 1. Healthy video -> silentRouter = true, 0 witnesses, exact 10 uniform stills (Iso-Token!)
    const packHealthy = buildV53BlindPack({
      mp4Path: mp4v1,
      briefText: 'Test brief',
      outDir: join(dir, 'pack_healthy'),
      witnesses: [],
      neutralTelemetry: [],
      totalVisualBudget: 10,
      encodeProxy: false,
    });
    assert.equal(packHealthy.manifest.silentRouter, true);
    assert.equal(packHealthy.manifest.witnessImages.length, 0);
    assert.equal(packHealthy.manifest.uniformStills.length, 10);
    assert.equal(packHealthy.manifest.totalImages, 10);

    // 2. 2 anomalies (burst + Turn-2 diff heatmap) -> 8 uniform + 2 witnesses = exact 10 images, all <=1280x720, zero verdict words!
    const witnesses = selectWitnessCandidates({
      temporal: { anomalyWindows: [{ peakSec: 0.8, startSec: 0.4, endSec: 1.2, reason: 'FLASH_WHITE_VOID', score: 12 }] },
      locality: { sections: [{ id: 'ch1', prevStartSec: 0.1, prevEndSec: 1.8, nextStartSec: 0.1, nextEndSec: 1.8, maxMad: 0.08, meanMad: 0.05 }] },
      durationSec: 2.0,
      topK: 2,
      allowDiffWitness: true,
    });
    assert.equal(witnesses.length, 2);

    const telemetry = buildNeutralTelemetryLines({
      temporal: { staticIntervals: [{ startSec: 0.5, endSec: 2.0, durationSec: 1.5 }] },
      locality: { sections: [{ id: 'ch1', prevStartSec: 0.1, prevEndSec: 1.8, nextStartSec: 0.1, nextEndSec: 1.8, maxMad: 0.08, meanMad: 0.05 }] },
    });
    assert.ok(telemetry.length === 2);
    for (const line of telemetry) {
      assert.equal(/\b(ERROR|MAJOR|CRITICAL|VIOLATION)\b/i.test(line), false, `Telemetry must be strictly neutral: ${line}`);
    }

    const packWitness = buildV53BlindPack({
      mp4Path: mp4v2,
      prevMp4Path: mp4v1,
      briefText: 'Test brief',
      outDir: join(dir, 'pack_witness'),
      witnesses,
      neutralTelemetry: telemetry,
      totalVisualBudget: 10,
      encodeProxy: false,
    });
    assert.equal(packWitness.manifest.silentRouter, false);
    assert.equal(packWitness.manifest.witnessImages.length, 2);
    assert.equal(packWitness.manifest.uniformStills.length, 8);
    assert.equal(packWitness.manifest.totalImages, 10);
    for (const img of [...packWitness.manifest.uniformStills, ...packWitness.manifest.witnessImages]) {
      assert.ok(existsSync(img.pngPath));
      const dec = decodePngRgba(readFileSync(img.pngPath));
      assert.ok(dec.width <= 1280 && dec.height <= 720, `Image exceeds Iso-Token 1280x720 bound: ${dec.width}x${dec.height}`);
      assert.equal(/\b(ERROR|MAJOR|CRITICAL|VIOLATION|COLLISION)\b/i.test(img.caption), false, `Caption must be neutral: ${img.caption}`);
    }

    // 3. Monotonic incumbent rollback picks Round 2 over regressed Round 3
    const rounds = [
      { round: 1, mp4Path: 'r1.mp4', gate: evaluateV53Gate({ media: { width: 320, height: 180, fps: 30, frameCount: 60, hasAudio: false } }, { overallVerdict: 'needs_fix', defects: [{ severity: 'major', sourceAnchor: { type: 'universal_baseline', baselineId: 'subject_integrity' }, description: 'bug' }] }) },
      { round: 2, mp4Path: 'r2.mp4', gate: evaluateV53Gate({ media: { width: 320, height: 180, fps: 30, frameCount: 60, hasAudio: false } }, { overallVerdict: 'pass', defects: [] }) },
      { round: 3, mp4Path: 'r3.mp4', gate: evaluateV53Gate({ media: { width: 320, height: 180, fps: 30, frameCount: 60, hasAudio: false } }, { overallVerdict: 'needs_fix', defects: [{ severity: 'critical', sourceAnchor: { type: 'universal_baseline', baselineId: 'subject_integrity' }, description: 'white blowout' }] }) },
    ];
    const sel = selectIncumbentBest(rounds);
    assert.equal(sel.bestIndex, 1);
    assert.equal(sel.bestRound.mp4Path, 'r2.mp4');
    assert.equal(sel.rolledBack, true);

    // 4. End-to-end runVerifyPipeline in v5.3 mode with missing MP4 gracefully returns Tier-0 crash report
    const crashPipe = await runVerifyPipeline({
      mp4Path: join(dir, 'does_not_exist.mp4'),
      useV53Mode: true,
      renderDiagnostics: { ok: false, buildError: 'Minified React error #130' },
    });
    assert.equal(crashPipe.tier0.passed, false);
    assert.equal(crashPipe.gate.blockingTier, 'TIER_0_TRUE_INVARIANT');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Carbon Pre-Freeze Real Integration Tests (P0-1, P0-2, P0-3, P0-4, P1-1..4)
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI_PATH = join(REPO_ROOT, 'generation/v5/cli.mjs');

function makeCustomMp4(outPath, { durSec = 2, fps = 30, width = 320, height = 180, drawFrame, audioWavPath = null }) {
  const { ffmpeg, env } = resolveMediaTools();
  const frameCount = Math.round(durSec * fps);
  const fDir = mkdtempSync(join(tmpdir(), 'c2v-mp4c-'));
  try {
    for (let f = 0; f < frameCount; f++) {
      const rgba = new Uint8Array(width * height * 4);
      drawFrame(f, rgba, width, height);
      writeFileSync(join(fDir, `f_${String(f).padStart(4, '0')}.png`), encodePngRgba(width, height, rgba));
    }
    const args = ['-y', '-v', 'error', '-framerate', String(fps), '-i', join(fDir, 'f_%04d.png')];
    if (audioWavPath) {
      args.push('-i', audioWavPath, '-c:a', 'aac', '-b:a', '128k', '-shortest');
    }
    args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', outPath);
    execFileSync(ffmpeg, args, { env });
  } finally {
    rmSync(fDir, { recursive: true, force: true });
  }
}

test('Integration-1 (P0-1, P0-4b, P1-1): CLI --v53 multi-turn E2E, stems-vs-muted-MP4 parity, and 55Hz sub-bass clipping', async () => {
  // 1. P1-1: 55Hz overdriven sub-bass square-wave (~6 half-cycles in 50ms, each flat-top ~8.2ms < 10ms DC hold) MUST trigger clipping!
  const sr = 48000;
  const subL = new Float32Array(sr);
  const subR = new Float32Array(sr);
  for (let i = Math.floor(0.2 * sr); i < Math.floor(0.45 * sr); i++) {
    const s = Math.max(-1, Math.min(1, 6.0 * Math.sin((2 * Math.PI * 55 * i) / sr)));
    subL[i] = s;
    subR[i] = s;
  }
  const subClip = detectSustainedClipping(subL, subR, sr);
  assert.equal(subClip.detected, true, `55Hz sub-bass hard clipping must trigger via cumulative flat-top coverage: ${JSON.stringify(subClip)}`);
  assert.ok(subClip.maxPlateauSamplesIn50ms >= Math.round(sr * 0.05 * 0.35));

  const dir = mkdtempSync(join(tmpdir(), 'c2v-int1-'));
  try {
    const v1 = join(dir, 'v1.mp4');
    const v2 = join(dir, 'v2.mp4');
    makeTestMp4(v1, { bgRgb: [18, 32, 54], durSec: 2.0, moving: true });
    makeTestMp4(v2, { bgRgb: [120, 32, 24], durSec: 2.0, moving: true });

    // 2. CLI --v53 advisory multi-turn (strictLocalityContract=false) -> exit 0, produces turn_diff_heatmap & clean telemetry (zero undefined/NaN)
    const advisoryContractPath = join(dir, 'contract_advisory.json');
    writeFileSync(advisoryContractPath, JSON.stringify({
      expectedWidth: 320,
      expectedHeight: 180,
      expectedFps: 30,
      expectedDurationSec: 2.0,
      audioMode: 'silent',
      strictLocalityContract: false,
      untouchedSections: [{ id: 'ch1', prevStartSec: 0.2, prevEndSec: 1.6, nextStartSec: 0.2, nextEndSec: 1.6 }],
    }));
    const outAdv = join(dir, 'out_adv');
    const advRun = spawnSync(
      process.execPath,
      [CLI_PATH, 'verify-video', '--v53', '--mp4', v2, '--prev-mp4', v1, '--contract', advisoryContractPath, '--out', outAdv],
      { encoding: 'utf8' }
    );
    assert.equal(advRun.status, 0, `Advisory multi-turn CLI should exit 0, stderr=${advRun.stderr}, stdout=${advRun.stdout}`);
    const advJson = JSON.parse(advRun.stdout);
    assert.ok(advJson.v53BlindPackManifest && existsSync(advJson.v53BlindPackManifest));
    const advManifest = JSON.parse(readFileSync(advJson.v53BlindPackManifest, 'utf8'));
    assert.ok(advManifest.requiredOutputSchema, 'P1-2: manifest must expose requiredOutputSchema');
    assert.ok(
      advManifest.witnessImages.some((w) => w.kind === 'turn_diff_heatmap' && existsSync(w.pngPath)),
      `Expected turn_diff_heatmap witness, got ${JSON.stringify(advManifest.witnessImages)}`
    );
    assert.ok(advJson.neutralTelemetry.length >= 1);
    for (const line of advJson.neutralTelemetry) {
      assert.equal(/undefined|NaN/i.test(line), false, `Telemetry contains undefined/NaN: ${line}`);
    }

    // 3. CLI --v53 strict locality contract on drifted v2 -> MUST exit 1 with TIER0_STRICT_LOCALITY_DRIFT
    const strictContractPath = join(dir, 'contract_strict.json');
    writeFileSync(strictContractPath, JSON.stringify({
      expectedWidth: 320,
      expectedHeight: 180,
      expectedFps: 30,
      expectedDurationSec: 2.0,
      audioMode: 'silent',
      strictLocalityContract: true,
      untouchedSections: [{ id: 'ch1', prevStartSec: 0.2, prevEndSec: 1.6, nextStartSec: 0.2, nextEndSec: 1.6 }],
    }));
    const strictRun = spawnSync(
      process.execPath,
      [CLI_PATH, 'verify-video', '--v53', '--mp4', v2, '--prev-mp4', v1, '--contract', strictContractPath, '--out', join(dir, 'out_strict')],
      { encoding: 'utf8' }
    );
    assert.equal(strictRun.status, 1, `Strict locality drift MUST exit 1, stdout=${strictRun.stdout}`);
    const strictJson = JSON.parse(strictRun.stdout);
    assert.equal(strictJson.tier0.passed, false);
    assert.ok(strictJson.tier0.failures.some((f) => f.code === 'TIER0_STRICT_LOCALITY_DRIFT'));

    // 4. CLI --v53 strict locality contract WITHOUT --prev-mp4 -> MUST fail closed with TIER0_STRICT_LOCALITY_MISSING!
    const missingPrevRun = spawnSync(
      process.execPath,
      [CLI_PATH, 'verify-video', '--v53', '--mp4', v2, '--contract', strictContractPath, '--out', join(dir, 'out_missing_prev')],
      { encoding: 'utf8' }
    );
    assert.equal(missingPrevRun.status, 1, 'Missing --prev-mp4 under strictLocalityContract MUST exit 1');
    const missingPrevJson = JSON.parse(missingPrevRun.stdout);
    assert.ok(missingPrevJson.tier0.failures.some((f) => f.code === 'TIER0_STRICT_LOCALITY_MISSING'));

    // 5. P0-4b: Valid speech stem on disk BUT muted audio stream inside rendered MP4 -> Tier-0 MUST reject!
    const vLen = 2 * sr;
    const voiceL = new Float32Array(vLen);
    const voiceR = new Float32Array(vLen);
    const silentL = new Float32Array(vLen);
    const silentR = new Float32Array(vLen);
    for (let i = Math.floor(0.2 * sr); i < Math.floor(1.8 * sr); i++) {
      const s = 0.25 * Math.sin((2 * Math.PI * 800 * i) / sr);
      voiceL[i] = s;
      voiceR[i] = s;
    }
    const voiceWav = join(dir, 'voice.wav');
    const silentWav = join(dir, 'silent_mix.wav');
    writeFileSync(voiceWav, encodeStereoWav16(voiceL, voiceR, sr));
    writeFileSync(silentWav, encodeStereoWav16(silentL, silentR, sr));
    const stemsPath = join(dir, 'stems.json');
    writeFileSync(stemsPath, JSON.stringify({
      sampleRate: sr,
      voiceStemPath: voiceWav,
      nonVoiceStemPath: silentWav,
      narrations: [{ id: 'n1', startSec: 0.2, endSec: 1.8, text: 'hello world' }],
    }));
    const mutedMp4 = join(dir, 'muted_audio.mp4');
    makeCustomMp4(mutedMp4, {
      durSec: 2.0,
      audioWavPath: silentWav,
      drawFrame: (f, rgba, w, h) => {
        for (let p = 0; p < w * h; p++) {
          rgba[p * 4] = 20; rgba[p * 4 + 1] = 30; rgba[p * 4 + 2] = 50; rgba[p * 4 + 3] = 255;
        }
        const bx = (f * 5) % (w - 40);
        for (let y = 50; y < 90; y++) {
          for (let x = bx; x < bx + 40; x++) {
            const o = (y * w + x) * 4;
            rgba[o] = 240; rgba[o + 1] = 200; rgba[o + 2] = 60; rgba[o + 3] = 255;
          }
        }
      },
    });
    const mutedRes = await runVerifyPipeline({
      mp4Path: mutedMp4,
      stemsManifestPath: stemsPath,
      useV53Mode: true,
      buildBlindPack: false,
      contract: { audioMode: 'speech_required' },
    });
    assert.equal(mutedRes.tier0.passed, false, 'Muted MP4 with live disk stems MUST fail Tier-0!');
    assert.ok(mutedRes.tier0.failures.some((f) => f.code === 'TIER0_MISSING_SPEECH'));
    assert.ok(mutedRes.mp4AudioCheck && mutedRes.mp4AudioCheck.peakDbfs <= -48);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Integration-2 (P0-1): Real proveMultiTurnLocality -> selectWitnessCandidates -> renderTurnDiffHeatmapPng targets worstLocalFrame', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c2v-int2-'));
  try {
    const v1 = join(dir, 'v1.mp4');
    const v2 = join(dir, 'v2.mp4');
    // Identical everywhere EXCEPT frames 24..36 (0.8s..1.2s) where v2 flashes bright red!
    const drawBase = (f, rgba, w, h, drift) => {
      const isDrifted = drift && f >= 24 && f <= 36;
      for (let p = 0; p < w * h; p++) {
        rgba[p * 4] = isDrifted ? 220 : 20;
        rgba[p * 4 + 1] = isDrifted ? 30 : 40;
        rgba[p * 4 + 2] = isDrifted ? 30 : 70;
        rgba[p * 4 + 3] = 255;
      }
      const bx = (f * 4) % (w - 30);
      for (let y = 70; y < 100; y++) {
        for (let x = bx; x < bx + 30; x++) {
          const o = (y * w + x) * 4;
          rgba[o] = 60; rgba[o + 1] = 220; rgba[o + 2] = 210; rgba[o + 3] = 255;
        }
      }
    };
    makeCustomMp4(v1, { durSec: 2.0, drawFrame: (f, r, w, h) => drawBase(f, r, w, h, false) });
    makeCustomMp4(v2, { durSec: 2.0, drawFrame: (f, r, w, h) => drawBase(f, r, w, h, true) });

    const untouched = [{ id: 'intro', prevStartSec: 0.1, prevEndSec: 1.8, nextStartSec: 0.1, nextEndSec: 1.8 }];

    // 1. Identical videos -> meanMad === 0, 0 witnesses (silent router)
    const sameLoc = proveMultiTurnLocality({ prevMp4Path: v1, nextMp4Path: v1, untouchedSections: untouched });
    assert.equal(sameLoc.passed, true);
    assert.equal(sameLoc.sections[0].meanMad, 0);
    assert.equal(
      selectWitnessCandidates({ locality: sameLoc, durationSec: 2.0, allowDiffWitness: true }).length,
      0,
      'Identical videos must emit 0 diff witnesses'
    );

    // 2. Drifted videos -> meanMad > 0.05, worstNextTimeSec inside [0.75s, 1.25s], witness heatmap actually captures diff!
    const diffLoc = proveMultiTurnLocality({ prevMp4Path: v1, nextMp4Path: v2, untouchedSections: untouched });
    assert.equal(diffLoc.passed, false);
    assert.ok(diffLoc.sections[0].meanMad > 0.05, `Expected meanMad > 0.05, got ${diffLoc.sections[0].meanMad}`);
    assert.ok(
      diffLoc.sections[0].worstNextTimeSec >= 0.75 && diffLoc.sections[0].worstNextTimeSec <= 1.25,
      `Expected worstNextTimeSec in [0.75, 1.25], got ${diffLoc.sections[0].worstNextTimeSec}`
    );

    const witnesses = selectWitnessCandidates({ locality: diffLoc, durationSec: 2.0, allowDiffWitness: true });
    assert.equal(witnesses.length, 1);
    assert.equal(witnesses[0].kind, 'diff');
    assert.ok(witnesses[0].nextTimeSec >= 0.75 && witnesses[0].nextTimeSec <= 1.25, `Witness must hit drifted frame, got ${witnesses[0].nextTimeSec}`);

    const pack = buildV53BlindPack({
      mp4Path: v2,
      prevMp4Path: v1,
      briefText: 'Test locality',
      outDir: join(dir, 'pack'),
      witnesses,
      neutralTelemetry: buildNeutralTelemetryLines({ locality: diffLoc }),
      totalVisualBudget: 10,
      encodeProxy: false,
    });
    assert.equal(pack.manifest.witnessImages.length, 1);
    assert.equal(pack.manifest.uniformStills.length, 9);
    const diffImg = pack.manifest.witnessImages[0];
    assert.equal(diffImg.kind, 'turn_diff_heatmap');
    assert.equal(/NaN|undefined/i.test(diffImg.pngPath), false);
    const dec = decodePngRgba(readFileSync(diffImg.pngPath));
    assert.ok(dec.width <= 1280 && dec.height <= 720);
    // Right half of the 3-panel heatmap (x >= 2/3 width) must show bright hot pixels from the real red flash drift!
    let hotPixels = 0;
    for (let y = 0; y < dec.height; y++) {
      for (let x = Math.floor(dec.width * 0.68); x < dec.width; x++) {
        const o = (y * dec.width + x) * 4;
        if (dec.rgba[o] > 180) hotPixels++;
      }
    }
    assert.ok(hotPixels > 1000, `Heatmap right panel should highlight actual drift, found only ${hotPixels} hot pixels`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Integration-3 (P0-2): Real aggregateGeometryTimeline + 1920x1080 Geometry -> 640x360 MP4 cross-resolution detail_crop', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c2v-int3-'));
  try {
    // 640x360 MP4: dark navy background everywhere EXCEPT a bright magenta target at [400..486, 206..233]
    // which is the exact 1/3 scaled counterpart of 1920x1080 coordinates [1200, 620, 260, 80]!
    const mp4 = join(dir, 'scaled_640x360.mp4');
    makeCustomMp4(mp4, {
      durSec: 1.5,
      fps: 30,
      width: 640,
      height: 360,
      drawFrame: (f, rgba, w, h) => {
        for (let p = 0; p < w * h; p++) {
          rgba[p * 4] = 15; rgba[p * 4 + 1] = 25; rgba[p * 4 + 2] = 45; rgba[p * 4 + 3] = 255;
        }
        for (let y = 206; y < 234; y++) {
          for (let x = 400; x < 487; x++) {
            const o = (y * w + x) * 4;
            rgba[o] = 250; rgba[o + 1] = 20; rgba[o + 2] = 230; rgba[o + 3] = 255;
          }
        }
        // Subtle moving corner indicator so video isn't static
        const cx = 10 + (f * 3) % 80;
        for (let y = 10; y < 24; y++) {
          for (let x = cx; x < cx + 16; x++) {
            const o = (y * w + x) * 4;
            rgba[o] = 80; rgba[o + 1] = 220; rgba[o + 2] = 120; rgba[o + 3] = 255;
          }
        }
      },
    });

    // Real evaluateFrameGeometryStl -> aggregateGeometryTimeline at 1920x1080!
    const perFrame = [12, 13, 14, 15].map((frame) =>
      evaluateFrameGeometryStl({
        frame,
        timeSec: +(frame / 30).toFixed(3),
        width: 1920,
        height: 1080,
        texts: [{ text: 'OCCLUDED LABEL', box: [1200, 620, 260, 80], zIndex: 10 }],
        shapes: [{ tag: 'rect', label: 'cover_box', box: [1190, 610, 280, 100], fillAlpha: 0.95, zIndex: 30, isBackground: false }],
        stackRelations: { textShape: { '0:0': 'obs_in_front' } },
      })
    );
    const agg = aggregateGeometryTimeline(perFrame, { coarseStride: 1 });
    assert.ok(agg.defects.length >= 1, 'Expected aggregated STL_TEXT_OCCLUDED defect');
    assert.ok(Array.isArray(agg.defects[0].boxA), 'P0-2: aggregateGeometryTimeline MUST preserve boxA');

    const geometry = { width: 1920, height: 1080, defects: agg.defects };
    const witnesses = selectWitnessCandidates({ geometry, durationSec: 1.5, topK: 2 });
    assert.equal(witnesses.length, 1);
    assert.equal(witnesses[0].kind, 'crop');
    assert.equal(witnesses[0].coordWidth, 1920);
    assert.equal(witnesses[0].coordHeight, 1080);

    const pack = buildV53BlindPack({
      mp4Path: mp4,
      briefText: 'Cross-resolution test',
      outDir: join(dir, 'pack'),
      witnesses,
      totalVisualBudget: 10,
      encodeProxy: false,
    });
    assert.equal(pack.manifest.witnessImages.length, 1);
    const cropW = pack.manifest.witnessImages[0];
    assert.equal(cropW.kind, 'detail_crop', `Expected detail_crop, got ${cropW.kind}`);
    const [cx, cy, cw, ch] = cropW.cropPixels;
    assert.ok(cx >= 0 && cy >= 0 && cx + cw <= 640 && cy + ch <= 360, `Crop box must be scaled & clamped inside 640x360, got ${JSON.stringify(cropW.cropPixels)}`);
    // Verify decoded crop PNG actually contains our bright magenta target pixels!
    const dec = decodePngRgba(readFileSync(cropW.pngPath));
    assert.ok(dec.width <= 1280 && dec.height <= 720);
    let magentaPx = 0;
    for (let i = 0; i < dec.rgba.length; i += 4) {
      if (dec.rgba[i] > 180 && dec.rgba[i + 1] < 90 && dec.rgba[i + 2] > 160) magentaPx++;
    }
    assert.ok(magentaPx > 500, `Scaled detail_crop must hit magenta target at scaled coords, got only ${magentaPx} pixels`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Integration-4 (P0-3, P0-4a, P0-4c, P1-2): selectIncumbentBest crash matrix, default enforceSourceAnchor, & real headless Chromium stack/Frame-0 error scan', async () => {
  // 1. P0-3 Crash matrix: all rounds fail Tier-0, R1 has playable MP4, R2 & R3 crashed with mp4Path: null -> MUST roll back to R1!
  const t0FailGate = evaluateV53Gate({ media: null, renderDiagnostics: { ok: false, buildError: 'crash' } }, null);
  const t0AudioFailGate = evaluateV53Gate(
    { media: { width: 320, height: 180, fps: 30, frameCount: 60, hasAudio: false }, temporal: { wholeVideoDegeneracy: { wholeVideoBlank: false, wholeVideoStatic: false } } },
    null,
    { contract: { audioMode: 'speech_required' } }
  );
  const crashSel = selectIncumbentBest([
    { round: 1, mp4Path: '/tmp/r1_playable.mp4', gate: t0AudioFailGate },
    { round: 2, mp4Path: null, gate: t0FailGate },
    { round: 3, mp4Path: null, gate: null },
  ]);
  assert.equal(crashSel.bestIndex, 0, 'Must roll back to playable R1 MP4 when R2/R3 crashed with mp4Path=null');
  assert.equal(crashSel.rolledBack, true);

  // 2. P0-3: unknownSeverity=1, empty needs_fix, and gate=null MUST NOT beat a clean 1-major round!
  const cleanStage1 = { media: { width: 320, height: 180, fps: 30, frameCount: 60, hasAudio: false }, temporal: { wholeVideoDegeneracy: { wholeVideoBlank: false, wholeVideoStatic: false } } };
  const oneMajorGate = evaluateV53Gate(cleanStage1, {
    overallVerdict: 'needs_fix',
    defects: [{ severity: 'major', sourceAnchor: { type: 'universal_baseline', baselineId: 'subject_integrity' }, description: 'real major' }],
  });
  const unknownSevGate = evaluateV53Gate(cleanStage1, {
    overallVerdict: 'needs_fix',
    defects: [{ severity: 'BOGUS_UNKNOWN', sourceAnchor: { type: 'universal_baseline', baselineId: 'subject_integrity' }, description: 'malformed sev' }],
  });
  const emptyNeedsFixGate = evaluateV53Gate(cleanStage1, {
    overallVerdict: 'needs_fix',
    defects: [],
  });
  const sevSel = selectIncumbentBest([
    { round: 1, mp4Path: 'r1.mp4', gate: oneMajorGate },
    { round: 2, mp4Path: 'r2.mp4', gate: unknownSevGate },
    { round: 3, mp4Path: 'r3.mp4', gate: emptyNeedsFixGate },
    { round: 4, mp4Path: 'r4.mp4', gate: null },
  ]);
  assert.equal(sevSel.bestIndex, 0, `1-major round must beat unknownSeverity/empty-needs_fix/null-gate; got idx=${sevSel.bestIndex}`);

  // 3. P1-2: evaluateV53Gate enforces sourceAnchor by default (without explicitly passing enforceSourceAnchor: true)
  const unanchoredGate = evaluateV53Gate(cleanStage1, {
    overallVerdict: 'needs_fix',
    defects: [{ severity: 'major', description: 'unanchored aesthetic nitpick without sourceAnchor' }],
  });
  assert.equal(unanchoredGate.passed, true, 'Unanchored major defect must be auto-downgraded when default enforceSourceAnchor=true');
  assert.ok(unanchoredGate.tier2.downgradedCount >= 1);

  // 4. P0-4a & P0-4c: Real Headless Chromium + Remotion scan verifying:
  //    (a) Frame-0 WebGL/Shader console.error captured BEFORE openV4Session returns -> blocks Tier-0!
  //    (b) HTML CSS z-index HUD (zIndex: 50, earlier in DOM) over later SVG <line> -> zero false text-line collision,
  //        zero self-occlusion on embedded mini-SVG chart inside HUD, AND catches STL_HUD_OCCLUDES_CURVE on underlying bg curve!
  //    (c) Pure-SVG opaque <rect> pill enclosing <text> over earlier SVG <path> orbit -> catches STL_HUD_OCCLUDES_CURVE!
  const projDir = mkdtempSync(join(REPO_ROOT, '.tmp-v53-chromium-'));
  try {
    writeFileSync(
      join(projDir, 'entry.jsx'),
      `import React, { useEffect } from 'react';
import { Composition, registerRoot, AbsoluteFill } from 'remotion';

const TestScene = () => {
  useEffect(() => {
    console.error('THREE.WebGLProgram: Shader Error 1282 (synthetic frame-0 mount error)');
  }, []);

  return (
    <AbsoluteFill style={{ backgroundColor: '#0b1020', position: 'relative' }}>
      {/* Earlier in DOM, higher CSS z-index opaque HTML HUD containing an embedded mini-SVG chart */}
      <div
        style={{
          position: 'absolute',
          left: 120,
          top: 90,
          width: 240,
          height: 110,
          backgroundColor: 'rgba(15, 23, 42, 0.94)',
          zIndex: 50,
          padding: 12,
          color: '#f8fafc',
          fontSize: 20,
          fontFamily: 'sans-serif',
        }}
      >
        <div>CSS Z-HUD</div>
        <svg width="180" height="44" style={{ marginTop: 6 }}>
          <line data-c2v-id="embedded_mini_chart" x1="8" y1="22" x2="170" y2="22" stroke="#22c55e" strokeWidth="3" />
        </svg>
      </div>

      {/* Later in DOM, lower CSS z-index SVG containing BOTH an occluded background line AND a pure-SVG opaque pill over an orbit curve */}
      <svg
        width="1280"
        height="720"
        viewBox="0 0 1280 720"
        style={{ position: 'absolute', left: 0, top: 0, zIndex: 5 }}
      >
        {/* Passes directly behind the CSS z-index=50 HTML HUD at y=145 */}
        <line data-c2v-id="bg_orbit_line" x1="40" y1="145" x2="460" y2="145" stroke="#38bdf8" strokeWidth="3" />

        {/* Pure-SVG orbit path covered by a later opaque SVG <rect> pill enclosing <text> */}
        <path data-c2v-id="kepler_orbit" d="M 600 420 Q 790 360 980 420" fill="none" stroke="#f59e0b" strokeWidth="3" />
        <rect data-c2v-id="svg_hud_pill" x="700" y="360" width="180" height="80" rx="8" fill="#111827" fillOpacity="0.96" />
        <text x="720" y="408" fill="#f8fafc" fontSize="20" fontFamily="sans-serif">PURE SVG PILL</text>
      </svg>
    </AbsoluteFill>
  );
};

registerRoot(() => (
  <Composition id="Main" component={TestScene} durationInFrames={4} fps={30} width={1280} height={720} />
));
`
    );

    const scan = await scanProjectGeometryStl(projDir, {
      entryRel: 'entry.jsx',
      compositionId: 'Main',
      cacheDir: join(projDir, '_cache'),
      stride: 1,
      hookThree: false,
    });

    // (a) Frame-0 console.error captured BEFORE openV4Session returned AND blocks Tier-0!
    assert.ok(
      scan.consoleErrors.some((e) => /THREE\.WebGLProgram/i.test(e)),
      `P0-4a: Frame-0 console.error must be captured, got: ${JSON.stringify(scan.consoleErrors)}`
    );
    const t0 = evaluateTier0Invariants({ media: { width: 1280, height: 720, fps: 30, frameCount: 4, hasAudio: false }, geometry: scan });
    assert.equal(t0.passed, false);
    assert.ok(t0.failures.some((f) => f.code === 'TIER0_RUNTIME_PAGE_OR_WEBGL_ERROR'));

    // (b1) Embedded mini-SVG inside HTML HUD must NEVER self-flag as HUD occluding curve!
    assert.equal(
      scan.defects.some((d) => d.code === 'STL_HUD_OCCLUDES_CURVE' && String(d.entityB).includes('embedded_mini_chart')),
      false,
      `Embedded mini-chart inside HUD must NOT self-flag: ${JSON.stringify(scan.defects)}`
    );
    // (b2) HTML HUD text over bg_orbit_line is backed by opaque HUD div -> zero false STL_TEXT_LINE_COLLISION
    assert.equal(
      scan.defects.some((d) => d.code === 'STL_TEXT_LINE_COLLISION' && String(d.entityA).includes('CSS Z-HUD')),
      false,
      `Opaque HTML HUD text must NOT false-fire STL_TEXT_LINE_COLLISION: ${JSON.stringify(scan.defects)}`
    );
    // (b3) HTML HUD covering bg_orbit_line MUST trigger STL_HUD_OCCLUDES_CURVE!
    assert.ok(
      scan.defects.some((d) => d.code === 'STL_HUD_OCCLUDES_CURVE' && String(d.entityB).includes('bg_orbit_line')),
      `HTML z-index HUD covering bg_orbit_line must trigger STL_HUD_OCCLUDES_CURVE: ${JSON.stringify(scan.defects)}`
    );
    // (c) Pure-SVG opaque <rect> pill covering kepler_orbit MUST trigger STL_HUD_OCCLUDES_CURVE!
    assert.ok(
      scan.defects.some((d) => d.code === 'STL_HUD_OCCLUDES_CURVE' && String(d.entityB).includes('kepler_orbit')),
      `Pure-SVG opaque pill covering kepler_orbit must trigger STL_HUD_OCCLUDES_CURVE: ${JSON.stringify(scan.defects)}`
    );
  } finally {
    rmSync(projDir, { recursive: true, force: true });
  }
});
