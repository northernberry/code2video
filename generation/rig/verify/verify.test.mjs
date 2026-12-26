// Positive + adversarial negative test suite for V1 / V2 / V3 verification & directed L3 repair.
// Positive suite runs against read-only frozen W0448 v2-slim/project (never mutated).
// Negative suite runs exclusively on isolated /tmp copies and synthetic fixtures.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../../../src/contracts.mjs';
import { execFf } from '../../../src/ffbin.mjs';
import { rigProjectFiles } from '../package.mjs';
import { compileRig } from '../compile.mjs';
import { storyboardRequest } from '../storyboard.mjs';
import {
  generateCounterfactualProbes,
  runV1Verification,
  selectVerificationFrames,
  verifyV1Dom,
  verifyV1Integrity,
  verifyV1RenderedVideo,
} from './v1-whitebox.mjs';
import { buildV2EvidencePack, validateVisualAudit } from './v2-visual-pack.mjs';
import { applyAndGateL3Edit, prepareL3RepairPacket } from './v3-repair.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const FROZEN_W0448_PROJECT = join(REPO_ROOT, 'artifacts/compare-w0448-neon-20261223/v2-slim/project');
const W0448_PACK_OUT_DIR = join(REPO_ROOT, 'artifacts/verify-w0448-v2-slim-20261224/pack');

function hashTree(rootDir) {
  const out = {};
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[relative(rootDir, full).split(sep).join('/')] = digest(readFileSync(full));
    }
  }
  walk(rootDir);
  return out;
}

function assertValidPng(filePath) {
  assert.ok(existsSync(filePath), `Expected PNG file to exist: ${filePath}`);
  const buf = readFileSync(filePath);
  assert.ok(buf.length > 100, `PNG file unexpectedly tiny (${buf.length} bytes): ${filePath}`);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(sig), `Invalid PNG signature: ${filePath}`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `Missing PNG IHDR chunk: ${filePath}`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.ok(width > 0 && height > 0, `Invalid PNG dimensions ${width}x${height}: ${filePath}`);
  return { bytes: buf.length, width, height };
}

// Generic synthetic rig fixture (100% task-agnostic) for fast controlled negative tests (N2, N3, V3 gate).
function createSyntheticRigProjectFiles({ sceneMutator = null } = {}) {
  const brief = {
    task_id: 'SYNTH_VERIFY_01',
    brief: 'A simple 2-beat test clip where an anchor carrier moves right carrying a follower badge while an arm reaches a target and a parked control marker stays still; a late prop enters in beat two.',
    delivery: {
      width: 960,
      height: 540,
      fps: 30,
      duration_s: [2, 2],
      video_format: 'MP4',
      editable_project: true,
      audio_required: false,
      frame_count: 60,
    },
    assets: [],
  };
  const req = storyboardRequest(brief);
  const storyboard = {
    briefHash: req.briefHash,
    analysis: {
      known: [
        { id: 'K1', quote: 'an anchor carrier moves right carrying a follower badge', scope: 'beat' },
        { id: 'K2', quote: 'a parked control marker stays still', scope: 'beat' },
        { id: 'K3', quote: 'a late prop enters in beat two.', scope: 'beat' },
      ],
      assets: [],
      missing: [],
      choices: [
        { id: 'C1', question: 'Color?', decision: 'Neutral dark ink on cream.', why: 'High contrast.' },
      ],
    },
    viewer: { audience: 'Test', assumption: 'None', intent: 'Verify rig coupling.' },
    style: {
      principle: 'Clean minimal vector shapes.',
      avoid: 'Clutter.',
      accent: '#D94C3A',
      techniques: [{ id: 'T1', method: 'Vector shapes', effect: 'Clear geometry.' }],
    },
    concept: 'Synthetic two-beat verification scene.',
    beats: [
      {
        id: 'beat_one',
        start: 0,
        end: 30,
        before: 'Initial rest.',
        focus: 'Carrier carries follower.',
        cue: 'Rightward motion.',
        after: 'Carrier settles.',
        action: 'The carrier @carrier.core moves right carrying @badge while @carrier.arm reaches @badge and @marker stays still.',
        copy: 'One',
        present: ['carrier', 'badge', 'marker'],
        techniques: ['T1'],
        known: ['K1', 'K2'],
        choices: ['C1'],
        rules: [],
        events: [
          { id: 'ev_carry', participants: ['carrier.core', 'carrier.arm', 'badge'], source: ['K1'], summary: 'Carrier transports badge.' },
        ],
      },
      {
        id: 'beat_two',
        start: 30,
        end: 60,
        before: 'Carrier stopped.',
        focus: 'Late prop enters.',
        cue: 'Late prop visible.',
        after: 'Scene ends.',
        action: 'Now @late_item appears beside @carrier.core , @carrier.arm , @badge , and @marker .',
        copy: 'Two',
        present: ['carrier', 'badge', 'marker', 'late_item'],
        techniques: ['T1'],
        known: ['K3'],
        choices: ['C1'],
        rules: [],
        events: [
          { id: 'ev_late_enter', participants: ['late_item'], source: ['K3'], summary: 'Late prop enters in beat two.' },
        ],
      },
    ],
  };

  const rigPlan = {
    fps: 30,
    frames: 60,
    entities: [
      {
        id: 'carrier.core',
        rest: { w: 120, h: 120 },
        x: 200,
        y: 220,
        visible: true,
        anchors: { mount: { u: 1.0, v: 0.35 }, shoulder: { u: 0.75, v: 0.5 } },
      },
      { id: 'badge', rest: { w: 50, h: 50 }, x: 320, y: 237, visible: true },
      { id: 'marker', rest: { w: 80, h: 80 }, x: 760, y: 360, visible: true },
      { id: 'late_item', rest: { w: 70, h: 70 }, x: 640, y: 120, visible: false },
    ],
    events: [
      { id: 'e_arrive', at: 20 },
      { id: 'e_late_in', at: 30, realizes: ['ev_late_enter'] },
    ],
    relations: [
      {
        id: 'rel_badge_on_carrier',
        type: 'attach',
        child: 'badge',
        parent: 'carrier.core',
        childAnchor: 'left',
        parentAnchor: 'mount',
        offset: [16, 0],
        when: [0, 60],
        realizes: ['ev_carry'],
      },
      {
        id: 'rel_carrier_arm',
        type: 'reach',
        limb: 'carrier.arm',
        rootAnchor: 'carrier.core.shoulder',
        targetAnchor: 'badge.center',
        L1: 60,
        L2: 60,
        bend: 'down',
        when: [0, 60],
        realizes: ['ev_carry'],
      },
    ],
    drivers: [
      {
        id: 'drv_carrier_x',
        target: 'carrier.core.x',
        when: [0, 60],
        keys: [[0, 200], [20, 320], [59, 320]],
        realizes: ['ev_carry'],
      },
    ],
    stateChanges: [
      { target: 'late_item', at: 'e_late_in', visible: true, realizes: ['ev_late_enter'] },
    ],
  };

  let sceneCode = `import React from 'react';
import { RigGroup, RigEntity, RigLimb } from './rig-wrappers.js';

export default function Scene({ frame, beat, rig }) {
  const core = rig.entities['carrier.core'];
  const badge = rig.entities.badge;
  const marker = rig.entities.marker;
  const late = rig.entities.late_item;
  const zoom = frame < 5 ? 1.15 : 1.0;
  const camTransform = zoom === 1 ? undefined : \`translate(480, 270) scale(\${zoom}) translate(-480, -270)\`;

  return (
    <svg data-c2v-id="scene-root" viewBox="0 0 960 540" width="960" height="540" style={{ display: 'block', background: '#F6EFE3' }}>
      <g data-c2v-id="camera" transform={camTransform}>
        <RigGroup id="carrier" rig={rig}>
          <RigEntity id="carrier.core" rig={rig}>
            <rect x="0" y="0" width={core.rest.w} height={core.rest.h} rx="10" fill="#1D3557" />
          </RigEntity>
          <RigLimb
            id="carrier.arm"
            rig={rig}
            render={l => (
              <path
                d={\`M \${l.root.x} \${l.root.y} L \${l.joint.x} \${l.joint.y} L \${l.end.x} \${l.end.y}\`}
                fill="none"
                stroke="#355C7D"
                strokeWidth="10"
                strokeLinecap="round"
              />
            )}
          />
        </RigGroup>
        {/* BADGE_BLOCK_START */}
        {badge.visible !== false && (
          <g data-c2v-id="badge" transform={\`translate(\${badge.x}, \${badge.y})\`}>
            <rect x="0" y="0" width={badge.w} height={badge.h} rx="8" fill="#D94C3A" />
          </g>
        )}
        {/* BADGE_BLOCK_END */}
        {marker.visible !== false && (
          <g data-c2v-id="marker" transform={\`translate(\${marker.x}, \${marker.y})\`}>
            <rect x="0" y="0" width={marker.w} height={marker.h} rx="6" fill="#2A9D8F" />
          </g>
        )}
        {/* LATE_BLOCK_START */}
        {late.visible !== false && (
          <g data-c2v-id="late_item" transform={\`translate(\${late.x}, \${late.y})\`}>
            <circle cx={late.w / 2} cy={late.h / 2} r={late.w / 2} fill="#E9C46A" />
          </g>
        )}
        {/* LATE_BLOCK_END */}
      </g>
    </svg>
  );
}
`;
  if (typeof sceneMutator === 'function') sceneCode = sceneMutator(sceneCode);
  return rigProjectFiles(brief, storyboard, rigPlan, sceneCode);
}

async function writePackagedProjectToTemp(pkg) {
  const dir = await mkdtemp(join(tmpdir(), 'c2v-verify-synth-'));
  await writeFile(join(dir, 'project.json'), JSON.stringify(pkg.project, null, 2), 'utf8');
  for (const [name, content] of Object.entries(pkg.files)) {
    await writeFile(join(dir, name), content, 'utf8');
  }
  return dir;
}

const frozenBaselineHashes = hashTree(FROZEN_W0448_PROJECT);
let cachedW0448V1 = null;

// ============================================================================
// Positive Tests: Frozen W0448 v2-slim V1 Whitebox + V2 Visual Evidence Pack
// ============================================================================
test('Positive: W0448 v2-slim passes V1 whitebox (5 hashes, recomputed events, 100% scanBindings, 0 leaks/NaN, >=2 counterfactual probes, camera-inverse scene coords)', async () => {
  const v1 = await runV1Verification(FROZEN_W0448_PROJECT);
  cachedW0448V1 = v1;

  assert.equal(v1.ok, true, `Expected W0448 V1 pass, got diagnostics: ${JSON.stringify(v1.diagnostics)}`);
  assert.equal(v1.verdict, 'pass');
  assert.equal(v1.integrity.ok, true);
  assert.equal(v1.integrity.hashes.ok, true);
  for (const field of ['brief', 'storyboard', 'rigPlan', 'compiler', 'wrappers']) {
    assert.equal(v1.integrity.hashes.checks[field].ok, true, `Hash check failed for ${field}`);
  }
  assert.equal(v1.integrity.compiledEventsCheck.ok, true);
  assert.deepEqual(v1.integrity.compiledEventsCheck.diffs, []);

  assert.equal(v1.dom.ok, true);
  assert.deepEqual(v1.dom.evidenceIssues, []);
  assert.equal(v1.dom.nanIssues.length, 0);
  assert.equal(v1.dom.bindingSummary.locatedRate, 1);
  assert.equal(v1.dom.bindingSummary.missingOrBrokenCount, 0);
  assert.equal(v1.dom.bindingSummary.offstageLeakCount, 0);
  assert.ok(v1.dom.samples.length >= 10 && v1.dom.samples.length <= 16);

  // Verify camera-inverse scene coordinate projection keeps stationary objects invariant under zoom!
  const zoomedSamples = v1.dom.samples.filter(s => s.cameraPresent && s.cameraMatrix && Math.abs(s.cameraMatrix[0] - 1) > 0.2);
  const unzoomedSamples = v1.dom.samples.filter(s => s.cameraPresent && s.cameraMatrix && Math.abs(s.cameraMatrix[0] - 1) < 0.01);
  assert.ok(zoomedSamples.length >= 1, 'Expected at least one zoomed camera frame in W0448 samples');
  assert.ok(unzoomedSamples.length >= 1, 'Expected at least one unzoomed camera frame in W0448 samples');
  // Find a frame pair in the last beat (same static scene under zoom vs unzoomed)
  const lateBeats = v1.integrity.direction.storyboard.beats.slice(-2);
  const unzoomedLate = v1.dom.samples.find(s => s.beatId === lateBeats[0].id);
  const zoomedLate = v1.dom.samples.find(s => s.beatId === lateBeats[1].id && s.cameraMatrix && s.cameraMatrix[0] > 1.5);
  assert.ok(unzoomedLate && zoomedLate, 'Expected unzoomed and zoomed late samples');
  const commonKeys = unzoomedLate.expectedVisible.filter(k => zoomedLate.expectedVisible.includes(k) && !k.includes('.'));
  assert.ok(commonKeys.length >= 2);
  for (const k of commonKeys) {
    const b1 = unzoomedLate.boxes[k];
    const b2 = zoomedLate.boxes[k];
    assert.ok(b1 && b2, `Missing box for ${k}`);
    assert.equal(b2.coordSpace, 'camera_inverse_bbox');
    const sceneDrift = Math.hypot(b2.centerScene[0] - b1.centerScene[0], b2.centerScene[1] - b1.centerScene[1]);
    assert.ok(sceneDrift < 1.0, `Camera inverse failed to stabilize ${k}: sceneDrift=${sceneDrift}`);
  }

  assert.equal(v1.counterfactual.ok, true);
  assert.ok(v1.counterfactual.probeCount >= 2, `Expected >=2 counterfactual probes, got ${v1.counterfactual.probeCount}`);
  for (const p of v1.counterfactual.probes) {
    assert.equal(p.ok, true, `Counterfactual probe ${p.id} failed`);
    assert.equal(p.sceneByteIdentical, true);
    assert.equal(p.entryByteIdentical, true);
    assert.ok(p.coupled.length >= 1);
    for (const c of p.coupled) assert.equal(c.ok, true);
    for (const ctrl of p.controls) assert.equal(ctrl.ok, true);
  }
});

test('Positive: buildV2EvidencePack generates valid non-empty full/entity/pair/overlay PNG sheets and leak-free manifest.json', async () => {
  if (existsSync(W0448_PACK_OUT_DIR)) {
    await rm(W0448_PACK_OUT_DIR, { recursive: true, force: true });
  }
  await mkdir(W0448_PACK_OUT_DIR, { recursive: true });

  const pack = await buildV2EvidencePack(FROZEN_W0448_PROJECT, cachedW0448V1, W0448_PACK_OUT_DIR);
  assert.equal(pack.ok, true);
  assert.ok(pack.counts.fullFrames >= 10);
  assert.ok(pack.counts.entitySheets >= 1);
  assert.ok(pack.counts.pairSheets >= 1);
  assert.ok(pack.counts.overlayFrames >= 10);

  // Verify full-contact-sheet.png, overlays/overlay-sheet.png, all full/fXXX.png, entities-sheet-*, pairs-sheet-*
  assertValidPng(join(W0448_PACK_OUT_DIR, 'full-contact-sheet.png'));
  assertValidPng(join(W0448_PACK_OUT_DIR, 'overlays/overlay-sheet.png'));
  for (const rel of pack.manifest.evidence.fullOnly.frames) {
    assertValidPng(join(W0448_PACK_OUT_DIR, rel));
  }
  for (const sheet of pack.manifest.evidence.bindingGuided.entitySheets) {
    assert.ok(sheet.tileCount >= 1 && sheet.tileCount <= 9);
    assertValidPng(join(W0448_PACK_OUT_DIR, sheet.path));
  }
  for (const sheet of pack.manifest.evidence.bindingGuided.pairSheets) {
    assert.ok(sheet.tileCount >= 1 && sheet.tileCount <= 9);
    assertValidPng(join(W0448_PACK_OUT_DIR, sheet.path));
  }

  // Strict anti-circularity check on manifest.json: NO Scene.jsx code, NO rigPlan/relations/drivers/anchors/hashes!
  const rawManifest = readFileSync(join(W0448_PACK_OUT_DIR, 'manifest.json'), 'utf8');
  const parsed = JSON.parse(rawManifest);
  assert.equal(parsed.version, 'v2-visual-pack-v1');
  assert.ok(typeof parsed.brief?.brief === 'string' && parsed.brief.brief.length > 20);
  assert.ok(Array.isArray(parsed.beats) && parsed.beats.length > 0);
  assert.equal(parsed.rigPlan, undefined);
  assert.equal(parsed.hashes, undefined);
  assert.equal(parsed.compiledEvents, undefined);
  assert.ok(!rawManifest.includes('"rigPlan"'), 'manifest.json must not leak rigPlan');
  assert.ok(!rawManifest.includes('"drivers"'), 'manifest.json must not leak rig drivers');
  assert.ok(!rawManifest.includes('"relations"'), 'manifest.json must not leak rig relations');
  assert.ok(!rawManifest.includes('export default function Scene'), 'manifest.json must not leak Scene.jsx');
});

// ============================================================================
// Negative N1: Tampered direction.json Hash & Tampered compiledEvents Receipt
// ============================================================================
test('Negative N1: V1 rejects tampered direction.json SHA-256 hash, tampered rig-compile.js, and tampered compiledEvents receipt', async () => {
  // N1a: Tamper direction.hashes.rigPlan
  const tmpA = await mkdtemp(join(tmpdir(), 'c2v-n1a-'));
  try {
    await cp(FROZEN_W0448_PROJECT, tmpA, { recursive: true });
    const dir = JSON.parse(readFileSync(join(tmpA, 'direction.json'), 'utf8'));
    dir.hashes.rigPlan = '0'.repeat(64);
    await writeFile(join(tmpA, 'direction.json'), JSON.stringify(dir), 'utf8');

    const res = await runV1Verification(tmpA);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'fail');
    assert.ok(res.diagnostics.some(d => d.code === 'V1_HASH_MISMATCH' && d.field === 'rigPlan'));
  } finally {
    await rm(tmpA, { recursive: true, force: true });
  }

  // N1b: Tamper compiledEvents receipt while keeping all 5 hashes completely intact
  const tmpB = await mkdtemp(join(tmpdir(), 'c2v-n1b-'));
  try {
    await cp(FROZEN_W0448_PROJECT, tmpB, { recursive: true });
    const dir = JSON.parse(readFileSync(join(tmpB, 'direction.json'), 'utf8'));
    const firstEv = Object.keys(dir.compiledEvents.events)[0];
    dir.compiledEvents.events[firstEv] += 7;
    await writeFile(join(tmpB, 'direction.json'), JSON.stringify(dir), 'utf8');

    const integrity = verifyV1Integrity(tmpB);
    assert.equal(integrity.ok, false);
    assert.equal(integrity.hashes.ok, true, 'All 5 hashes stay valid so receipt mismatch is isolated');
    assert.equal(integrity.compiledEventsCheck.ok, false);
    assert.ok(integrity.diagnostics.some(d => d.code === 'V1_COMPILED_EVENTS_MISMATCH'));
  } finally {
    await rm(tmpB, { recursive: true, force: true });
  }

  // N1c: Tamper rig-compile.js on disk
  const tmpC = await mkdtemp(join(tmpdir(), 'c2v-n1c-'));
  try {
    await cp(FROZEN_W0448_PROJECT, tmpC, { recursive: true });
    const orig = readFileSync(join(tmpC, 'rig-compile.js'), 'utf8');
    await writeFile(join(tmpC, 'rig-compile.js'), orig + '\n// tampered\n', 'utf8');

    const integrity = verifyV1Integrity(tmpC);
    assert.equal(integrity.ok, false);
    assert.ok(integrity.diagnostics.some(d => d.code === 'V1_HASH_MISMATCH' && d.field === 'compiler'));
  } finally {
    await rm(tmpC, { recursive: true, force: true });
  }
});

// ============================================================================
// Negative N2: Hardcoded Constrained Entity Bypassing rig -> V1_COUNTERFACTUAL_DECOUPLED
// + IK Unreachable Auto-Downgrade Unit Check
// ============================================================================
test('Negative N2: Hardcoding a constrained entity at baseline coordinates passes scanBindings but fails V1 counterfactual with V1_COUNTERFACTUAL_DECOUPLED', async () => {
  // First verify clean synthetic baseline passes V1 completely
  const cleanPkg = createSyntheticRigProjectFiles();
  const cleanDir = await writePackagedProjectToTemp(cleanPkg);
  try {
    const cleanV1 = await runV1Verification(cleanDir, { maxFrames: 6, maxProbes: 2 });
    assert.equal(cleanV1.ok, true, `Clean synthetic baseline failed: ${JSON.stringify(cleanV1.diagnostics)}`);
    assert.ok(cleanV1.counterfactual.probeCount >= 1);

    // Compute exact baseline position of 'badge' at the first probe's testFrame so scanBindings stays 100% located!
    const probe0 = cleanV1.counterfactual.probes[0];
    const baseCompiled = cleanV1.integrity.compiled;
    const baseBadge = baseCompiled(probe0.testFrame).entities.badge;

    // Now create a mutated /tmp copy where Scene.jsx hardcodes 'badge' to constant baseline coordinates (bypassing rig!)
    const decoupledDir = await mkdtemp(join(tmpdir(), 'c2v-n2-decoupled-'));
    try {
      await cp(cleanDir, decoupledDir, { recursive: true });
      const origScene = readFileSync(join(decoupledDir, 'Scene.jsx'), 'utf8');
      const hardcodedScene = origScene.replace(
        /\{\/\* BADGE_BLOCK_START \*\/\}[\s\S]*?\{\/\* BADGE_BLOCK_END \*\/\}/,
        `{/* BADGE_BLOCK_START */}
        <g data-c2v-id="badge" transform="translate(${baseBadge.x}, ${baseBadge.y})">
          <rect x="0" y="0" width="${baseBadge.w}" height="${baseBadge.h}" rx="8" fill="#D94C3A" />
        </g>
        {/* BADGE_BLOCK_END */}`
      );
      assert.notEqual(hardcodedScene, origScene, 'Failed to patch Scene.jsx for N2');
      await writeFile(join(decoupledDir, 'Scene.jsx'), hardcodedScene, 'utf8');

      const res = await runV1Verification(decoupledDir, { maxFrames: 6, maxProbes: 2 });
      assert.equal(res.integrity.ok, true, 'Integrity must still pass when only Scene.jsx hardcodes coordinates');
      assert.equal(res.dom.ok, true, 'DOM scanBindings must still pass 100% so counterfactual probe is the sole discriminator');
      assert.equal(res.counterfactual.ok, false);
      assert.equal(res.ok, false);
      assert.equal(res.verdict, 'fail');
      assert.ok(
        res.diagnostics.some(d => d.code === 'V1_COUNTERFACTUAL_DECOUPLED' && d.target === 'badge'),
        `Expected V1_COUNTERFACTUAL_DECOUPLED for badge, got: ${JSON.stringify(res.diagnostics)}`
      );
    } finally {
      await rm(decoupledDir, { recursive: true, force: true });
    }
  } finally {
    await rm(cleanDir, { recursive: true, force: true });
  }
});

test('Unit: generateCounterfactualProbes auto-downgrades delta when +24 triggers C2V_UNREACHABLE', () => {
  // Construct a tight IK rig where base_b is at x=186, root at x=100, L1=50, L2=50 (maxReach=100, dist=86).
  // Shifting base_b.x by +24 -> dist=110 > 100 -> C2V_UNREACHABLE; auto-downgrade/flip finds -24 (dist=62) or +12 (dist=98)!
  const tightRig = {
    fps: 30,
    frames: 30,
    entities: [
      { id: 'anchor', rest: { w: 40, h: 40 }, x: 80, y: 100, visible: true },
      { id: 'target_box', rest: { w: 40, h: 40 }, x: 166, y: 100, visible: true },
      { id: 'rider', rest: { w: 20, h: 20 }, x: 176, y: 80, visible: true },
    ],
    events: [],
    relations: [
      { id: 'r_attach', type: 'attach', child: 'rider', parent: 'target_box', childAnchor: 'bottom', parentAnchor: 'top', when: [0, 30] },
      { id: 'r_ik', type: 'reach', limb: 'arm', rootAnchor: 'anchor.center', targetAnchor: 'target_box.center', L1: 50, L2: 50, bend: 'down', when: [0, 30] },
    ],
    drivers: [],
  };
  const compiled = compileRig(tightRig);
  const probes = generateCounterfactualProbes(tightRig, compiled, { maxProbes: 3 });
  const targetXProbe = probes.find(p => p.rootEntity === 'target_box' && p.prop === 'x');
  assert.ok(targetXProbe, `Expected auto-downgraded probe on target_box.x, got: ${JSON.stringify(probes.map(p => [p.rootEntity, p.prop, p.delta]))}`);
  assert.equal(targetXProbe.downgradedFromDelta?.delta, 24);
  assert.equal(targetXProbe.downgradedFromDelta?.reason, 'C2V_UNREACHABLE');
  assert.notEqual(targetXProbe.delta, 24);
});

// ============================================================================
// Negative N3: Missing/Duplicate data-c2v-id, Offstage Leak, SVG NaN Attribute
// ============================================================================
test('Negative N3: V1 scanBindings & SVG inspector reject missing id, duplicate id, offstage DOM leak, and NaN attribute', async () => {
  // N3a: Missing data-c2v-id
  const missDir = await writePackagedProjectToTemp(
    createSyntheticRigProjectFiles({
      sceneMutator: code => code.replace('data-c2v-id="badge"', 'data-removed-id="badge"'),
    })
  );
  try {
    const dom = await verifyV1Dom(missDir, { frames: [15] });
    assert.equal(dom.ok, false);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_DOM_BINDING_FAILED' && d.target === 'badge' && d.status === 'entity_missing'));
  } finally {
    await rm(missDir, { recursive: true, force: true });
  }

  // N3b: Duplicate data-c2v-id
  const dupDir = await writePackagedProjectToTemp(
    createSyntheticRigProjectFiles({
      sceneMutator: code =>
        code.replace(
          '{/* BADGE_BLOCK_END */}',
          `<g data-c2v-id="badge"><rect x="10" y="10" width="20" height="20" fill="red" /></g>{/* BADGE_BLOCK_END */}`
        ),
    })
  );
  try {
    const dom = await verifyV1Dom(dupDir, { frames: [15] });
    assert.equal(dom.ok, false);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_DOM_BINDING_FAILED' && d.target === 'badge' && d.status === 'entity_multiple'));
  } finally {
    await rm(dupDir, { recursive: true, force: true });
  }

  // N3c: Offstage DOM leak (render late_item during beat_one when visible === false)
  const leakDir = await writePackagedProjectToTemp(
    createSyntheticRigProjectFiles({
      sceneMutator: code => code.replace('{late.visible !== false && (', '{true && ('),
    })
  );
  try {
    const dom = await verifyV1Dom(leakDir, { frames: [15, 45] });
    assert.equal(dom.ok, false);
    assert.ok(dom.bindingSummary.offstageLeakCount >= 1);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_DOM_OFFSTAGE_LEAK' && d.target === 'late_item'));
  } finally {
    await rm(leakDir, { recursive: true, force: true });
  }

  // N3d: SVG NaN attribute
  const nanDir = await writePackagedProjectToTemp(
    createSyntheticRigProjectFiles({
      sceneMutator: code => code.replace('<rect x="0" y="0" width={marker.w}', '<rect x={Number.NaN} y="0" width={marker.w}'),
    })
  );
  try {
    const dom = await verifyV1Dom(nanDir, { frames: [15] });
    assert.equal(dom.ok, false);
    assert.ok(dom.nanIssues.length >= 1);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_SVG_NAN_ATTRIBUTE'));
  } finally {
    await rm(nanDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Negative N4: V2 Visual Audit Validator + V3 Triage & Byte-Lock Repair Gate
// ============================================================================
test('Negative N4a: validateVisualAudit rejects vague/unlocated reports and accepts well-formed reports', () => {
  // Valid binding_guided report
  const validGuided = {
    mode: 'binding_guided',
    verdict: 'fail',
    summary: 'One local drawing defect detected.',
    bindingIdentityCheck: [
      { key: 'carrier', status: 'confirmed', frames: [15], evidenceImage: 'overlays/overlay-sheet.png', note: 'Matches carrier box.' },
    ],
    issues: [
      {
        id: 'V2-001',
        severity: 'major',
        category: 'anatomy_prop',
        sourceAuthority: 'visual_coherence',
        targetIds: ['badge'],
        frames: [15],
        evidenceImage: 'crops/entities-sheet-01.png',
        observation: 'The red badge silhouette is clipped on its right edge.',
        expected: 'The full badge silhouette should remain unclipped inside its bounding region.',
        suspectedLayer: 'L3_drawing',
      },
    ],
  };
  assert.equal(validateVisualAudit(validGuided).ok, true);

  // Reject missing targetIds, frames, evidenceImage, suspectedLayer
  const vagueMissing = {
    mode: 'binding_guided',
    verdict: 'fail',
    bindingIdentityCheck: [],
    issues: [
      {
        id: 'V2-BAD-1',
        severity: 'major',
        category: 'visual_coherence',
        sourceAuthority: 'visual_coherence',
        targetIds: [],
        frames: [],
        evidenceImage: '',
        observation: 'Looks weird.',
        expected: 'Should look better.',
        suspectedLayer: '',
      },
    ],
  };
  const r1 = validateVisualAudit(vagueMissing);
  assert.equal(r1.ok, false);
  const paths1 = new Set(r1.errors.map(e => e.path));
  assert.ok(paths1.has('bindingIdentityCheck'), 'Expected empty bindingIdentityCheck rejection');
  assert.ok(paths1.has('issues[0].targetIds'), 'Expected empty targetIds rejection');
  assert.ok(paths1.has('issues[0].frames'), 'Expected empty frames rejection');
  assert.ok(paths1.has('issues[0].evidenceImage'), 'Expected empty evidenceImage rejection');
  assert.ok(paths1.has('issues[0].suspectedLayer'), 'Expected invalid suspectedLayer rejection');

  // Reject vague targetIds ("all") and verdict conflict ("pass" with major issue)
  const vagueAll = {
    mode: 'full_only',
    verdict: 'pass',
    bindingIdentityCheck: [],
    issues: [
      {
        id: 'V2-BAD-2',
        severity: 'major',
        category: 'brief_violation',
        sourceAuthority: 'brief',
        targetIds: ['all'],
        frames: [10],
        evidenceImage: 'full/f010.png',
        observation: 'Overall frame feels slightly off-balance.',
        expected: 'Overall frame should look more balanced.',
        suspectedLayer: 'L3_drawing',
      },
    ],
  };
  const r2 = validateVisualAudit(vagueAll);
  assert.equal(r2.ok, false);
  assert.ok(r2.errors.some(e => e.code === 'V2_AUDIT_UNLOCATED_ISSUE' && e.path === 'issues[0].targetIds'));
  assert.ok(r2.errors.some(e => e.code === 'V2_AUDIT_VERDICT_CONFLICT' && e.path === 'verdict'));
});

test('Negative N4b: prepareL3RepairPacket escalates L2_relation critical/major defects instead of routing them to L3', () => {
  const mixedAudit = {
    mode: 'binding_guided',
    verdict: 'fail',
    bindingIdentityCheck: [
      { key: 'floor', status: 'confirmed', frames: [44], evidenceImage: 'overlays/overlay-sheet.png', note: 'Verified.' },
    ],
    issues: [
      {
        id: 'V2-L2-001',
        severity: 'critical',
        category: 'continuity',
        sourceAuthority: 'brief',
        targetIds: ['prop'],
        frames: [80],
        evidenceImage: 'crops/pairs-sheet-01.png',
        observation: 'The moving prop trajectory detaches from its contact target across the handoff.',
        expected: 'The contact handoff trajectory must stay geometrically connected.',
        suspectedLayer: 'L2_relation',
      },
      {
        id: 'V2-L3-002',
        severity: 'major',
        category: 'anatomy_prop',
        sourceAuthority: 'visual_coherence',
        targetIds: ['coat'],
        frames: [539],
        evidenceImage: 'crops/entities-sheet-01.png',
        observation: 'The collar lapel stroke overlaps the folded hem awkwardly.',
        expected: 'Clean non-overlapping vector collar silhouette.',
        suspectedLayer: 'L3_drawing',
      },
    ],
  };

  const packet = prepareL3RepairPacket(FROZEN_W0448_PROJECT, cachedW0448V1, mixedAudit);
  assert.equal(packet.routingDecision, 'escalate_upstream');
  assert.equal(packet.hasEscalations, true);
  assert.equal(packet.canRepairInL3, false);
  assert.equal(packet.escalated.length, 1);
  assert.equal(packet.escalated[0].id, 'V2-L2-001');
  assert.equal(packet.escalated[0].suspectedLayer, 'L2_relation');
  assert.equal(packet.l3Issues.visualIssues.length, 1);
  assert.equal(packet.l3Issues.visualIssues[0].id, 'V2-L3-002');
  assert.ok(!packet.l3Issues.visualIssues.some(i => i.suspectedLayer === 'L2_relation'));
  assert.ok(packet.rigSummary && Array.isArray(packet.rigSummary.entities) && packet.rigSummary.entities.length > 0);

  // Pure L3 issue routes cleanly to repair_l3
  const l3OnlyAudit = { ...mixedAudit, issues: [mixedAudit.issues[1]] };
  const l3Packet = prepareL3RepairPacket(FROZEN_W0448_PROJECT, cachedW0448V1, l3OnlyAudit);
  assert.equal(l3Packet.routingDecision, 'repair_l3');
  assert.equal(l3Packet.canRepairInL3, true);
  assert.equal(l3Packet.escalated.length, 0);

  // Invalid V2 audit is rejected with V3_INVALID_V2_AUDIT
  assert.throws(
    () => prepareL3RepairPacket(FROZEN_W0448_PROJECT, cachedW0448V1, { mode: 'full_only', verdict: 'fail', issues: [{}], bindingIdentityCheck: [] }),
    err => err.code === 'V3_INVALID_V2_AUDIT'
  );
});

test('Negative N4c: applyAndGateL3Edit rejects unauthorized direction.json/entry.jsx edits, catches broken L3 edits, and passes clean L3 edits without mutating base', async () => {
  const baseDir = await writePackagedProjectToTemp(createSyntheticRigProjectFiles());
  const workDir = await mkdtemp(join(tmpdir(), 'c2v-v3-work-'));
  const baseHashesBefore = hashTree(baseDir);

  try {
    const baseScene = readFileSync(join(baseDir, 'Scene.jsx'), 'utf8');

    // 1. Reject file-map patch attempting to edit direction.json
    const rejDirPatch = await applyAndGateL3Edit(
      baseDir,
      { 'Scene.jsx': baseScene, 'direction.json': '{"tampered":true}' },
      workDir,
      { versionLabel: 'bad-dir-patch' }
    );
    assert.equal(rejDirPatch.ok, false);
    assert.equal(rejDirPatch.gateVerdict, 'rejected');
    assert.deepEqual(rejDirPatch.unauthorizedFiles, ['direction.json']);
    assert.ok(rejDirPatch.violations.some(v => v.code === 'V3_UNAUTHORIZED_FILE_EDIT' && v.file === 'direction.json'));

    // 2. Reject file-map patch attempting to edit entry.jsx
    const rejEntryPatch = await applyAndGateL3Edit(
      baseDir,
      { 'Scene.jsx': baseScene, 'entry.jsx': '// tampered entry' },
      workDir,
      { versionLabel: 'bad-entry-patch' }
    );
    assert.equal(rejEntryPatch.ok, false);
    assert.equal(rejEntryPatch.gateVerdict, 'rejected');
    assert.deepEqual(rejEntryPatch.unauthorizedFiles, ['entry.jsx']);
    assert.ok(rejEntryPatch.violations.some(v => v.code === 'V3_UNAUTHORIZED_FILE_EDIT' && v.file === 'entry.jsx'));

    // 3. Reject disk-level tampering of entry.jsx via byte-lock SHA-256 check
    const rejDiskTamper = await applyAndGateL3Edit(baseDir, baseScene, workDir, {
      versionLabel: 'tampered-on-disk',
      preGateHook: async snapDir => {
        await writeFile(join(snapDir, 'entry.jsx'), '// tampered on disk\n', 'utf8');
      },
    });
    assert.equal(rejDiskTamper.ok, false);
    assert.equal(rejDiskTamper.gateVerdict, 'rejected');
    assert.equal(rejDiskTamper.lockedFilesIntact, false);
    assert.ok(rejDiskTamper.violations.some(v => v.code === 'V3_LOCKED_FILE_TAMPERED' && v.file === 'entry.jsx'));

    // 4. Authorized Scene.jsx-only edit that breaks a binding -> gateVerdict: 'fail' (no rollback!)
    const brokenScene = baseScene.replace('data-c2v-id="marker"', 'data-broken="marker"');
    const failedGate = await applyAndGateL3Edit(baseDir, brokenScene, workDir, {
      versionLabel: 'l3-broken-binding',
      v1Options: { maxFrames: 6, maxProbes: 1 },
    });
    assert.equal(failedGate.ok, false);
    assert.equal(failedGate.gateVerdict, 'fail');
    assert.equal(failedGate.lockedFilesIntact, true);
    assert.equal(failedGate.sceneChanged, true);
    assert.ok(failedGate.violations.some(v => v.code === 'V1_DOM_BINDING_FAILED' && v.target === 'marker'));

    // 5. Authorized clean Scene.jsx-only edit (visual color tweak keeping rig bindings) -> gateVerdict: 'pass'
    const cleanEditedScene = baseScene.replace('#2A9D8F', '#3A86FF');
    const passedGate = await applyAndGateL3Edit(baseDir, cleanEditedScene, workDir, {
      versionLabel: 'l3-clean-edit',
      v1Options: { maxFrames: 6, maxProbes: 2 },
    });
    assert.equal(passedGate.ok, true, `Clean L3 edit failed gate: ${JSON.stringify(passedGate.violations)}`);
    assert.equal(passedGate.gateVerdict, 'pass');
    assert.equal(passedGate.lockedFilesIntact, true);
    assert.equal(passedGate.sceneChanged, true);

    // Base project must remain byte-for-byte untouched!
    assert.deepEqual(hashTree(baseDir), baseHashesBefore);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

// ============================================================================
// P5: L2-Derived Active Morph / Resize Midpoint Frame Sampling
// ============================================================================
test('P5: selectVerificationFrames automatically samples L2 active resize/morph midpoint frames', () => {
  const rigSpec = {
    fps: 30,
    frames: 180,
    entities: [
      { id: 'panel', rest: { w: 400, h: 400 }, x: 200, y: 300, visible: true },
    ],
    events: [
      { id: 'ev_start', at: 5 },
      { id: 'ev_b2', at: 95 },
    ],
    relations: [],
    drivers: [
      // Panel sits steady during beat 1 midpoint (f=44), then shrinks sharply during beat tail [72, 88] (mid=80)
      {
        id: 'drv_panel_h',
        target: 'panel.h',
        when: [0, 180],
        keys: [
          [0, 400, 'linear'],
          [72, 400, 'linear'],
          [88, 140, 'easeInOut'],
          [179, 140, 'linear'],
        ],
      },
    ],
  };
  const compiled = compileRig(rigSpec);
  const direction = {
    brief: { delivery: { width: 1920, height: 1080, fps: 30, frame_count: 180 } },
    storyboard: {
      beats: [
        { id: 'b1', start: 0, end: 90 },
        { id: 'b2', start: 90, end: 180 },
      ],
    },
    rigPlan: rigSpec,
  };
  const frames = selectVerificationFrames(direction, compiled, { maxFrames: 8 });
  assert.ok(frames.length <= 8);
  assert.ok(
    frames.some(f => f >= 76 && f <= 84),
    `Expected selectVerificationFrames to include active-resize midpoint (~80), got [${frames.join(', ')}]`
  );
});

// ============================================================================
// N5: DOM Text Overlap, Container/Pill Border Clip, Opaque Occlusion & Clean ClipPath Negative
// ============================================================================
test('N5: V1 DOM text invariants reject overlap, border clip, and opaque occlusion, while passing clean clipPath & large numerals', async () => {
  // N5a: Visible text-over-text overlap
  const overlapDir = await writePackagedProjectToTemp(
    createSyntheticRigProjectFiles({
      sceneMutator: code =>
        code.replace(
          '{/* BADGE_BLOCK_END */}',
          `{/* BADGE_BLOCK_END */}<g><text x="300" y="300" fill="#FFFFFF" fontSize="22">Primary Label Text</text><text x="305" y="302" fill="#FDB927" fontSize="22">Colliding Caption Text</text></g>`
        ),
    })
  );
  try {
    const dom = await verifyV1Dom(overlapDir, { frames: [15] });
    assert.equal(dom.ok, false);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_DOM_TEXT_OVERLAP' && d.layer === 'L3_drawing'));
  } finally {
    await rm(overlapDir, { recursive: true, force: true });
  }

  // N5b: Pill right-border straddle + card bottom spill
  const clipDir = await writePackagedProjectToTemp(
    createSyntheticRigProjectFiles({
      sceneMutator: code =>
        code.replace(
          '{/* BADGE_BLOCK_END */}',
          `{/* BADGE_BLOCK_END */}<g><rect x="200" y="180" width="90" height="34" rx="17" fill="#0E2044" stroke="#FDB927" strokeWidth="2" /><text x="212" y="203" fill="#FFFFFF" fontSize="18">VERY LONG OVERFLOWING PILL LABEL</text></g>`
        ),
    })
  );
  try {
    const dom = await verifyV1Dom(clipDir, { frames: [15] });
    assert.equal(dom.ok, false);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_DOM_TEXT_BORDER_CLIP' && d.layer === 'L3_drawing'));
  } finally {
    await rm(clipDir, { recursive: true, force: true });
  }

  // N5c: Later-painted opaque rect from another group covering earlier visible text
  const occDir = await writePackagedProjectToTemp(
    createSyntheticRigProjectFiles({
      sceneMutator: code =>
        code.replace(
          '{/* BADGE_BLOCK_END */}',
          `{/* BADGE_BLOCK_END */}<g><text x="260" y="360" fill="#FFFFFF" fontSize="26">Static Headline Covered By Moving Card</text></g><g><rect x="240" y="320" width="220" height="80" fill="#0E2044" stroke="#FDB927" strokeWidth="2" /></g>`
        ),
    })
  );
  try {
    const dom = await verifyV1Dom(occDir, { frames: [15] });
    assert.equal(dom.ok, false);
    assert.ok(dom.diagnostics.some(d => d.code === 'V1_DOM_TEXT_OCCLUDED' && d.layer === 'L3_drawing'));
  } finally {
    await rm(occDir, { recursive: true, force: true });
  }

  // N5d (Zero False Positives): Clipped card via <clipPath> + large 148px numeral above subtitle MUST PASS
  const cleanDir = await writePackagedProjectToTemp(
    createSyntheticRigProjectFiles({
      sceneMutator: code =>
        code.replace(
          '{/* BADGE_BLOCK_END */}',
          `{/* BADGE_BLOCK_END */}
          <defs><clipPath id="safe-card-clip"><rect x="200" y="180" width="160" height="80" rx="8" /></clipPath></defs>
          <g>
            <rect x="200" y="180" width="160" height="80" rx="8" fill="#0E2044" stroke="#FDB927" strokeWidth="2" />
            <g clipPath="url(#safe-card-clip)">
              <text x="216" y="216" fill="#FFFFFF" fontSize="18">Header Inside</text>
              <text x="216" y="310" fill="#FDB927" fontSize="16">Safely Clipped Away</text>
            </g>
          </g>
          <g>
            <text x="640" y="222" textAnchor="end" fill="#FDB927" fontSize="148" fontWeight="900">4.4</text>
            <text x="640" y="256" textAnchor="end" fill="#FFFFFF" fontSize="16" fontWeight="700">MODEL ESTIMATE</text>
          </g>`
        ),
    })
  );
  try {
    const dom = await verifyV1Dom(cleanDir, { frames: [15] });
    assert.equal(dom.ok, true, `Expected clean clipPath & large numeral to pass, got: ${JSON.stringify(dom.diagnostics)}`);
    assert.equal(dom.textLayoutIssues.length, 0);
  } finally {
    await rm(cleanDir, { recursive: true, force: true });
  }
});

// ============================================================================
// P6 + N6: V1-B All-Frame Single-Frame Flicker Gate (Distinguishes Hard Cut vs Glitch)
// ============================================================================
test('P6 + N6: verifyV1RenderedVideo passes clean hard scene cuts and rejects single-frame corruption glitches', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'c2v-v1b-flicker-test-'));
  try {
    const makeSolidPng = async (path, r, g, b) => {
      // Tiny 64x36 uncompressed-ish PNG via ffmpeg color filter
      execFf('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=0x${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}:s=64x36:d=0.04`, '-frames:v', '1', path]);
    };
    const navy = join(tmp, 'navy.png');
    const gold = join(tmp, 'gold.png');
    // Bundled Remotion ffmpeg omits lavfi, so build tiny 32x18 valid RGB PNGs directly in pure Node!
    const { deflateSync } = await import('node:zlib');
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
    const crc32 = buf => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, 'ascii');
      const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const makePngBuf = (w, h, r, g, b) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
      const raw = Buffer.alloc(h * (1 + w * 3));
      for (let y = 0; y < h; y++) {
        const off = y * (1 + w * 3);
        raw[off] = 0;
        for (let x = 0; x < w; x++) {
          raw[off + 1 + x * 3] = r;
          raw[off + 1 + x * 3 + 1] = g;
          raw[off + 1 + x * 3 + 2] = b;
        }
      }
      return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
      ]);
    };
    const navyBuf = makePngBuf(96, 54, 12, 24, 52);
    const goldBuf = makePngBuf(96, 54, 245, 197, 66);

    const cutDir = join(tmp, 'cut');
    const glitchDir = join(tmp, 'glitch');
    await mkdir(cutDir, { recursive: true });
    await mkdir(glitchDir, { recursive: true });

    // Clean hard cut: frames 1..7 navy, 8..15 gold
    for (let i = 1; i <= 15; i++) {
      await writeFile(join(cutDir, `f${String(i).padStart(4, '0')}.png`), i <= 7 ? navyBuf : goldBuf);
    }
    // Single-frame glitch: frames 1..7 navy, frame 8 gold glitch, frames 9..15 navy
    for (let i = 1; i <= 15; i++) {
      await writeFile(join(glitchDir, `f${String(i).padStart(4, '0')}.png`), i === 8 ? goldBuf : navyBuf);
    }

    const cutMp4 = join(tmp, 'cut.mp4');
    const glitchMp4 = join(tmp, 'glitch.mp4');
    execFf('ffmpeg', ['-y', '-framerate', '30', '-i', join(cutDir, 'f%04d.png'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', cutMp4]);
    execFf('ffmpeg', ['-y', '-framerate', '30', '-i', join(glitchDir, 'f%04d.png'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', glitchMp4]);

    const resCut = await verifyV1RenderedVideo(cutMp4, { fps: 30 });
    assert.equal(resCut.ok, true, `Clean hard cut must pass flicker gate, got: ${JSON.stringify(resCut)}`);
    assert.equal(resCut.flickerCount, 0);

    const resGlitch = await verifyV1RenderedVideo(glitchMp4, { fps: 30 });
    assert.equal(resGlitch.ok, false);
    assert.equal(resGlitch.flickerCount, 1);
    assert.equal(resGlitch.flickers[0].frame, 7);
    assert.ok(resGlitch.diagnostics.some(d => d.code === 'V1B_VIDEO_FLICKER'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Final Guard: Frozen W0448 v2-slim/project remained strictly read-only
// ============================================================================
test('Guard: frozen W0448 v2-slim/project is byte-for-byte unchanged after full verification suite', () => {
  assert.deepEqual(hashTree(FROZEN_W0448_PROJECT), frozenBaselineHashes);
});
