// Positive + adversarial negative test suite for Multi-Engine Three.js WebGL2 3D backend (`engine: 'three'`).
// Covers: engine registry, storyboard/package wiring, synchronous RigThreeStage 3D->2D Box3 projection,
// V1-A (10 hashes, AST firewall, live 3D scanBindings, orbiting-camera 3D counterfactual, audio counterfactual),
// V2 3D evidence pack, V3 byte-lock on rig-three.js, real Remotion 3D WebGL MP4 render + V1-B audio/video flicker,
// and adversarial negatives (hardcoded 3D decoupling, 3D offstage leak, cross-engine import isolation, tamper detection).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { bundle } from '@remotion/bundler';
import { openBrowser, selectComposition, renderMedia } from '@remotion/renderer';
import { execFf } from '../../src/ffbin.mjs';
import { compileRig } from './compile.mjs';
import { DEFAULT_ENGINE, SUPPORTED_ENGINES, getEngineAdapter, resolveEngine } from './engines/index.mjs';
import { resolveAudioManifest } from './audio-assets.mjs';
import { bindAudioEvents, deriveAudioPlan } from './audio.mjs';
import { rigProjectFiles } from './package.mjs';
import { sceneRequest, storyboardRequest } from './storyboard.mjs';
import {
  checkSceneAudioFirewall,
  repoWebpackOverride,
  resolveChromePath,
  runV1Verification,
  verifyV1Dom,
  verifyV1Integrity,
  verifyV1RenderedAudio,
} from './verify/v1-whitebox.mjs';
import { buildV2EvidencePack } from './verify/v2-visual-pack.mjs';
import { applyAndGateL3Edit } from './verify/v3-repair.mjs';

function buildThreeAudiovisualFixture({ sceneMutator = null } = {}) {
  const brief = {
    task_id: 'T3D_TEST',
    brief: 'A 3D metallic mover with an attached crystal slides toward a steel pillar pad, strikes it with synchronized sound, then reveals a secondary cube.',
    delivery: {
      width: 1920,
      height: 1080,
      fps: 30,
      frame_count: 60,
      duration_s: [1.5, 3.0],
      video_format: 'MP4',
      audio_required: true,
    },
    assets: [],
  };

  const req = storyboardRequest(brief, { requireDirectorStaging: false, requireAudio: true });
  const storyboard = {
    briefHash: req.briefHash,
    engine: 'three',
    analysis: {
      known: [{ id: 'k1', quote: 'metallic mover with an attached crystal slides toward a steel pillar pad', scope: 'global' }],
      assets: [],
      missing: [],
      choices: [{ id: 'c1', question: '3D camera angle', decision: 'gentle 3D orbital dolly', why: 'highlights 3D depth' }],
    },
    viewer: { audience: 'engineers', assumption: 'understands 3D motion', intent: 'inspect causal 3D contact' },
    style: {
      principle: 'Clean PBR studio lighting with brushed cobalt metal and championship gold crystal',
      avoid: 'flat unlit wireframes or floating shadows',
      accent: '#FDB927',
      techniques: [{ id: 't1', method: 'PBR shadows + orbiting perspective camera', effect: 'clear spatial depth' }],
    },
    concept: 'Causal 3D contact with synced audio',
    audio: {
      mood: 'precise studio acoustics',
      bgm: { style: 'warm_pad', duckOnSpeech: true },
      cues: [
        { id: 'cue_hit', event: 'ev_hit', beat: 'b1', kind: 'impact', description: 'metallic strike on contact' },
      ],
    },
    beats: [
      {
        id: 'b1',
        start: 0,
        end: 36,
        before: 'mover rests left of pillar',
        focus: '@mover carrying @rider approaches @pillar.pad',
        cue: '@mover strikes @pillar.pad triggering impact',
        after: 'mover stops flush against pillar',
        action: '@mover slides right with @rider on top and contacts @pillar.pad',
        copy: '3D CAUSAL STRIKE',
        present: ['mover', 'rider', 'pillar'],
        techniques: ['t1'],
        known: ['k1'],
        choices: ['c1'],
        events: [{ id: 'ev_hit', participants: ['mover', 'pillar.pad'], source: ['k1'], summary: 'mover hits pillar pad' }],
        narration: { id: 'vo1', text: 'Contact drives sound.', language: 'en', padBeforeFrames: 2, padAfterFrames: 2 },
      },
      {
        id: 'b2',
        start: 36,
        end: 60,
        before: 'mover rests against pillar',
        focus: '@late_cube appears on the right pedestal',
        cue: '@late_cube enters cleanly in beat two',
        after: 'final 3D tableau holds',
        action: '@late_cube enters while @mover, @rider, and @pillar hold',
        copy: 'SECONDARY REVEAL',
        present: ['mover', 'rider', 'pillar', 'late_cube'],
        techniques: ['t1'],
        known: ['k1'],
        choices: ['c1'],
      },
    ],
  };

  const { manifest: audioManifest, assetBuffers: sourceBuffers } = resolveAudioManifest(brief, storyboard, {
    ttsMode: 'mock_speech_tone',
  });

  const rawRig = {
    fps: 30,
    frames: 60,
    entities: [
      { id: 'mover', rest: { w: 140, h: 140 }, x: 520, y: 500, visible: true, state: 'sliding' },
      { id: 'rider', rest: { w: 72, h: 72 }, x: 554, y: 428, visible: true, state: 'riding' },
      { id: 'pillar', rest: { w: 160, h: 280 }, x: 1020, y: 400, visible: true, state: 'standing', anchors: { padMount: { u: 0, v: 0.5 } } },
      { id: 'pillar.pad', rest: { w: 32, h: 120 }, x: 1004, y: 480, visible: true, state: 'idle' },
      { id: 'late_cube', rest: { w: 120, h: 120 }, x: 1320, y: 500, visible: false, state: 'hidden' },
    ],
    events: [
      {
        id: 'ev_hit',
        on_contact: { a: 'mover.right', b: 'pillar.pad.left', axis: 'x', tolerance: 6, when: [0, 36] },
        realizes: ['ev_hit'],
      },
    ],
    drivers: [
      {
        id: 'drv_mover_x',
        target: 'mover.x',
        when: [0, 36],
        stopEvent: 'ev_hit',
        keys: [
          [0, 520, 'linear'],
          [30, 960, 'linear'],
        ],
        realizes: ['ev_hit'],
      },
    ],
    relations: [
      { id: 'rel_rider_attach', type: 'attach', child: 'rider', parent: 'mover', childAnchor: 'bottom', parentAnchor: 'top', mode: 'rigid', when: [0, 60] },
      { id: 'rel_pad_attach', type: 'attach', child: 'pillar.pad', parent: 'pillar', childAnchor: 'center', parentAnchor: 'padMount', mode: 'rigid', when: [0, 60] },
    ],
    stateChanges: [
      { target: 'pillar.pad', at: 'ev_hit', state: 'struck', realizes: ['ev_hit'] },
      { target: 'late_cube', at: 36, visible: true, state: 'shown' },
    ],
  };

  const boundRig = bindAudioEvents(rawRig, audioManifest);
  const compiled = compileRig(boundRig);
  const audioPlan = deriveAudioPlan(storyboard, boundRig, audioManifest);

  let sceneCode = `import React, { useCallback } from 'react';
import * as THREE from 'three';
import { RigThreeStage } from './rig-three.js';

export default function Scene({ frame, beat, style, rig, audio }) {
  const setup = useCallback((ctx) => {
    const { scene, camera, bind, bindPart } = ctx;
    scene.background = new THREE.Color('#0B1324');

    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x0f172a, 0.9);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff7ed, 2.2);
    keyLight.position.set(6, 9, 10);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x38bdf8, 1.1);
    rimLight.position.set(-7, 4, -6);
    scene.add(rimLight);

    // Studio floor receiving shadows
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(36, 20),
      new THREE.MeshStandardMaterial({ color: 0x101c36, roughness: 0.78, metalness: 0.15 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0, -1.9, 0);
    floor.receiveShadow = true;
    scene.add(floor);

    const moverMat = new THREE.MeshStandardMaterial({ color: 0x2563eb, metalness: 0.65, roughness: 0.28 });
    const mover = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), moverMat);
    mover.castShadow = true;
    mover.receiveShadow = true;
    scene.add(mover);
    bind(mover, 'mover');

    const riderMat = new THREE.MeshStandardMaterial({ color: 0xfdb927, metalness: 0.85, roughness: 0.2, emissive: 0x6b4500, emissiveIntensity: 0.35 });
    const rider = new THREE.Mesh(new THREE.OctahedronGeometry(0.36, 0), riderMat);
    rider.castShadow = true;
    scene.add(rider);
    bind(rider, 'rider');

    const pillarGroup = new THREE.Group();
    const pillarMesh = new THREE.Mesh(
      new THREE.BoxGeometry(1.6, 2.8, 1.6),
      new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.72, roughness: 0.32 })
    );
    pillarMesh.castShadow = true;
    pillarMesh.receiveShadow = true;
    pillarGroup.add(pillarMesh);
    scene.add(pillarGroup);
    bind(pillarGroup, 'pillar');

    const padMat = new THREE.MeshStandardMaterial({ color: 0xf97316, metalness: 0.5, roughness: 0.3, emissive: 0x000000 });
    const pad = new THREE.Mesh(new THREE.BoxGeometry(0.32, 1.2, 1.2), padMat);
    pad.castShadow = true;
    scene.add(pad);
    bindPart(pad, 'pillar', 'pad');

    const lateCube = new THREE.Mesh(
      new THREE.BoxGeometry(1.2, 1.2, 1.2),
      new THREE.MeshStandardMaterial({ color: 0x10b981, metalness: 0.55, roughness: 0.25 })
    );
    lateCube.castShadow = true;
    scene.add(lateCube);
    bind(lateCube, 'late_cube');

    ctx.userData = { mover, rider, pillarGroup, pad, padMat, lateCube };
  }, []);

  const update = useCallback((ctx, { frame: f, rig: r, audio: a }) => {
    const { camera, rigToWorld3D, userData } = ctx;
    const { mover, rider, pillarGroup, pad, padMat, lateCube } = userData;

    // Smooth orbiting 3D perspective camera (tests 3D counterfactual under real perspective camera!)
    const orbit = (f / Math.max(1, r.frames - 1)) * 0.38 - 0.19;
    camera.position.set(Math.sin(orbit) * 14.5, 2.2, Math.cos(orbit) * 14.5);
    camera.lookAt(0, -0.2, 0);

    const pm = rigToWorld3D(r.entities.mover, { z: 0 });
    mover.visible = pm.visible;
    mover.position.set(pm.x, pm.y, pm.z);
    mover.rotation.z = pm.rotZ;

    const pr = rigToWorld3D(r.entities.rider, { z: 0 });
    rider.visible = pr.visible;
    /* RIDER_POS_START */
    rider.position.set(pr.x, pr.y, pr.z);
    /* RIDER_POS_END */
    rider.rotation.y = f * 0.08;

    const pp = rigToWorld3D(r.entities.pillar, { z: 0 });
    pillarGroup.visible = pp.visible;
    pillarGroup.position.set(pp.x, pp.y, pp.z);

    const ppad = rigToWorld3D(r.entities['pillar.pad'], { z: 0 });
    pad.visible = ppad.visible;
    pad.position.set(ppad.x, ppad.y, ppad.z);
    const hitF = r.events.ev_hit;
    const flash = Number.isInteger(hitF) && f >= hitF ? Math.max(0, 1 - (f - hitF) / 10) : 0;
    padMat.emissive.setHex(0xfdb927);
    padMat.emissiveIntensity = flash * 1.4 + (a?.busRms?.sfx ?? 0) * 0.5;

    const pl = rigToWorld3D(r.entities.late_cube, { z: 0 });
    /* LATE_VIS_START */
    lateCube.visible = pl.visible;
    /* LATE_VIS_END */
    lateCube.position.set(pl.x, pl.y, pl.z);
    lateCube.rotation.y = f * 0.05;
  }, []);

  const renderHud = useCallback(({ beat: b, audio: a }) => (
    <g fontFamily="system-ui, -apple-system, sans-serif">
      <rect x="64" y="42" width="440" height="54" rx="10" fill="rgba(9, 14, 26, 0.82)" stroke="#FDB927" strokeWidth="1.5" />
      <text x="86" y="76" fill="#FFFFFF" fontSize="22" fontWeight="800" letterSpacing="0.06em">
        {b?.copy || '3D ENGINE DEMO'}
      </text>
      <text x="1840" y="76" textAnchor="end" fill="#94A3B8" fontSize="15" fontWeight="700">
        {a?.speaking ? 'AUDIO ACTIVE' : 'THREE.JS WEBGL2'}
      </text>
    </g>
  ), []);

  return (
    <RigThreeStage
      width={1920}
      height={1080}
      frame={frame}
      beat={beat}
      style={style}
      rig={rig}
      audio={audio}
      background="#0B1324"
      fov={38}
      setup={setup}
      update={update}
      renderHud={renderHud}
    />
  );
}
`;

  if (typeof sceneMutator === 'function') {
    sceneCode = sceneMutator(sceneCode);
  }

  return { brief, storyboard, audioManifest, sourceBuffers, rawRig, boundRig, compiled, audioPlan, sceneCode };
}

async function writePackedToDir(dir, packed) {
  mkdirSync(dir, { recursive: true });
  await writeFile(join(dir, 'project.json'), JSON.stringify(packed.project, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(packed.files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  for (const [rel, buf] of Object.entries(packed.generatedAssets ?? {})) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    await writeFile(full, buf);
  }
  if (packed.audioMix?.mixPublicPath && packed.audioMix?.mixWav) {
    const full = join(dir, packed.audioMix.mixPublicPath);
    mkdirSync(dirname(full), { recursive: true });
    await writeFile(full, packed.audioMix.mixWav);
  }
}

// ============================================================================
// Unit: Engine Registry, SceneRequest Routing & Cross-Engine AST Isolation (N3)
// ============================================================================
test('N3 + Unit: Engine registry, sceneRequest routing, cross-engine AST firewall, and rig-three.js tamper detection', async () => {
  assert.equal(resolveEngine(undefined), DEFAULT_ENGINE);
  assert.equal(resolveEngine('svg'), 'svg');
  assert.equal(resolveEngine('three'), 'three');
  assert.ok(SUPPORTED_ENGINES.includes('three'));
  assert.throws(() => resolveEngine('blender_fake'), err => err.code === 'C2V_UNSUPPORTED_ENGINE');

  const fx = buildThreeAudiovisualFixture();
  const req3d = sceneRequest(fx.brief, fx.storyboard, fx.boundRig, fx.compiled);
  assert.equal(req3d.engine, 'three');
  assert.match(req3d.instructions, /RigThreeStage/);

  // Cross-engine AST firewall: `three` import allowed ONLY on engine='three', blocked on engine='svg'
  assert.equal(checkSceneAudioFirewall(fx.sceneCode, { engine: 'three' }).ok, true);
  const svgCheck = checkSceneAudioFirewall(fx.sceneCode, { engine: 'svg' });
  assert.equal(svgCheck.ok, false);
  assert.ok(svgCheck.violations.some(v => v.code === 'V1_SCENE_FORBIDDEN_IMPORT' && v.message.includes('"three"')));

  // Audio/network/global bans remain strictly enforced on engine='three'
  const rogueAudio = fx.sceneCode.replace("import * as THREE from 'three';", "import * as THREE from 'three';\nimport { Audio } from 'remotion';");
  assert.equal(checkSceneAudioFirewall(rogueAudio, { engine: 'three' }).ok, false);
  const rogueWindow = fx.sceneCode + '\nconst x = window.location;\n';
  assert.equal(checkSceneAudioFirewall(rogueWindow, { engine: 'three' }).ok, false);

  // Tampering rig-three.js on disk MUST fail verifyV1Integrity with V1_HASH_MISMATCH
  const tmp = await mkdtemp(join(tmpdir(), 'c2v-three-tamper-'));
  try {
    const packed = rigProjectFiles(fx.brief, fx.storyboard, fx.boundRig, fx.sceneCode, {
      audioManifest: fx.audioManifest,
      audioPlan: fx.audioPlan,
      sourceBuffers: fx.sourceBuffers,
    });
    assert.ok(packed.files['rig-three.js']);
    await writePackedToDir(tmp, packed);
    assert.equal(verifyV1Integrity(tmp).ok, true);

    await writeFile(join(tmp, 'rig-three.js'), packed.files['rig-three.js'] + '\n// tampered\n', 'utf8');
    const tampered = verifyV1Integrity(tmp);
    assert.equal(tampered.ok, false);
    assert.ok(tampered.diagnostics.some(d => d.code === 'V1_HASH_MISMATCH' && d.field === 'threeStage'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Positive P1 + P2 + P3: Full 3D Three.js V1-A, V2 Evidence Pack, V3 Byte-Lock & Real MP4 V1-B
// ============================================================================
test('P1 + P2 + P3: Three.js 3D audiovisual scene passes V1-A (orbiting 3D counterfactual + audio), V2 pack, V3 lock, and real MP4 V1-B', async () => {
  const fx = buildThreeAudiovisualFixture();
  const packed = rigProjectFiles(fx.brief, fx.storyboard, fx.boundRig, fx.sceneCode, {
    audioManifest: fx.audioManifest,
    audioPlan: fx.audioPlan,
    sourceBuffers: fx.sourceBuffers,
  });

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-three-e2e-'));
  const projDir = join(tmp, 'project');
  const packDir = join(tmp, 'pack');
  const v3WorkDir = join(tmp, 'v3-work');
  const mp4Path = join(tmp, 'three-demo.mp4');
  let browser;

  try {
    await writePackedToDir(projDir, packed);

    // P1: Full V1-A (10 hashes, 100% live 3D->2D Box3 scanBindings, 60/60 audio clearance, 3D visual & audio counterfactuals)
    const v1 = await runV1Verification(projDir, { maxFrames: 8, maxProbes: 2, scanAllAudioFrames: true });
    assert.equal(v1.ok, true, `3D V1-A failed: ${JSON.stringify(v1.diagnostics, null, 2)}`);
    assert.equal(v1.dom.bindingSummary.locatedRate, 1);
    assert.equal(v1.dom.bindingSummary.offstageLeakCount, 0);
    assert.equal(v1.dom.textLayoutIssues.length, 0);
    assert.equal(v1.dom.audioClearance.ok, true);
    assert.equal(v1.dom.audioClearance.scannedFrames, 60);
    assert.equal(v1.counterfactual.ok, true);
    assert.ok(v1.counterfactual.probeCount >= 1);
    assert.ok(
      v1.counterfactual.probes.some(p => p.coupled.some(c => c.coordSpace === 'three_world_box3' && c.ok)),
      'Expected 3D counterfactual to measure live three_world_box3 coordinates'
    );
    assert.equal(v1.audioCounterfactual.ok, true);
    assert.equal(v1.audioCounterfactual.status, 'pass');

    // P2a: Unmodified V2 evidence pack works natively on 3D Three.js projections
    await buildV2EvidencePack(projDir, v1, packDir);
    for (const rel of ['manifest.json', 'full-contact-sheet.png', 'overlays/overlay-sheet.png', 'crops/entities-sheet-01.png']) {
      const p = join(packDir, rel);
      assert.ok(existsSync(p) && statSync(p).size > 200, `Missing or empty V2 3D artifact: ${rel}`);
    }

    // P2b: Unmodified V3 applyAndGateL3Edit byte-locks rig-three.js and passes clean 3D material edit
    const tamperedGate = await applyAndGateL3Edit(projDir, fx.sceneCode, v3WorkDir, {
      versionLabel: 'tamper-rt',
      preGateHook: async snapDir => {
        await writeFile(join(snapDir, 'rig-three.js'), '// tampered three runtime\n', 'utf8');
      },
    });
    assert.equal(tamperedGate.ok, false);
    assert.ok(tamperedGate.violations.some(v => v.code === 'V3_LOCKED_FILE_TAMPERED' && v.file === 'rig-three.js'));

    const edited3D = fx.sceneCode.replace('color: 0x2563eb', 'color: 0x1d4ed8');
    const cleanGate = await applyAndGateL3Edit(projDir, edited3D, v3WorkDir, {
      versionLabel: 'clean-3d-edit',
      v1Options: { maxFrames: 6, maxProbes: 1, scanAllAudioFrames: false },
    });
    assert.equal(cleanGate.ok, true, `Clean 3D L3 edit failed gate: ${JSON.stringify(cleanGate.violations)}`);
    assert.equal(cleanGate.lockedFilesIntact, true);

    // P3: Real Remotion renderMedia (concurrency=1, lossless PNG + 320k AAC) + V1-B (audio + video flicker + non-blank pixels)
    const bundleOut = join(tmp, 'bundle');
    const serveUrl = await bundle({
      entryPoint: resolve(projDir, 'entry.jsx'),
      rootDir: projDir,
      publicDir: resolve(projDir, 'public'),
      outDir: bundleOut,
      enableCaching: false,
      gitSource: null,
      webpackOverride: repoWebpackOverride,
    });
    browser = await openBrowser('chrome', { browserExecutable: resolveChromePath() });
    const opts = { serveUrl, inputProps: {}, puppeteerInstance: browser, overwrite: true, logLevel: 'error' };
    const composition = await selectComposition({ ...opts, id: 'FirstDraft' });
    await renderMedia({
      ...opts,
      composition,
      outputLocation: mp4Path,
      codec: 'h264',
      audioCodec: 'aac',
      audioBitrate: '320k',
      pixelFormat: 'yuv420p',
      imageFormat: 'png',
      crf: 18,
      concurrency: 1,
      offthreadVideoThreads: 1,
      disallowParallelEncoding: true,
      ffmpegOverride: ({ args }) => [...args.slice(0, -1), '-threads:v', '1', args.at(-1)],
    });

    const v1b = await verifyV1RenderedAudio(projDir, mp4Path);
    assert.equal(v1b.ok, true, `3D MP4 V1-B failed: ${JSON.stringify(v1b.diagnostics, null, 2)}`);
    assert.equal(v1b.videoCheck.ok, true);
    assert.equal(v1b.videoCheck.flickerCount, 0);
    assert.ok(v1b.channels.left.waveformSnrDb >= 20);

    // Verify rendered 3D frame actually has visible non-uniform lit WebGL content (not blank canvas)
    const samplePng = join(tmp, 'f30.png');
    execFf('ffmpeg', ['-y', '-ss', '1.0', '-i', mp4Path, '-vf', 'scale=160:90', '-frames:v', '1', samplePng]);
    const buf = readFileSync(samplePng);
    let pos = 8;
    const idats = [];
    while (pos < buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      if (type === 'IDAT') idats.push(buf.subarray(pos + 8, pos + 8 + len));
      pos += 12 + len;
    }
    const raw = inflateSync(Buffer.concat(idats));
    let brightPixels = 0;
    for (let i = 0; i < raw.length; i += 3) {
      if (raw[i] > 60 || raw[i + 1] > 60 || raw[i + 2] > 60) brightPixels++;
    }
    assert.ok(brightPixels > 200, `Expected lit 3D geometry pixels in rendered MP4, found only ${brightPixels}`);
  } finally {
    try { await browser?.close({ silent: true }); } finally { await rm(tmp, { recursive: true, force: true }); }
  }
});

// ============================================================================
// Negative N1 + N2: Hardcoded 3D Decoupling & 3D Offstage Leak
// ============================================================================
test('N1 + N2: V1 catches hardcoded 3D mesh decoupling (V1_COUNTERFACTUAL_DECOUPLED) and 3D offstage leaks (V1_DOM_OFFSTAGE_LEAK)', async () => {
  // N1: Hardcode rider mesh at fixed 3D position -> passes scanBindings, FAILS 3D counterfactual!
  const fxDecoupled = buildThreeAudiovisualFixture({
    sceneMutator: code =>
      code.replace(
        /\/\* RIDER_POS_START \*\/[\s\S]*?\/\* RIDER_POS_END \*\//,
        'rider.position.set(-3.5, 0.76, 0);'
      ),
  });
  const tmp1 = await mkdtemp(join(tmpdir(), 'c2v-three-n1-'));
  try {
    const packed = rigProjectFiles(fxDecoupled.brief, fxDecoupled.storyboard, fxDecoupled.boundRig, fxDecoupled.sceneCode, {
      audioManifest: fxDecoupled.audioManifest,
      audioPlan: fxDecoupled.audioPlan,
      sourceBuffers: fxDecoupled.sourceBuffers,
    });
    await writePackedToDir(tmp1, packed);
    const v1 = await runV1Verification(tmp1, { maxFrames: 6, maxProbes: 2, scanAllAudioFrames: false });
    assert.equal(v1.dom.ok, true, 'Decoupled 3D mesh should still locate in DOM baseline');
    assert.equal(v1.counterfactual.ok, false);
    assert.ok(v1.counterfactual.diagnostics.some(d => d.code === 'V1_COUNTERFACTUAL_DECOUPLED' && d.target === 'rider'));
  } finally {
    await rm(tmp1, { recursive: true, force: true });
  }

  // N2: Leave offstage 3D mesh visible during beat 1 -> FAILS V1 with V1_DOM_OFFSTAGE_LEAK!
  const fxLeak = buildThreeAudiovisualFixture({
    sceneMutator: code =>
      code.replace(
        /\/\* LATE_VIS_START \*\/[\s\S]*?\/\* LATE_VIS_END \*\//,
        'lateCube.visible = true;'
      ),
  });
  const tmp2 = await mkdtemp(join(tmpdir(), 'c2v-three-n2-'));
  try {
    const packed = rigProjectFiles(fxLeak.brief, fxLeak.storyboard, fxLeak.boundRig, fxLeak.sceneCode, {
      audioManifest: fxLeak.audioManifest,
      audioPlan: fxLeak.audioPlan,
      sourceBuffers: fxLeak.sourceBuffers,
    });
    await writePackedToDir(tmp2, packed);
    const dom = await verifyV1Dom(tmp2, { frames: [15, 45], scanAllAudioFrames: false });
    assert.equal(dom.ok, false);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_DOM_OFFSTAGE_LEAK' && d.target === 'late_cube'));
  } finally {
    await rm(tmp2, { recursive: true, force: true });
  }
});
