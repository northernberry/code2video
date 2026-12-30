// Code2Video v5 — Adversarial Regression Tests for ALL P0 / P1 / P2 Bugs Found by Carbon Audit
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { segmentVsBox } from './primitives/math-geom.mjs';
import { placeLabelAvoid, solveTwoBoneIK } from './primitives/layout-ik.mjs';
import { buildLocalitySpec, createRippleTimeline, editRippleSection } from './primitives/ripple-clock.mjs';
import { mixStemsWithSidechain } from './primitives/audio-stems.mjs';
import { analyzeAudioStems } from './audio-signal.mjs';
import { analyzeTemporalSignal } from './temporal-signal.mjs';
import { evaluateFrameGeometryStl } from './geometry-stl.mjs';
import { evaluateLexicographicGate } from './v2-blind-pack.mjs';
import { encodePngRgba } from './diffusion-tool.mjs';
import { resolveMediaTools } from './media-utils.mjs';

const CLI = resolve(fileURLToPath(new URL('./cli.mjs', import.meta.url)));
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_SAMPLE_MP4 = join(REPO_ROOT, 'artifacts/eval-v5-20261230/step2-closed-loop/W0063/final_v5.mp4');

function ensureSampleMp4(tmpDir) {
  if (existsSync(DEFAULT_SAMPLE_MP4)) return DEFAULT_SAMPLE_MP4;
  const framesDir = join(tmpDir, 'sample_frames');
  mkdirSync(framesDir, { recursive: true });
  const w = 160, h = 90;
  for (let f = 0; f < 15; f++) {
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = (30 + ((x + f * 3) % 120)) & 255;
        rgba[i + 1] = (50 + ((y * 2) % 120)) & 255;
        rgba[i + 2] = 110;
        rgba[i + 3] = 255;
      }
    }
    writeFileSync(join(framesDir, `f_${String(f).padStart(4, '0')}.png`), encodePngRgba(w, h, rgba));
  }
  const mp4Path = join(tmpDir, 'synthetic_sample.mp4');
  const { ffmpeg, env } = resolveMediaTools();
  execFileSync(ffmpeg, [
    '-y', '-v', 'error', '-framerate', '15',
    '-i', join(framesDir, 'f_%04d.png'),
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4Path,
  ], { env });
  return mp4Path;
}

test('P0-1: CLI enforces Tier-2 exit code and fails closed on missing/malformed/uppercase V2 audit', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'c2v-p01-'));
  try {
    const sampleMp4 = ensureSampleMp4(tmp);
    // Uppercase severity & malformed defects in evaluateLexicographicGate
    const s1Clean = { temporal: { defects: [] }, audio: { defects: [] }, geometry: { defects: [] } };
    assert.equal(evaluateLexicographicGate(s1Clean, { defects: [{ severity: 'CRITICAL', description: 'boom' }] }).passed, false);
    assert.equal(evaluateLexicographicGate(s1Clean, { overallVerdict: 'needs_fix', defects: [] }).passed, false);
    assert.equal(evaluateLexicographicGate(s1Clean, { overallVerdict: 'pass' }).passed, false);

    // Real CLI test: failing v2-audit.json MUST exit 1 even when Tier 1 passes!
    const badAudit = join(tmp, 'bad-v2.json');
    writeFileSync(badAudit, JSON.stringify({ overallVerdict: 'needs_fix', defects: [{ severity: 'MAJOR', description: 'test fail' }] }));
    const rFail = spawnSync(process.execPath, [CLI, 'verify-video', '--mp4', sampleMp4, '--v2-audit', badAudit, '--no-pack'], { encoding: 'utf8' });
    assert.equal(rFail.status, 1, `Expected exit 1 on failing v2-audit, got ${rFail.status}: ${rFail.stdout}`);

    // Real CLI test: non-existent --v2-audit path MUST fail closed (exit 2)
    const rMissing = spawnSync(process.execPath, [CLI, 'verify-video', '--mp4', sampleMp4, '--v2-audit', join(tmp, 'nonexistent.json'), '--no-pack'], { encoding: 'utf8' });
    assert.notEqual(rMissing.status, 0, 'Missing --v2-audit file must never exit 0');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-2: Real CLI diffusion-check -> diffusion-register -> diffusion-check hits cache on identical raw spec.json', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'c2v-p02-'));
  try {
    const cacheDir = join(tmp, 'cache');
    const specPath = join(tmp, 'spec.json');
    const imgPath = join(tmp, 'art.png');
    const rgba = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < 64 * 64; i++) { rgba[i * 4] = 80; rgba[i * 4 + 1] = 120; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255; }
    writeFileSync(imgPath, encodePngRgba(64, 64, rgba));
    writeFileSync(specPath, JSON.stringify({ logicalId: 'bg1', level: 'L1', prompt: 'Blue watercolor wash', seed: 7 }));

    const r1 = spawnSync(process.execPath, [CLI, 'diffusion-check', '--cache', cacheDir, '--spec', specPath], { encoding: 'utf8' });
    assert.equal(r1.status, 10, `First check should miss (exit 10), got ${r1.status}: ${r1.stderr}`);

    const rReg = spawnSync(process.execPath, [CLI, 'diffusion-register', '--cache', cacheDir, '--spec', specPath, '--image', imgPath], { encoding: 'utf8' });
    assert.equal(rReg.status, 0, `Register should succeed, got ${rReg.status}: ${rReg.stderr}`);

    const r2 = spawnSync(process.execPath, [CLI, 'diffusion-check', '--cache', cacheDir, '--spec', specPath], { encoding: 'utf8' });
    assert.equal(r2.status, 0, `Second check on same raw spec.json MUST hit cache (exit 0), got ${r2.status}: ${r2.stdout}`);
    assert.equal(JSON.parse(r2.stdout).cacheHit, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-3 & P2-1: Exact segmentVsBox distance, polygon-interior rejection in placeLabelAvoid, and extreme-ratio solveTwoBoneIK', () => {
  // Long horizontal beam at y=300 (strokeWidth=2 -> halfSw=1), box top at y=303 -> exact clearance is 2.0px (was 199px!)
  const r = segmentVsBox([0, 300], [1920, 300], [200, 303, 100, 24], 2);
  assert.equal(r.intersects, false);
  assert.ok(Math.abs(r.marginPx - 2.0) < 1e-6, `Expected exact 2.0px clearance, got ${r.marginPx}`);

  // Large solid polygon obstacle covering [400..800, 400..800]; anchor at (600, 600) must NOT place label inside polygon!
  const bigPoly = [[400, 400], [800, 400], [800, 800], [400, 800]];
  const placed = placeLabelAvoid([600, 600], [60, 24], [{ polygon: bigPoly }], { width: 1920, height: 1080 }, { minRadius: 30, maxRadius: 260, radiiSteps: 8 });
  assert.ok(placed.marginPx >= 0, `Label must clear solid polygon interior, got margin=${placed.marginPx} at ${JSON.stringify(placed.box)}`);

  // Extreme asymmetric bone ratio len1=100, len2=1 must satisfy triangle inequality without stretching len2!
  const ik = solveTwoBoneIK([0, 0], [500, 0], 100, 1, 1);
  assert.ok(Math.abs(ik.lengths.upper - 100) < 0.05);
  assert.ok(Math.abs(ik.lengths.lower - 1) < 0.05);
  assert.throws(() => solveTwoBoneIK([0, 0], [10, 10], 0, 50));
});

test('P1-1 & P1-2: Audio stem unequal lengths, mute voice detection, finite SNR, ASR defect wiring, and limiter-exact stem sum', () => {
  const sr = 48000;
  // Unequal lengths (voice 2s, nonVoice 1s) must not crash + well-ducked voice reports finite SNR (not null!)
  const vL = new Float32Array(sr * 2);
  const vR = new Float32Array(sr * 2);
  for (let i = Math.floor(0.2 * sr); i < Math.floor(1.8 * sr); i++) {
    vL[i] = vR[i] = 0.14 * Math.sin((2 * Math.PI * 900 * i) / sr);
  }
  const resDucked = analyzeAudioStems({
    sampleRate: sr,
    voice: { left: vL, right: vR, sampleRate: sr },
    nonVoice: { left: new Float32Array(sr), right: new Float32Array(sr), sampleRate: sr },
    narrations: [{ id: 'n1', startSec: 0.2, endSec: 1.8, text: 'hello world' }],
  });
  assert.equal(resDucked.defects.length, 0);
  assert.ok(typeof resDucked.worstSpeechBandSnrDb === 'number' && resDucked.worstSpeechBandSnrDb >= 50);

  // Silent voice stem with declared narration MUST emit AUDIO_MISSING_SPEECH!
  const resMute = analyzeAudioStems({
    sampleRate: sr,
    voice: { left: new Float32Array(sr), right: new Float32Array(sr), sampleRate: sr },
    nonVoice: { left: new Float32Array(sr), right: new Float32Array(sr), sampleRate: sr },
    narrations: [{ id: 'n1', startSec: 0.1, endSec: 0.8, text: 'should speak' }],
  });
  assert.ok(resMute.defects.some((d) => d.code === 'AUDIO_MISSING_SPEECH'));

  // ASR WER failure wired into Tier-1 defects
  const resAsr = analyzeAudioStems(
    {
      sampleRate: sr,
      voice: { left: vL, right: vR, sampleRate: sr },
      nonVoice: { left: new Float32Array(sr * 2), right: new Float32Array(sr * 2), sampleRate: sr },
      narrations: [{ id: 'n1', startSec: 0.2, endSec: 1.8, text: 'segment A remains flat' }],
    },
    { asrTranscript: 'segment uh remains flat' }
  );
  assert.ok(resAsr.defects.some((d) => d.code === 'AUDIO_ASR_WER_EXCEEDED'));

  // Limiter-exact stem sum + empty looped BGM NaN guard
  const loud = new Float32Array(sr);
  for (let i = 0; i < sr; i++) loud[i] = 0.8 * Math.sin((2 * Math.PI * 800 * i) / sr);
  const mixed = mixStemsWithSidechain({
    voiceClips: [{ id: 'v', startSec: 0, gainDb: 12, pcm: { left: loud, right: loud, sampleRate: sr } }],
    sfxClips: [{ id: 's', startSec: 0, gainDb: 0, pcm: { left: loud, right: loud, sampleRate: sr } }],
    bgmClips: [{ id: 'empty', loop: true, pcm: { left: new Float32Array(0), right: new Float32Array(0), sampleRate: sr } }],
    durationSec: 1.0,
    targetLufs: -12,
  });
  let maxErr = 0;
  for (let i = 0; i < sr; i++) {
    assert.ok(!Number.isNaN(mixed.bgm.left[i]), 'empty looped BGM must never produce NaN');
    const sum = mixed.voice.left[i] + mixed.sfx.left[i] + mixed.bgm.left[i];
    maxErr = Math.max(maxErr, Math.abs(sum - mixed.master.left[i]));
  }
  assert.ok(maxErr < 1e-4, `Stem sum must match limited master identically (maxErr=${maxErr})`);
});

test('P1-3 & P1-4: Foreground opaque cover emits STL_TEXT_OCCLUDED; 60fps 17f white flash & strobing flicker caught', () => {
  // Foreground opaque rect (zIndex 20 > text zIndex 10) covering 100% of text MUST trigger STL_TEXT_OCCLUDED!
  const occ = evaluateFrameGeometryStl({
    frame: 10, timeSec: 0.33, width: 1920, height: 1080,
    texts: [{ text: 'Hidden Label', box: [400, 300, 120, 24], zIndex: 10 }],
    shapes: [{ tag: 'rect', label: 'cover_box', box: [380, 280, 160, 64], polygon: [[380,280],[540,280],[540,344],[380,344]], fillAlpha: 1.0, zIndex: 20, isBackground: false }],
  });
  assert.ok(occ.findings.some((f) => f.code === 'STL_TEXT_OCCLUDED'), `Must catch foreground text occlusion: ${JSON.stringify(occ.findings)}`);

  // 60fps 17-frame white flash (used to self-blind hardcoded 6..18 neighborhood!)
  const w = 32, h = 18, fb = w * h * 3, N = 180;
  const buf = Buffer.alloc(N * fb);
  for (let f = 0; f < N; f++) {
    const base = f * fb;
    if (f >= 80 && f <= 96) {
      buf.fill(253, base, base + fb);
    } else {
      for (let p = 0; p < w * h; p++) {
        const stripe = ((p % w) % 4 < 2) ^ (Math.floor(p / w) % 4 < 2);
        buf[base + p * 3] = buf[base + p * 3 + 1] = buf[base + p * 3 + 2] = stripe ? 60 : 180;
      }
    }
  }
  const r60 = analyzeTemporalSignal({ width: w, height: h, fps: 60, frameCount: N, frameBytes: fb, data: buf });
  assert.ok(r60.defects.some((d) => d.code === 'FLASH_WHITE_VOID'), `Must catch 17-frame 60fps flash: ${JSON.stringify(r60.defects)}`);

  // High-frequency strobing flicker at 30fps
  const N2 = 90;
  const buf2 = Buffer.alloc(N2 * fb);
  for (let f = 0; f < N2; f++) {
    const base = f * fb;
    const v = f >= 30 && f <= 50 ? (f % 2 === 0 ? 40 : 210) : 120;
    buf2.fill(v, base, base + fb);
  }
  const rFlick = analyzeTemporalSignal({ width: w, height: h, fps: 30, frameCount: N2, frameBytes: fb, data: buf2 });
  assert.ok(rFlick.defects.some((d) => d.code === 'HIGH_FREQ_FLICKER'), `Must catch strobing flicker: ${JSON.stringify(rFlick.defects)}`);
});

test('P1-5: ripple-clock buildLocalitySpec trims by MAX overlap across edited turns', () => {
  const t1 = createRippleTimeline([
    { id: 's1', durationSec: 4.0 },
    { id: 's2', durationSec: 4.0, overlapInFrames: 6 },
  ], { fps: 30 });
  const t2 = editRippleSection(t1, 's2', { overlapInFrames: 24 });
  const loc = buildLocalitySpec(t1, t2, ['s2']);
  // s1's outgoing trim MUST use max(6, 24) = 24 frames (0.8s) -> end at 3.2s, NOT 3.8s!
  assert.ok(Math.abs(loc.untouchedSections[0].prevEndSec - 3.2) < 1e-3, `Expected 3.2s trimmed end, got ${loc.untouchedSections[0].prevEndSec}`);
});
