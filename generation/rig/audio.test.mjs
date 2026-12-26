// Comprehensive positive + adversarial negative test suite for Code2Video Audio Track Binding (v0.3).
// Covers:
//   - src/ffbin.mjs isolated child-env resolution (zero global process.env mutation)
//   - Pluggable audio asset resolver (synth, tts/mock, canonical 48kHz stereo WAV, ffprobe ticks)
//   - Bidirectional L1 <-> L2 causality (aud_* anchors driving visuals + on_contact driving SFX + auto-ducked BGM)
//   - V1-A offline integrity (9 hashes, cross-V8 ±1 LSB fallback, AST firewall, Chrome unfiltered all-frame clearance, Node audiovisual counterfactual)
//   - V1-B final rendered WAV & H264+AAC MP4 per-channel stereo cross-correlation, SNR, clipping, silence, and 4-signal mixed AAC calibration
//   - V3 byte-lock protection of public/audio/* and rig-audio.js
//   - 12+ adversarial negative tests

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { digest } from '../../src/contracts.mjs';
import { execFf, resolveFfBinary } from '../../src/ffbin.mjs';
import {
  CANONICAL_SAMPLE_RATE,
  decodeWavPcm16,
  encodeStereoWav16,
  measureCanonicalWav,
  resolveAudioManifest,
  resolveKokoroConfig,
  synthesizeKokoroOnnxWav,
} from './audio-assets.mjs';
import {
  assertNoHandDeclaredAudioEvents,
  bindAudioEvents,
  compileAudioPlan,
  deriveAudioPlan,
  mixAudioPlan,
  validateAudioPlan,
} from './audio.mjs';
import { compileRig } from './compile.mjs';
import { rigProjectFiles } from './package.mjs';
import {
  checkStoryboard,
  checkStoryboardForRequest,
  storyboardRequest,
} from './storyboard.mjs';
import {
  checkSceneAudioFirewall,
  resolveChromePath,
  runV1Verification,
  verifyV1AudioCounterfactual,
  verifyV1Dom,
  verifyV1Integrity,
  verifyV1RenderedAudio,
} from './verify/v1-whitebox.mjs';
import { applyAndGateL3Edit } from './verify/v3-repair.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const req = createRequire(join(REPO_ROOT, 'package.json'));
const { bundle } = req('@remotion/bundler');
const { renderMedia, selectComposition } = req('@remotion/renderer');

async function writePackedProject(dir, packed) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'project.json'), JSON.stringify(packed.project, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(packed.files)) {
    const full = join(dir, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  for (const [rel, buf] of Object.entries(packed.generatedAssets ?? {})) {
    const full = join(dir, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, buf);
  }
}

function buildBidirectionalAudioFixture({
  audioRequired = true,
  withNarration = true,
  withBgm = true,
  withContactCue = true,
  withStaticBeatCue = true,
  extraNarration2 = false,
  narrationText = 'Ready, set, strike.',
  ttsMode = 'mock_speech_tone',
} = {}) {
  const brief = {
    task_id: 'SYNTH_AUDIO_01',
    brief:
      'A 3-second two-beat audiovisual test clip where a coral puck glides right to strike a chime bell while narration introduces the motion and a status badge activates as soon as the narration ends; warm background music gently ducks under speech.',
    delivery: {
      width: 640,
      height: 360,
      fps: 30,
      duration_s: [3, 3],
      video_format: 'MP4',
      editable_project: true,
      audio_required: audioRequired,
      frame_count: 90,
    },
    assets: [],
  };
  const sreq = storyboardRequest(brief);
  const cues = [];
  if (withContactCue) {
    cues.push({
      id: 'cue_hit',
      event: 'ev_strike',
      kind: 'impact',
      description: 'Crisp percussive impact right as the puck strikes the bell.',
    });
  }
  if (withStaticBeatCue) {
    cues.push({
      id: 'cue_beat2_whoosh',
      beat: 'beat_two',
      kind: 'whoosh',
      description: 'Soft broadband transition whoosh at the start of beat two.',
    });
  }

  const storyboard = {
    briefHash: sreq.briefHash,
    analysis: {
      known: [
        { id: 'K1', quote: 'a coral puck glides right to strike a chime bell', scope: 'beat' },
        { id: 'K2', quote: 'a status badge activates as soon as the narration ends', scope: 'beat' },
      ],
      assets: [],
      missing: [],
      choices: [
        { id: 'C1', question: 'Palette?', decision: 'Warm paper ground with deep ink and coral puck.', why: 'High readability.' },
      ],
    },
    viewer: { audience: 'Test', assumption: 'None', intent: 'Verify bidirectional audiovisual binding.' },
    style: {
      principle: 'Clean minimal vector shapes on warm cream paper.',
      avoid: 'Clutter.',
      accent: '#D94C3A',
      techniques: [{ id: 'T1', method: 'Vector motion', effect: 'Clear contact cues.' }],
    },
    concept: 'Puck strikes bell with synchronized narration, SFX, and ducked BGM.',
    audio: {
      mood: 'Warm tactile editorial physics',
      ...(withBgm ? { bgm: { style: 'warm_pad', duckOnSpeech: true } } : {}),
      cues,
    },
    beats: [
      {
        id: 'beat_one',
        start: 0,
        end: 60,
        before: 'Puck rests left of the bell.',
        focus: 'Puck glides right to strike the bell while narration speaks.',
        cue: 'Contact impact and badge reaction.',
        after: 'Bell rings and badge highlights.',
        action: 'The puck @puck glides rightward to strike @bell while @badge waits for the cue and @stand stays fixed.',
        copy: 'Strike',
        present: ['puck', 'bell', 'badge', 'stand'],
        techniques: ['T1'],
        known: ['K1', 'K2'],
        choices: ['C1'],
        rules: [],
        events: [
          { id: 'ev_strike', participants: ['puck', 'bell'], source: ['K1'], summary: 'Puck physically contacts the bell.' },
        ],
        ...(withNarration
          ? {
              narration: {
                id: 'vo1',
                text: narrationText,
                language: 'en',
                padBeforeFrames: 2,
                padAfterFrames: 2,
              },
            }
          : {}),
      },
      {
        id: 'beat_two',
        start: 60,
        end: 90,
        before: 'Bell has been struck.',
        focus: 'Badge pulses cleanly after narration ends.',
        cue: 'Calm hold with soft chimes.',
        after: 'Clip concludes cleanly.',
        action: 'After the impact, @puck rests beside @bell on @stand while @badge holds its lit state.',
        copy: 'Complete',
        present: ['puck', 'bell', 'badge', 'stand'],
        techniques: ['T1'],
        known: ['K2'],
        choices: ['C1'],
        rules: [],
        events: [
          { id: 'ev_hold', participants: ['badge'], source: ['K2'], summary: 'Badge holds lit state.' },
        ],
        ...(extraNarration2
          ? {
              narration: {
                id: 'vo2',
                text: 'Done.',
                language: 'en',
                padBeforeFrames: 0,
                padAfterFrames: 2,
              },
            }
          : {}),
      },
    ],
  };

  const rawRigPlan = {
    fps: 30,
    frames: 90,
    entities: [
      { id: 'stand', rest: { w: 480, h: 24 }, x: 80, y: 260, visible: true },
      { id: 'puck', rest: { w: 48, h: 48 }, x: 110, y: 212, visible: true, state: 'rolling' },
      { id: 'bell', rest: { w: 56, h: 56 }, x: 350, y: 204, visible: true, state: 'idle' },
      { id: 'badge', rest: { w: 80, h: 36 }, x: 460, y: 80, visible: true, state: 'waiting' },
    ],
    events: [
      {
        id: 'e_strike',
        on_contact: { a: 'puck.right', b: 'bell.left', axis: 'x', tolerance: 4, when: [8, 56] },
        realizes: ['ev_strike'],
      },
      {
        id: 'e_hold',
        at: 60,
        realizes: ['ev_hold'],
      },
    ],
    relations: [
      { id: 'rel_puck_stand', type: 'align', target: 'puck.bottom', ref: 'stand.top', axes: 'y', when: [0, 90] },
      { id: 'rel_bell_stand', type: 'align', target: 'bell.bottom', ref: 'stand.top', axes: 'y', when: [0, 90] },
    ],
    drivers: [
      {
        id: 'drv_puck_x',
        target: 'puck.x',
        when: [0, 'e_strike'],
        stopEvent: 'e_strike',
        keys: [[0, 110], [45, 360, 'linear']],
        realizes: ['ev_strike'],
      },
      {
        id: 'drv_bell_ring',
        kind: 'damped_spring',
        target: 'bell.h',
        startEvent: 'e_strike',
        amp: -8,
        freqHz: 4.5,
        decay: 7,
        volumePreserve: 0.5,
        when: ['e_strike', 90],
        realizes: ['ev_strike'],
      },
    ],
    stateChanges: [
      { target: 'bell', at: 'e_strike', state: 'ringing', realizes: ['ev_strike'] },
      ...(withNarration
        ? [{ target: 'badge', at: 'aud_vo1_end', state: 'narration_done', realizes: ['ev_hold'] }]
        : [{ target: 'badge', at: 'e_hold', state: 'narration_done', realizes: ['ev_hold'] }]),
    ],
  };

  const sceneCode = `import React from 'react';
import { RigEntity } from './rig-wrappers.js';

export default function Scene({ frame, beat, rig, audio }) {
  const stand = rig.entities.stand;
  const puck = rig.entities.puck;
  const bell = rig.entities.bell;
  const badge = rig.entities.badge;
  const speaking = Boolean(audio?.speaking);
  const voiceRms = audio?.busRms?.narration ?? 0;

  return (
    <svg data-c2v-id="scene-root" viewBox="0 0 640 360" width="640" height="360" style={{ display: 'block', background: '#F6EFE3' }}>
      <RigEntity id="stand" rig={rig}>
        <rect x="0" y="0" width={stand.rest.w} height={stand.rest.h} rx="6" fill="#2E4D76" />
      </RigEntity>
      <RigEntity id="puck" rig={rig}>
        <circle cx={puck.rest.w / 2} cy={puck.rest.h / 2} r={puck.rest.w / 2} fill="#D94C3A" />
      </RigEntity>
      <RigEntity id="bell" rig={rig}>
        <rect x="0" y="0" width={bell.rest.w} height={bell.rest.h} rx="12" fill={bell.state === 'ringing' ? '#F2B84B' : '#1D3557'} />
      </RigEntity>
      <RigEntity id="badge" rig={rig}>
        <rect
          x="0"
          y="0"
          width={badge.rest.w}
          height={badge.rest.h}
          rx="8"
          fill={badge.state === 'narration_done' ? '#2A9D8F' : '#8A9BB0'}
        />
      </RigEntity>
      {speaking && (
        <rect x="40" y="310" width={Math.max(40, Math.round(160 + voiceRms * 180))} height="14" rx="7" fill="#D94C3A" opacity="0.85" />
      )}
    </svg>
  );
}
`;

  const resolved = resolveAudioManifest(brief, storyboard, {
    ttsMode,
  });
  const rigPlan = bindAudioEvents(rawRigPlan, resolved.manifest);
  const audioPlan = deriveAudioPlan(storyboard, rigPlan, resolved.manifest);
  return {
    brief,
    storyboard,
    rawRigPlan,
    rigPlan,
    audioManifest: resolved.manifest,
    sourceBuffers: resolved.assetBuffers,
    audioPlan,
    sceneCode,
  };
}

// ============================================================================
// POSITIVES
// ============================================================================
test('P1: resolveFfBinary locates ffmpeg & ffprobe cleanly without mutating global process.env', () => {
  const beforeDyld = process.env.DYLD_LIBRARY_PATH;
  const beforeLd = process.env.LD_LIBRARY_PATH;
  const ff = resolveFfBinary('ffmpeg');
  const fp = resolveFfBinary('ffprobe');
  assert.ok(ff.bin && fp.bin);
  const ffVer = execFf('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 10000 });
  const fpVer = execFf('ffprobe', ['-version'], { encoding: 'utf8', timeout: 10000 });
  assert.match(ffVer, /ffmpeg version/i);
  assert.match(fpVer, /ffprobe version/i);
  assert.equal(process.env.DYLD_LIBRARY_PATH, beforeDyld, 'Must NOT mutate global DYLD_LIBRARY_PATH');
  assert.equal(process.env.LD_LIBRARY_PATH, beforeLd, 'Must NOT mutate global LD_LIBRARY_PATH');
});

test('P2: Full bidirectional audiovisual pipeline -> V1-A (Chrome + Node counterfactual) -> real renderMedia (WAV + H264/AAC MP4) -> V1-B', async () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: process.platform === 'darwin' ? 'macos_say' : 'mock_speech_tone' });

  // Verify bindAudioEvents idempotency
  const twice = bindAudioEvents(fx.rigPlan, fx.audioManifest);
  assert.deepEqual(twice, fx.rigPlan, 'bindAudioEvents must be strictly idempotent');

  const packed = rigProjectFiles(fx.brief, fx.storyboard, fx.rigPlan, fx.sceneCode, {
    audioManifest: fx.audioManifest,
    audioPlan: fx.audioPlan,
    sourceBuffers: fx.sourceBuffers,
  });
  assert.equal(packed.project.publicDir, 'public');
  assert.ok(packed.files['rig-audio.js']);
  assert.ok(Object.keys(packed.generatedAssets).some(p => p.startsWith('public/audio/mix-')));

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-audio-p2-'));
  try {
    const projectDir = join(tmp, 'project');
    await writePackedProject(projectDir, packed);

    // Full V1-A verification (integrity + 9 hashes + mix recomputation + Chrome all-frame clearance + checkAudioClip + visual & audio counterfactual)
    const v1 = await runV1Verification(projectDir);
    assert.equal(v1.ok, true, `Expected V1-A pass, diagnostics: ${JSON.stringify(v1.diagnostics)}`);
    assert.equal(v1.integrity.hashes.ok, true);
    assert.equal(Object.keys(v1.integrity.hashes.checks).length, 9);
    assert.equal(v1.integrity.audio.mixCheck.mode, 'exact_sha256');
    assert.equal(v1.dom.audioClearance.ok, true);
    assert.equal(v1.dom.audioClearance.scannedFrames, 90);
    assert.equal(v1.dom.audioClearance.rogueAssetFrameCount, 0);
    assert.equal(v1.dom.audioClearance.audioClockViolation, null);
    assert.equal(v1.audioCounterfactual.status, 'pass');
    assert.ok(v1.audioCounterfactual.probes.some(p => p.cueId === 'cue_hit' && p.status === 'pass' && p.eventDelta !== 0));

    // Bundle and render BOTH lossless WAV and final H264+AAC MP4 using Remotion 4.0.550
    const serveUrl = await bundle({
      entryPoint: join(projectDir, 'entry.jsx'),
      rootDir: projectDir,
      publicDir: join(projectDir, 'public'),
      enableCaching: false,
      gitSource: null,
    });
    const browserExecutable = resolveChromePath();
    const composition = await selectComposition({
      serveUrl,
      id: 'FirstDraft',
      browserExecutable,
    });

    const outWav = join(tmp, 'render.wav');
    await renderMedia({
      composition,
      serveUrl,
      codec: 'wav',
      outputLocation: outWav,
      browserExecutable,
      logLevel: 'error',
    });
    const v1bWav = await verifyV1RenderedAudio(projectDir, outWav, { mode: 'wav' });
    assert.equal(v1bWav.ok, true, `Expected V1-B WAV pass: ${JSON.stringify(v1bWav)}`);
    assert.ok(Math.abs(v1bWav.channels.left.sampleLag) <= 2);
    assert.ok(Math.abs(v1bWav.channels.right.sampleLag) <= 2);
    assert.ok(v1bWav.channels.left.waveformSnrDb >= 60);
    assert.ok(v1bWav.channels.right.waveformSnrDb >= 60);

    const outMp4 = join(tmp, 'render.mp4');
    await renderMedia({
      composition,
      serveUrl,
      codec: 'h264',
      audioCodec: 'aac',
      audioBitrate: '320k',
      imageFormat: 'png',
      outputLocation: outMp4,
      browserExecutable,
      logLevel: 'error',
    });
    const v1bMp4 = await verifyV1RenderedAudio(projectDir, outMp4);
    assert.equal(v1bMp4.ok, true, `Expected V1-B MP4 pass: ${JSON.stringify(v1bMp4)}`);
    assert.equal(v1bMp4.mediaCheck.verdict, 'pass');
    assert.ok(Math.abs(v1bMp4.channels.left.lagMs) <= 2.0);
    assert.ok(Math.abs(v1bMp4.channels.right.lagMs) <= 2.0);
    assert.ok(v1bMp4.channels.left.waveformCorr >= 0.995);
    assert.ok(v1bMp4.channels.right.waveformCorr >= 0.995);
    assert.ok(v1bMp4.channels.left.waveformSnrDb >= 20);
    assert.ok(v1bMp4.channels.right.waveformSnrDb >= 20);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('P3: 4-signal mixed AAC calibration (speech + broadband whoosh + dense clicks + warm_pad BGM) via renderMedia', async () => {
  const fx = buildBidirectionalAudioFixture({
    ttsMode: process.platform === 'darwin' ? 'macos_say' : 'mock_speech_tone',
    narrationText: 'Speech and clicks.',
  });
  // Add a dense click cue + verify all 4 signal classes coexist cleanly under 320k AAC
  fx.storyboard.audio.cues.push({
    id: 'cue_click_1',
    beat: 'beat_one',
    kind: 'click',
    description: 'Short transient UI click.',
  });
  const resolved = resolveAudioManifest(fx.brief, fx.storyboard, {
    ttsMode: process.platform === 'darwin' ? 'macos_say' : 'mock_speech_tone',
  });
  const rigPlan = bindAudioEvents(fx.rawRigPlan, resolved.manifest);
  const audioPlan = deriveAudioPlan(fx.storyboard, rigPlan, resolved.manifest);
  const packed = rigProjectFiles(fx.brief, fx.storyboard, rigPlan, fx.sceneCode, {
    audioManifest: resolved.manifest,
    audioPlan,
    sourceBuffers: resolved.assetBuffers,
  });

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-audio-p3-'));
  try {
    const projectDir = join(tmp, 'project');
    await writePackedProject(projectDir, packed);
    const serveUrl = await bundle({
      entryPoint: join(projectDir, 'entry.jsx'),
      rootDir: projectDir,
      publicDir: join(projectDir, 'public'),
      enableCaching: false,
      gitSource: null,
    });
    const browserExecutable = resolveChromePath();
    const composition = await selectComposition({ serveUrl, id: 'FirstDraft', browserExecutable });
    const outMp4 = join(tmp, 'mixed-4signal.mp4');
    await renderMedia({
      composition,
      serveUrl,
      codec: 'h264',
      audioCodec: 'aac',
      audioBitrate: '320k',
      imageFormat: 'png',
      outputLocation: outMp4,
      browserExecutable,
      logLevel: 'error',
    });
    const v1b = await verifyV1RenderedAudio(projectDir, outMp4);
    assert.equal(v1b.ok, true, `4-signal mixed AAC failed V1-B: ${JSON.stringify(v1b)}`);
    assert.ok(v1b.channels.left.waveformSnrDb >= 25, `Expected healthy 4-signal SNR, got L=${v1b.channels.left.waveformSnrDb} dB`);
    assert.ok(v1b.channels.right.waveformSnrDb >= 25, `Expected healthy 4-signal SNR, got R=${v1b.channels.right.waveformSnrDb} dB`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('P4: Cross-V8 ±1 LSB mix tolerance passes on 1-sample 1-LSB flip and rejects 5-LSB tamper', async () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  const packed = rigProjectFiles(fx.brief, fx.storyboard, fx.rigPlan, fx.sceneCode, {
    audioManifest: fx.audioManifest,
    audioPlan: fx.audioPlan,
    sourceBuffers: fx.sourceBuffers,
  });

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-audio-p4-'));
  try {
    const projectDir = join(tmp, 'project');
    await writePackedProject(projectDir, packed);
    const dirPath = join(projectDir, 'direction.json');
    const dirObj = JSON.parse(readFileSync(dirPath, 'utf8'));
    const mixRel = dirObj.compiledAudioReceipt.mixPublicPath;
    const mixPath = join(projectDir, mixRel);
    const origMix = readFileSync(mixPath);

    // Flip 1 sample by +1 LSB and re-sign hashes.mixWav + receipt (simulating cross-V8 rounding)
    const flipped1 = Buffer.from(origMix);
    const midOff = 44 + 4000;
    const s0 = flipped1.readInt16LE(midOff);
    flipped1.writeInt16LE(s0 < 32766 ? s0 + 1 : s0 - 1, midOff);
    await writeFile(mixPath, flipped1);
    dirObj.hashes.mixWav = digest(flipped1);
    dirObj.compiledAudioReceipt.mixSha256 = dirObj.hashes.mixWav;
    await writeFile(dirPath, JSON.stringify(dirObj), 'utf8');

    const res1 = verifyV1Integrity(projectDir);
    assert.equal(res1.ok, true, `Expected ±1 LSB tolerance pass: ${JSON.stringify(res1.diagnostics)}`);
    assert.equal(res1.audio.mixCheck.mode, 'cross_v8_1lsb_tolerance');
    assert.equal(res1.audio.mixCheck.maxAbsLsb, 1);

    // Flip 1 sample by +5 LSB -> MUST fail V1_AUDIO_MIX_MISMATCH
    const flipped5 = Buffer.from(origMix);
    flipped5.writeInt16LE(s0 < 32700 ? s0 + 5 : s0 - 5, midOff);
    await writeFile(mixPath, flipped5);
    dirObj.hashes.mixWav = digest(flipped5);
    dirObj.compiledAudioReceipt.mixSha256 = dirObj.hashes.mixWav;
    await writeFile(dirPath, JSON.stringify(dirObj), 'utf8');

    const res5 = verifyV1Integrity(projectDir);
    assert.equal(res5.ok, false);
    assert.ok(res5.diagnostics.some(d => d.code === 'V1_AUDIO_MIX_MISMATCH'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('P5 + N9: V3 applyAndGateL3Edit passes clean visual Scene.jsx edit on audio project and blocks tampered mix/audio files', async () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  const packed = rigProjectFiles(fx.brief, fx.storyboard, fx.rigPlan, fx.sceneCode, {
    audioManifest: fx.audioManifest,
    audioPlan: fx.audioPlan,
    sourceBuffers: fx.sourceBuffers,
  });

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-audio-p5-'));
  try {
    const baseDir = join(tmp, 'base');
    const workDir = join(tmp, 'work');
    await writePackedProject(baseDir, packed);

    // Positive: clean visual edit in Scene.jsx passes full V3 + V1 re-verification
    const editedScene = fx.sceneCode.replace('#F6EFE3', '#FBF5EA');
    const passRes = await applyAndGateL3Edit(baseDir, editedScene, workDir, { versionLabel: 'clean-v1' });
    assert.equal(passRes.ok, true, `Expected clean V3 audio edit pass: ${JSON.stringify(passRes.violations)}`);
    assert.equal(passRes.lockedFilesIntact, true);
    assert.equal(passRes.v1.dom.audioClearance.ok, true);

    // Negative N9a: unauthorized patch targeting public/audio/mix-*.wav rejected upfront
    const mixRel = JSON.parse(packed.files['direction.json']).compiledAudioReceipt.mixPublicPath;
    const unauthRes = await applyAndGateL3Edit(
      baseDir,
      { 'Scene.jsx': editedScene, [mixRel]: 'tampered' },
      workDir,
      { versionLabel: 'bad-unauth' }
    );
    assert.equal(unauthRes.ok, false);
    assert.ok(unauthRes.violations.some(v => v.code === 'V3_UNAUTHORIZED_FILE_EDIT'));

    // Negative N9b: on-disk tampering of public/audio/mix-*.wav during snapshot rejected by byte-lock
    const tamperRes = await applyAndGateL3Edit(baseDir, editedScene, workDir, {
      versionLabel: 'bad-tamper',
      preGateHook: async snapDir => {
        const p = join(snapDir, mixRel);
        const buf = readFileSync(p);
        buf[buf.length - 1] ^= 0xff;
        await writeFile(p, buf);
      },
    });
    assert.equal(tamperRes.ok, false);
    assert.ok(tamperRes.violations.some(v => v.code === 'V3_LOCKED_FILE_TAMPERED' && v.file === mixRel));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// ADVERSARIAL NEGATIVES (N1 - N11)
// ============================================================================
test('N1: Narration overflow & overlap throw C2V_AUDIO_OVERFLOW / C2V_AUDIO_OVERLAP', () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  // Beat 1 is 60 frames (2.0s); pass a long sentence (> 3.5s even at 1.25x speed) -> C2V_AUDIO_OVERFLOW
  const longSb = structuredClone(fx.storyboard);
  longSb.beats[0].narration.text =
    'This narration line is deliberately far too long to fit inside a two second beat window even after bounded speed acceleration.';
  assert.throws(
    () => resolveAudioManifest(fx.brief, longSb, { ttsMode: 'mock_speech_tone' }),
    err => err.code === 'C2V_AUDIO_OVERFLOW'
  );

  // Overlap test in compileAudioPlan: two narrations starting at overlapping frames
  const compiled = compileRig(fx.rigPlan);
  const badPlan = structuredClone(fx.audioPlan);
  const narClip = badPlan.clips.find(c => c.bus === 'narration');
  badPlan.clips.push({
    ...structuredClone(narClip),
    id: 'clip_nar_overlap',
    cueId: 'vo_overlap',
    trigger: { frame: narClip.trigger.frame + 5 },
  });
  assert.throws(
    () => compileAudioPlan(compiled, badPlan, fx.audioManifest, fx.storyboard.beats),
    err => err.code === 'C2V_AUDIO_OVERLAP'
  );
});

test('N2: Hand-declared aud_* reserved event in rigPlan throws C2V_AUDIO_RESERVED_EVENT', () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  const badRig = structuredClone(fx.rawRigPlan);
  badRig.events.push({ id: 'aud_vo1_hack', at: 10 });
  assert.throws(
    () => assertNoHandDeclaredAudioEvents(badRig),
    err => err.code === 'C2V_AUDIO_RESERVED_EVENT'
  );
});

test('N3: Anti-fake-event enforcement blocks static at-event & frame literal when dynamic realizer exists', () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  const rigWithFakeAt = structuredClone(fx.rigPlan);
  rigWithFakeAt.events.push({ id: 'e_strike_fake_static', at: 35, realizes: ['ev_strike'] });

  const badPlanStaticAt = structuredClone(fx.audioPlan);
  badPlanStaticAt.clips.find(c => c.cueId === 'cue_hit').trigger = { event: 'e_strike_fake_static' };
  assert.throws(
    () => validateAudioPlan(fx.storyboard, rigWithFakeAt, badPlanStaticAt, fx.audioManifest),
    err => err.code === 'C2V_AUDIO_STATIC_REALIZER_FORBIDDEN'
  );

  const badPlanFrameLit = structuredClone(fx.audioPlan);
  badPlanFrameLit.clips.find(c => c.cueId === 'cue_hit').trigger = { frame: 35 };
  assert.throws(
    () => validateAudioPlan(fx.storyboard, fx.rigPlan, badPlanFrameLit, fx.audioManifest),
    err => err.code === 'C2V_AUDIO_STATIC_REALIZER_FORBIDDEN'
  );
});

test('N4: audio_clip contract rule rejected (C2V_AUDIO_CLIP_RULE_UNSUPPORTED) and asset collision rejected (C2V_AUDIO_ASSET_COLLISION)', () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });

  const briefWithAudioClip = structuredClone(fx.brief);
  briefWithAudioClip.requirements = [
    { id: 'R_AUD', rule: { type: 'audio_clip', source: 'audio/foo.wav', master_in: 0, master_out: 30, src_in: 0, src_out: 30 } },
  ];
  const sreq = storyboardRequest(briefWithAudioClip);
  const sb = { ...structuredClone(fx.storyboard), briefHash: sreq.briefHash };
  assert.throws(
    () =>
      rigProjectFiles(briefWithAudioClip, sb, fx.rigPlan, fx.sceneCode, {
        audioManifest: fx.audioManifest,
        audioPlan: fx.audioPlan,
        sourceBuffers: fx.sourceBuffers,
      }),
    err => err.code === 'C2V_AUDIO_CLIP_RULE_UNSUPPORTED'
  );

  // Path collision with frozen brief.assets
  const firstAsset = Object.values(fx.audioManifest.assets)[0];
  const briefWithCollision = structuredClone(fx.brief);
  briefWithCollision.assets = [{ path: firstAsset.publicPath, sha256: '0'.repeat(64) }];
  const sreq2 = storyboardRequest(briefWithCollision);
  const sb2 = {
    ...structuredClone(fx.storyboard),
    briefHash: sreq2.briefHash,
    analysis: {
      ...structuredClone(fx.storyboard.analysis),
      assets: [{ path: firstAsset.publicPath, use: 'Colliding frozen asset' }],
    },
  };
  assert.throws(
    () =>
      rigProjectFiles(briefWithCollision, sb2, fx.rigPlan, fx.sceneCode, {
        audioManifest: fx.audioManifest,
        audioPlan: fx.audioPlan,
        sourceBuffers: fx.sourceBuffers,
      }),
    err => err.code === 'C2V_AUDIO_ASSET_COLLISION'
  );
});

test('N5: Storyboard audio ref check, audio_required enforcement, and @id firewall in audio/narration', () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });

  // Bad cue.event reference -> C2V_STORYBOARD_AUDIO_REF
  const badRef = structuredClone(fx.storyboard);
  badRef.audio.cues[0].event = 'ev_nonexistent';
  assert.throws(
    () => checkStoryboard(fx.brief, badRef),
    err => err.code === 'C2V_STORYBOARD_AUDIO_REF'
  );

  // Missing audio when brief.delivery.audio_required=true via storyboardRequest -> C2V_STORYBOARD_AUDIO_REQUIRED
  const silentSb = structuredClone(fx.storyboard);
  delete silentSb.audio;
  for (const b of silentSb.beats) delete b.narration;
  const reqObj = storyboardRequest(fx.brief, { requireDirectorStaging: false });
  assert.equal(reqObj.requireAudio, true);
  assert.throws(
    () => checkStoryboardForRequest(reqObj, silentSb),
    err => err.code === 'C2V_STORYBOARD_AUDIO_REQUIRED'
  );

  // @id firewall inside narration text / audio description
  const badAtNar = structuredClone(fx.storyboard);
  badAtNar.beats[0].narration.text = 'Watch @puck move now.';
  assert.throws(
    () => checkStoryboard(fx.brief, badAtNar),
    err => err.code === 'C2V_STORYBOARD_STAGING_MENTION'
  );
});

test('N6: AST Scene Firewall rejects forbidden media imports, dynamic import, require, eval, globals, and <audio> JSX', () => {
  const clean = `import React from 'react';
import { interpolate } from 'remotion';
import { RigEntity } from './rig-wrappers.js';
export default function Scene({ frame, rig, audio }) {
  const v = interpolate(frame, [0, 10], [0, 1]);
  return <svg><rect width={v} opacity={audio?.rms ?? 0} /></svg>;
}`;
  assert.equal(checkSceneAudioFirewall(clean).ok, true);

  const attacks = [
    `import { Audio } from 'remotion'; export default () => <Audio src="x.wav" />;`,
    `import { staticFile } from 'remotion'; export default () => <div data-x={staticFile('a.wav')} />;`,
    `import * as R from 'remotion'; export default () => <R.Audio src="x.wav" />;`,
    `import { Audio } from '@remotion/media'; export default () => <Audio src="x.wav" />;`,
    `import dir from './direction.json'; export default () => <div>{dir.version}</div>;`,
    `import { mixAudioPlan } from './rig-audio.js'; export default () => <div />;`,
    `export default () => { import('remotion'); return <div />; };`,
    `export default () => { const r = require('fs'); return <div />; };`,
    `export default () => { const f = new Function('return 1'); return <div>{f()}</div>; };`,
    `export default () => { const x = window.remotion_collectAssets; return <div />; };`,
    `export default () => { const x = globalThis; return <div />; };`,
    `export default () => { const x = document.defaultView; return <div />; };`,
    `export default () => <audio src="x.wav" />;`,
  ];
  for (const code of attacks) {
    const res = checkSceneAudioFirewall(code);
    assert.equal(res.ok, false, `AST firewall MUST reject attack: ${code}`);
  }
});

test('N7: Chrome unfiltered all-frame clearance catches rogue <Audio> in audio & silent projects', async () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  const packed = rigProjectFiles(fx.brief, fx.storyboard, fx.rigPlan, fx.sceneCode, {
    audioManifest: fx.audioManifest,
    audioPlan: fx.audioPlan,
    sourceBuffers: fx.sourceBuffers,
  });

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-audio-n7-'));
  try {
    const projectDir = join(tmp, 'project');
    await writePackedProject(projectDir, packed);

    // Inject a rogue second <Audio> only on frame 45..50 inside entry.jsx
    const entryPath = join(projectDir, 'entry.jsx');
    const firstSrc = Object.values(fx.audioManifest.assets)[0].source;
    const origEntry = readFileSync(entryPath, 'utf8');
    const rogueEntry = origEntry.replace(
      '<Audio src={staticFile(AUDIO_META.mixSrc)} volume={1} />',
      `<Audio src={staticFile(AUDIO_META.mixSrc)} volume={1} />\n      {frame >= 45 && frame < 50 && <Audio src={staticFile(${JSON.stringify(firstSrc)})} volume={0.5} />}`
    );
    await writeFile(entryPath, rogueEntry, 'utf8');

    const dom = await verifyV1Dom(projectDir, { frames: [0, 30, 89], scanAllAudioFrames: true });
    assert.equal(dom.ok, false);
    assert.equal(dom.audioClearance.ok, false);
    assert.equal(dom.audioClearance.rogueAssetFrameCount, 5);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_AUDIO_ROGUE_ASSET'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('N8: Node all-dynamic-realizer audiovisual counterfactual catches decoupled fake static at-event', () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  // Simulate bypassing static validateAudioPlan: add fake static event realizing ev_strike and bind cue_hit to it
  const rigWithFake = structuredClone(fx.rigPlan);
  rigWithFake.events.push({ id: 'e_strike_fake', at: 35, realizes: ['ev_strike'] });
  const audioPlanFake = structuredClone(fx.audioPlan);
  audioPlanFake.clips.find(c => c.cueId === 'cue_hit').trigger = { event: 'e_strike_fake' };

  const direction = {
    storyboard: fx.storyboard,
    rigPlan: rigWithFake,
    audioPlan: audioPlanFake,
    audioManifest: fx.audioManifest,
  };
  const cf = verifyV1AudioCounterfactual(direction);
  assert.equal(cf.ok, false);
  assert.equal(cf.status, 'fail');
  assert.ok(cf.diagnostics.some(d => d.code === 'V1_AUDIO_COUNTERFACTUAL_DECOUPLED'));
});

test('N10: V1-B rendered audio rejects silent audio, clipped audio, muted right channel, time shift, and hard-cut edge pop', async () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  const packed = rigProjectFiles(fx.brief, fx.storyboard, fx.rigPlan, fx.sceneCode, {
    audioManifest: fx.audioManifest,
    audioPlan: fx.audioPlan,
    sourceBuffers: fx.sourceBuffers,
  });

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-audio-n10-'));
  try {
    const projectDir = join(tmp, 'project');
    await writePackedProject(projectDir, packed);
    const dirObj = JSON.parse(packed.files['direction.json']);
    const mixBuf = readFileSync(join(projectDir, dirObj.compiledAudioReceipt.mixPublicPath));
    const ref = decodeWavPcm16(mixBuf);
    const n = ref.frames;

    // 1. Silent WAV
    const silentPath = join(tmp, 'silent.wav');
    await writeFile(silentPath, encodeStereoWav16(new Float64Array(n), new Float64Array(n), CANONICAL_SAMPLE_RATE));
    const rSilent = await verifyV1RenderedAudio(projectDir, silentPath, { mode: 'wav' });
    assert.equal(rSilent.ok, false);
    assert.ok(rSilent.diagnostics.some(d => d.code === 'V1B_AUDIO_SILENT'));

    // 2. Clipped WAV (>= 5 consecutive full-scale samples)
    const clipL = Float64Array.from(ref.left);
    const clipR = Float64Array.from(ref.right);
    for (let i = 10000; i < 10010; i++) clipL[i] = 1.0;
    const clippedPath = join(tmp, 'clipped.wav');
    await writeFile(clippedPath, encodeStereoWav16(clipL, clipR, CANONICAL_SAMPLE_RATE));
    const rClip = await verifyV1RenderedAudio(projectDir, clippedPath, { mode: 'wav' });
    assert.equal(rClip.ok, false);
    assert.ok(rClip.diagnostics.some(d => d.code === 'V1B_AUDIO_CLIPPING'));

    // 3. Muted Right channel (Left intact, Right zeroed -> must fail per-channel check!)
    const monoFailPath = join(tmp, 'muted-r.wav');
    await writeFile(monoFailPath, encodeStereoWav16(ref.left, new Float64Array(n), CANONICAL_SAMPLE_RATE));
    const rRight = await verifyV1RenderedAudio(projectDir, monoFailPath, { mode: 'wav' });
    assert.equal(rRight.ok, false);
    assert.ok(rRight.diagnostics.some(d => d.channel === 'right' && d.code === 'V1B_AUDIO_CORR_FAILED'));

    // 4. Time-shifted WAV (+15 ms = +720 samples)
    const shift = Math.round(0.015 * CANONICAL_SAMPLE_RATE);
    const shL = new Float64Array(n);
    const shR = new Float64Array(n);
    for (let i = shift; i < n; i++) {
      shL[i] = ref.left[i - shift];
      shR[i] = ref.right[i - shift];
    }
    const shiftPath = join(tmp, 'shifted.wav');
    await writeFile(shiftPath, encodeStereoWav16(shL, shR, CANONICAL_SAMPLE_RATE));
    const rShift = await verifyV1RenderedAudio(projectDir, shiftPath, { mode: 'wav' });
    assert.equal(rShift.ok, false);
    assert.ok(rShift.diagnostics.some(d => d.code === 'V1B_AUDIO_LAG_EXCEEDED'));

    // 5. Hard-cut edge pop at t=0
    const popL = Float64Array.from(ref.left);
    const popR = Float64Array.from(ref.right);
    for (let i = 0; i < 8; i++) {
      popL[i] = 0.6;
      popR[i] = 0.6;
    }
    const popPath = join(tmp, 'edge-pop.wav');
    await writeFile(popPath, encodeStereoWav16(popL, popR, CANONICAL_SAMPLE_RATE));
    const rPop = await verifyV1RenderedAudio(projectDir, popPath, { mode: 'wav' });
    assert.equal(rPop.ok, false);
    assert.ok(rPop.diagnostics.some(d => d.code === 'V1B_AUDIO_EDGE_POP'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('N11: V1 integrity rejects silent-downgrade attack and distinguishes audio compiler drift', async () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });
  const packed = rigProjectFiles(fx.brief, fx.storyboard, fx.rigPlan, fx.sceneCode, {
    audioManifest: fx.audioManifest,
    audioPlan: fx.audioPlan,
    sourceBuffers: fx.sourceBuffers,
  });

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-audio-n11-'));
  try {
    // Downgrade attack: strip audio from storyboard even though brief.delivery.audio_required=true
    const downDir = join(tmp, 'downgrade');
    await writePackedProject(downDir, packed);
    const d1 = JSON.parse(readFileSync(join(downDir, 'direction.json'), 'utf8'));
    delete d1.storyboard.audio;
    for (const b of d1.storyboard.beats) delete b.narration;
    d1.hashes.storyboard = digest(JSON.stringify(d1.storyboard));
    await writeFile(join(downDir, 'direction.json'), JSON.stringify(d1), 'utf8');
    const rDown = verifyV1Integrity(downDir);
    assert.equal(rDown.ok, false);
    assert.ok(rDown.diagnostics.some(d => d.code === 'V1_AUDIO_DOWNGRADE_DETECTED'));

    // Compiler drift: embedded rig-audio.js hash differs from repo audio.mjs + mix differs
    const driftDir = join(tmp, 'drift');
    await writePackedProject(driftDir, packed);
    const driftedCompiler = readFileSync(join(driftDir, 'rig-audio.js'), 'utf8') + '\n// older compiler version\n';
    await writeFile(join(driftDir, 'rig-audio.js'), driftedCompiler, 'utf8');
    const d2 = JSON.parse(readFileSync(join(driftDir, 'direction.json'), 'utf8'));
    const mixPath = join(driftDir, d2.compiledAudioReceipt.mixPublicPath);
    const flipped = Buffer.from(readFileSync(mixPath));
    flipped.writeInt16LE(1234, 44 + 4000);
    await writeFile(mixPath, flipped);
    d2.hashes.audioCompiler = digest(driftedCompiler);
    d2.hashes.mixWav = digest(flipped);
    d2.compiledAudioReceipt.mixSha256 = d2.hashes.mixWav;
    await writeFile(join(driftDir, 'direction.json'), JSON.stringify(d2), 'utf8');
    const rDrift = verifyV1Integrity(driftDir);
    assert.equal(rDrift.ok, false);
    assert.ok(rDrift.diagnostics.some(d => d.code === 'V1_AUDIO_COMPILER_DRIFT'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('P6 + N12: Offline Kokoro ONNX neural TTS (zh/en + speed scaling + auto-select) and explicit missing-model rejection', () => {
  const fx = buildBidirectionalAudioFixture({ ttsMode: 'mock_speech_tone' });

  // Negative N12 (always runs): explicit ttsMode='kokoro_onnx' with missing model dir MUST throw C2V_AUDIO_TTS_UNAVAILABLE
  assert.throws(
    () =>
      resolveAudioManifest(fx.brief, fx.storyboard, {
        ttsMode: 'kokoro_onnx',
        kokoroModelDir: '/nonexistent/c2v-missing-kokoro-model',
      }),
    err => err.code === 'C2V_AUDIO_TTS_UNAVAILABLE'
  );

  // Positive P6 (runs whenever offline Kokoro model + sherpa-onnx venv are installed locally/on ECS)
  const cfg = resolveKokoroConfig();
  if (!cfg.available) return;

  const zh1 = synthesizeKokoroOnnxWav('旁白落下，闸门才抬起。', { language: 'zh', rateFactor: 1.0 });
  const zhFast = synthesizeKokoroOnnxWav('旁白落下，闸门才抬起。', { language: 'zh', rateFactor: 1.25 });
  const en1 = synthesizeKokoroOnnxWav('In 65 games, 7.0 points, 35.1% from three, +47 net rating, 2015 MVP.', {
    language: 'en',
    rateFactor: 1.0,
  });

  const mZh1 = measureCanonicalWav(zh1.wav, 30);
  const mZhFast = measureCanonicalWav(zhFast.wav, 30);
  const mEn1 = measureCanonicalWav(en1.wav, 30);

  assert.equal(zh1.provenance.provider, 'kokoro_onnx');
  assert.equal(zh1.provenance.voice, 'zf_001');
  assert.equal(zh1.provenance.lexiconMode, 'zh_en');
  assert.ok(zh1.provenance.ruleFstsUsed.includes('number-zh.fst'));
  assert.equal(en1.provenance.voice, 'af_maple');
  assert.equal(en1.provenance.lexiconMode, 'en_only');
  assert.deepEqual(en1.provenance.ruleFstsUsed, []);
  assert.equal(mZh1.sampleRate, CANONICAL_SAMPLE_RATE);
  assert.equal(mZh1.channels, 2);
  assert.equal(mEn1.sampleRate, CANONICAL_SAMPLE_RATE);
  assert.equal(mEn1.channels, 2);
  assert.ok(mZh1.activeRmsDbfs > -40, `Expected audible Kokoro zh RMS, got ${mZh1.activeRmsDbfs}`);
  assert.ok(mEn1.activeRmsDbfs > -40, `Expected audible Kokoro en RMS, got ${mEn1.activeRmsDbfs}`);
  assert.ok(
    mEn1.durationSec >= 3.5,
    `Expected full English-with-numbers duration >= 3.5s (no dropped OOV tokens), got ${mEn1.durationSec}s`
  );
  assert.ok(
    mZhFast.durationSec < mZh1.durationSec,
    `Expected speed=1.25 (${mZhFast.durationSec}s) shorter than speed=1.0 (${mZh1.durationSec}s)`
  );

  // Auto mode (ttsMode: null) automatically picks kokoro_onnx when installed
  const autoRes = resolveAudioManifest(fx.brief, fx.storyboard, { ttsMode: null });
  const narAsset = autoRes.manifest.assets.nar_vo1;
  assert.equal(narAsset.provenance.provider, 'kokoro_onnx');
});
