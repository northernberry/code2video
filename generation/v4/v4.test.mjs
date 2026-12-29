// Code2Video v4.0 Comprehensive Test Suite (Unit + Adversarial Negatives + Real Headless Chromium & WebGL E2E)
// Run: node generation/v4/v4.test.mjs

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CANONICAL_SAMPLE_RATE, decodeWavPcm16 } from '../rig/audio-assets.mjs';
import { measureLoudnessLufs } from '../rig/audio.mjs';
import {
  V4_PLAN_VERSION,
  applyTurnLedgerPatch,
  compileV4Plan,
  normalizeMixClosedLoop,
  prepareSpokenText,
  validateV4Plan,
} from './timeline-ledger.mjs';
import { auditV4DeterminismFirewall, injectJsxProvenance } from './provenance-plugin.mjs';
import { packageV4Project } from './package.mjs';
import { inspectStill, inspectStillsBatch, openV4Session, proveEditLocality, runV1Engine } from './hot-inspector.mjs';
import {
  applyV4IncrementalAudioPatch,
  buildV4BlindPack,
  compareV4SnapshotsLexicographic,
  localizeDefectsToSource,
  scrubFlightRecorderForBlind,
  shouldStopRepair,
  validateV4BlindAudit,
  verifySealGate,
} from './v2-v3-surgical.mjs';

const THIS_DIR = fileURLToPath(new URL('.', import.meta.url));
const CLI_PATH = join(THIS_DIR, 'cli.mjs');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeBasePlan(overrides = {}) {
  return {
    version: V4_PLAN_VERSION,
    turn: 1,
    engine: 'svg',
    delivery: {
      width: 640,
      height: 360,
      fps: 30,
      durationTargetSec: 8,
      durationMode: 'elastic',
      audio_required: false,
      seamlessLoop: false,
      ...(overrides.delivery || {}),
    },
    audioPolicy: overrides.audioPolicy || { mode: 'silent' },
    beats: overrides.beats || [
      { id: 'intro', intent: 'animate', minDurSec: 4.0, maxDurSec: 4.0 },
      { id: 'outro_hold', intent: 'hold', minDurSec: 4.0, maxDurSec: 4.0 },
    ],
    ledger: overrides.ledger || [
      { id: 'REQ_1', turn: 1, status: 'active', text: 'Show animated title and moving circle', modalities: ['visual'], beatIds: ['intro'] },
      { id: 'REQ_2', turn: 1, status: 'active', text: 'Hold static end card cleanly', modalities: ['visual'], beatIds: ['outro_hold'] },
    ],
  };
}

// ============================================================================
// 1. Plan Validation, Turn-Versioned Ledger Supersession & Closed-Loop BS.1770
// ============================================================================
test('1. Turn-versioned ledger, closed-loop BS.1770 normalization, and incremental WAV cache', () => {
  const plan = makeBasePlan({
    delivery: { audio_required: true, durationTargetSec: 6 },
    audioPolicy: { mode: 'narration_and_sfx', autoLoudness: true, targetLufs: -16.0, narrationGainDb: -14 },
    beats: [
      { id: 'b1', intent: 'animate', minDurSec: 2.0, maxDurSec: 5.0, narration: { id: 'n1', language: 'en', text: 'First beat narration line.' } },
      { id: 'b2', intent: 'animate', minDurSec: 2.0, maxDurSec: 5.0, narration: { id: 'n2', language: 'en', text: 'Second beat narration line.' } },
    ],
    ledger: [
      { id: 'REQ_1', turn: 1, status: 'active', text: 'Red hero badge in beat one', modalities: ['visual'], beatIds: ['b1'] },
      { id: 'REQ_2', turn: 1, status: 'active', text: 'Blue badge in beat two', modalities: ['visual'], beatIds: ['b2'] },
    ],
  });

  const vOk = validateV4Plan(plan);
  assert.equal(vOk.ok, true, JSON.stringify(vOk.errors));

  // Negative: invalid beat intent & superseded without supersededBy must fail!
  const badPlan = structuredClone(plan);
  badPlan.beats[0].intent = 'freeze_forever';
  badPlan.ledger[0].status = 'superseded';
  const vBad = validateV4Plan(badPlan);
  assert.equal(vBad.ok, false);
  assert.ok(vBad.errors.some(e => e.code === 'V4_BEAT_INTENT'));
  assert.ok(vBad.errors.some(e => e.code === 'V4_LEDGER_SUPERSEDE'));

  // Closed-loop BS.1770: even with deliberate -14 dB raw narrationGainDb, compiled mix hits ~-16 LUFS safely!
  const cache = new Map();
  const built = compileV4Plan(plan, { ttsMode: 'mock', existingAssetCache: cache });
  assert.equal(built.ok, true);
  assert.ok(built.mixWav);
  const pcm = decodeWavPcm16(built.mixWav);
  const postLufs = measureLoudnessLufs(pcm.left, pcm.right, CANONICAL_SAMPLE_RATE);
  assert.ok(postLufs >= -18.5 && postLufs <= -13.5, `Expected closed-loop LUFS near -16, got ${postLufs}`);
  assert.ok(built.audioManifest.loudnessNorm.after.peakDb <= -1.1, `Peak exceeded soft ceiling: ${built.audioManifest.loudnessNorm.after.peakDb}`);
  assert.equal(built.cacheStats.synthesized, 2);

  // Direct unit check on normalizeMixClosedLoop clipping ceiling with hot sine wave
  const n = CANONICAL_SAMPLE_RATE;
  const hotL = new Float64Array(n);
  const hotR = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const v = 0.98 * Math.sin((2 * Math.PI * 440 * i) / CANONICAL_SAMPLE_RATE);
    hotL[i] = v;
    hotR[i] = v;
  }
  const hotRes = normalizeMixClosedLoop(hotL, hotR, CANONICAL_SAMPLE_RATE, { targetLufs: -16.0 });
  assert.ok(hotRes.after.integratedLufs >= -17.0 && hotRes.after.integratedLufs <= -15.0, `Hot mix LUFS: ${hotRes.after.integratedLufs}`);
  assert.ok(hotRes.after.peakDb <= -1.1);

  // Turn-2 ledger patch: supersede REQ_1 without deleting history + check untouchedBeatIds
  const patched = applyTurnLedgerPatch(plan, {
    supersedeLedger: { REQ_1: 'REQ_3' },
    addLedger: [{ id: 'REQ_3', text: 'Green hero badge in beat one', beatIds: ['b1'] }],
    narrationUpdates: { n1: 'Updated first beat narration line.' },
  });
  assert.equal(patched.turn, 2);
  assert.deepEqual(patched.editedBeatIds, ['b1']);
  assert.deepEqual(patched.untouchedBeatIds, ['b2']);
  assert.equal(patched.plan.ledger.find(x => x.id === 'REQ_1').status, 'superseded');
  assert.equal(patched.plan.ledger.find(x => x.id === 'REQ_1').supersededBy, 'REQ_3');
  assert.equal(validateV4Plan(patched.plan).ok, true);

  // Incremental audio patch reuses cached n2 WAV (1 hit, 1 synth) and rejects unknown narration ID!
  const audioPatched = applyV4IncrementalAudioPatch(plan, built.timeline, { n1: 'Brand new opening narration!' }, { ttsMode: 'mock', existingAssetCache: cache });
  assert.equal(audioPatched.ok, true);
  assert.equal(audioPatched.cacheStats.hits, 1);
  assert.equal(audioPatched.cacheStats.synthesized, 1);

  const badAudioPatch = applyV4IncrementalAudioPatch(plan, built.timeline, { n_missing: 'Oops' }, { ttsMode: 'mock', existingAssetCache: cache });
  assert.equal(badAudioPatch.ok, false);
  assert.equal(badAudioPatch.code, 'V4_UNKNOWN_NARRATION_ID');
});

// ============================================================================
// 2. Build-Time JSX Provenance Splicing & Zero-Proxy Determinism Firewall
// ============================================================================
test('2. Build-time JSX provenance preserves exact line numbers & skips R3F primitives; firewall catches negatives', () => {
  const src = [
    'import React from "react";',
    'export default function Hero() {',
    '  return (',
    '    <div className="wrap">',
    '      <h1>Title</h1>',
    '      <MyWidget foo={1} />',
    '      <mesh position={[0, 0, 0]}>',
    '        <boxGeometry args={[1, 1, 1]} />',
    '      </mesh>',
    '      <svg><text x={10} y={20}>SVG</text></svg>',
    '    </div>',
    '  );',
    '}',
  ].join('\n');

  const out = injectJsxProvenance(src, 'components/Hero.jsx');
  const inLines = src.split('\n');
  const outLines = out.split('\n');
  assert.equal(outLines.length, inLines.length, 'Line count must remain identical (zero line shift!)');
  assert.ok(outLines[3].includes('data-c2v-src="components/Hero.jsx:4"'));
  assert.ok(outLines[4].includes('data-c2v-src="components/Hero.jsx:5"'));
  assert.ok(!outLines[5].includes('data-c2v-src'), 'Custom React component must not be modified');
  assert.ok(!outLines[6].includes('data-c2v-src'), 'R3F <mesh> must not be modified');
  assert.ok(!outLines[7].includes('data-c2v-src'), 'R3F <boxGeometry> must not be modified');
  assert.ok(outLines[9].includes('data-c2v-src="components/Hero.jsx:10"'));

  // Firewall clean pass vs negative catches
  const cleanAudit = auditV4DeterminismFirewall({ 'Scene.tsx': 'export default function Scene({ clock }: any) { return <div>{clock.frame}</div>; }' });
  assert.equal(cleanAudit.ok, true);

  const dirtyAudit = auditV4DeterminismFirewall(
    {
      'Scene.jsx': `
        import { Audio, useCurrentFrame } from 'remotion';
        export default function Scene() {
          const f = useCurrentFrame();
          const r = Math.random() + Date.now();
          fetch('https://example.com');
          return <div><Audio src="x.wav" />{f + r}</div>;
        }
      `,
    },
    { disallowRawUseCurrentFrame: true }
  );
  assert.equal(dirtyAudit.ok, false);
  const codes = new Set(dirtyAudit.diagnostics.map(d => d.code));
  assert.ok(codes.has('V4_AST_FORBIDDEN_MEDIA'));
  assert.ok(codes.has('V4_AST_NONDETERMINISTIC'));
  assert.ok(codes.has('V4_AST_RAW_FRAME'));
});

// ============================================================================
// 3. Real Headless Chromium E2E: Intent-Aware Freeze, Blank Text, Overflow, Provenance, Determinism & Loop
// ============================================================================
test('3A. Clean animate+hold scene passes V1-Engine (zero false freeze on 4s hold!) + fast inspectStill', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v4-t3a-'));
  try {
    const plan = makeBasePlan();
    const built = compileV4Plan(plan, { ttsMode: 'mock' });
    const sceneCode = `import React from 'react';
export default function Scene({ clock }) {
  const x = clock.beatId === 'intro' ? 60 + clock.beatProgress * 460 : 520;
  return (
    <div style={{ width: 640, height: 360, background: '#101828', color: '#f8fafc', fontFamily: 'sans-serif', position: 'relative' }}>
      <h1 style={{ margin: 0, padding: '24px 32px', fontSize: 32 }}>
        {clock.beatId === 'intro' ? 'Moving Motion Title' : 'Calm Hold End Card'}
      </h1>
      <svg width={640} height={240} style={{ position: 'absolute', left: 0, top: 90 }}>
        <circle cx={x} cy={120} r={38} fill="#38bdf8" />
      </svg>
    </div>
  );
}
`;
    const pkg = packageV4Project({
      srcFiles: { 'Scene.jsx': sceneCode },
      outDir: join(work, 'proj'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
      wavBuffers: built.wavBuffers,
    });
    assert.equal(pkg.ok, true);

    const session = await openV4Session(pkg.outDir);
    try {
      // Fast hot-preview still inspection on open session
      const s1 = await inspectStill(session, 15, join(work, 'still15.png'));
      assert.equal(s1.ok, true);
      assert.ok(existsSync(join(work, 'still15.png')));
      const s2 = await inspectStill(session, 60, null);
      assert.equal(s2.ok, true);
      assert.ok(s2.elapsedMs < 2000, `Expected fast hot inspectStill, took ${s2.elapsedMs}ms`);

      const report = await runV1Engine(session, { gridStepFrames: 15 });
      assert.equal(report.ok, true, JSON.stringify(report.hardFailures));
      assert.equal(report.flightRecorder.determinismCheck.ok, true);
      assert.equal(report.flightRecorder.freezeAnalysis.deadFreezeSuspects.length, 0, 'Legal 4s hold beat must NOT trigger dead-freeze!');
      assert.ok(report.flightRecorder.freezeAnalysis.staticSpans.some(s => s.expectedHold && s.durationSec >= 2.5));
      assert.ok(report.flightRecorder.textLifetimes.some(t => t.text.includes('Moving Motion Title') && t.src === 'Scene.jsx:6'));
    } finally {
      await session.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('3B. Adversarial scene catches dead freeze on animate beat, blank text, HTML overflow & localizes exact Scene.jsx:line at rank #1', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v4-t3b-'));
  try {
    const plan = makeBasePlan({
      beats: [{ id: 'broken_anim', intent: 'animate', minDurSec: 5.0, maxDurSec: 5.0 }],
      ledger: [{ id: 'REQ_1', turn: 1, status: 'active', text: 'Animate hero card cleanly', modalities: ['visual'], beatIds: ['broken_anim'] }],
    });
    const built = compileV4Plan(plan, { ttsMode: 'mock' });
    const sceneCode = `import React from 'react';
export default function Scene() {
  return (
    <div style={{ width: 640, height: 360, background: '#111827', position: 'relative', fontFamily: 'sans-serif' }}>
      <div style={{ position: 'absolute', left: 40, top: 40, width: 120, height: 28, overflow: 'hidden', whiteSpace: 'nowrap', color: '#ffffff', fontSize: 22 }}>
        Overflowing Long Headline Clipped Here
      </div>
      <p style={{ position: 'absolute', left: 40, top: 150, margin: 0, fontSize: 26, color: '#111827' }}>
        Invisible Same Color Text
      </p>
    </div>
  );
}
`;
    const pkg = packageV4Project({
      srcFiles: { 'Scene.jsx': sceneCode },
      outDir: join(work, 'proj'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
      wavBuffers: built.wavBuffers,
    });
    assert.equal(pkg.ok, true);

    const witnessDir = join(work, 'witnesses');
    const report = await runV1Engine(pkg.outDir, { gridStepFrames: 15, outWitnessDir: witnessDir });
    const advCodes = new Set(report.advisories.map(a => a.code));
    assert.ok(advCodes.has('V1_DEAD_FREEZE_SUSPECT'), `Expected dead freeze suspect, got ${[...advCodes]}`);
    assert.ok(advCodes.has('V1_HTML_OVERFLOW'), `Expected HTML overflow, got ${[...advCodes]}`);
    assert.ok(advCodes.has('V1_BLANK_TEXT_RENDER'), `Expected blank text render, got ${[...advCodes]}`);
    assert.ok(report.flightRecorder.autoWitnesses.length >= 2, 'Expected auto-cropped witness PNGs');

    // Reverse Pixel->Code Localization from a source-blind V2 defect cropBox!
    const locOverflow = localizeDefectsToSource(
      [
        {
          id: 'D1',
          severity: 'major',
          artifact: 'code_module',
          kind: 'static',
          frames: [60],
          cropBox: [35, 35, 130, 38],
          observation: 'The text "Overflowing Long Headline" is clipped by its box edge.',
          expected: 'Full headline visible without clipping.',
        },
        {
          id: 'D2',
          severity: 'critical',
          artifact: 'code_module',
          kind: 'static',
          frames: [60],
          cropBox: [35, 145, 290, 40],
          observation: 'Invisible Same Color Text cannot be read against dark background.',
          expected: 'High contrast visible text.',
        },
      ],
      report,
      { projectDir: pkg.outDir }
    );
    assert.equal(locOverflow[0].topCandidates[0]?.loc, 'Scene.jsx:5', JSON.stringify(locOverflow[0].topCandidates));
    assert.ok(locOverflow[0].topCandidates[0]?.snippet?.includes('Overflowing Long Headline'));
    assert.equal(locOverflow[1].topCandidates[0]?.loc, 'Scene.jsx:8', JSON.stringify(locOverflow[1].topCandidates));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('3C. Random-access determinism check catches stateful drift even when bypassing AST firewall', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v4-t3c-'));
  try {
    const plan = makeBasePlan({
      beats: [{ id: 'b1', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0 }],
      ledger: [{ id: 'REQ_1', turn: 1, status: 'active', text: 'Deterministic color', modalities: ['visual'], beatIds: ['b1'] }],
    });
    const built = compileV4Plan(plan, { ttsMode: 'mock' });
    const sceneCode = `import React from 'react';
let leakyCounter = 0;
export default function Scene({ clock }) {
  leakyCounter += 1;
  const lum = (leakyCounter * 47) % 255;
  return <div style={{ width: 640, height: 360, background: \`rgb(\${lum}, \${255 - lum}, 120)\` }} />;
}
`;
    const pkg = packageV4Project({
      srcFiles: { 'Scene.jsx': sceneCode },
      outDir: join(work, 'proj'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    assert.equal(pkg.ok, true);
    const report = await runV1Engine(pkg.outDir, { gridStepFrames: 15 });
    assert.equal(report.ok, false);
    assert.ok(report.hardFailures.some(h => h.code === 'V1_NONDETERMINISTIC_RENDER'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('3D. Seamless loop allows calm dark ending hold (no notFrozenDup false positive!) and rejects broken seam', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v4-t3d-'));
  try {
    const plan = makeBasePlan({
      delivery: { seamlessLoop: true, durationTargetSec: 3 },
      beats: [{ id: 'loop_b', intent: 'animate', minDurSec: 3.0, maxDurSec: 3.0 }],
      ledger: [{ id: 'REQ_1', turn: 1, status: 'active', text: 'Seamless pulse returning to calm dark rest', modalities: ['visual'], beatIds: ['loop_b'] }],
    });
    const built = compileV4Plan(plan, { ttsMode: 'mock' });

    // Good loop: pulse in middle, calm identical dark rest at frames 0..8 and 80..90 -> virtualFrame(90) === frame(0)!
    const goodScene = `import React from 'react';
export default function Scene({ clock }) {
  const f = clock.frame % clock.totalFrames;
  const p = f / clock.totalFrames;
  const glow = p > 0.12 && p < 0.85 ? Math.sin(((p - 0.12) / 0.73) * Math.PI) : 0;
  return (
    <div style={{ width: 640, height: 360, background: '#090d16', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ width: 120, height: 120, borderRadius: 60, background: '#38bdf8', opacity: glow }} />
    </div>
  );
}
`;
    const pkgGood = packageV4Project({
      srcFiles: { 'Scene.jsx': goodScene },
      outDir: join(work, 'good'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    const repGood = await runV1Engine(pkgGood.outDir, { gridStepFrames: 15 });
    assert.equal(repGood.ok, true, JSON.stringify(repGood.hardFailures));
    assert.equal(repGood.flightRecorder.loopResult.ok, true);

    // Broken loop: linear slide that never wraps at virtualFrame(N)!
    const badScene = `import React from 'react';
export default function Scene({ clock }) {
  const x = clock.frame * 6;
  return (
    <div style={{ width: 640, height: 360, background: '#090d16', position: 'relative' }}>
      <div style={{ position: 'absolute', left: x, top: 100, width: 120, height: 120, background: '#f43f5e' }} />
    </div>
  );
}
`;
    const pkgBad = packageV4Project({
      srcFiles: { 'Scene.jsx': badScene },
      outDir: join(work, 'bad'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    const repBad = await runV1Engine(pkgBad.outDir, { gridStepFrames: 15 });
    assert.equal(repBad.ok, false);
    assert.ok(repBad.hardFailures.some(h => h.code === 'V1_LOOP_CLOSURE_FAILED'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Real Headless Chromium Three.js Engine Hook:
//    Bloom Blowout Catch vs Clean Bright White Studio + Custom Shader Counterfactual
// ============================================================================
test('4. Three.js engine hook catches EffectComposer bloom blowout, has 0 false positives on clean white studio, and measures custom ShaderMaterial via counterfactual toggle', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v4-t4-'));
  try {
    const plan = makeBasePlan({
      engine: 'three',
      delivery: { durationTargetSec: 2 },
      beats: [{ id: 't3', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0 }],
      ledger: [{ id: 'REQ_3D', turn: 1, status: 'active', text: 'Render crisp 3D hero', modalities: ['visual'], beatIds: ['t3'] }],
    });
    const built = compileV4Plan(plan, { ttsMode: 'mock' });

    function makeThreeScene({ bgHex, useComposer, bloomStrength, bloomThreshold, useCustomShader = false }) {
      return `import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

export default function Scene({ clock }) {
  const canvasRef = useRef(null);
  const stateRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    renderer.setSize(640, 360, false);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('${bgHex}');
    const camera = new THREE.PerspectiveCamera(45, 640 / 360, 0.1, 100);
    camera.position.set(0, 0, 5);

    const light = new THREE.DirectionalLight(0xffffff, 2.2);
    light.position.set(3, 4, 5);
    scene.add(light);
    scene.add(new THREE.AmbientLight(0xffffff, 0.8));

    const geom = new THREE.BoxGeometry(2.0, 2.0, 2.0);
    const mat = ${
      useCustomShader
        ? `new THREE.ShaderMaterial({
            uniforms: { uTime: { value: 0 } },
            vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
            fragmentShader: 'void main() { gl_FragColor = vec4(0.1, 0.8, 0.9, 1.0); }',
          })`
        : `new THREE.MeshStandardMaterial({ color: 0x2563eb, emissive: ${useComposer && bloomStrength > 1 ? '0xdbeafe' : '0x000000'}, emissiveIntensity: ${useComposer && bloomStrength > 1 ? 2.4 : 0.0}, roughness: 0.35 })`
    };
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = '${useCustomShader ? 'plasma_orb' : 'hero_cube'}';
    scene.add(mesh);

    let composer = null;
    if (${useComposer}) {
      composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(scene, camera));
      composer.addPass(new UnrealBloomPass(new THREE.Vector2(640, 360), ${bloomStrength}, 0.85, ${bloomThreshold}));
    }
    stateRef.current = { renderer, scene, camera, mesh, composer };
    return () => { renderer.dispose(); };
  }, []);

  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    st.mesh.rotation.y = clock.progress * Math.PI * 2;
    st.mesh.rotation.x = 0.4 + clock.progress * 0.5;
    if (st.composer) st.composer.render();
    else st.renderer.render(st.scene, st.camera);
  }, [clock.frame]);

  return <canvas ref={canvasRef} width={640} height={360} style={{ width: 640, height: 360, display: 'block' }} />;
}
`;
    }

    // 4A. Blown-out Bloom Supernova -> MUST CATCH!
    const pkgBlow = packageV4Project({
      srcFiles: { 'Scene.jsx': makeThreeScene({ bgHex: '#0b1020', useComposer: true, bloomStrength: 3.8, bloomThreshold: 0.02 }) },
      outDir: join(work, 'blowout'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    const repBlow = await runV1Engine(pkgBlow.outDir, { gridStepFrames: 15, outWitnessDir: join(work, 'w_blow') });
    assert.equal(repBlow.flightRecorder.three.active, true);
    assert.equal(repBlow.flightRecorder.three.hasOffscreenPostprocess, true);
    assert.ok(repBlow.flightRecorder.three.blowoutSuspectCount >= 1, `Expected bloom blowout catch: ${JSON.stringify(repBlow.flightRecorder.three.postprocessDiffs)}`);
    assert.ok(repBlow.advisories.some(a => a.code === 'V1_THREE_POSTPROCESS_BLOWOUT'));
    const locBlow = localizeDefectsToSource(
      [{ id: 'D_BLOW', severity: 'critical', artifact: 'code_module', kind: 'static', frames: [30], observation: 'The glowing cube is blown out into a solid white supernova halo.', expected: 'Clean colored cube' }],
      repBlow
    );
    assert.equal(locBlow[0].topCandidates[0]?.kind, 'three_postprocess', JSON.stringify(locBlow[0].topCandidates));

    // 4B. Clean Bright White Studio (#F4F2EE) -> ZERO FALSE POSITIVES!
    const pkgStudio = packageV4Project({
      srcFiles: { 'Scene.jsx': makeThreeScene({ bgHex: '#F4F2EE', useComposer: false, bloomStrength: 0, bloomThreshold: 1 }) },
      outDir: join(work, 'studio'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    const repStudio = await runV1Engine(pkgStudio.outDir, { gridStepFrames: 15 });
    assert.equal(repStudio.ok, true);
    assert.equal(repStudio.flightRecorder.three.active, true);
    assert.equal(repStudio.flightRecorder.three.blowoutSuspectCount, 0, 'Clean white studio must have ZERO blowout false positives!');
    assert.equal(repStudio.advisories.filter(a => a.code === 'V1_THREE_POSTPROCESS_BLOWOUT').length, 0);

    // 4C. Custom ShaderMaterial -> approxBounds flagged + counterfactual visible-toggle GPU measurement!
    const pkgShader = packageV4Project({
      srcFiles: { 'Scene.jsx': makeThreeScene({ bgHex: '#0b1020', useComposer: false, bloomStrength: 0, bloomThreshold: 1, useCustomShader: true }) },
      outDir: join(work, 'shader'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    const repShader = await runV1Engine(pkgShader.outDir, { gridStepFrames: 20 });
    assert.equal(repShader.ok, true);
    const shaderNode = repShader.flightRecorder.three.approxBoundsNodes.find(n => n.name === 'plasma_orb');
    assert.ok(shaderNode, 'Expected custom ShaderMaterial node in approxBoundsNodes');
    assert.ok(shaderNode.counterfactual && shaderNode.counterfactual.changedPixels > 50, `Expected GPU counterfactual diff: ${JSON.stringify(shaderNode)}`);
    assert.ok(Array.isArray(shaderNode.counterfactual.renderedBox));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Multi-Turn Edit-Locality Proof: Pass on Shifted Beat + Catch Blast Radius Leak
// ============================================================================
test('5. proveEditLocality proves MAD===0 on time-shifted untouched beat and catches accidental cross-beat leak', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v4-t5-'));
  try {
    const planT1 = makeBasePlan({
      beats: [
        { id: 'beat_a', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0 },
        { id: 'beat_b', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0 },
      ],
      ledger: [
        { id: 'REQ_A', turn: 1, status: 'active', text: 'Beat A red box', modalities: ['visual'], beatIds: ['beat_a'] },
        { id: 'REQ_B', turn: 1, status: 'active', text: 'Beat B blue circle', modalities: ['visual'], beatIds: ['beat_b'] },
      ],
    });
    const builtT1 = compileV4Plan(planT1, { ttsMode: 'mock' });
    const makeScene = (colorA, colorB) => `import React from 'react';
export default function Scene({ clock }) {
  if (clock.beatId === 'beat_a') {
    const x = 80 + clock.beatProgress * 300;
    return <div style={{ width: 640, height: 360, background: '#0f172a', position: 'relative' }}><div style={{ position: 'absolute', left: x, top: 120, width: 100, height: 100, background: '${colorA}' }} /></div>;
  }
  const r = 40 + clock.beatProgress * 50;
  return <div style={{ width: 640, height: 360, background: '#0f172a' }}><svg width={640} height={360}><circle cx={320} cy={180} r={r} fill="${colorB}" /></svg></div>;
}
`;
    const pkgT1 = packageV4Project({
      srcFiles: { 'Scene.jsx': makeScene('#ef4444', '#38bdf8') },
      outDir: join(work, 't1'),
      plan: planT1,
      timeline: builtT1.timeline,
      audioManifest: builtT1.audioManifest,
    });

    // Turn 2 Clean: stretch beat_a from 2.0s -> 3.0s (shifting beat_b by +30 frames!) and change beat_a to green; beat_b untouched!
    const patched = applyTurnLedgerPatch(planT1, {
      beatUpdates: { beat_a: { minDurSec: 3.0, maxDurSec: 3.0 } },
      supersedeLedger: { REQ_A: 'REQ_A2' },
      addLedger: [{ id: 'REQ_A2', text: 'Beat A green box', beatIds: ['beat_a'] }],
    });
    const builtT2 = compileV4Plan(patched.plan, { ttsMode: 'mock', prevTimeline: builtT1.timeline, changedBeatIds: patched.editedBeatIds });
    const pkgT2Clean = packageV4Project({
      srcFiles: { 'Scene.jsx': makeScene('#22c55e', '#38bdf8') },
      outDir: join(work, 't2_clean'),
      plan: patched.plan,
      timeline: builtT2.timeline,
      audioManifest: builtT2.audioManifest,
    });

    const locClean = await proveEditLocality(pkgT1.outDir, pkgT2Clean.outDir, { editedBeatIds: patched.editedBeatIds });
    assert.equal(locClean.ok, true, JSON.stringify(locClean));
    assert.equal(locClean.untouchedBeatsChecked[0].beatId, 'beat_b');
    assert.equal(locClean.untouchedBeatsChecked[0].shiftedFrames, 30);
    assert.equal(locClean.untouchedBeatsChecked[0].maxMad, 0);

    // Turn 2 Leaky: accidentally changed beat_b color too -> MUST CATCH!
    const pkgT2Leaky = packageV4Project({
      srcFiles: { 'Scene.jsx': makeScene('#22c55e', '#facc15') },
      outDir: join(work, 't2_leaky'),
      plan: patched.plan,
      timeline: builtT2.timeline,
      audioManifest: builtT2.audioManifest,
    });
    const locLeaky = await proveEditLocality(pkgT1.outDir, pkgT2Leaky.outDir, { editedBeatIds: patched.editedBeatIds });
    assert.equal(locLeaky.ok, false);
    assert.equal(locLeaky.violations[0].beatId, 'beat_b');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Source-Blind Scrubbing, Calibrated Stopping, Lexicographic Guard & CLI Smoke
// ============================================================================
test('6. Source-blind scrubbing removes all file paths; calibrated stopping & monotonic guard enforce invariants', () => {
  const fakeV1 = {
    ok: true,
    hardFailures: [],
    flightRecorder: {
      version: 'c2v-v4-flight-recorder',
      delivery: { width: 1920, height: 1080, fps: 30, totalFrames: 90 },
      textLifetimes: [{ text: 'Hello', firstFrame: 0, lastFrame: 89, firstSec: 0, lastSec: 2.97, minContrast: 12.1, src: 'Scene.jsx:42' }],
      freezeAnalysis: { deadFreezeSuspects: [] },
      three: { active: false, frustumClips: [], postprocessDiffs: [] },
      advisories: [{ code: 'V1_HTML_OVERFLOW', frame: 10, text: 'Oops', src: 'Hud.jsx:18', file: 'Hud.jsx', line: 18 }],
    },
  };
  const scrubbed = scrubFlightRecorderForBlind(fakeV1);
  const sJson = JSON.stringify(scrubbed);
  assert.ok(!sJson.includes('Scene.jsx') && !sJson.includes('Hud.jsx'), `Source path leaked into blind Flight Recorder: ${sJson}`);

  const plan = makeBasePlan({
    ledger: [
      { id: 'REQ_1', turn: 1, status: 'active', text: 'Active req', beatIds: ['intro'] },
      { id: 'REQ_OLD', turn: 1, status: 'superseded', supersededBy: 'REQ_1', text: 'Old replaced req', beatIds: ['intro'] },
    ],
  });

  // Pass audit with 2 minor polish notes -> calibrated stopping rule MUST stop immediately!
  const auditCleanMinor = {
    verdict: 'pass',
    independentChecks: [{ id: 'IND_1', requirement: 'Main visual clear', status: 'pass', evidence: 'f30 ok' }],
    ledgerMatrix: [{ id: 'REQ_1', status: 'pass', evidence: 'f30 ok' }],
    defects: [{ id: 'M1', severity: 'minor', artifact: 'code_module', kind: 'static', frames: [30], observation: 'Slightly softer shadow preferred', expected: 'Softer drop shadow' }],
  };
  const vClean = validateV4BlindAudit(auditCleanMinor, plan);
  assert.equal(vClean.ok, true);
  const stopClean = shouldStopRepair({ v1Report: { ok: true }, v2Validation: vClean, v2Audit: auditCleanMinor });
  assert.equal(stopClean.stop, true);
  assert.equal(stopClean.reason, 'calibrated_pass_with_minor_notes');

  // Negative: audit with 1 major defect must NOT stop and cannot claim verdict="pass"
  const auditBadPass = {
    ...auditCleanMinor,
    defects: [{ id: 'D1', severity: 'major', artifact: 'code_module', kind: 'static', frames: [30], observation: 'Clipped text', expected: 'No clip' }],
  };
  const vBad = validateV4BlindAudit(auditBadPass, plan);
  assert.equal(vBad.ok, false);
  const stopBad = shouldStopRepair({ v1Report: { ok: true }, v2Validation: vBad, v2Audit: auditBadPass });
  assert.equal(stopBad.stop, false);

  // Lexicographic guard rejects edit-locality regression EVEN when activeLedgerPassCount increased (P1-6)!
  const cmp = compareV4SnapshotsLexicographic(
    { v1HardOk: true, activeLedgerPassCount: 1, independentFailedCount: 0, majorCriticalCount: 1, editLocalityOk: true, minorCount: 1 },
    { v1HardOk: true, activeLedgerPassCount: 2, independentFailedCount: 0, majorCriticalCount: 0, editLocalityOk: false, minorCount: 0 }
  );
  assert.equal(cmp.keep, 'prev');
  assert.equal(cmp.decidedBy, 'editLocalityOk');

  // P1-2: validateV4BlindAudit rejects invalid independentChecks status, duplicate ledger IDs & contradictory empty fail
  const badInd = structuredClone(auditCleanMinor);
  badInd.independentChecks[0].status = 'FAIL';
  assert.equal(validateV4BlindAudit(badInd, plan).ok, false);

  const dupMatrix = structuredClone(auditCleanMinor);
  dupMatrix.ledgerMatrix.push({ id: 'REQ_1', status: 'pass', evidence: 'dup' });
  assert.equal(validateV4BlindAudit(dupMatrix, plan).ok, false);

  const emptyFail = {
    verdict: 'fail',
    independentChecks: [{ id: 'IND_1', requirement: 'ok', status: 'pass', evidence: 'ok' }],
    ledgerMatrix: [{ id: 'REQ_1', status: 'pass', evidence: 'ok' }],
    defects: [],
  };
  assert.equal(validateV4BlindAudit(emptyFail, plan).ok, false);

  // CLI smoke: compile-plan + patch-turn
  const tmp = mkdtempSync(join(tmpdir(), 'c2v-v4-cli-'));
  try {
    const p1 = join(tmp, 'plan1.json');
    const patchPath = join(tmp, 'patch.json');
    writeFileSync(p1, JSON.stringify(plan, null, 2));
    writeFileSync(patchPath, JSON.stringify({
      beatUpdates: { intro: { minDurSec: 5.0, maxDurSec: 5.0 } },
      addLedger: [{ id: 'REQ_NEW', text: 'New turn 2 constraint', beatIds: ['intro'] }],
    }));
    const out1 = JSON.parse(execFileSync('node', [CLI_PATH, 'compile-plan', p1, join(tmp, 'compiled1'), '--tts', 'mock'], { encoding: 'utf8' }));
    assert.equal(out1.ok, true);
    assert.equal(out1.totalFrames, 240);
    const out2 = JSON.parse(execFileSync('node', [CLI_PATH, 'patch-turn', join(tmp, 'compiled1', 'plan.json'), patchPath, join(tmp, 'compiled2'), '--tts', 'mock'], { encoding: 'utf8' }));
    assert.equal(out2.ok, true);
    assert.equal(out2.turn, 2);
    assert.equal(out2.totalFrames, 270);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. Carbon Review P0/P1 Regression Suite (Frame-0 Three.js, Trailing Settle->Hold,
//    Gradient Text Ablation, SVG 320-Node Provenance Cap, Audio Required Gate, Cache & Firewall)
// ============================================================================
test('7. Carbon P0/P1 regressions: Frame-0 Three.js, animate->hold settle split, gradient text, SVG provenance cap, audio_required & cache keys', async () => {
  // P0-5 + P1-6: audio_required + duplicate narration/sfx + dangling supersededBy validation
  const badAudioPlan = makeBasePlan({
    delivery: { audio_required: true },
    audioPolicy: { mode: 'silent' },
    beats: [
      { id: 'b1', intent: 'animate', minDurSec: 2, maxDurSec: 3, narration: { id: 'dup_n', text: 'A' }, sfxCues: [{ id: 'dup_s' }] },
      { id: 'b2', intent: 'animate', minDurSec: 2, maxDurSec: 3, narration: { id: 'dup_n', text: 'B' }, sfxCues: [{ id: 'dup_s' }] },
    ],
    ledger: [
      { id: 'R1', status: 'superseded', supersededBy: 'R_GHOST', text: 'Old', beatIds: ['b1'] },
    ],
  });
  const vErrs = new Set(validateV4Plan(badAudioPlan).errors.map(e => e.code));
  assert.ok(vErrs.has('V4_AUDIO_REQUIRED'));
  assert.ok(vErrs.has('V4_NAR_DUP'));
  assert.ok(vErrs.has('V4_SFX_DUP'));
  assert.ok(vErrs.has('V4_LEDGER_SUPERSEDE_TARGET'));

  // P1-1: elastic plan with tight guessed maxDurSec auto-widens to fit real speech duration!
  const elasticSpeechPlan = makeBasePlan({
    delivery: { audio_required: true, durationMode: 'elastic', durationTargetSec: 4 },
    audioPolicy: { mode: 'narration_and_sfx' },
    beats: [
      { id: 'talk', intent: 'animate', minDurSec: 1.0, maxDurSec: 1.5, narration: { id: 'n_long', language: 'en', text: 'This is a deliberately longer narration sentence that takes more than two seconds to speak cleanly.' } },
    ],
    ledger: [{ id: 'R1', status: 'active', text: 'Spoken intro', beatIds: ['talk'] }],
  });
  const elasticBuilt = compileV4Plan(elasticSpeechPlan, { ttsMode: 'mock' });
  assert.equal(elasticBuilt.ok, true, JSON.stringify(elasticBuilt.timeline));
  assert.ok(elasticBuilt.timeline.durationSec > 1.5);

  // P0-4: speaker change invalidates hydrated CLI WAV cache!
  const work = mkdtempSync(join(tmpdir(), 'c2v-v4-t7-'));
  try {
    const narPlan = makeBasePlan({
      delivery: { audio_required: true },
      audioPolicy: { mode: 'narration_and_sfx' },
      beats: [{ id: 'b1', intent: 'animate', minDurSec: 2, maxDurSec: 5, narration: { id: 'n1', language: 'en', speaker: 'voice_a', text: 'Hello world.' } }],
      ledger: [{ id: 'R1', status: 'active', text: 'Narration', beatIds: ['b1'] }],
    });
    const p1 = join(work, 'nar1.json');
    const patch2 = join(work, 'patch_speaker.json');
    writeFileSync(p1, JSON.stringify(narPlan, null, 2));
    writeFileSync(patch2, JSON.stringify({
      beatUpdates: { b1: { narration: { id: 'n1', language: 'en', speaker: 'voice_b', text: 'Hello world.' } } },
    }));
    const c1 = JSON.parse(execFileSync('node', [CLI_PATH, 'compile-plan', p1, join(work, 'c1'), '--tts', 'mock'], { encoding: 'utf8' }));
    assert.equal(c1.cacheStats.synthesized, 1);
    const c2 = JSON.parse(execFileSync('node', [CLI_PATH, 'patch-turn', join(work, 'c1', 'plan.json'), patch2, join(work, 'c2'), '--tts', 'mock'], { encoding: 'utf8' }));
    assert.equal(c2.cacheStats.hits, 0, 'Changing speaker must NOT hit old speaker WAV cache!');
    assert.equal(c2.cacheStats.synthesized, 1);

    // P0-3 + P1-3 + P1-5: trailing settle on animate beat into hold beat + CSS gradient text + 320 SVG grid lines + stale cleanup & lib firewall
    const pHold = makeBasePlan({
      beats: [
        { id: 'intro', intent: 'animate', minDurSec: 4.0, maxDurSec: 4.0 },
        { id: 'hold_end', intent: 'hold', minDurSec: 4.0, maxDurSec: 4.0 },
      ],
      ledger: [{ id: 'R1', status: 'active', text: 'Settle smoothly into hold', beatIds: ['intro', 'hold_end'] }],
    });
    const bHold = compileV4Plan(pHold, { ttsMode: 'mock' });
    const sceneSettle = `import React from 'react';
export default function Scene({ clock }) {
  // Settles to static rest at 3.2s (f96) inside 4.0s animate beat, then continues identical pixels through 4.0s hold beat!
  const p = clock.beatId === 'intro' ? Math.min(1, clock.localFrame / 96) : 1;
  const x = 80 + p * 400;
  const grid = Array.from({ length: 320 }, (_, i) => i);
  return (
    <div style={{ width: 640, height: 360, background: '#0b1020', position: 'relative', fontFamily: 'sans-serif' }}>
      <svg width={640} height={360} style={{ position: 'absolute', inset: 0 }}>
        {grid.map(i => <line key={i} x1={i * 2} y1={0} x2={i * 2} y2={360} stroke="#172038" strokeWidth={1} />)}
        <circle cx={x} cy={220} r={34} fill="#38bdf8" />
      </svg>
      <h1 style={{
        position: 'absolute', left: 40, top: 36, margin: 0, fontSize: 34, fontWeight: 800,
        background: 'linear-gradient(90deg, #38bdf8, #f472b6)',
        WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent',
      }}>
        Gradient Headline
      </h1>
    </div>
  );
}
`;
    const pkgDir = join(work, 'settle_proj');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'stale_ghost.js'), 'export const bad = Math.random();');
    const pkg = packageV4Project({
      srcFiles: { 'Scene.jsx': sceneSettle },
      outDir: pkgDir,
      plan: pHold,
      timeline: bHold.timeline,
      audioManifest: bHold.audioManifest,
    });
    assert.equal(pkg.ok, true);
    assert.equal(existsSync(join(pkgDir, 'stale_ghost.js')), false, 'packageV4Project must clean stale files');

    // User file inside lib/custom.js imported by Scene.jsx must NOT bypass determinism firewall!
    const pkgLibCheck = packageV4Project({
      srcFiles: {
        'Scene.jsx': `import React from 'react'; import { r } from './lib/custom.js'; export default function Scene() { return <div>{r()}</div>; }`,
        'lib/custom.js': 'export const r = () => Math.random();',
      },
      outDir: join(work, 'lib_fw_check'),
      plan: pHold,
      timeline: bHold.timeline,
      audioManifest: bHold.audioManifest,
    });
    assert.equal(pkgLibCheck.ok, false, 'Imported user file in lib/custom.js must be caught by determinism firewall');

    const rep = await runV1Engine(pkgDir, { gridStepFrames: 15, maxFrames: 24 });
    assert.equal(rep.ok, true, JSON.stringify(rep.hardFailures));
    assert.equal(rep.flightRecorder.freezeAnalysis.deadFreezeSuspects.length, 0, '0.8s trailing settle into legal 4s hold must NOT false-fire!');
    assert.equal(rep.advisories.filter(a => a.code === 'V1_BLANK_TEXT_RENDER').length, 0, 'CSS gradient text must NOT trigger blank text false positive!');
    const locGrad = localizeDefectsToSource(
      [{ id: 'DG', severity: 'major', artifact: 'code_module', kind: 'static', frames: [60], cropBox: [35, 30, 320, 50], observation: 'Gradient Headline slightly high', expected: 'Lower' }],
      rep,
      { projectDir: pkgDir }
    );
    assert.equal(locGrad[0].topCandidates[0]?.loc, 'Scene.jsx:13', `320 SVG lines must not starve H1 localization: ${JSON.stringify(locGrad[0].topCandidates)}`);

    // P0-1: Frame-0 Three.js inspectStill + repeated inspectStill on same frame after Beauty diff!
    const pThree = makeBasePlan({
      engine: 'three',
      delivery: { durationTargetSec: 1 },
      beats: [{ id: 't0', intent: 'animate', minDurSec: 1.0, maxDurSec: 1.0 }],
      ledger: [{ id: 'R3', status: 'active', text: '3D frame 0', beatIds: ['t0'] }],
    });
    const bThree = compileV4Plan(pThree, { ttsMode: 'mock' });
    const threeScene0 = `import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
export default function Scene({ clock }) {
  const ref = useRef(null);
  const stRef = useRef(null);
  useEffect(() => {
    const renderer = new THREE.WebGLRenderer({ canvas: ref.current, preserveDrawingBuffer: true });
    renderer.setSize(640, 360, false);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0b1020');
    const camera = new THREE.PerspectiveCamera(45, 640 / 360, 0.1, 100);
    camera.position.set(0, 0, 5);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    mesh.name = 'cube_f0';
    scene.add(mesh);
    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    composer.addPass(new UnrealBloomPass(new THREE.Vector2(640, 360), 2.5, 0.8, 0.1));
    stRef.current = { renderer, scene, camera, mesh, composer };
    return () => renderer.dispose();
  }, []);
  useEffect(() => {
    const st = stRef.current;
    if (!st) return;
    st.mesh.rotation.y = clock.frame * 0.1;
    st.composer.render();
  }, [clock.frame]);
  return <canvas ref={ref} width={640} height={360} />;
}
`;
    const pkg3 = packageV4Project({
      srcFiles: { 'Scene.jsx': threeScene0 },
      outDir: join(work, 'three0'),
      plan: pThree,
      timeline: bThree.timeline,
      audioManifest: bThree.audioManifest,
    });
    const sess = await openV4Session(pkg3.outDir);
    try {
      const f0First = await inspectStill(sess, 0, null);
      assert.equal(f0First.three.active, true, 'P0-1: inspectStill(session, 0) must capture Frame-0 Three.js telemetry!');
      assert.ok(f0First.three.meshCount >= 1);
      assert.equal(f0First.beautyDiff?.postprocess, 'offscreen_detected');
      // Calling inspectStill(session, 0) a second time after Beauty diff must cleanly re-render postprocess!
      const f0Second = await inspectStill(sess, 0, null);
      assert.equal(f0Second.three.active, true);
      assert.equal(f0Second.beautyDiff?.postprocess, 'offscreen_detected');
    } finally {
      await sess.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. v4.1 Axiom 1A: Ripple-Invariant Elastic STN + Strict Duration Locality Proof
// ============================================================================
test('8. v4.1 Ripple-Invariant elastic STN preserves ALL untouched beat durations (Δ=0f) & proveEditLocality rejects compression', async () => {
  const planT1 = makeBasePlan({
    delivery: { audio_required: true, durationMode: 'elastic', durationTargetSec: 25 },
    audioPolicy: { mode: 'narration_and_sfx', autoLoudness: true, targetLufs: -16 },
    beats: [
      { id: 'beat_intro', intent: 'animate', minDurSec: 5.0, maxDurSec: 8.0, prefSec: 6.8, narration: { id: 'n_intro', language: 'en', text: 'Why does a printed bilayer strip change shape in water?' } },
      { id: 'beat_layers', intent: 'animate', minDurSec: 5.5, maxDurSec: 9.0, prefSec: 7.2, narration: { id: 'n_layers', language: 'en', text: 'Two bonded layers expand differently when wet.' } },
      { id: 'beat_fold', intent: 'animate', minDurSec: 6.0, maxDurSec: 9.0, prefSec: 7.5, narration: { id: 'n_fold', language: 'en', text: 'First, A stays fixed while H1 folds B and C.' } },
      { id: 'beat_summary', intent: 'hold', minDurSec: 3.4, maxDurSec: 5.0, prefSec: 3.8, narration: { id: 'n_sum', language: 'en', text: 'Shape change is programmed into the bilayer polyline.' } },
    ],
    ledger: [
      { id: 'R1', turn: 1, status: 'active', text: 'Intro', beatIds: ['beat_intro'] },
      { id: 'R2', turn: 1, status: 'active', text: 'Layers', beatIds: ['beat_layers'] },
      { id: 'R3', turn: 1, status: 'active', text: 'Fold', beatIds: ['beat_fold'] },
      { id: 'R4', turn: 1, status: 'active', text: 'Summary', beatIds: ['beat_summary'] },
    ],
  });

  // P1-3: prepareSpokenText honors explicit spokenText override & normalizes whitespace WITHOUT domain-overfitted mutation!
  assert.equal(prepareSpokenText(planT1.beats[2].narration), 'First, A stays fixed while H1 folds B and C.');
  assert.equal(prepareSpokenText({ text: '  First,\n  A  stays at rest. ' }), 'First, A stays at rest.');
  assert.equal(prepareSpokenText({ text: 'Bilayer', spokenText: 'Bi-layer  custom ' }), 'Bi-layer custom');

  const cache = new Map();
  const built1 = compileV4Plan(planT1, { ttsMode: 'mock', existingAssetCache: cache });
  assert.equal(built1.ok, true, JSON.stringify(built1.timeline));

  // Turn 2: expand beat_layers narration dramatically (mirroring MT_01 Turn 2!)
  const patched = applyTurnLedgerPatch(planT1, {
    narrationUpdates: {
      n_layers: 'The active hydrogel layer absorbs water and expands thirty-eight percent along its arc, while the thin gray constraining layer stretches only four percent, creating differential strain that drives predictable bending.',
    },
    addLedger: [{ id: 'R5', text: 'Show +38% vs +4% callouts', beatIds: ['beat_layers'] }],
  });
  const built2 = compileV4Plan(patched.plan, {
    ttsMode: 'mock',
    prevTimeline: built1.timeline,
    changedBeatIds: patched.editedBeatIds,
    existingAssetCache: cache,
  });
  assert.equal(built2.ok, true, JSON.stringify(built2.timeline));
  assert.equal(built2.cacheStats.hits, 3, 'All 3 untouched narrations must hit WAV cache');
  assert.equal(built2.cacheStats.synthesized, 1, 'Only edited narration should re-synthesize');

  // CRITICAL v4.1 PROOF: ALL 3 untouched beats MUST keep exact durationFrames (Δ = 0!) and narration relative lead!
  for (const uid of ['beat_intro', 'beat_fold', 'beat_summary']) {
    const b1 = built1.timeline.beatMap[uid];
    const b2 = built2.timeline.beatMap[uid];
    assert.equal(b2.durationFrames, b1.durationFrames, `Untouched beat "${uid}" compressed from ${b1.durationFrames}f to ${b2.durationFrames}f!`);
    const rel1 = b1.narration.startFrame - b1.startFrame;
    const rel2 = b2.narration.startFrame - b2.startFrame;
    assert.ok(Math.abs(rel2 - rel1) <= 1, `Untouched beat "${uid}" narration lead drifted: ${rel1}f -> ${rel2}f`);
  }
  assert.ok(built2.timeline.beatMap.beat_layers.durationFrames > built1.timeline.beatMap.beat_layers.durationFrames, 'Edited beat_layers must expand');

  // Negative proof: proveEditLocality MUST fail when an untouched beat's duration is artificially compressed!
  const work = mkdtempSync(join(tmpdir(), 'c2v-v41-t8-'));
  try {
    const pA = makeBasePlan({
      beats: [
        { id: 'b1', intent: 'animate', minDurSec: 3.0, maxDurSec: 3.0 },
        { id: 'b2', intent: 'animate', minDurSec: 3.0, maxDurSec: 3.0 },
      ],
    });
    const pB = makeBasePlan({
      beats: [
        { id: 'b1', intent: 'animate', minDurSec: 2.5, maxDurSec: 2.5 }, // squeezed untouched beat!
        { id: 'b2', intent: 'animate', minDurSec: 4.0, maxDurSec: 4.0 },
      ],
    });
    const scene = `import React from 'react'; export default function Scene({ clock }) { return <div style={{ width: 640, height: 360, background: '#111', color: '#fff', fontSize: 32 }}>{clock.beatId}</div>; }`;
    const cA = compileV4Plan(pA, { ttsMode: 'mock' });
    const cB = compileV4Plan(pB, { ttsMode: 'mock' });
    const pkgA = packageV4Project({ srcFiles: { 'Scene.jsx': scene }, outDir: join(work, 'a'), plan: pA, timeline: cA.timeline, audioManifest: cA.audioManifest });
    const pkgB = packageV4Project({ srcFiles: { 'Scene.jsx': scene }, outDir: join(work, 'b'), plan: pB, timeline: cB.timeline, audioManifest: cB.audioManifest });
    const loc = await proveEditLocality(pkgA.outDir, pkgB.outDir, { editedBeatIds: ['b2'], samplesPerBeat: 2 });
    assert.equal(loc.ok, false, 'proveEditLocality MUST reject compressed untouched beat!');
    assert.ok(loc.violations.some(v => v.code === 'V4_LOCALITY_DURATION_DRIFT' && v.beatId === 'b1'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. v4.1 Axiom 1B: First-Class Dual-Layer A/B Overlap Transitions
// ============================================================================
test('9. v4.1 Dual-layer transition overlap renders outgoing + incoming simultaneously with monotonic transition.progress', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v41-t9-'));
  try {
    const plan = makeBasePlan({
      delivery: { durationMode: 'elastic', durationTargetSec: 4 },
      beats: [
        { id: 'shot_a', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0 },
        { id: 'shot_b', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0, transitionIn: { overlapFrames: 12, kind: 'scanline_wipe' } },
      ],
      ledger: [
        { id: 'R1', turn: 1, status: 'active', text: 'Shot A transitions via scanline wipe to Shot B', beatIds: ['shot_a', 'shot_b'] },
      ],
    });
    assert.equal(validateV4Plan(plan).ok, true);
    const built = compileV4Plan(plan, { ttsMode: 'mock' });
    assert.equal(built.ok, true);
    // 60f + 60f - 12f overlap = 108f total!
    assert.equal(built.timeline.totalFrames, 108);
    assert.equal(built.timeline.beatMap.shot_a.endFrame, 60);
    assert.equal(built.timeline.beatMap.shot_b.startFrame, 48);
    assert.equal(built.timeline.transitions.length, 1);
    assert.deepEqual(
      { from: built.timeline.transitions[0].fromBeatId, to: built.timeline.transitions[0].toBeatId, start: built.timeline.transitions[0].startFrame, end: built.timeline.transitions[0].endFrame },
      { from: 'shot_a', to: 'shot_b', start: 48, end: 60 }
    );

    const dualScene = `import React from 'react';
export default function Scene({ clock }) {
  const renderShot = (id, p) => id === 'shot_a'
    ? <div style={{ position: 'absolute', inset: 0, background: '#991b1b', color: '#fff', fontSize: 32, padding: 24 }}>SHOT A {(p * 100).toFixed(0)}%</div>
    : <div style={{ position: 'absolute', inset: 0, background: '#1e3a8a', color: '#fff', fontSize: 32, padding: 24 }}>SHOT B {(p * 100).toFixed(0)}%</div>;

  const tr = clock.transition;
  if (tr && clock.activeLayers.length === 2) {
    const [outL, inL] = clock.activeLayers;
    const splitPct = Math.round(tr.progress * 100);
    return (
      <div style={{ width: 640, height: 360, position: 'relative', overflow: 'hidden' }}>
        {renderShot(outL.beatId, outL.beatProgress)}
        <div style={{ position: 'absolute', inset: 0, clipPath: \`inset(0 0 \${100 - splitPct}% 0)\` }}>
          {renderShot(inL.beatId, inL.beatProgress)}
        </div>
        <div style={{ position: 'absolute', left: 0, top: 300, color: '#fde047', fontSize: 20 }}>
          {\`ACTIVE:\${clock.activeLayers.length} PROG:\${splitPct}\`}
        </div>
      </div>
    );
  }
  const primary = clock.activeLayers[0];
  return (
    <div style={{ width: 640, height: 360, position: 'relative', overflow: 'hidden' }}>
      {renderShot(primary.beatId, primary.beatProgress)}
    </div>
  );
}
`;
    const pkg = packageV4Project({
      srcFiles: { 'Scene.jsx': dualScene },
      outDir: join(work, 'proj'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    assert.equal(pkg.ok, true);
    assert.ok(pkg.projectHash && pkg.projectHash.length >= 16);

    const sess = await openV4Session(pkg.outDir);
    try {
      // Mid-transition frame f54 (halfway between f48 and f60 -> progress=0.5, activeLayers=2!)
      await sess.seekFrame(54, null);
      const obsMid = await sess.inspectCurrentFrame();
      const texts = obsMid.allTextLeaves.map(t => t.text).join(' | ');
      assert.ok(texts.includes('SHOT A'), `Outgoing shot_a must remain mounted at transition mid f54: ${texts}`);
      assert.ok(texts.includes('SHOT B'), `Incoming shot_b must be mounted at transition mid f54: ${texts}`);
      assert.ok(texts.includes('ACTIVE:2 PROG:50'), `Expected ACTIVE:2 PROG:50, got: ${texts}`);
    } finally {
      await sess.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// 10. v4.1 Axiom 2: Per-Word Graphic-Over-Text Occlusion (Positive) +
//     Multi-Line Inline <strong> / Border / Shadow Text Zero False Positives (Negative)
// ============================================================================
test('10. v4.1 V1-Engine catches SVG graphic occluding text at motion peak (f=0.90) AND produces 0 false positives on inline <strong>, 2px borders & shadow text', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v41-t10-'));
  try {
    const plan = makeBasePlan({
      beats: [{ id: 'demo', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0 }],
      ledger: [{ id: 'R1', turn: 1, status: 'active', text: 'Test occlusion and clean rich text', beatIds: ['demo'] }],
    });
    const built = compileV4Plan(plan, { ttsMode: 'mock' });

    // 10A Positive: At progress=0.50 the gray SVG bar is clear of text; at progress=0.90 it swings up OVER "constraining"!
    const occludedScene = `import React from 'react';
export default function Scene({ clock }) {
  const barY = 260 - clock.beatProgress * 145; // at 0.50 -> y=187 (clear); at 0.90 -> y=129 (right across y=140 text!)
  return (
    <div style={{ width: 640, height: 360, background: '#0f172a', position: 'relative', fontFamily: 'sans-serif' }}>
      <svg width={640} height={360} style={{ position: 'absolute', inset: 0 }}>
        <text x={40} y={148} fill="#f8fafc" fontSize={22} fontWeight="bold">
          Blue grows more toward constraining layer
        </text>
        <rect x={280} y={barY} width={150} height={36} rx={4} fill="#94a3b8" />
      </svg>
    </div>
  );
}
`;
    const pkgOcc = packageV4Project({
      srcFiles: { 'Scene.jsx': occludedScene },
      outDir: join(work, 'occ'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    const repOcc = await runV1Engine(pkgOcc.outDir, { gridStepFrames: 15, outWitnessDir: join(work, 'w_occ') });
    const occAdvs = repOcc.advisories.filter(a => a.code === 'V1_GRAPHIC_OCCLUDES_TEXT');
    assert.ok(occAdvs.length >= 1, `Expected V1_GRAPHIC_OCCLUDES_TEXT at motion peak, got advisories: ${JSON.stringify(repOcc.advisories)}`);
    assert.ok(occAdvs.some(a => a.occludedWord === 'constraining' && a.occluderSrc === 'Scene.jsx:10'), JSON.stringify(occAdvs));

    // 10B Negative: Multi-line inline <strong> wrap + 2px bordered SVG container + same-text drop shadow -> ZERO false positives!
    const cleanRichScene = `import React from 'react';
export default function Scene({ clock }) {
  const cx = 60 + clock.beatProgress * 220;
  return (
    <div style={{ width: 640, height: 360, background: '#f8fafc', position: 'relative', fontFamily: 'sans-serif', padding: 20, boxSizing: 'border-box' }}>
      <div style={{ position: 'relative', width: 260, border: '2px solid #cbd5e1', borderRadius: 12, overflow: 'hidden', padding: 12, color: '#0f172a', fontSize: 16, lineHeight: 1.45 }}>
        <p style={{ margin: 0 }}>
          Both layers start at <strong>1.00 L0</strong>. Water makes the outer <strong>blue expandable layer</strong> elongate far more than the inner gray layer.
        </p>
      </div>
      <div style={{ position: 'absolute', left: 310, top: 20, width: 300, height: 200, border: '2px solid #cbd5e1', overflow: 'hidden' }}>
        <svg width={300} height={200}>
          <circle cx={cx} cy={100} r={24} fill="#2563eb" />
          <text x={22} y={44} fill="#94a3b8" fontSize={28} fontWeight="bold">1993</text>
          <text x={20} y={42} fill="#0f172a" fontSize={28} fontWeight="bold">1993</text>
        </svg>
      </div>
    </div>
  );
}
`;
    const pkgClean = packageV4Project({
      srcFiles: { 'Scene.jsx': cleanRichScene },
      outDir: join(work, 'clean'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    const repClean = await runV1Engine(pkgClean.outDir, { gridStepFrames: 15 });
    assert.equal(repClean.ok, true);
    assert.equal(repClean.advisories.filter(a => a.code === 'V1_TEXT_OVERLAP').length, 0, JSON.stringify(repClean.advisories));
    assert.equal(repClean.advisories.filter(a => a.code === 'V1_HTML_OVERFLOW').length, 0, JSON.stringify(repClean.advisories));
    assert.equal(repClean.advisories.filter(a => a.code === 'V1_GRAPHIC_OCCLUDES_TEXT').length, 0, JSON.stringify(repClean.advisories));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// 11. v4.1 Axiom 3 & 4: Reachable-Graph AST Firewall, Batch Hot Preview + Bundle Cache,
//     Transition Micro-Strips, and Hard `seal-final` Closed-Loop Gate
// ============================================================================
test('11. v4.1 Reachable AST firewall, batch inspect-stills bundle cache hit, and hard seal-final gate', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v41-t11-'));
  try {
    const plan = makeBasePlan({
      beats: [
        { id: 'b1', intent: 'animate', minDurSec: 1.5, maxDurSec: 1.5 },
        { id: 'b2', intent: 'animate', minDurSec: 1.5, maxDurSec: 1.5, transitionIn: { overlapFrames: 6, kind: 'wipe' } },
      ],
      ledger: [{ id: 'REQ_1', turn: 1, status: 'active', text: 'Two animated beats', beatIds: ['b1', 'b2'] }],
    });
    const built = compileV4Plan(plan, { ttsMode: 'mock' });
    const scene = `import React from 'react';
export default function Scene({ clock }) {
  const x = 60 + clock.beatProgress * 300;
  return (
    <div style={{ width: 640, height: 360, background: '#0b1020', color: '#fff', fontFamily: 'sans-serif', position: 'relative' }}>
      <div style={{ position: 'absolute', left: x, top: 120, fontSize: 28 }}>{clock.beatId}</div>
    </div>
  );
}
`;
    const srcDir = join(work, 'src');
    mkdirSync(join(srcDir, 'scripts'), { recursive: true });
    writeFileSync(join(srcDir, 'Scene.jsx'), scene);
    // Unimported external render script with Date.now(), plus .css & .json files must NOT fail packageV4Project or firewall!
    writeFileSync(join(srcDir, 'scripts', 'render.mjs'), 'console.log(Date.now());\n');
    writeFileSync(join(srcDir, 'styles.css'), 'body { margin: 0; }\n');
    writeFileSync(join(srcDir, 'config.json'), JSON.stringify({ theme: 'dark' }));

    const pkg = packageV4Project({
      srcFiles: srcDir,
      outDir: join(work, 'proj'),
      plan,
      timeline: built.timeline,
      audioManifest: built.audioManifest,
    });
    assert.equal(pkg.ok, true, JSON.stringify(pkg.astAudit));

    const fwOk = auditV4DeterminismFirewall(pkg.outDir, { entryRel: 'entry.jsx' });
    assert.equal(fwOk.ok, true, JSON.stringify(fwOk.diagnostics));

    // Batch inspect-stills + bundle cache hit verification
    const cacheDir = join(work, 'bundle-cache');
    const sheetPath = join(work, 'stills', 'sheet.png');
    const batch1 = await inspectStillsBatch(pkg.outDir, [5, 25, 42, 65], join(work, 'stills'), {
      contactSheetPath: sheetPath,
      cacheDir,
    });
    assert.equal(batch1.ok, true);
    assert.equal(batch1.bundleCacheHit, false);
    assert.equal(batch1.framesRasterized, 4);
    assert.ok(existsSync(sheetPath));

    const batch2 = await inspectStillsBatch(pkg.outDir, [10, 50], join(work, 'stills2'), { cacheDir });
    assert.equal(batch2.ok, true);
    assert.equal(batch2.bundleCacheHit, true, 'Second batch inspect on unchanged project MUST hit webpack bundle cache!');
    assert.equal(batch2.bundleMs, 0);

    // Hard seal-final gate: MUST reject missing V2 audit & stale projectHash, and PASS on fresh valid V2 audit!
    const v1Rep = await runV1Engine(pkg.outDir, { gridStepFrames: 15, cacheDir });
    assert.equal(v1Rep.ok, true);

    const gateMissing = verifySealGate({ projectDir: pkg.outDir, v1Report: v1Rep, v2Audit: null, plan });
    assert.equal(gateMissing.ok, false);
    assert.ok(gateMissing.errors.some(e => e.includes('V4_SEAL_MISSING_V2_AUDIT')));

    const staleAudit = {
      projectHash: 'deadbeef00000000',
      verdict: 'pass',
      independentChecks: [{ id: 'IND_1', requirement: 'Visuals clear', status: 'pass', evidence: 'ok' }],
      ledgerMatrix: [{ id: 'REQ_1', status: 'pass', evidence: 'ok' }],
      defects: [],
    };
    const gateStale = verifySealGate({ projectDir: pkg.outDir, v1Report: v1Rep, v2Audit: staleAudit, plan });
    assert.equal(gateStale.ok, false);
    assert.ok(gateStale.errors.some(e => e.includes('V4_SEAL_V2_STALE_HASH')));

    const freshAudit = { ...staleAudit, projectHash: pkg.projectHash };
    const gateFresh = verifySealGate({ projectDir: pkg.outDir, v1Report: v1Rep, v2Audit: freshAudit, plan });
    assert.equal(gateFresh.ok, true, JSON.stringify(gateFresh.errors));

    // Also verify buildV4BlindPack generates transition micro-strips & stamps exact projectHash!
    const v2Dir = join(work, 'v2_pack');
    const pack = await buildV4BlindPack(pkg.outDir, 'Two beats with wipe transition', v1Rep, v2Dir, {
      scale: 0.5,
      cacheDir,
    });
    assert.equal(pack.ok, true);
    assert.equal(pack.projectHash, pkg.projectHash);
    assert.equal(pack.transitionStrips.length, 1);
    assert.ok(existsSync(join(v2Dir, pack.transitionStrips[0].png)));
    assert.ok(pack.timing.framesRasterized >= built.timeline.totalFrames, 'v2-pack must count preview MP4 frames in framesRasterized');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// 12. Carbon High P0/P1/P2 Regression Suite (v4.1 Hardening Proofs)
// ============================================================================
test('12. v4.1 Carbon P0/P1 regressions: TS-ESM/.css/.json packaging, clamped overlap STN, tamper-proof seal gate, transition locality, blind scrub & pointer-events:none occlusion', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v41-t12-'));
  try {
    // --- P0-1: TS-ESM (.js specifier -> .tsx file) + .css + .json + unimported Date.now() script ---
    const tsSrc = join(work, 'ts-src');
    mkdirSync(join(tsSrc, 'components'), { recursive: true });
    mkdirSync(join(tsSrc, 'scripts'), { recursive: true });
    writeFileSync(join(tsSrc, 'styles.css'), '.box { color: white; }\n');
    writeFileSync(join(tsSrc, 'meta.json'), '{"v": 1}\n');
    writeFileSync(join(tsSrc, 'scripts', 'helper.mjs'), 'export const t = Date.now();\n');
    writeFileSync(join(tsSrc, 'components', 'BadChart.tsx'), 'export const bad = () => Math.random();\n');
    writeFileSync(join(tsSrc, 'Scene.tsx'), `import React from 'react';\nimport { bad } from './components/BadChart.js';\nexport default function Scene() { return <div>{bad()}</div>; }\n`);
    const tsAudit = auditV4DeterminismFirewall(tsSrc, { entryRel: 'Scene.tsx' });
    assert.equal(tsAudit.ok, false, 'P0-1: TS-ESM .js -> .tsx import must be traversed and catch Math.random()!');
    assert.ok(tsAudit.diagnostics.some(d => d.file === 'components/BadChart.tsx' && d.code === 'V4_AST_NONDETERMINISTIC'));

    // --- P0-2: Clamped overlap (requested 30f > 0.45*60f=27f) stays feasible in elastic STN! ---
    const clampPlan = makeBasePlan({
      delivery: { durationMode: 'elastic', durationTargetSec: 3.1 },
      beats: [
        { id: 'b1', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0 },
        { id: 'b2', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0, transitionIn: { overlapFrames: 30, kind: 'wipe' } },
      ],
      ledger: [{ id: 'R1', turn: 1, status: 'active', text: 'Overlap clamp test', beatIds: ['b1', 'b2'] }],
    });
    assert.equal(validateV4Plan(clampPlan).ok, true);
    const clampBuilt = compileV4Plan(clampPlan, { ttsMode: 'mock' });
    assert.equal(clampBuilt.ok, true, `P0-2: Clamped overlap must NOT cause C2V_STN_FALLBACK_EXHAUSTED: ${JSON.stringify(clampBuilt.timeline)}`);
    assert.equal(clampBuilt.timeline.transitions[0].durationFrames, 27);
    assert.equal(clampBuilt.timeline.totalFrames, 93);

    // Elastic shortening on Turn 2 must relax duration_s[0] without stretching untouched beat!
    const shortT1 = makeBasePlan({
      delivery: { durationMode: 'elastic', duration_s: [8, 12] },
      beats: [
        { id: 'b1', intent: 'animate', minDurSec: 4.0, maxDurSec: 5.0 },
        { id: 'b2', intent: 'animate', minDurSec: 4.0, maxDurSec: 5.0 },
      ],
      ledger: [{ id: 'R1', turn: 1, status: 'active', text: 'Two beats', beatIds: ['b1', 'b2'] }],
    });
    const builtShort1 = compileV4Plan(shortT1, { ttsMode: 'mock' });
    assert.equal(builtShort1.ok, true);
    const shortT2 = structuredClone(shortT1);
    shortT2.turn = 2;
    shortT2.beats[1].minDurSec = 2.0;
    shortT2.beats[1].maxDurSec = 2.0;
    const builtShort2 = compileV4Plan(shortT2, { ttsMode: 'mock', prevTimeline: builtShort1.timeline, changedBeatIds: ['b2'] });
    assert.equal(builtShort2.ok, true);
    assert.equal(builtShort2.timeline.beatMap.b1.durationFrames, builtShort1.timeline.beatMap.b1.durationFrames, 'P0-2: Shortening b2 must NOT stretch untouched b1!');

    // --- P1-1: Source-blindness scrub strips textSrc, occluderSrc & File.jsx:line from message ---
    const fakeV1 = {
      flightRecorder: {
        version: 'c2v-v4-flight-recorder',
        advisories: [
          {
            code: 'V1_GRAPHIC_OCCLUDES_TEXT',
            frame: 521,
            src: 'components/BeatBilayerJoint.jsx:313',
            textSrc: 'components/BeatBilayerJoint.jsx:291',
            occluderSrc: 'components/BeatBilayerJoint.jsx:313',
            message: 'Foreground <rect> (components/BeatBilayerJoint.jsx:313) physically occluded "constraining"',
          },
        ],
      },
    };
    const scrubbedStr = JSON.stringify(scrubFlightRecorderForBlind(fakeV1));
    assert.ok(!scrubbedStr.includes('BeatBilayerJoint'), `P1-1: Source filename leaked into scrubbed blind flightRecorder: ${scrubbedStr}`);
    assert.ok(!scrubbedStr.includes('textSrc') && !scrubbedStr.includes('occluderSrc'));

    // --- P0-4: Adding a neighbor transition on Turn 2 MUST keep untouched animating beat MAD === 0! ---
    const locScene = `import React from 'react';
export default function Scene({ clock }) {
  const b1 = clock.activeLayers.find(l => l.beatId === 'b1');
  const b2 = clock.activeLayers.find(l => l.beatId === 'b2');
  const tr = clock.transition;
  const renderB1 = (p) => <div style={{ position: 'absolute', inset: 0, background: '#0f172a' }}><div style={{ position: 'absolute', left: Math.round(40 + p * 420), top: 120, width: 60, height: 60, background: '#38bdf8' }} /></div>;
  const renderB2 = (p) => <div style={{ position: 'absolute', inset: 0, background: '#1e1b4b', opacity: tr ? tr.progress : 1 }}><div style={{ position: 'absolute', left: Math.round(40 + p * 300), top: 220, width: 60, height: 60, background: '#f43f5e' }} /></div>;
  return <div style={{ width: 640, height: 360, position: 'relative', overflow: 'hidden' }}>{b1 && renderB1(b1.beatProgress)}{b2 && renderB2(b2.beatProgress)}</div>;
}
`;
    const pLoc1 = makeBasePlan({
      delivery: { durationMode: 'elastic' },
      beats: [
        { id: 'b1', intent: 'animate', minDurSec: 3.0, maxDurSec: 3.0 },
        { id: 'b2', intent: 'animate', minDurSec: 3.0, maxDurSec: 3.0 },
      ],
      ledger: [{ id: 'R1', turn: 1, status: 'active', text: 'Anim', beatIds: ['b1', 'b2'] }],
    });
    const pLoc2 = makeBasePlan({
      delivery: { durationMode: 'elastic' },
      beats: [
        { id: 'b1', intent: 'animate', minDurSec: 3.0, maxDurSec: 3.0 },
        { id: 'b2', intent: 'animate', minDurSec: 3.0, maxDurSec: 3.0, transitionIn: { overlapFrames: 24, kind: 'fade' } },
      ],
      ledger: [{ id: 'R1', turn: 1, status: 'active', text: 'Anim', beatIds: ['b1', 'b2'] }],
    });
    pLoc2.turn = 2;
    const cLoc1 = compileV4Plan(pLoc1, { ttsMode: 'mock' });
    const cLoc2 = compileV4Plan(pLoc2, { ttsMode: 'mock', prevTimeline: cLoc1.timeline, changedBeatIds: ['b2'] });
    const cacheDir = join(work, 'cache');
    const pkgLoc1 = packageV4Project({ srcFiles: { 'Scene.jsx': locScene }, outDir: join(work, 'loc1'), plan: pLoc1, timeline: cLoc1.timeline, audioManifest: cLoc1.audioManifest });
    const pkgLoc2 = packageV4Project({ srcFiles: { 'Scene.jsx': locScene }, outDir: join(work, 'loc2'), plan: pLoc2, timeline: cLoc2.timeline, audioManifest: cLoc2.audioManifest });
    const locProof = await proveEditLocality(pkgLoc1.outDir, pkgLoc2.outDir, { editedBeatIds: ['b2'], samplesPerBeat: 3, cacheDir });
    assert.equal(locProof.ok, true, `P0-4: Adding neighbor transition on b2 must NOT phase-shift untouched b1: ${JSON.stringify(locProof)}`);
    assert.equal(locProof.untouchedBeatsChecked[0].maxMad, 0);
    assert.equal(locProof.nextProjectHash, pkgLoc2.projectHash);

    // --- P0-3: Tamper-proof verifySealGate blocks disk edits, stale V1, wrong --plan, self-compare locality & wrong-res MP4! ---
    const v1Loc2 = await runV1Engine(pkgLoc2.outDir, { gridStepFrames: 20, cacheDir });
    assert.equal(v1Loc2.ok, true);
    assert.equal(v1Loc2.projectHash, pkgLoc2.projectHash);
    const validAudit = {
      projectHash: pkgLoc2.projectHash,
      verdict: 'pass',
      independentChecks: [{ id: 'I1', requirement: 'ok', status: 'pass', evidence: 'ok' }],
      ledgerMatrix: [{ id: 'R1', status: 'pass', evidence: 'ok' }],
      defects: [],
    };
    assert.equal(verifySealGate({ projectDir: pkgLoc2.outDir, v1Report: v1Loc2, v2Audit: validAudit, plan: pLoc2, localityReport: locProof }).ok, true);

    // Stale V1 report (wrong hash) rejected
    const badV1Gate = verifySealGate({ projectDir: pkgLoc2.outDir, v1Report: { ...v1Loc2, projectHash: 'stale000' }, v2Audit: validAudit, plan: pLoc2, localityReport: locProof });
    assert.equal(badV1Gate.ok, false);
    assert.ok(badV1Gate.errors.some(e => e.includes('V4_SEAL_V1_STALE_HASH')));

    // Wrong --plan (Turn 1 plan passed to Turn 2 package) rejected
    const badPlanGate = verifySealGate({ projectDir: pkgLoc2.outDir, v1Report: v1Loc2, v2Audit: validAudit, plan: pLoc1, localityReport: locProof });
    assert.equal(badPlanGate.ok, false);
    assert.ok(badPlanGate.errors.some(e => e.includes('V4_SEAL_PLAN_MISMATCH')));

    // Self-compare locality rejected
    const selfLocGate = verifySealGate({ projectDir: pkgLoc2.outDir, v1Report: v1Loc2, v2Audit: validAudit, plan: pLoc2, localityReport: { ...locProof, prevProjectHash: pkgLoc2.projectHash } });
    assert.equal(selfLocGate.ok, false);
    assert.ok(selfLocGate.errors.some(e => e.includes('V4_SEAL_LOCALITY_SELF_COMPARE')));

    // Direct post-package edit on disk rejected!
    writeFileSync(join(pkgLoc2.outDir, 'Scene.jsx'), locScene + '\n// tampered!\n');
    const tamperedGate = verifySealGate({ projectDir: pkgLoc2.outDir, v1Report: v1Loc2, v2Audit: validAudit, plan: pLoc2, localityReport: locProof });
    assert.equal(tamperedGate.ok, false);
    assert.ok(tamperedGate.errors.some(e => e.includes('V4_SEAL_DISK_TAMPERED')));

    // --- P1-2: pointer-events:none + 90%-opaque foreground SVG bar occlusion MUST still be caught! ---
    const peScene = `import React from 'react';
export default function Scene({ clock }) {
  const barX = 40 + clock.beatProgress * 120;
  return (
    <div style={{ width: 640, height: 360, background: '#0f172a', position: 'relative', fontFamily: 'sans-serif' }}>
      <div style={{ position: 'absolute', left: 100, top: 140, color: '#f8fafc', fontSize: 24, fontWeight: 700, pointerEvents: 'none' }}>
        Critical Headline Occluded
      </div>
      <svg width={640} height={360} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
        <rect x={barX} y={120} width={160} height={64} fill="rgba(180,195,215,0.90)" />
      </svg>
    </div>
  );
}
`;
    const pePlan = makeBasePlan({
      beats: [{ id: 'only', intent: 'animate', minDurSec: 2.0, maxDurSec: 2.0 }],
      ledger: [{ id: 'R1', turn: 1, status: 'active', text: 'PE test', beatIds: ['only'] }],
    });
    const peBuilt = compileV4Plan(pePlan, { ttsMode: 'mock' });
    const pePkg = packageV4Project({ srcFiles: { 'Scene.jsx': peScene }, outDir: join(work, 'pe'), plan: pePlan, timeline: peBuilt.timeline, audioManifest: peBuilt.audioManifest });
    const peV1 = await runV1Engine(pePkg.outDir, { gridStepFrames: 15, cacheDir });
    assert.ok(
      peV1.advisories.some(a => a.code === 'V1_GRAPHIC_OCCLUDES_TEXT'),
      `P1-2: Must catch pointer-events:none 90%-opaque foreground SVG bar occluding text! Got: ${JSON.stringify(peV1.advisories)}`
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ============================================================================
// Runner
// ============================================================================
let passed = 0;
let failed = 0;
for (const t of tests) {
  const t0 = Date.now();
  try {
    await t.fn();
    passed++;
    console.log(`PASS [${Date.now() - t0}ms] ${t.name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL [${Date.now() - t0}ms] ${t.name}\n`, err?.stack || err);
  }
}
console.log(`\nCode2Video v4.1 Test Summary: ${passed}/${tests.length} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
