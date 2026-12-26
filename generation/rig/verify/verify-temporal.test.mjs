// Positive + adversarial negative test suite for Step 1:
// Unified V1-Temporal Signal Continuity Verifier + V2-AV Short-Clip Pack & Audit Schema + V3 Routing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { execFf } from '../../../src/ffbin.mjs';
import { probeMedia } from '../../../src/media.mjs';
import { extractTemporalContext, verifyV1Temporal } from './v1-whitebox.mjs';
import {
  buildV2AudiovisualPackFromMedia,
  validateVisualAudit,
} from './v2-visual-pack.mjs';
import { prepareL3RepairPacket } from './v3-repair.mjs';

// Minimal deterministic RGB PNG encoder for synthetic video generation (0 deps)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const tBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([tBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodeRgbPng(w, h, rgb) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = w * 3;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderSyntheticMp4(dir, name, frameCount, drawFrame) {
  const w = 96;
  const h = 54;
  const framesDir = join(dir, `${name}_frames`);
  mkdirSync(framesDir, { recursive: true });
  for (let f = 0; f < frameCount; f++) {
    const rgb = Buffer.alloc(w * h * 3);
    drawFrame(f, w, h, rgb);
    writeFileSync(join(framesDir, `f${String(f + 1).padStart(4, '0')}.png`), encodeRgbPng(w, h, rgb));
  }
  const outMp4 = join(dir, `${name}.mp4`);
  execFf('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-framerate',
    '30',
    '-i',
    join(framesDir, 'f%04d.png'),
    '-c:v',
    'libx264',
    '-crf',
    '14',
    '-pix_fmt',
    'yuv420p',
    outMp4,
  ]);
  return outMp4;
}

function paintBar(rgb, w, h, x0, x1, bg, fg) {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      const inBar = x >= x0 && x < x1 && y >= 10 && y < h - 10;
      const col = inBar ? fg : bg;
      rgb[idx] = col[0];
      rgb[idx + 1] = col[1];
      rgb[idx + 2] = col[2];
    }
  }
}

test('P1 + N1 + N2 + N3: V1-Temporal unified continuity verifier (smooth/cut pass vs flicker, 2f-flash, step-jitter, frozen AV event)', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'c2v-temporal-test-'));
  try {
    // P1: Smooth continuous sweep + 1 legitimate declared hard cut at f=30 + real visual impact color shift at AV event f=45
    const cleanMp4 = renderSyntheticMp4(tmp, 'clean', 60, (f, w, h, rgb) => {
      const bg = f < 30 ? [20, 30, 50] : [55, 25, 35];
      const fg = f < 30 ? [220, 180, 60] : f >= 45 ? [245, 235, 110] : [80, 220, 190];
      const cx = Math.round(10 + (Math.min(f, 45) / 59) * 60);
      paintBar(rgb, w, h, cx, cx + 18, bg, fg);
    });
    const cleanRes = await verifyV1Temporal(cleanMp4, {
      fps: 30,
      declaredFrames: [0, 30, 45, 60],
      declaredEventFrames: [45],
      dynamicAvEvents: [{ eventId: 'ev_hit', frame: 45, cueIds: ['cue_hit'] }],
    });
    assert.equal(cleanRes.ok, true, `Clean video should pass: ${JSON.stringify(cleanRes.diagnostics)}`);
    assert.equal(cleanRes.flickerCount, 0);
    assert.equal(cleanRes.stepJitterCount, 0);
    assert.equal(cleanRes.avEventResponses.length, 1);
    assert.equal(cleanRes.avEventResponses[0].responsive, true);

    // N1: 1-frame white corruption at f=18 AND 2-frame black flash at f=38..39
    const flashMp4 = renderSyntheticMp4(tmp, 'flash', 60, (f, w, h, rgb) => {
      if (f === 18) {
        rgb.fill(245);
        return;
      }
      if (f === 38 || f === 39) {
        rgb.fill(0);
        return;
      }
      const cx = Math.round(10 + (f / 59) * 60);
      paintBar(rgb, w, h, cx, cx + 18, [25, 35, 55], [220, 175, 55]);
    });
    const flashRes = await verifyV1Temporal(flashMp4, { fps: 30 });
    assert.equal(flashRes.ok, false);
    assert.equal(flashRes.flickerCount, 2, `Expected 1-frame + 2-frame transient spikes, got ${JSON.stringify(flashRes.flickers)}`);
    assert.ok(flashRes.flickers.some(x => x.frame === 18 && x.span === 1));
    assert.ok(flashRes.flickers.some(x => x.frame === 38 && x.span === 2));
    assert.ok(flashRes.diagnostics.some(d => d.code === 'V1B_VIDEO_FLICKER'));

    // N2: Quantized step-jitter (jumps every 6 frames: f=12, 18, 24, 30, 36, 42; quiet in between)
    const jitterMp4 = renderSyntheticMp4(tmp, 'jitter', 60, (f, w, h, rgb) => {
      const step = Math.floor(f / 6);
      const cx = 6 + step * 8;
      paintBar(rgb, w, h, cx, cx + 22, [20, 28, 44], [240, 200, 70]);
    });
    const jitterRes = await verifyV1Temporal(jitterMp4, { fps: 30 });
    assert.equal(jitterRes.ok, false);
    assert.equal(jitterRes.flickerCount, 0, 'Step jitter must NOT be misclassified as flicker');
    assert.ok(jitterRes.stepJitterCount >= 1, `Expected stepJitterCluster, got ${JSON.stringify(jitterRes)}`);
    assert.ok(jitterRes.diagnostics.some(d => d.code === 'V1B_TEMPORAL_STEP_JITTER'));

    // N3: Frozen frames around a declared dynamic AV impact event at f=26
    const frozenMp4 = renderSyntheticMp4(tmp, 'frozen', 50, (f, w, h, rgb) => {
      paintBar(rgb, w, h, 30, 54, [24, 32, 48], [220, 160, 50]);
    });
    const frozenRes = await verifyV1Temporal(frozenMp4, {
      fps: 30,
      dynamicAvEvents: [{ eventId: 'ev_strike', frame: 26, cueIds: ['cue_bell'] }],
    });
    assert.equal(frozenRes.ok, false);
    assert.equal(frozenRes.avEventResponses[0].responsive, false);
    assert.ok(frozenRes.diagnostics.some(d => d.code === 'V1B_AV_EVENT_FROZEN_VISUAL'));

    // N3b (Carbon P0-1): Uniform camera-panning background with frozen target at f=25 MUST STILL catch V1B_AV_EVENT_FROZEN_VISUAL!
    const panFrozenMp4 = renderSyntheticMp4(tmp, 'pan_frozen', 50, (f, w, h, rgb) => {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 3;
          const v = Math.round(127 + 90 * Math.sin(((x + f * 0.6) / w) * Math.PI * 4));
          rgb[idx] = v;
          rgb[idx + 1] = Math.round(v * 0.85);
          rgb[idx + 2] = Math.round(255 - v * 0.5);
        }
      }
    });
    const panFrozenRes = await verifyV1Temporal(panFrozenMp4, {
      fps: 30,
      dynamicAvEvents: [{ eventId: 'ev_frozen_pan', frame: 25, cueIds: ['cue_bell'] }],
    });
    assert.equal(panFrozenRes.ok, false, 'Uniform pan with no visual event innovation MUST fail V1B_AV_EVENT_FROZEN_VISUAL');
    assert.equal(panFrozenRes.avEventResponses[0].movingCamera, true);
    assert.equal(panFrozenRes.avEventResponses[0].responsive, false);
    assert.ok(panFrozenRes.diagnostics.some(d => d.code === 'V1B_AV_EVENT_FROZEN_VISUAL'));

    // P1-3 FP-1: 4 staggered UI cards popping into 4 disjoint spatial tiles at f=10, 20, 30, 40 MUST PASS (0 step jitter)!
    const staggeredCardsMp4 = renderSyntheticMp4(tmp, 'staggered_cards', 55, (f, w, h, rgb) => {
      for (let i = 0; i < w * h; i++) {
        rgb[i * 3] = 18; rgb[i * 3 + 1] = 24; rgb[i * 3 + 2] = 36;
      }
      const rects = [
        { showAt: 10, x0: 2, x1: 22, y0: 2, y1: 16, col: [230, 190, 70] },
        { showAt: 20, x0: 26, x1: 46, y0: 2, y1: 16, col: [70, 220, 180] },
        { showAt: 30, x0: 50, x1: 70, y0: 2, y1: 16, col: [110, 160, 240] },
        { showAt: 40, x0: 74, x1: 94, y0: 2, y1: 16, col: [240, 110, 130] },
      ];
      for (const r of rects) {
        if (f < r.showAt) continue;
        for (let y = r.y0; y < r.y1; y++) {
          for (let x = r.x0; x < r.x1; x++) {
            const idx = (y * w + x) * 3;
            rgb[idx] = r.col[0]; rgb[idx + 1] = r.col[1]; rgb[idx + 2] = r.col[2];
          }
        }
      }
    });
    const stagRes = await verifyV1Temporal(staggeredCardsMp4, { fps: 30 });
    assert.equal(stagRes.ok, true, `Staggered disjoint UI cards should NOT trigger step jitter: ${JSON.stringify(stagRes.diagnostics)}`);
    assert.equal(stagRes.stepJitterCount, 0);

    // P1-3 FP-2: Deliberate 1-frame impact flash strictly on declaredEventFrames:[25] MUST PASS!
    const impactFlashMp4 = renderSyntheticMp4(tmp, 'impact_flash', 50, (f, w, h, rgb) => {
      if (f === 25) { rgb.fill(245); return; }
      paintBar(rgb, w, h, 10 + f, 28 + f, [20, 28, 44], [220, 175, 55]);
    });
    const impactRes = await verifyV1Temporal(impactFlashMp4, { fps: 30, declaredFrames: [25], declaredEventFrames: [25] });
    assert.equal(impactRes.ok, true, `Declared event 1-frame impact flash should be exempted: ${JSON.stringify(impactRes.diagnostics)}`);
    assert.equal(impactRes.flickerCount, 0);

    // P1-3 FN-1c: Localized card (~280x160 in 1080p -> 14x8 in 96x54; global MAD < 5.0!) 1-frame drop MUST be caught by tile flicker check!
    const localDropMp4 = renderSyntheticMp4(tmp, 'local_drop', 45, (f, w, h, rgb) => {
      for (let i = 0; i < w * h; i++) {
        rgb[i * 3] = 16; rgb[i * 3 + 1] = 22; rgb[i * 3 + 2] = 34;
      }
      if (f !== 20) {
        for (let y = 4; y < 12; y++) {
          for (let x = 4; x < 18; x++) {
            const idx = (y * w + x) * 3;
            rgb[idx] = 245; rgb[idx + 1] = 245; rgb[idx + 2] = 245;
          }
        }
      }
    });
    const localDropRes = await verifyV1Temporal(localDropMp4, { fps: 30 });
    assert.equal(localDropRes.ok, false, 'Localized 1-frame card drop MUST be caught');
    assert.ok(localDropRes.flickers.some(x => x.frame === 20 && x.scope.startsWith('tile:')));

    // P1-3 FN-1a: Localized quantized jitter (~240x200 box jumping inside same tile every 6f) MUST be caught!
    const localJitterMp4 = renderSyntheticMp4(tmp, 'local_jitter', 55, (f, w, h, rgb) => {
      for (let i = 0; i < w * h; i++) {
        rgb[i * 3] = 16; rgb[i * 3 + 1] = 22; rgb[i * 3 + 2] = 34;
      }
      const step = Math.floor(f / 6);
      const bx = 2 + (step % 2) * 10;
      for (let y = 2; y < 16; y++) {
        for (let x = bx; x < bx + 12; x++) {
          const idx = (y * w + x) * 3;
          rgb[idx] = 240; rgb[idx + 1] = 200; rgb[idx + 2] = 60;
        }
      }
    });
    const localJitterRes = await verifyV1Temporal(localJitterMp4, { fps: 30 });
    assert.equal(localJitterRes.ok, false, 'Localized quantized box jitter MUST be caught');
    assert.ok(localJitterRes.stepJitterCount >= 1);

    // P1-3 FN-1b: 20fps 3:2 cadence freeze stutter (move, move, freeze) MUST be caught!
    const cadenceMp4 = renderSyntheticMp4(tmp, 'cadence_stutter', 60, (f, w, h, rgb) => {
      const effectiveF = f - Math.floor(f / 3); // duplicates every 3rd frame!
      const cx = Math.round(6 + effectiveF * 1.4);
      paintBar(rgb, w, h, cx, cx + 24, [20, 28, 44], [240, 195, 65]);
    });
    const cadenceRes = await verifyV1Temporal(cadenceMp4, { fps: 30 });
    assert.equal(cadenceRes.ok, false, '20fps 3:2 cadence freeze stutter MUST be caught');
    assert.ok(cadenceRes.stepJitterClusters.some(c => c.kind === 'cadence_freeze_stutter'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('P2 + N4: V2-AV clip pack anti-circularity, av_guided schema validation, and V3 L2_audio / temporal routing', async () => {
  const gearProj = join(process.cwd(), 'artifacts/three-demo-gearlab-20261226/v2/project');
  const gearMp4 = join(process.cwd(), 'artifacts/three-demo-gearlab-20261226/final/T3D_GEAR_LAB-final.mp4');
  if (!existsSync(gearProj) || !existsSync(gearMp4)) {
    return; // Skip gracefully if local showcase artifact is absent
  }

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-v2av-test-'));
  try {
    const built = buildV2AudiovisualPackFromMedia(gearProj, gearMp4, tmp, { maxBeatClipSec: 6.5 });
    assert.equal(built.ok, true);
    assert.ok(built.clipCount >= 5, `Expected >=4 beat clips + >=1 dynamic focus clip, got ${built.clipCount}`);

    const manifestRaw = readFileSync(built.manifestPath, 'utf8');
    // Strict anti-circularity: zero Scene.jsx code or rigPlan relation formulas in manifest.json
    assert.equal(manifestRaw.includes('RigThreeStage'), false);
    assert.equal(manifestRaw.includes('rel_couple_'), false);

    // Verify sliced clips are real playable H.264 + 48kHz stereo MP4s
    const firstClip = built.manifest.evidence.avGuided.clips[0];
    const focusClip = built.manifest.evidence.avGuided.clips.find(c => c.kind === 'focus');
    assert.ok(firstClip && existsSync(join(tmp, firstClip.path)));
    assert.ok(focusClip && existsSync(join(tmp, focusClip.path)));
    const p = probeMedia(join(tmp, firstClip.path));
    assert.ok(p.streams.some(s => s.codec_type === 'video'));
    assert.ok(p.streams.some(s => s.codec_type === 'audio' && Number(s.sample_rate) === 48000));

    // P2: Valid av_guided audit citing evidenceClip + timeRangeSec + motion_continuity / av_sync + L2_audio
    const validAudit = {
      mode: 'av_guided',
      verdict: 'fail',
      bindingIdentityCheck: [],
      issues: [
        {
          id: 'AV-1',
          severity: 'major',
          category: 'av_sync',
          sourceAuthority: 'brief',
          targetIds: ['chime_bell'],
          frames: [352],
          evidenceClip: focusClip.path,
          timeRangeSec: [0.8, 1.4],
          observation: 'Narration mispronounces an English numeral in Mandarin right before the bell rings.',
          expected: 'Narration should deliver clean pure-English pronunciation synced to the bell strike.',
          suspectedLayer: 'L2_audio',
        },
      ],
    };
    const okCheck = validateVisualAudit(validAudit, { manifest: built.manifest });
    assert.equal(okCheck.ok, true, `Valid av_guided report rejected: ${JSON.stringify(okCheck.errors)}`);

    // N4a: Reject unknown evidenceClip, inverted timeRangeSec, and missing evidence
    const badAudit = {
      mode: 'av_guided',
      verdict: 'fail',
      bindingIdentityCheck: [],
      issues: [
        {
          id: 'BAD-1',
          severity: 'major',
          category: 'motion_continuity',
          sourceAuthority: 'visual_coherence',
          targetIds: ['gear_output'],
          frames: [100],
          evidenceClip: 'clips/nonexistent.mp4',
          timeRangeSec: [4.0, 1.0],
          observation: 'Camera motion steps visibly during slow zoom.',
          expected: 'Camera motion should be smooth across frames.',
          suspectedLayer: 'L3_drawing',
        },
      ],
    };
    const badCheck = validateVisualAudit(badAudit, { manifest: built.manifest });
    assert.equal(badCheck.ok, false);
    assert.ok(badCheck.errors.some(e => e.code === 'V2_AUDIT_UNKNOWN_CLIP'));
    assert.ok(badCheck.errors.some(e => e.code === 'V2_AUDIT_UNLOCATED_ISSUE'));

    // N4b: V3 triage escalates major L2_audio upstream AND routes V1B_TEMPORAL_STEP_JITTER to L3
    const pktAudio = prepareL3RepairPacket(gearProj, null, validAudit);
    assert.equal(pktAudio.routingDecision, 'escalate_upstream');
    assert.equal(pktAudio.escalated[0].suspectedLayer, 'L2_audio');
    assert.equal(pktAudio.escalated[0].evidenceClip, focusClip.path);

    const pktJitter = prepareL3RepairPacket(
      gearProj,
      {
        videoCheck: {
          diagnostics: [
            {
              code: 'V1B_TEMPORAL_STEP_JITTER',
              severity: 'major',
              layer: 'L3_drawing',
              message: 'Synthetic jitter diagnostic',
            },
          ],
        },
      },
      null
    );
    assert.equal(pktJitter.routingDecision, 'repair_l3');
    assert.equal(pktJitter.l3Issues.v1Diagnostics[0].code, 'V1B_TEMPORAL_STEP_JITTER');

    // N4c (Carbon P1-1): L2_relation V1_DOM_CAMERA_FRUSTUM_CLIP & audioCounterfactual failures MUST escalate upstream,
    // AND passing manifest rejects forged evidenceClip inside V3!
    const pktCamClip = prepareL3RepairPacket(
      gearProj,
      {
        dom: {
          diagnostics: [
            {
              code: 'V1_DOM_CAMERA_FRUSTUM_CLIP',
              severity: 'major',
              layer: 'L2_relation',
              message: 'Declarative camera clipped keepInFrame entity',
            },
          ],
        },
      },
      null
    );
    assert.equal(pktCamClip.routingDecision, 'escalate_upstream');
    assert.equal(pktCamClip.escalated[0].code, 'V1_DOM_CAMERA_FRUSTUM_CLIP');

    const pktAudCf = prepareL3RepairPacket(
      gearProj,
      {
        audioCounterfactual: {
          diagnostics: [
            {
              code: 'V1_AUDIO_COUNTERFACTUAL_DECOUPLED',
              severity: 'critical',
              layer: 'L2_audio',
              message: 'Audio cue decoupled from dynamic contact event',
            },
          ],
        },
      },
      null
    );
    assert.equal(pktAudCf.routingDecision, 'escalate_upstream');
    assert.equal(pktAudCf.escalated[0].code, 'V1_AUDIO_COUNTERFACTUAL_DECOUPLED');

    assert.throws(
      () => prepareL3RepairPacket(gearProj, null, badAudit, { manifest: built.manifest }),
      err => err.code === 'V3_INVALID_V2_AUDIT'
    );

    // P0-1a: extractTemporalContext unwraps receiptOnly direction.json and recomputes dynamicAvEvents!
    const gearDir = JSON.parse(readFileSync(join(gearProj, 'direction.json'), 'utf8'));
    const tCtx = extractTemporalContext(gearDir);
    assert.ok(tCtx.dynamicAvEvents.length >= 1, `Expected dynamicAvEvents from receiptOnly direction.json, got ${JSON.stringify(tCtx)}`);
    assert.ok(tCtx.declaredEventFrames.includes(352), `Expected independently recomputed event frame 352`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('P3: Real archived 5-MP4 historical calibration for V1-Temporal (recall on W0448-B2 jitter & D0112 flicker; 0 FP on clean finals)', async () => {
  const BASE = join(process.cwd(), 'artifacts');
  const w0448B2 = join(BASE, 'helium-eval-20261224/W0448/arm-b2-l1director/final/W0448-arm-b2-final.mp4');
  const w0448B1 = join(BASE, 'helium-eval-20261224/W0448/arm-b1-l3only/final/W0448-arm-b1-final.mp4');
  const d0112Flicker = join(BASE, 'audio-e2e-d0112-helium-20261225/final/D0112-prev-zh-flicker.mp4');
  const d0112Final = join(BASE, 'audio-e2e-d0112-helium-20261225/final/D0112-final.mp4');
  const gearFinal = join(BASE, 'three-demo-gearlab-20261226/final/T3D_GEAR_LAB-final.mp4');

  if (![w0448B2, w0448B1, d0112Flicker, d0112Final, gearFinal].every(existsSync)) {
    return; // Skip gracefully outside local archive
  }

  const rJitter = await verifyV1Temporal(w0448B2, { fps: 30 });
  assert.equal(rJitter.ok, false);
  assert.ok(rJitter.stepJitterCount >= 1, `Expected W0448-B2 zoom step-jitter detection`);
  assert.ok(rJitter.stepJitterClusters.some(c => c.startFrame <= 456 && c.endFrame >= 475));

  const rFlicker = await verifyV1Temporal(d0112Flicker, { fps: 30 });
  assert.equal(rFlicker.ok, false);
  assert.ok(rFlicker.flickerCount >= 3);
  for (const f of [654, 668, 671]) {
    assert.ok(rFlicker.flickers.some(x => x.frame === f), `Expected flicker at f=${f}`);
  }

  for (const [label, path, dirPath] of [
    ['W0448-B1', w0448B1, null],
    ['D0112-final', d0112Final, null],
    ['T3D_GEAR_LAB-final', gearFinal, join(BASE, 'three-demo-gearlab-20261226/v2/project/direction.json')],
    ['T3D_ROBOT_CELL-final', join(BASE, 'three-3d-robotcell-20261226/final/T3D_ROBOT_CELL-final.mp4'), join(BASE, 'three-3d-robotcell-20261226/v0/project/direction.json')],
  ]) {
    if (!existsSync(path)) continue;
    const ctx = dirPath && existsSync(dirPath) ? extractTemporalContext(JSON.parse(readFileSync(dirPath, 'utf8'))) : {};
    const res = await verifyV1Temporal(path, { fps: 30, ...ctx });
    assert.equal(res.ok, true, `${label} should pass temporal + AV event response checks, got ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.flickerCount, 0);
    assert.equal(res.stepJitterCount, 0);
    if (ctx.dynamicAvEvents?.length) {
      assert.equal(res.avEventResponses.length, ctx.dynamicAvEvents.length);
      assert.ok(res.avEventResponses.every(r => r.responsive === true), `${label} dynamic AV events must all respond`);
    }
  }
});
