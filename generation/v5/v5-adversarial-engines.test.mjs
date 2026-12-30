// Code2Video v5 — Comprehensive Adversarial Multi-Engine Video-Defect Test Suite
// Verifies strict generation <-> verification decoupling across all 5 engine adapters
// (svg, canvas_glsl, three, blender, diffusion_hybrid) with explicit negative controls
// (injected real video/audio/geometry/engine defects MUST be caught) and clean positive controls
// (must pass with zero false positives).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveMediaTools } from './media-utils.mjs';
import { analyzeTemporalSignal } from './temporal-signal.mjs';
import { analyzeAudioStems } from './audio-signal.mjs';
import { evaluateFrameGeometryStl, scanProjectGeometryStl } from './geometry-stl.mjs';
import { getEngineProfile, normalizeEngine, runEngineSpecificChecks } from './engine-adapters.mjs';
import { evaluateLexicographicGate } from './v2-blind-pack.mjs';
import { proveMultiTurnLocality } from './locality-proof.mjs';

const { ffmpeg, env: ffEnv } = resolveMediaTools();

// Minimal zero-dependency RGB PNG encoder so synthetic adversarial MP4s use Remotion's bundled ffmpeg cleanly
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function encodeRgbToPng(rgbBuf, width, height) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgbBuf.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeSyntheticRgbMp4(outPath, frameGenerator, { frames = 90, width = 160, height = 90, fps = 30 } = {}) {
  const frameDir = `${outPath}_frames`;
  fs.mkdirSync(frameDir, { recursive: true });
  const rgbBuf = Buffer.alloc(width * height * 3);
  try {
    for (let f = 0; f < frames; f++) {
      frameGenerator(f, rgbBuf, width, height);
      fs.writeFileSync(
        path.join(frameDir, `f_${String(f).padStart(4, '0')}.png`),
        encodeRgbToPng(rgbBuf, width, height)
      );
    }
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-framerate', String(fps),
        '-i', path.join(frameDir, 'f_%04d.png'),
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '18',
        '-pix_fmt', 'yuv420p',
        outPath,
      ],
      { stdio: 'pipe', env: ffEnv }
    );
  } finally {
    fs.rmSync(frameDir, { recursive: true, force: true });
  }
}

function paintSmoothMotionFrame(f, buf, W, H, { overrideColor = null } = {}) {
  // Smooth continuous sinusoidal bar motion (no edge wrap-around teleport!)
  const barX = Math.round(W * 0.5 + Math.sin(f * 0.075) * (W * 0.34));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 3;
      if (overrideColor) {
        buf[idx] = overrideColor[0];
        buf[idx + 1] = overrideColor[1];
        buf[idx + 2] = overrideColor[2];
      } else {
        const inBar = Math.abs(x - barX) <= 10 && y > 18 && y < H - 18;
        buf[idx] = inBar ? 42 : Math.min(255, 22 + Math.floor((y / H) * 28));
        buf[idx + 1] = inBar ? 178 : Math.min(255, 32 + Math.floor((x / W) * 30));
        buf[idx + 2] = inBar ? 236 : 58;
      }
    }
  }
}

function makeStereoStem(durSec, sr, fn) {
  const n = Math.round(durSec * sr);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = fn(i / sr, i);
    left[i] = v;
    right[i] = v;
  }
  return { left, right, sampleRate: sr };
}

// ---------------------------------------------------------------------------
// 1. Adversarial Real-MP4 Temporal Defects (Engine-Agnostic Universal Core)
// ---------------------------------------------------------------------------
test('ADV-1: Universal temporal verifier catches white flash, mid-video blackout, and 10Hz flicker on real H.264 MP4s — passes clean MP4', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-adv-temp-'));
  try {
    // 1a. Positive control: clean smooth 3s video -> 0 defects
    const cleanMp4 = path.join(tmpDir, 'clean.mp4');
    encodeSyntheticRgbMp4(cleanMp4, (f, b, W, H) => paintSmoothMotionFrame(f, b, W, H));
    const cleanRes = analyzeTemporalSignal(cleanMp4);
    assert.equal(cleanRes.defects.length, 0, `Expected 0 temporal defects on clean video, got: ${JSON.stringify(cleanRes.defects)}`);

    // 1b. Negative control: 2-frame white flash at f=40..41
    const flashMp4 = path.join(tmpDir, 'flash.mp4');
    encodeSyntheticRgbMp4(flashMp4, (f, b, W, H) =>
      paintSmoothMotionFrame(f, b, W, H, { overrideColor: f === 40 || f === 41 ? [252, 252, 252] : null })
    );
    const flashRes = analyzeTemporalSignal(flashMp4);
    assert.ok(
      flashRes.defects.some((d) => d.code === 'FLASH_WHITE_VOID' || d.code === 'TRANSIENT_FLASH'),
      `Expected white flash defect, got: ${JSON.stringify(flashRes.defects)}`
    );

    // 1c. Negative control: 3-frame mid-video blackout at f=45..47
    const blackMp4 = path.join(tmpDir, 'blackout.mp4');
    encodeSyntheticRgbMp4(blackMp4, (f, b, W, H) =>
      paintSmoothMotionFrame(f, b, W, H, { overrideColor: f >= 45 && f <= 47 ? [1, 1, 1] : null })
    );
    const blackRes = analyzeTemporalSignal(blackMp4);
    assert.ok(
      blackRes.defects.some((d) => d.code === 'FLASH_BLACK_VOID' || d.code === 'BLACK_VOID_DROP' || d.code === 'MID_VIDEO_BLACKOUT'),
      `Expected blackout defect, got: ${JSON.stringify(blackRes.defects)}`
    );

    // 1d. Negative control: high-frequency alternating strobe flicker (f=20..50)
    const flickerMp4 = path.join(tmpDir, 'flicker.mp4');
    encodeSyntheticRgbMp4(flickerMp4, (f, b, W, H) => {
      if (f >= 20 && f <= 50) {
        paintSmoothMotionFrame(f, b, W, H, { overrideColor: f % 2 === 0 ? [220, 220, 225] : [18, 22, 30] });
      } else {
        paintSmoothMotionFrame(f, b, W, H);
      }
    });
    const flickerRes = analyzeTemporalSignal(flickerMp4);
    assert.ok(
      flickerRes.defects.some((d) => d.code === 'HIGH_FREQ_FLICKER' || d.code === 'FLASH_WHITE_VOID'),
      `Expected flicker defect, got: ${JSON.stringify(flickerRes.defects)}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Adversarial Audio Defects (Engine-Agnostic Universal Core)
// ---------------------------------------------------------------------------
test('ADV-2: Universal audio verifier catches SFX speech masking, hard clipping, and missing speech — passes clean mix', () => {
  const sr = 48000;
  const dur = 3.0;
  const voice = makeStereoStem(dur, sr, (t) => (t >= 0.4 && t <= 2.4 ? 0.22 * Math.sin(2 * Math.PI * 520 * t) : 0));
  const quietNonVoice = makeStereoStem(dur, sr, (t) => 0.015 * Math.sin(2 * Math.PI * 900 * t));

  // Positive control: clean speech well above non-voice
  const cleanAudio = analyzeAudioStems({ sampleRate: sr, voice, nonVoice: quietNonVoice });
  assert.equal(cleanAudio.defects.filter((d) => d.severity !== 'minor').length, 0);

  // Negative control A: Loud SFX masking speech inside 300-3400 Hz band
  const loudSfx = makeStereoStem(dur, sr, (t) => (t >= 1.0 && t <= 1.8 ? 0.65 * Math.sin(2 * Math.PI * 1100 * t) : 0));
  const maskedAudio = analyzeAudioStems({ sampleRate: sr, voice, nonVoice: loudSfx });
  assert.ok(
    maskedAudio.defects.some((d) => d.code === 'AUDIO_SPEECH_MASKING'),
    `Expected AUDIO_SPEECH_MASKING defect, got: ${JSON.stringify(maskedAudio.defects)}`
  );

  // Negative control B: Hard-clipped peak (>= 0 dBFS)
  const clippedNonVoice = makeStereoStem(dur, sr, (t) => (t >= 0.05 && t <= 0.30 ? 1.05 : 0));
  const clipAudio = analyzeAudioStems({ sampleRate: sr, voice, nonVoice: clippedNonVoice });
  assert.ok(
    clipAudio.defects.some((d) => d.code === 'AUDIO_TRUE_PEAK_CLIPPING' || d.code === 'AUDIO_CLIPPING' || d.code === 'AUDIO_PEAK_CLIPPING'),
    `Expected clipping defect, got: ${JSON.stringify(clipAudio.defects)}`
  );

  // Negative control C: Silent voice track when narration script is expected (missing TTS)
  const emptyVoice = makeStereoStem(dur, sr, () => 0);
  const missingSpeech = analyzeAudioStems({
    sampleRate: sr,
    voice: emptyVoice,
    nonVoice: quietNonVoice,
    narrations: [{ id: 'n1', startSec: 0.4, endSec: 2.4, text: 'Water activates the hydrogel hinge.' }],
  });
  assert.ok(
    missingSpeech.defects.some((d) => d.code === 'AUDIO_MISSING_SPEECH'),
    `Expected AUDIO_MISSING_SPEECH, got: ${JSON.stringify(missingSpeech.defects)}`
  );
});

// ---------------------------------------------------------------------------
// 3. Universal SceneGeometryIR Checks (Frustum Clipping, 3D Ground Penetration, HUD Occlusion)
// ---------------------------------------------------------------------------
test('ADV-3: Unified SceneGeometryIR catches subject viewport clip, 3D ground penetration, and HUD occlusion across engines', () => {
  const cleanSnap = {
    frame: 100,
    timeSec: 3.33,
    width: 1280,
    height: 720,
    hudPanels: [{ label: 'TELEMETRY', box: [920, 28, 320, 180] }],
    subjects: [
      {
        id: 'SegC',
        rawBox: [320, 160, 240, 120],
        box: [320, 160, 240, 120],
        margins: { left: 320, top: 160, right: 720, bottom: 440 },
        worldMinY: 0.042,
        floorY: 0.0,
        sourceEngine: 'three',
      },
    ],
  };
  assert.equal(evaluateFrameGeometryStl(cleanSnap).findings.length, 0);

  // Negative control A: Top-edge viewport clipping
  const clippedEval = evaluateFrameGeometryStl({
    ...cleanSnap,
    subjects: [
      {
        id: 'SegC',
        rawBox: [420, -68, 120, 240],
        box: [420, 0, 120, 172],
        margins: { left: 420, top: -68, right: 740, bottom: 548 },
        worldMinY: 1.25,
        floorY: 0.0,
        sourceEngine: 'blender',
      },
    ],
  });
  assert.ok(clippedEval.findings.some((f) => f.code === 'STL_SUBJECT_CLIPPED_VIEWPORT' && f.severity === 'critical'));

  // Negative control B: 3D floor/bench penetration
  const penEval = evaluateFrameGeometryStl({
    ...cleanSnap,
    subjects: [
      {
        id: 'CharacterFoot_L',
        rawBox: [460, 480, 90, 80],
        box: [460, 480, 90, 80],
        margins: { left: 460, top: 480, right: 730, bottom: 160 },
        worldMinY: -0.085,
        floorY: 0.0,
        sourceEngine: 'three',
      },
    ],
  });
  assert.ok(penEval.findings.some((f) => f.code === 'STL_GROUND_PENETRATION' && f.severity === 'critical'));

  // Negative control C: HUD panel occluding primary subject
  const hudHitEval = evaluateFrameGeometryStl({
    ...cleanSnap,
    subjects: [
      {
        id: 'SegC',
        rawBox: [900, 60, 220, 140],
        box: [900, 60, 220, 140],
        margins: { left: 900, top: 60, right: 160, bottom: 520 },
        worldMinY: 1.1,
        floorY: 0.0,
        sourceEngine: 'canvas_glsl',
      },
    ],
  });
  assert.ok(hudHitEval.findings.some((f) => f.code === 'STL_HUD_OCCLUDES_SUBJECT'));
});

// ---------------------------------------------------------------------------
// 4. Engine-Specific Adapter Dispatch (`--engine`)
// ---------------------------------------------------------------------------
test('ADV-4: Engine adapter registry dispatches exclusive checks per engine (Blender, Three.js, Canvas+GLSL, SVG, Diffusion)', () => {
  assert.equal(normalizeEngine('three.js'), 'three');
  assert.equal(normalizeEngine('bpy'), 'blender');
  assert.equal(normalizeEngine('glsl'), 'canvas_glsl');
  assert.throws(() => normalizeEngine('unreal_fake'), /Unsupported verification engine/);

  const blenderProf = getEngineProfile('blender');
  assert.ok(blenderProf.universalChecks.includes('temporal_signal_100pct'));
  assert.ok(blenderProf.engineSpecificChecks.includes('blender_pillow_shading_normal_check'));

  const badBlenderIr = {
    engine: 'blender',
    width: 1280,
    height: 720,
    fps: 30,
    floorZ: 0.0,
    blenderDiagnostics: {
      pillowShadingRisks: [{ object: 'SegA', sharpSmoothEdges: 12, maxSharpAngleDeg: 88.5 }],
      unassignedMaterials: ['LooseBolt'],
      cameraClipViolations: [],
    },
    frames: [
      {
        frame: 199,
        subjects: [
          { id: 'SegC', rawBox: [500, -45, 110, 210], box: [500, 0, 110, 165], margins: { left: 500, top: -45, right: 670, bottom: 555 }, worldMinY: 1.2 },
        ],
      },
      {
        frame: 200,
        subjects: [
          { id: 'SegC', rawBox: [500, -52, 110, 210], box: [500, 0, 110, 158], margins: { left: 500, top: -52, right: 670, bottom: 562 }, worldMinY: 1.2 },
        ],
      },
    ],
  };
  const bCheck = runEngineSpecificChecks({ engine: 'blender', geometryIrPayload: badBlenderIr });
  assert.ok(bCheck.defects.some((d) => d.code === 'BLENDER_PILLOW_SHADING_RISK'));
  assert.ok(bCheck.defects.some((d) => d.code === 'BLENDER_UNASSIGNED_MATERIAL'));
  assert.ok(bCheck.defects.some((d) => d.code === 'STL_SUBJECT_CLIPPED_VIEWPORT'));

  const gate = evaluateLexicographicGate({ temporal: { defects: [] }, audio: { defects: [] }, geometry: { defects: [] }, engineChecks: bCheck });
  assert.equal(gate.passed, false);
  assert.equal(gate.blockingTier, 'TIER_1_DETERMINISTIC_COMPILER');

  const badGlsl = runEngineSpecificChecks({
    engine: 'canvas_glsl',
    strictEngineChecks: true,
    geometry: {
      pageErrors: ['Error: GLSL compile failed: syntax error at line 42'],
      telemetry: { canvasIrFrames: 0, maxCanvasCount: 1 },
    },
  });
  assert.ok(badGlsl.defects.some((d) => d.code === 'ENGINE_WEBGL_SHADER_ERROR' && d.severity === 'critical'));
  assert.ok(badGlsl.defects.some((d) => d.code === 'ENGINE_CANVAS_IR_UNREPORTED' && d.severity === 'major'));

  const inactiveThree = runEngineSpecificChecks({
    engine: 'three',
    geometry: { pageErrors: [], telemetry: { threeActiveFrames: 0 } },
  });
  assert.ok(inactiveThree.defects.some((d) => d.code === 'ENGINE_THREE_UNACTIVE'));

  const impureSvg = runEngineSpecificChecks({
    engine: 'svg',
    geometry: { pageErrors: [], telemetry: { maxCanvasCount: 1 } },
  });
  assert.ok(impureSvg.defects.some((d) => d.code === 'ENGINE_SVG_UNEXPECTED_CANVAS'));
});

// ---------------------------------------------------------------------------
// 5. Adversarial Multi-Turn Edit Collateral Drift (Engine-Agnostic Locality)
// ---------------------------------------------------------------------------
test('ADV-5: Locality proof catches unrequested pixel drift outside edit window and passes strictly localized edit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-adv-loc-'));
  try {
    const prevMp4 = path.join(tmpDir, 'prev.mp4');
    const cleanNextMp4 = path.join(tmpDir, 'next_clean.mp4');
    const driftedNextMp4 = path.join(tmpDir, 'next_drifted.mp4');

    encodeSyntheticRgbMp4(prevMp4, (f, b, W, H) => paintSmoothMotionFrame(f, b, W, H));
    encodeSyntheticRgbMp4(cleanNextMp4, (f, b, W, H) =>
      paintSmoothMotionFrame(f, b, W, H, { overrideColor: f >= 50 ? [180, 90, 40] : null })
    );
    encodeSyntheticRgbMp4(driftedNextMp4, (f, b, W, H) =>
      paintSmoothMotionFrame(f, b, W, H, { overrideColor: f >= 10 && f <= 30 ? [210, 40, 40] : null })
    );

    const passLoc = proveMultiTurnLocality({
      prevMp4Path: prevMp4,
      nextMp4Path: cleanNextMp4,
      untouchedSections: [{ id: 'intro', prevStartSec: 0.1, prevEndSec: 1.4, nextStartSec: 0.1, nextEndSec: 1.4 }],
    });
    assert.equal(passLoc.passed, true, `Expected localized edit to pass, got: ${JSON.stringify(passLoc)}`);

    const failLoc = proveMultiTurnLocality({
      prevMp4Path: prevMp4,
      nextMp4Path: driftedNextMp4,
      untouchedSections: [{ id: 'intro', prevStartSec: 0.1, prevEndSec: 1.4, nextStartSec: 0.1, nextEndSec: 1.4 }],
    });
    assert.equal(failLoc.passed, false);
    assert.ok(failLoc.defects.some((d) => d.code === 'LOCALITY_COLLATERAL_PIXEL_DRIFT' || d.severity === 'major' || d.severity === 'critical'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

// ---------------------------------------------------------------------------
// 6. Real End-to-End Regression on Unfixed Blender v1 IR Dump & Real Three.js Browser Hook
// ---------------------------------------------------------------------------
test('ADV-6: Real Blender v1 pre-render IR dump catches BOTH actual blind-audit defects (SegC top clip + pillow shading)', () => {
  const realIrPath = path.join(REPO_ROOT, 'artifacts/eval-v5-20261230/stack-bakeoff-mt01/renders/blender_v1_ir.json');
  if (!fs.existsSync(realIrPath)) return;
  const ir = JSON.parse(fs.readFileSync(realIrPath, 'utf8'));
  const res = runEngineSpecificChecks({ engine: 'blender', geometryIrPayload: ir });
  assert.ok(
    res.defects.some((d) => d.code === 'STL_SUBJECT_CLIPPED_VIEWPORT' && String(d.entityA).includes('SegC')),
    `Expected real Blender v1 IR to catch SegC top-edge clip, got: ${JSON.stringify(res.defects)}`
  );
  assert.ok(
    res.defects.some((d) => d.code === 'BLENDER_PILLOW_SHADING_RISK'),
    `Expected real Blender v1 IR to catch SegA/B/C pillow shading, got: ${JSON.stringify(res.defects)}`
  );
});

test('ADV-7: Live hooked Three.js scanner catches REAL StackThreePbr top-edge clip inside headless Chromium', async () => {
  const projectDir = path.join(REPO_ROOT, 'artifacts/eval-v5-20261230/stack-bakeoff-mt01/project');
  if (!fs.existsSync(projectDir)) return;
  const scan = await scanProjectGeometryStl(projectDir, {
    entryRel: 'src/index.ts',
    compositionId: 'StackThreePbr',
    cacheDir: path.join(REPO_ROOT, 'artifacts/eval-v5-20261230/stack-bakeoff-mt01/_v5_three_hook_cache'),
    stride: 15,
    hookThree: true,
    floorY: 0.0,
  });
  assert.ok(scan.telemetry.threeActiveFrames > 0, `Expected hooked Three.js frames > 0, got: ${JSON.stringify(scan.telemetry)}`);
  assert.ok(
    scan.defects.some((d) => d.code === 'STL_SUBJECT_CLIPPED_VIEWPORT'),
    `Expected hooked Three.js scanner to catch real top-edge clip on StackThreePbr, got: ${JSON.stringify(scan.defects)}`
  );
});

// ---------------------------------------------------------------------------
// 7. Regression Tests for Review Findings: diffusion_hybrid Real Cache Schema & Task-Agnostic Blender Probe
// ---------------------------------------------------------------------------
test('ADV-8: diffusion_hybrid adapter audits real diffusion-tool.mjs byAssetKey schema (positive + negative controls)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-adv8-'));
  try {
    // 1. Clean real cache (byAssetKey, string level "L1"/"L2", ocrReport, alphaMetrics)
    const cleanCachePath = path.join(tmpDir, 'clean-cache.json');
    fs.writeFileSync(cleanCachePath, JSON.stringify({
      version: 'c2v-v5-asset-cache-v1',
      byAssetKey: {
        k1: { logicalId: 'bg_1', level: 'L1', ocrReport: { clean: true, leakedWords: [] }, alphaMetrics: null },
        k2: { logicalId: 'sprite_cat', level: 'L2', ocrReport: { clean: true, leakedWords: [] }, alphaMetrics: { transparentCoverage: 0.48, featheredEdgeRatio: 0.02 } },
      },
      byLogicalId: {},
    }));
    const cleanRes = runEngineSpecificChecks({ engine: 'diffusion_hybrid', diffusionCachePath: cleanCachePath, strictEngineChecks: true });
    assert.equal(cleanRes.defects.length, 0, `Clean diffusion cache should pass, got: ${JSON.stringify(cleanRes.defects)}`);
    assert.ok(cleanRes.notes.some((n) => n.includes('audited 2 cached asset record')), `Expected 2 audited records, got: ${JSON.stringify(cleanRes.notes)}`);

    // 2. Negative control: OCR text leak + L2 missing/out-of-range alphaMetrics MUST both be caught!
    const badCachePath = path.join(tmpDir, 'bad-cache.json');
    fs.writeFileSync(badCachePath, JSON.stringify({
      version: 'c2v-v5-asset-cache-v1',
      byAssetKey: {
        k1: { logicalId: 'leaked_bg', level: 'L3', ocrReport: { clean: false, leakedWords: [{ text: 'HELLO' }] }, alphaMetrics: null },
        k2: { logicalId: 'opaque_sprite', level: 'L2', ocrReport: { clean: true, leakedWords: [] }, alphaMetrics: { transparentCoverage: 0.0 } },
        k3: { logicalId: 'no_alpha_sprite', level: 'L2', ocrReport: { clean: true, leakedWords: [] }, alphaMetrics: null },
      },
    }));
    const badRes = runEngineSpecificChecks({ engine: 'diffusion_hybrid', diffusionCachePath: badCachePath, strictEngineChecks: true });
    assert.ok(badRes.defects.some((d) => d.code === 'ENGINE_DIFFUSION_TEXT_LEAK_RECORDED' && d.assetId === 'leaked_bg'));
    assert.equal(badRes.defects.filter((d) => d.code === 'ENGINE_DIFFUSION_ALPHA_IMPURE').length, 2);

    // 3. Empty cache under strictEngineChecks MUST fail closed!
    const emptyCachePath = path.join(tmpDir, 'empty-cache.json');
    fs.writeFileSync(emptyCachePath, JSON.stringify({ version: 'c2v-v5-asset-cache-v1', byAssetKey: {}, byLogicalId: {} }));
    const emptyRes = runEngineSpecificChecks({ engine: 'diffusion_hybrid', diffusionCachePath: emptyCachePath, strictEngineChecks: true });
    assert.ok(emptyRes.defects.some((d) => d.code === 'ENGINE_DIFFUSION_CACHE_EMPTY'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ADV-9: blender_ir_probe.py compiles cleanly and keeps generic subjects (Cube/Bridge/Clamp/Bolt) unexempted', () => {
  const probePath = path.join(REPO_ROOT, 'generation/v5/blender_ir_probe.py');
  execFileSync('python3', ['-m', 'py_compile', probePath]);
  const src = fs.readFileSync(probePath, 'utf8');
  const m = src.match(/GENERIC_ENV_NAME_RE\s*=\s*re\.compile\(\s*r"([^"]+)"/);
  assert.ok(m, 'Expected GENERIC_ENV_NAME_RE in blender_ir_probe.py');
  const re = new RegExp(m[1], 'i');
  for (const subjectName of ['Cube', 'Bridge_Arch', 'Clamp_Left', 'Bolt_M6', 'BottleCap', 'Ring_Gear', 'TableLamp']) {
    assert.equal(re.test(subjectName), false, `Generic subject "${subjectName}" must NOT be exempted as environment`);
  }
  for (const envName of ['Studio_Floor', 'Ground', 'SkyDome', 'Backdrop', 'Env_Grid']) {
    assert.equal(re.test(envName), true, `True studio environment "${envName}" should match GENERIC_ENV_NAME_RE`);
  }
  assert.ok(src.includes('scene.frame_set(f)'), 'blender_ir_probe.py must support native Blender scene.frame_set(f)');
});
