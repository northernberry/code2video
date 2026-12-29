// Positive + adversarial negative test suite for Code2Video v2.0 Phase 2:
//   - 2A: Single-engine Dual-Clock Editorial Shot Graph (t_e <-> t_w), sampleRigContinuous discontinuity guards,
//         instant replay & slow-mo 1/speed V1-AudioCounterfactual, and L2_editorial cryptographic scope byte-lock.
//   - 2B (Live Chrome WebGL2): Lightweight single-pass screen-space velocity motion blur (moving blur vs razor-sharp static/cut),
//         PiP secondary camera inset, hudOnly 2D equation card, and V1-Temporal cut/freeze exemptions + flicker rejection.
//   - 2C (Live Chrome WebGL2): Preloaded .glb Asset Registry + Socket Mount (with AST & SHA-256 tamper guards) and
//         transparent/cutaway-aware mesh-level V1_DOM_ANCHOR_OCCLUDED (glass PASS, cutaway PASS, opaque wall FAIL).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { compileRig, projectWorldEventToEdit, sampleRigContinuous } from './compile.mjs';
import { resolveAudioManifest } from './audio-assets.mjs';
import { bindAudioEvents, compileAudioPlan, deriveAudioPlan } from './audio.mjs';
import { rigProjectFiles } from './package.mjs';
import { storyboardRequest } from './storyboard.mjs';
import { applySurgicalEdit, EDIT_SCOPES } from './edit.mjs';
import {
  checkSceneAudioFirewall,
  extractTemporalContext,
  openProjectCaptureSession,
  resolveChromePath,
  runV1Verification,
  verifyV1AudioCounterfactual,
  verifyV1Integrity,
} from './verify/v1-whitebox.mjs';

// ============================================================================
// Pure-Node Valid Binary GLTF 2.0 (.glb) Generator (Unit Cube + Named Socket)
// ============================================================================
function buildMinimalGlbWithSocket(socketName = 'socket_tip', socketPos = [0, 0.75, 0]) {
  // 8 vertices of a 1x1x1 centered cube + 36 triangle indices (12 triangles)
  const positions = new Float32Array([
    -0.5, -0.5,  0.5,   0.5, -0.5,  0.5,   0.5,  0.5,  0.5,  -0.5,  0.5,  0.5,
    -0.5, -0.5, -0.5,   0.5, -0.5, -0.5,   0.5,  0.5, -0.5,  -0.5,  0.5, -0.5,
  ]);
  const indices = new Uint16Array([
    0, 1, 2, 0, 2, 3,   // front
    5, 4, 7, 5, 7, 6,   // back
    4, 0, 3, 4, 3, 7,   // left
    1, 5, 6, 1, 6, 2,   // right
    3, 2, 6, 3, 6, 7,   // top
    4, 5, 1, 4, 1, 0,   // bottom
  ]);
  const posBytes = Buffer.from(positions.buffer);
  const idxBytes = Buffer.from(indices.buffer);
  const pad4 = (len) => (4 - (len % 4)) % 4;
  const idxPad = pad4(idxBytes.length);
  const binBuf = Buffer.concat([posBytes, idxBytes, Buffer.alloc(idxPad)]);

  const gltf = {
    asset: { version: '2.0', generator: 'c2v-test-glb' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'pod_root', mesh: 0, children: [1] },
      { name: socketName, translation: socketPos },
    ],
    meshes: [
      {
        name: 'pod_mesh',
        primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }],
      },
    ],
    materials: [
      {
        name: 'pod_mat',
        pbrMetallicRoughness: {
          baseColorFactor: [0.35, 0.72, 0.95, 1.0],
          metallicFactor: 0.7,
          roughnessFactor: 0.3,
        },
      },
    ],
    buffers: [{ byteLength: binBuf.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
      { buffer: 0, byteOffset: posBytes.length, byteLength: idxBytes.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
      { bufferView: 1, componentType: 5123, count: 36, type: 'SCALAR', min: [0], max: [7] },
    ],
  };

  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = pad4(jsonBuf.length);
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);

  const totalLength = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonChunkHdr = Buffer.alloc(8);
  jsonChunkHdr.writeUInt32LE(jsonBuf.length, 0);
  jsonChunkHdr.writeUInt32LE(0x4e4f534a, 4); // "JSON"

  const binChunkHdr = Buffer.alloc(8);
  binChunkHdr.writeUInt32LE(binBuf.length, 0);
  binChunkHdr.writeUInt32LE(0x004e4942, 4); // "BIN\0"

  return Buffer.concat([header, jsonChunkHdr, jsonBuf, binChunkHdr, binBuf]);
}

function writePackaged(dir, pkg) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'project.json'), JSON.stringify(pkg.project, null, 2));
  for (const [rel, content] of Object.entries(pkg.files)) {
    const out = join(dir, rel);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, content);
  }
  for (const [rel, buf] of Object.entries(pkg.generatedAssets ?? {})) {
    const out = join(dir, rel);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, buf);
  }
}

// ============================================================================
// Test 1: Phase 2A — Dual-Clock Editorial Shot Graph, sampleRigContinuous,
//         1/speed V1-AudioCounterfactual, Instant Replay, & L2_editorial Lock
// ============================================================================
test('Phase 2A: Dual-Clock Editorial Shot Graph, sampleRigContinuous, 1/speed V1-AudioCounterfactual, instant replay & L2_editorial lock', () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v2-p2a-'));
  try {
    const brief = {
      task_id: 'TEST_P2A_EDITORIAL',
      brief: 'A striker approaches a bumper block, hits it with sound, then replays the contact in slow-motion macro before a 2D summary card.',
      delivery: { width: 1280, height: 720, fps: 30, duration_s: [2, 5], video_format: 'MP4', editable_project: true, audio_required: true, frame_count: 90 },
      assets: [],
    };
    const sb = {
      briefHash: storyboardRequest(brief, { requireDirectorStaging: false, requireAudio: true }).briefHash,
      engine: 'three',
      analysis: {
        known: [{ id: 'k1', quote: brief.brief, scope: 'global' }],
        assets: [],
        missing: [],
        choices: [{ id: 'c1', question: 'Pacing', decision: 'Multi-cam + slow-mo replay + 2D card', why: 'Editorial emphasis' }],
      },
      viewer: { audience: 'Engineers', assumption: 'Basic physics', intent: 'Observe impact in real time and slow motion' },
      style: {
        principle: 'Clean studio editorial',
        avoid: 'clutter',
        accent: '#38BDF8',
        techniques: [{ id: 't1', method: 'Dual-clock multi-cam editorial', effect: 'Clear impact study' }],
      },
      concept: 'Striker impacts bumper with slow-mo cutaway.',
      audio: {
        mood: 'crisp studio',
        bgm: { style: 'warm_pad', duckOnSpeech: true },
        cues: [{ id: 'cue_hit', event: 'ev_hit', beat: 'b1', kind: 'impact', description: 'metallic impact' }],
      },
      beats: [
        {
          id: 'b1',
          start: 0,
          end: 75,
          before: 'Striker approaches bumper',
          focus: '@striker hits @bumper',
          cue: 'Contact sparks audio',
          after: 'Striker stops at bumper',
          action: '@striker slides right and strikes @bumper',
          copy: 'Impact Study',
          present: ['striker', 'bumper'],
          techniques: ['t1'],
          known: ['k1'],
          choices: ['c1'],
          events: [{ id: 'ev_hit', participants: ['striker', 'bumper'], source: ['k1'], summary: 'striker contacts bumper' }],
          narration: { id: 'vo1', text: 'Watch the slow impact.', language: 'en', padBeforeFrames: 2, padAfterFrames: 2 },
        },
        {
          id: 'b2',
          start: 75,
          end: 90,
          before: 'Impact settled',
          focus: '2D takeaway formula card',
          cue: 'Summary card',
          after: 'Hold complete',
          action: '2D summary card explains the impact conservation.',
          copy: 'Energy Conserved',
          present: ['striker', 'bumper'],
          techniques: ['t1'],
          known: ['k1'],
          choices: ['c1'],
          events: [],
        },
      ],
    };

    const resolvedAudio = resolveAudioManifest(brief, sb, { ttsMode: 'mock_speech_tone' });

    // World simulation: 60 world frames; striker starts at x=200 (w=100 -> right=300), moves +8 px/f toward bumper at x=460
    // -> contact occurs at w = (460 - 300) / 8 = 20!
    const rawRig = {
      fps: 30,
      frames: 90, // editFrames = 90
      entities: [
        { id: 'striker', rest: { w: 100, h: 100, d: 100 }, x: 200, y: 310, z: 0 },
        { id: 'bumper', rest: { w: 100, h: 100, d: 100 }, x: 460, y: 310, z: 0 },
      ],
      events: [
        { id: 'ev_hit', on_contact: { a: 'striker.right', b: 'bumper.left', axis: 'x', tolerance: 2 }, realizes: ['ev_hit'] },
      ],
      drivers: [
        { id: 'd_slide', target: 'striker.x', easing: 'linear', keys: [[0, 200], [50, 600]], stopEvent: 'ev_hit', realizes: ['ev_hit'] },
      ],
      relations: [],
      editorial: {
        worldFrames: 60,
        cameras: {
          wide: { fov: 38, position: [640, 360, 1400], target: [640, 360, 0], keepInFrame: ['striker', 'bumper'] },
          macro: {
            fov: 30,
            position: [460, 340, 900],
            target: [460, 360, 0],
            drivers: [
              // Edit-clock smooth dolly push-in during slow-mo & freeze!
              { id: 'd_cam_push', target: 'position.z', clock: 'edit', easing: 'linear', keys: [[30, 920], [75, 760]] },
            ],
          },
        },
        shots: [
          // Shot 1: Realtime 0..30 observes ev_hit at world=20 -> edit=20 (speed=1.0)
          { id: 'shot_wide', editRange: [0, 30], camera: 'wide', worldMap: { start: 0, speed: 1.0 } },
          // Shot 2: Slow-mo 0.5x replay starting at fixed w=12 -> observes ev_hit (w=20) AGAIN at edit = 30 + (20-12)/0.5 = 46!
          { id: 'shot_slow_replay', editRange: [30, 65], camera: 'macro', worldMap: { start: 12, speed: 0.5 }, transition: { type: 'fade', durationFrames: 4 } },
          // Shot 3: Intentional freeze frame at w=30 while edit-clock camera continues pushing in!
          { id: 'shot_freeze', editRange: [65, 75], camera: 'macro', worldMap: { start: 30, speed: 0.0 } },
          // Shot 4: Pure 2D formula card (hudOnly: true)
          { id: 'shot_card', editRange: [75, 90], hudOnly: true, worldMap: 'continue' },
        ],
      },
    };

    const boundRig = bindAudioEvents(rawRig, resolvedAudio.manifest);
    const compiled = compileRig(boundRig);

    assert.equal(compiled.hasEditorial, true);
    assert.equal(compiled.worldFrames, 60);
    assert.equal(compiled.frames, 90);
    assert.equal(compiled.worldEvents.ev_hit, 20);
    assert.equal(compiled.events.ev_hit, 20);

    // 1. Instant replay projection: ev_hit observed at BOTH edit=20 (speed 1.0) AND edit=46 (speed 0.5)!
    const occs = projectWorldEventToEdit(compiled.editorial, 20);
    assert.equal(occs.length, 2);
    assert.equal(occs[0].shotId, 'shot_wide');
    assert.equal(occs[0].editFrame, 20);
    assert.equal(occs[1].shotId, 'shot_slow_replay');
    assert.equal(occs[1].editFrame, 46);
    assert.equal(occs[1].speed, 0.5);

    // 2. Stateless sampleRigContinuous smoothly interpolates half-world-frame at edit=31 (w=12.5)
    const e30 = compiled(30);
    const e31 = compiled(31);
    assert.equal(e30.editorial.worldFrame, 12);
    assert.equal(e31.editorial.worldFrame, 12.5);
    assert.equal(e30.editorial.isCutFrame, true);
    assert.equal(e30.entities.striker.motionDelta.dx, 0, 'Cut frame must clamp motionDelta to 0 (zero cut smear!)');
    assert.ok(Math.abs(e31.entities.striker.x - (200 + 12.5 * 8)) < 1e-4);
    assert.ok(Math.abs(e31.entities.striker.motionDelta.dx - 4.0) < 1e-4, '0.5x slow-mo scales motionDelta to half speed!');

    // 3. Freeze-frame shot holds world position constant while edit-clock macro camera still glides!
    const f66 = compiled(66);
    const f74 = compiled(74);
    assert.equal(f66.entities.striker.x, f74.entities.striker.x);
    assert.equal(f66.entities.striker.motionDelta.dx, 0);
    assert.ok(f74.camera.position.z < f66.camera.position.z - 20, 'Edit-clock camera driver must move during world freeze frame');
    assert.equal(compiled(80).editorial.hudOnly, true);
    assert.equal(compiled(80).camera, null);

    // 4. sampleRigContinuous discontinuity guard prevents smearing across large jump / visibility pop
    const fakeTable = [
      { frame: 0, entities: { a: { x: 0, y: 0, z: 0, w: 10, h: 10, d: 10, visible: true, anchors: { center: { x: 5, y: 5, z: 5 } } } }, limbs: {}, camera: null },
      { frame: 1, entities: { a: { x: 500, y: 0, z: 0, w: 10, h: 10, d: 10, visible: true, anchors: { center: { x: 505, y: 5, z: 5 } } } }, limbs: {}, camera: null },
    ];
    const interpJump = sampleRigContinuous(fakeTable, 0.5, { maxJumpPx: 180 });
    assert.equal(interpJump.entities.a.x, 0, 'Large jump (>180px) must snap rather than smear');

    // 5. Audio compiler emits BOTH realtime + slow-mo pitched replay SFX clips, and V1-AudioCounterfactual verifies 1/speed scaling!
    const audioPlan = deriveAudioPlan(sb, boundRig, resolvedAudio.manifest);
    const compiledAudio = compileAudioPlan(compiled, audioPlan, resolvedAudio.manifest, sb.beats);
    const sfxClips = compiledAudio.clips.filter(c => c.cueId === 'cue_hit');
    assert.equal(sfxClips.length, 2, 'Expected 2 SFX instances (realtime + slow-mo replay)');
    assert.equal(sfxClips[0].masterIn, 20);
    assert.equal(sfxClips[1].masterIn, 46);
    assert.ok(sfxClips[1].modulation && sfxClips[1].modulation.pitchRate < 0.9, 'Slow-mo replay SFX must automatically pitch down');

    const dummyScene = 'import React from "react"; export default function Scene() { return <svg data-c2v-id="scene-root" />; }';
    const pkg = rigProjectFiles(brief, sb, boundRig, dummyScene, {
      audioManifest: resolvedAudio.manifest,
      audioPlan,
      sourceBuffers: resolvedAudio.assetBuffers,
    });
    const baseDir = join(work, 'base');
    writePackaged(baseDir, pkg);

    const integrity = verifyV1Integrity(baseDir);
    assert.equal(integrity.ok, true, JSON.stringify(integrity.diagnostics, null, 2));

    const acf = verifyV1AudioCounterfactual(integrity.direction, integrity.compiled);
    assert.equal(acf.ok, true, JSON.stringify(acf, null, 2));
    assert.equal(acf.probes.length, 1);
    const [clipRealtime, clipSlow] = acf.probes[0].clips;
    assert.equal(clipRealtime.ok, true);
    assert.equal(clipSlow.ok, true);
    // Crucial 1/speed law: slow-mo clip (speed=0.5) MUST shift by 2x the world delta!
    assert.equal(clipSlow.expectedDelta, acf.probes[0].eventDelta * 2, `Expected 1/0.5 = 2x shift, got ${JSON.stringify(acf.probes[0])}`);

    // 6. extractTemporalContext includes cut frames & freeze ranges
    const tCtx = extractTemporalContext(integrity.direction, integrity.compiled);
    assert.ok(tCtx.declaredEventFrames.includes(30) && tCtx.declaredEventFrames.includes(65) && tCtx.declaredEventFrames.includes(75));
    assert.deepEqual(tCtx.declaredFreezeRanges, [[65, 75]]);

    // 7. L2_editorial surgical edit: re-cuts shot speed with 0 bytes Scene.jsx, locked rigPlanWorld, locked audioManifest!
    assert.ok(EDIT_SCOPES.L2_editorial);
    const edRes = applySurgicalEdit(
      baseDir,
      {
        scope: 'L2_editorial',
        editorialPatch: {
          shots: {
            shot_slow_replay: { worldMap: { start: 16, speed: 0.25 } },
          },
        },
      },
      join(work, 'edits'),
      { editLabel: 'recut-quarter-speed' }
    );
    assert.equal(edRes.ok, true, JSON.stringify(edRes.violations, null, 2));
    assert.equal(edRes.sceneBytesTouched, 0);
    assert.equal(edRes.scopeLockOk, true);
    assert.ok(edRes.lockedArtifactsVerified.includes('rigPlanWorld'));
    // In new 0.25x cut starting at w=16, ev_hit (w=20) lands at edit = 30 + (20-16)/0.25 = 46!
    const edIntegrity = verifyV1Integrity(edRes.snapshotDir);
    assert.equal(edIntegrity.ok, true, JSON.stringify(edIntegrity.diagnostics, null, 2));
    assert.equal(edIntegrity.compiled(34).editorial.worldFrame, 17);

    // 8. Adversarial negatives: scope violation, shot gap, out-of-range world end
    const badScope = applySurgicalEdit(
      baseDir,
      { scope: 'L2_editorial', rigPatch: { entities: { bumper: { x: 500 } } } },
      join(work, 'edits'),
      { editLabel: 'bad-scope' }
    );
    assert.equal(badScope.ok, false);
    assert.ok(badScope.violations.some(v => v.code === 'V3_EDIT_SCOPE_VIOLATION'));

    const badGap = structuredClone(rawRig);
    badGap.editorial.shots[1].editRange = [32, 65];
    assert.throws(() => compileRig(badGap), e => e.code === 'C2V_EDITORIAL_SCHEMA');

    const badRange = structuredClone(rawRig);
    badRange.editorial.shots[0].worldMap = { start: 40, speed: 1.5 };
    assert.throws(() => compileRig(badRange), e => e.code === 'C2V_EDITORIAL_RANGE');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 2: Phase 2B (Live Chrome WebGL2) — Single-Pass Velocity Motion Blur,
//         PiP Secondary Camera Inset, and hudOnly 2D Equation Card
// ============================================================================
test('Phase 2B (Live Chrome WebGL2): Single-pass velocity motion blur, PiP camera inset, and hudOnly 2D card', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v2-p2b-'));
  try {
    const buildDir = (name, blurConfig) => {
      const projDir = join(work, name);
      const brief = {
        task_id: `TEST_P2B_${name}`,
        brief: 'Fast-moving titanium striker flies past a pillar with PiP macro camera, cuts to slow-mo close-up, then shows a 2D equation card.',
        delivery: { width: 960, height: 540, fps: 30, duration_s: [1, 3], video_format: 'MP4', editable_project: true, audio_required: false, frame_count: 30 },
        assets: [],
      };
      const sb = {
        briefHash: storyboardRequest(brief, { requireDirectorStaging: false }).briefHash,
        engine: 'three',
        analysis: {
          known: [{ id: 'k1', quote: brief.brief, scope: 'global' }],
          assets: [],
          missing: [],
          choices: [{ id: 'c1', question: 'Shot list', decision: 'PiP + slow-mo + 2D formula card', why: 'Editorial clarity' }],
        },
        viewer: { audience: 'Engineers', assumption: 'Basic 3D', intent: 'Inspect fast motion with blur & PiP' },
        style: {
          principle: 'Studio PBR with crisp typography',
          avoid: 'smearing static text',
          accent: '#22D3EE',
          techniques: [{ id: 't1', method: 'Velocity motion blur + PiP', effect: 'Cinematic motion' }],
        },
        concept: 'Fast striker motion with PiP and 2D card.',
        beats: [
          {
            id: 'b1',
            start: 0,
            end: 22,
            before: 'Striker left of pillar',
            focus: '@striker rushes across @pillar',
            cue: 'Fast motion with PiP',
            after: 'Slow-mo arrival',
            action: '@striker moves swiftly past @pillar',
            copy: 'VELOCITY BLUR',
            present: ['striker', 'pillar'],
            techniques: ['t1'],
            known: ['k1'],
            choices: ['c1'],
            events: [{ id: 'ev_go', participants: ['striker', 'pillar'], source: ['k1'], summary: 'Striker accelerates' }],
          },
          {
            id: 'b2',
            start: 22,
            end: 30,
            before: 'Motion ends',
            focus: '2D formula card',
            cue: 'Formula summary',
            after: 'End',
            action: 'Clean 2D equation summary card',
            copy: 'KE = 1/2 m v^2',
            present: ['striker', 'pillar'],
            techniques: ['t1'],
            known: ['k1'],
            choices: ['c1'],
            events: [],
          },
        ],
      };
      const rigPlan = {
        fps: 30,
        frames: 30,
        entities: [
          { id: 'striker', rest: { w: 110, h: 110, d: 110 }, x: 220, y: 215, z: 0 },
          { id: 'pillar', rest: { w: 80, h: 160, d: 80 }, x: 640, y: 190, z: -120 },
        ],
        events: [{ id: 'ev_go', at: 0, realizes: ['ev_go'] }],
        drivers: [
          { id: 'd_fast', target: 'striker.x', easing: 'linear', keys: [[0, 220], [20, 620]], realizes: ['ev_go'] },
        ],
        relations: [],
        editorial: {
          worldFrames: 25,
          cameras: {
            wide: { fov: 38, position: [480, 270, 1100], target: [480, 270, 0], keepInFrame: ['striker', 'pillar'] },
            macro: {
              fov: 28,
              position: [560, 250, 750],
              target: [540, 270, 0],
              drivers: [
                // Slow ~0.6 px/frame dolly across [14, 22]: exercises slow-dolly MSAA & smooth velocity ramp
                { id: 'd_macro_dolly', target: 'position.x', clock: 'edit', easing: 'linear', keys: [[14, 560], [22, 565]] },
              ],
            },
          },
          shots: [
            {
              id: 'shot_fast_pip',
              editRange: [0, 14],
              camera: 'wide',
              worldMap: { start: 0, speed: 1.0 },
              pip: { camera: 'macro', rect: [660, 20, 280, 158], borderColor: '#22D3EE', label: 'MACRO CAM' },
            },
            {
              id: 'shot_slow',
              editRange: [14, 22],
              camera: 'macro',
              worldMap: { start: 12, speed: 0.25 },
              transition: { type: 'fade', durationFrames: 3 },
            },
            {
              id: 'shot_2d_card',
              editRange: [22, 30],
              hudOnly: true,
              worldMap: 'continue',
            },
          ],
        },
      };

      const sceneCode = `
import React, { useCallback } from 'react';
import { RigThreeStage } from './rig-three.js';

export default function Scene({ frame, beat, style, rig }) {
  const setup = useCallback((ctx) => {
    const { THREE, scene, cad } = ctx;
    scene.add(new THREE.AmbientLight(0xffffff, 0.5));
    const key = new THREE.DirectionalLight(0xffffff, 1.8);
    key.position.set(3, 5, 7);
    scene.add(key);

    const striker = new THREE.Mesh(
      cad.chamferBox(1.1, 1.1, 1.1, 0.08, 2),
      new THREE.MeshStandardMaterial({ color: 0xf97316, metalness: 0.5, roughness: 0.28 })
    );
    const pillar = new THREE.Mesh(
      cad.chamferBox(0.8, 1.6, 0.8, 0.05, 2),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, metalness: 0.75, roughness: 0.25 })
    );
    pillar.rotation.z = 0.28;
    scene.add(striker, pillar);
    ctx.bind(striker, 'striker');
    ctx.bind(pillar, 'pillar');
    ctx.userData.m = { striker, pillar };
  }, []);

  const update = useCallback((ctx, { rig: r }) => {
    for (const id of ['striker', 'pillar']) {
      const p = ctx.rigToWorld3D(r.entities[id]);
      const m = ctx.userData.m[id];
      m.position.set(p.x, p.y, p.z);
      m.visible = p.visible;
    }
  }, []);

  const renderHud = useCallback(({ rig: r }) => {
    if (r?.editorial?.hudOnly) {
      return (
        <g>
          <rect x="0" y="0" width="960" height="540" fill="#0B1120" />
          <rect x="180" y="160" width="600" height="220" rx="16" fill="#1E293B" stroke="#38BDF8" strokeWidth="2" />
          <text x="480" y="255" textAnchor="middle" fill="#F8FAFC" fontSize="36" fontWeight="700">KINETIC ENERGY</text>
          <text x="480" y="315" textAnchor="middle" fill="#22D3EE" fontSize="28" fontWeight="600">E = 1/2 m v^2</text>
        </g>
      );
    }
    return (
      <g>
        <text x="28" y="42" fill="#F8FAFC" fontSize="20" fontWeight="700">{r?.editorial?.shotId || 'SHOT'}</text>
      </g>
    );
  }, []);

  return (
    <RigThreeStage
      width={960}
      height={540}
      originX={480}
      originY={270}
      frame={frame}
      beat={beat}
      style={style}
      rig={rig}
      studioEnvironment="studio"
      motionBlur={${blurConfig ? JSON.stringify(blurConfig) : 'false'}}
      setup={setup}
      update={update}
      renderHud={renderHud}
    />
  );
}
`;
      const pkg = rigProjectFiles(brief, sb, rigPlan, sceneCode);
      writePackaged(projDir, pkg);
      return projDir;
    };

    const dirBlur = buildDir('with-blur', { shutter: 0.85, samples: 9 });
    const dirSharp = buildDir('no-blur', false);
    const dirNoMsaa = buildDir('blur-no-msaa', { shutter: 0.85, samples: 9, msaaSamples: 0 });

    // 1. Full V1 verification on motion-blurred multi-shot + PiP + hudOnly project!
    const v1 = await runV1Verification(dirBlur, { frames: [6, 14, 18, 25], maxProbes: 0 });
    assert.equal(v1.ok, true, JSON.stringify(v1.diagnostics, null, 2));

    // 2. Directly measure WebGL canvas pixel difference on fast-moving f=8, cut f=14, and slow-dolly edges f=16..20!
    const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
    try {
      const sampleCanvasRegion = async (projDir, targetFrames) => {
        const sess = await openProjectCaptureSession(projDir, { browser });
        try {
          const cap = await sess.captureFrames(targetFrames, {
            inspectFrame: async (page) => {
              return page.evaluate(() => {
                const canvas = document.querySelector('canvas');
                const c2 = document.createElement('canvas');
                c2.width = canvas.width;
                c2.height = canvas.height;
                const g = c2.getContext('2d');
                g.drawImage(canvas, 0, 0);
                // Moving striker center strip (y=180..360, x=240..560), static corner, and isolated tilted metallic pillar (x=580..820, excludes striker)
                const moving = Array.from(g.getImageData(240, 180, 320, 180).data);
                const corner = Array.from(g.getImageData(0, 420, 120, 120).data);
                const pillar = Array.from(g.getImageData(580, 100, 240, 340).data);
                return { moving, corner, pillar };
              });
            },
          });
          return new Map(cap.samples.map(s => [s.frame, s.data]));
        } finally {
          await sess.close();
        }
      };

      const targetFrames = [8, 14, 16, 17, 18, 19, 20];
      const blurMap = await sampleCanvasRegion(dirBlur, targetFrames);
      const sharpMap = await sampleCanvasRegion(dirSharp, targetFrames);
      const noMsaaMap = await sampleCanvasRegion(dirNoMsaa, [16, 17, 18, 19, 20]);
      const arrMad = (a, b) => {
        let s = 0;
        for (let i = 0; i < a.length; i += 4) {
          s += (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3;
        }
        return s / (a.length / 4);
      };
      // Edge 2nd-order temporal flicker metric (d2 = |I(t+1) - 2*I(t) + I(t-1)| on spatial edge pixels)
      const edgeFlicker = (framesList, map, w = 240, h = 340) => {
        const lumas = framesList.map(f => {
          const d = map.get(f).pillar;
          const out = new Float32Array(w * h);
          for (let i = 0; i < w * h; i++) {
            out[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
          }
          return out;
        });
        let sumD2 = 0;
        let edgeCount = 0;
        for (let t = 1; t < lumas.length - 1; t++) {
          const prev = lumas[t - 1];
          const curr = lumas[t];
          const next = lumas[t + 1];
          for (let y = 1; y < h - 1; y++) {
            for (let x = 1; x < w - 1; x++) {
              const idx = y * w + x;
              const gx = Math.abs(curr[idx + 1] - curr[idx - 1]);
              const gy = Math.abs(curr[idx + w] - curr[idx - w]);
              if (gx + gy > 24) {
                sumD2 += Math.abs(next[idx] - 2 * curr[idx] + prev[idx]);
                edgeCount++;
              }
            }
          }
        }
        return edgeCount > 0 ? sumD2 / edgeCount : 0;
      };

      const movingMad = arrMad(blurMap.get(8).moving, sharpMap.get(8).moving);
      const staticCornerMad = arrMad(blurMap.get(8).corner, sharpMap.get(8).corner);
      const cutFrameMovingMad = arrMad(blurMap.get(14).moving, sharpMap.get(14).moving);

      assert.ok(movingMad > 0.35, `Expected visible velocity motion blur on fast-moving striker at f=8, got MAD=${movingMad.toFixed(3)}`);
      assert.ok(
        staticCornerMad < 2.0,
        `Expected razor-sharp static corner background, got MAD=${staticCornerMad.toFixed(3)} (blurRGB=${blurMap.get(8).corner.slice(0, 4).join(',')} sharpRGB=${sharpMap.get(8).corner.slice(0, 4).join(',')})`
      );
      assert.ok(cutFrameMovingMad < movingMad, `Expected cut frame f=14 to suppress cut smear (cut=${cutFrameMovingMad.toFixed(3)} vs fast=${movingMad.toFixed(3)})`);

      // 3. MSAA & slow-dolly anti-shimmer guard: diagonal silhouette with motionBlur MUST preserve MSAA & avoid shimmer amplification!
      const dollyFrames = [16, 17, 18, 19, 20];
      const blurPillarErr = arrMad(blurMap.get(18).pillar, sharpMap.get(18).pillar);
      const noMsaaPillarErr = arrMad(noMsaaMap.get(18).pillar, sharpMap.get(18).pillar);
      const blurEdgeD2 = edgeFlicker(dollyFrames, blurMap);
      const sharpEdgeD2 = edgeFlicker(dollyFrames, sharpMap);
      const noMsaaEdgeD2 = edgeFlicker(dollyFrames, noMsaaMap);
      assert.ok(
        blurPillarErr < 1.2 && blurPillarErr < noMsaaPillarErr,
        `Expected MSAA-enabled motionBlur diagonal silhouette to closely match direct MSAA (blurErr=${blurPillarErr.toFixed(3)}, noMsaaErr=${noMsaaPillarErr.toFixed(3)})`
      );
      assert.ok(
        blurEdgeD2 <= Math.max(sharpEdgeD2 * 1.35, sharpEdgeD2 + 0.5) && blurEdgeD2 < noMsaaEdgeD2,
        `Expected MSAA + smooth velocity ramp to suppress slow-dolly edge shimmer (blurD2=${blurEdgeD2.toFixed(2)}, sharpD2=${sharpEdgeD2.toFixed(2)}, noMsaaD2=${noMsaaEdgeD2.toFixed(2)})`
      );
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 3: Phase 2C (Live Chrome WebGL2) — Preloaded .glb Asset Registry +
//         Socket Mount & Transparent/Cutaway-Aware V1_DOM_ANCHOR_OCCLUDED
// ============================================================================
test('Phase 2C (Live Chrome WebGL2): Preloaded .glb Asset Registry + Socket Mount & Transparent/Cutaway-Aware V1_DOM_ANCHOR_OCCLUDED', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v2-p2c-'));
  try {
    const glbBuf = buildMinimalGlbWithSocket('socket_tip', [0, 0.75, 0]);

    const buildGlbAndOccProject = (name, shieldMode) => {
      // shieldMode: 'glass' (transparent opacity 0.25 -> PASS), 'cutaway' (clipped front half -> PASS), 'opaque_wall' (solid -> FAIL V1_DOM_ANCHOR_OCCLUDED!)
      const projDir = join(work, name);
      const brief = {
        task_id: `TEST_P2C_${name}`,
        brief: 'Mount a beacon on a preloaded GLB pod socket and inspect visibility through a front shield.',
        delivery: { width: 960, height: 540, fps: 30, duration_s: [1, 2], video_format: 'MP4', editable_project: true, audio_required: false, frame_count: 30 },
        assets: [],
      };
      const sb = {
        briefHash: storyboardRequest(brief, { requireDirectorStaging: false }).briefHash,
        engine: 'three',
        analysis: {
          known: [{ id: 'k1', quote: brief.brief, scope: 'global' }],
          assets: [],
          missing: [],
          choices: [{ id: 'c1', question: 'Asset mount', decision: 'Preloaded GLB + socket mount', why: 'Clean industrial geometry' }],
        },
        viewer: { audience: 'Engineers', assumption: 'Basic 3D', intent: 'Inspect socketed GLB part' },
        style: {
          principle: 'Studio inspection',
          avoid: 'blocked hero',
          accent: '#22D3EE',
          techniques: [{ id: 't1', method: 'GLB preload + cutaway plane', effect: 'Clear internal view' }],
        },
        concept: 'GLB pod with socketed beacon behind shield.',
        beats: [{
          id: 'b1',
          start: 0,
          end: 30,
          before: 'Pod at center',
          focus: '@pod.beacon visible behind @shield',
          cue: 'Clear inspection',
          after: 'Complete',
          action: '@pod holds @pod.beacon in alignment with @shield cleanly',
          copy: 'GLB SOCKET TEST',
          present: ['pod', 'shield'],
          techniques: ['t1'],
          known: ['k1'],
          choices: ['c1'],
          events: [{ id: 'ev_show', participants: ['pod', 'shield'], source: ['k1'], summary: 'Assembly visible' }],
        }],
      };
      const rigPlan = {
        fps: 30,
        frames: 30,
        assets: [
          { id: 'test_pod', path: 'models/test_pod.glb', normalizeHeight: 1.6 },
        ],
        entities: [
          { id: 'pod', rest: { w: 160, h: 160, d: 160 }, x: 400, y: 190, z: 0 },
          { id: 'pod.beacon', rest: { w: 48, h: 48, d: 48 }, x: 456, y: 115, z: 0 },
          { id: 'shield', rest: { w: 280, h: 280, d: 20 }, x: 340, y: 130, z: 260 },
        ],
        events: [{ id: 'ev_show', at: 0, realizes: ['ev_show'] }],
        drivers: [],
        relations: [
          { id: 'r_mount', type: 'attach', child: 'pod.beacon', parent: 'pod', when: [0, 30], realizes: ['ev_show'] },
          { id: 'r_keep_front', type: 'align', target: 'shield.center', ref: 'pod.center', axes: 'xy', when: [0, 30], realizes: ['ev_show'] },
        ],
        camera: {
          fov: 38,
          position: [480, 270, 1200],
          target: [480, 270, 0],
          keepInFrame: ['pod', 'shield'],
          checkOcclusion: ['pod'],
        },
      };

      const shieldSetup = shieldMode === 'glass'
        ? `const shieldMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.22, depthWrite: false });`
        : shieldMode === 'cutaway'
          ? `const clipPlane = cad.cutawayPlane([0, 0, -1], 2.0);
             const shieldMat = new THREE.MeshStandardMaterial({ color: 0x64748b, metalness: 0.7, roughness: 0.35, clippingPlanes: [clipPlane] });`
          : `const shieldMat = new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.8, roughness: 0.3 });`;

      const sceneCode = `
import React, { useCallback } from 'react';
import { RigThreeStage } from './rig-three.js';

export default function Scene({ frame, beat, style, rig }) {
  const setup = useCallback((ctx) => {
    const { THREE, scene, cad, assets } = ctx;
    scene.add(new THREE.AmbientLight(0xffffff, 0.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.5);
    key.position.set(4, 6, 8);
    scene.add(key);

    // Instantiate preloaded GLB pod and mount beacon onto named GLTF node "socket_tip"!
    const podGroup = assets.instantiate('test_pod');
    const beacon = new THREE.Mesh(
      new THREE.SphereGeometry(0.24, 16, 16),
      new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0x78350f, roughness: 0.2 })
    );
    assets.mountToSocket(podGroup, 'socket_tip', beacon);
    scene.add(podGroup);

    ${shieldSetup}
    const shieldMesh = new THREE.Mesh(new THREE.BoxGeometry(2.8, 2.8, 0.2), shieldMat);
    shieldMesh.name = 'shield_panel';
    scene.add(shieldMesh);

    ctx.bind(podGroup, 'pod');
    ctx.bindPart(beacon, 'pod', 'beacon');
    ctx.bind(shieldMesh, 'shield');
    ctx.userData.m = { pod: podGroup, shield: shieldMesh };
  }, []);

  const update = useCallback((ctx, { rig: r }) => {
    const pp = ctx.rigToWorld3D(r.entities.pod);
    ctx.userData.m.pod.position.set(pp.x, pp.y, pp.z);
    const sp = ctx.rigToWorld3D(r.entities.shield);
    ctx.userData.m.shield.position.set(sp.x, sp.y, sp.z);
  }, []);

  return (
    <RigThreeStage
      width={960}
      height={540}
      originX={480}
      originY={270}
      frame={frame}
      beat={beat}
      style={style}
      rig={rig}
      studioEnvironment="industrial"
      setup={setup}
      update={update}
    />
  );
}
`;
      const pkg = rigProjectFiles(brief, sb, rigPlan, sceneCode, {
        glbBuffers: { test_pod: glbBuf },
      });
      writePackaged(projDir, pkg);
      return projDir;
    };

    // 1. Transparent glass shield -> PASSES with 0 occlusion issues + GLB socket binding & 3D counterfactual!
    const glassDir = buildGlbAndOccProject('glass', 'glass');
    const glassV1 = await runV1Verification(glassDir, { frames: [0, 10], maxProbes: 1 });
    assert.equal(glassV1.ok, true, JSON.stringify(glassV1.diagnostics, null, 2));
    assert.equal(glassV1.dom.occlusionIssues.length, 0);
    assert.equal(glassV1.counterfactual.ok, true);

    // 2. Cutaway clipping-plane shield (front shield sliced away by cutawayPlane z <= 2.0 while shield sits at z=2.7) -> PASSES!
    const cutDir = buildGlbAndOccProject('cutaway', 'cutaway');
    const cutV1 = await runV1Verification(cutDir, { frames: [10], maxProbes: 0 });
    assert.equal(cutV1.ok, true, JSON.stringify(cutV1.diagnostics, null, 2));
    assert.equal(cutV1.dom.occlusionIssues.length, 0);

    // 3. Solid opaque unclipped wall blocking pod -> FAILS deterministically with V1_DOM_ANCHOR_OCCLUDED!
    const wallDir = buildGlbAndOccProject('wall', 'opaque_wall');
    const wallV1 = await runV1Verification(wallDir, { frames: [10], maxProbes: 0 });
    assert.equal(wallV1.ok, false);
    assert.ok(
      wallV1.diagnostics.some(d => d.code === 'V1_DOM_ANCHOR_OCCLUDED' && d.layer === 'L2_relation'),
      `Expected V1_DOM_ANCHOR_OCCLUDED routed to L2_relation, got ${JSON.stringify(wallV1.diagnostics)}`
    );
    assert.equal(wallV1.dom.occlusionIssues[0].occludedBy, 'shield');

    // 4. Negative AST firewall: Scene.jsx importing GLTFLoader directly is forbidden!
    const badAst = checkSceneAudioFirewall(
      `import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'; export default () => null;`,
      { engine: 'three' }
    );
    assert.equal(badAst.ok, false);
    assert.ok(badAst.violations.some(v => v.code === 'V1_SCENE_FORBIDDEN_IMPORT'));

    // 5. Negative GLB integrity tamper check: flipping 1 byte of public/models/test_pod.glb is caught!
    const glbDiskPath = join(glassDir, 'public/models/test_pod.glb');
    assert.equal(existsSync(glbDiskPath), true);
    const tampered = Buffer.from(readFileSync(glbDiskPath));
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(glbDiskPath, tampered);
    const tamperCheck = verifyV1Integrity(glassDir);
    assert.equal(tamperCheck.ok, false);
    assert.ok(tamperCheck.diagnostics.some(d => d.code === 'V1_GLB_ASSET_MISMATCH'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
