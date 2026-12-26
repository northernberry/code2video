// Positive + adversarial negative test suite for Step 2:
// Unified 3D Spatial Representation (R^3 x SO(3)), 3D align/attach/span/on_contact/vertical3d IK,
// Optional Declarative Camera + keepInFrame Frustum Guard, and Live 3D `z`-axis Counterfactual Probes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as THREE from 'three';
import { compileRig } from './compile.mjs';
import { constrainedEdges } from './audit.mjs';
import { deriveAudioPlan, bindAudioEvents } from './audio.mjs';
import { rigProjectFiles } from './package.mjs';
import { storyboardRequest } from './storyboard.mjs';
import { runV1Verification, verifyV1AudioCounterfactual, verifyV1Dom } from './verify/v1-whitebox.mjs';

test('P1: Unified 3D solver math — SO(3) Euler XYZ exact match with Three.js, 3D align/span/attach, vertical3d IK & declarative camera', () => {
  const rigSpec = {
    fps: 30,
    frames: 60,
    entities: [
      { id: 'turret', rest: { w: 120, h: 120, d: 120 }, x: 900, y: 500, z: -60, rotX: 25, rotY: 40, rotation: 30 },
      { id: 'sensor', rest: { w: 40, h: 40, d: 40 }, x: 0, y: 0, z: 0 },
      { id: 'back_wall', rest: { w: 400, h: 300, d: 20 }, x: 760, y: 400, z: -260 },
      { id: 'strut', rest: { w: 30, h: 30, d: 100 }, x: 945, y: 545, z: -180 },
      { id: 'target_pt', point: true, x: 1120, y: 420, z: -180 },
    ],
    drivers: [
      { id: 'd_tgt_z', target: 'target_pt.z', keys: [[0, -180], [59, 200]], easing: 'easeInOut' },
      { id: 'd_tgt_y', target: 'target_pt.y', keys: [[0, 460], [30, 320], [59, 480]], easing: 'easeInOut' },
    ],
    relations: [
      // 3D rigid attach with combined rotX/rotY/rotZ & 3D offset
      {
        id: 'r_attach_3d',
        type: 'attach',
        child: 'sensor',
        parent: 'turret',
        childAnchor: 'back',
        parentAnchor: 'front',
        offset: [10, -20, 15],
        mode: 'rigid',
      },
      // 3D z-axis span stretching strut depth between back_wall.front and turret.back
      {
        id: 'r_span_z',
        type: 'span',
        entity: 'strut',
        axis: 'z',
        startAnchor: 'back_wall.front',
        endAnchor: 'turret.back',
        mode: 'exact',
        requireCrossOverlap: false,
      },
      // True 3D turret+elbow analytical IK reaching across depth z and height y
      {
        id: 'r_ik_3d',
        type: 'reach',
        limb: 'robot_arm',
        plane: 'vertical3d',
        rootAnchor: 'turret.top',
        targetAnchor: 'target_pt.center',
        L1: 240,
        L2: 240,
        bend: 'up',
      },
    ],
    camera: {
      fov: 40,
      position: [960, 260, 1500],
      target: [960, 500, 0],
      keepInFrame: ['turret', 'sensor'],
      drivers: [
        { id: 'cam_x', target: 'position.x', keys: [[0, 700], [59, 1220]], easing: 'easeInOut' },
        { id: 'cam_tz', target: 'target.z', keys: [[0, { to: 'target_pt.center', offset: 0 }], [59, { to: 'target_pt.center', offset: 0 }]] },
      ],
    },
  };

  const compiled = compileRig(rigSpec);
  const f0 = compiled(0);
  const f30 = compiled(30);
  const f59 = compiled(59);

  // 1. Verify SO(3) Euler('XYZ') rigid attach matches Three.js Object3D world transform to < 1e-4!
  const toWorld = e => ({
    x: (e.x + e.w * 0.5 - 960) * 0.01,
    y: (540 - (e.y + e.h * 0.5)) * 0.01,
    z: (e.z + e.d * 0.5) * 0.01,
    rotX: (e.rotX * Math.PI) / 180,
    rotY: (e.rotY * Math.PI) / 180,
    rotZ: (-e.rotation * Math.PI) / 180,
  });
  const pTurret = toWorld(f0.entities.turret);
  const pSensor = toWorld(f0.entities.sensor);
  const threeTurret = new THREE.Group();
  threeTurret.position.set(pTurret.x, pTurret.y, pTurret.z);
  threeTurret.rotation.set(pTurret.rotX, pTurret.rotY, pTurret.rotZ, 'XYZ');
  // In turret's local Three.js space (Y-up): front is (0, 0, +0.60), offset [10, -20, 15] -> (+0.10, +0.20, +0.15),
  // and sensor center is +0.20 ahead of sensor.back -> total local offset (+0.10, +0.20, +0.95)
  const localChildCenter = new THREE.Vector3(0.10, 0.20, 0.60 + 0.15 + 0.20);
  threeTurret.updateMatrixWorld(true);
  const expectedWorld = localChildCenter.clone().applyMatrix4(threeTurret.matrixWorld);
  assert.ok(Math.abs(pSensor.x - expectedWorld.x) < 1e-4, `X mismatch: ${pSensor.x} vs ${expectedWorld.x}`);
  assert.ok(Math.abs(pSensor.y - expectedWorld.y) < 1e-4, `Y mismatch: ${pSensor.y} vs ${expectedWorld.y}`);
  assert.ok(Math.abs(pSensor.z - expectedWorld.z) < 1e-4, `Z mismatch: ${pSensor.z} vs ${expectedWorld.z}`);

  // 2. Verify 3D z-axis span depth
  assert.ok(f0.entities.strut.d > 100, `Expected stretched z-depth > 100, got ${f0.entities.strut.d}`);

  // 3. Verify vertical3d 2-link IK preserves exact L1 and L2 segment lengths in 3D across full depth sweep!
  for (const snap of [f0, f30, f59]) {
    const limb = snap.limbs.robot_arm;
    assert.equal(limb.plane, 'vertical3d');
    const len1 = Math.hypot(limb.joint.x - limb.root.x, limb.joint.y - limb.root.y, limb.joint.z - limb.root.z);
    const len2 = Math.hypot(limb.end.x - limb.joint.x, limb.end.y - limb.joint.y, limb.end.z - limb.joint.z);
    assert.ok(Math.abs(len1 - 240) < 1e-5, `L1 mismatch: ${len1}`);
    assert.ok(Math.abs(len2 - 240) < 1e-5, `L2 mismatch: ${len2}`);
    // bend: 'up' keeps elbow higher (smaller Rig Y) than chord midpoint
    assert.ok(limb.joint.y <= Math.min(limb.root.y, limb.end.y) + 1e-5, `Expected bend up elbow`);
  }
  assert.ok(f0.limbs.robot_arm.end.z < 0 && f59.limbs.robot_arm.end.z > 0);

  // 4. Verify declarative camera interpolation & anchor-tracking target.z
  assert.equal(f0.camera.position.x, 700);
  assert.equal(f59.camera.position.x, 1220);
  assert.ok(Math.abs(f0.camera.target.z - -180) < 1e-5);
  assert.ok(Math.abs(f59.camera.target.z - 200) < 1e-5);
});

test('N1: 3D anti-ghost-collision across depth Z, exact Z-axis contact clamp, and 3D handoff jump detection', () => {
  // N1a: Two entities overlapping in XY but separated in Z must NOT trigger xy or x contact!
  assert.throws(
    () =>
      compileRig({
        fps: 30,
        frames: 30,
        entities: [
          { id: 'front_box', rest: { w: 100, h: 100, d: 40 }, x: 400, y: 400, z: 200 },
          { id: 'back_box', rest: { w: 100, h: 100, d: 40 }, x: 600, y: 400, z: -200 },
        ],
        drivers: [{ id: 'd_x', target: 'front_box.x', keys: [[0, 400], [29, 700]] }],
        events: [{ id: 'ev_ghost', on_contact: { a: 'front_box.right', b: 'back_box.left', axis: 'x', tolerance: 4 } }],
      }),
    /C2V_UNTRIGGERED_EVENT/
  );

  // N1b: Moving along Z triggers on_contact(axis: 'z') & stopEvent clamps Z overshoot to 0 px!
  const cZ = compileRig({
    fps: 30,
    frames: 30,
    entities: [
      { id: 'puck', rest: { w: 80, h: 80, d: 40 }, x: 500, y: 500, z: -200 },
      { id: 'pad', rest: { w: 120, h: 120, d: 20 }, x: 480, y: 480, z: 0 },
    ],
    drivers: [{ id: 'd_z', target: 'puck.z', keys: [[0, -200], [29, 100]], stopEvent: 'ev_hit_z' }],
    events: [{ id: 'ev_hit_z', on_contact: { a: 'puck.front', b: 'pad.back', axis: 'z', tolerance: 2 } }],
  });
  const hitF = cZ.events.ev_hit_z;
  assert.ok(Number.isInteger(hitF) && hitF > 0 && hitF < 29);
  const gapAtHit = Math.abs(cZ(hitF).entities.puck.anchors.front.z - cZ(hitF).entities.pad.anchors.back.z);
  assert.ok(gapAtHit <= 2.01, `Expected Z contact clamp <= 2px, got ${gapAtHit}`);

  // N1c: Switching attach across a 100px Z-depth jump triggers C2V_HANDOFF_JUMP!
  assert.throws(
    () =>
      compileRig({
        fps: 30,
        frames: 20,
        entities: [
          { id: 'p1', rest: { w: 40, h: 40, d: 40 }, x: 500, y: 500, z: -100 },
          { id: 'p2', rest: { w: 40, h: 40, d: 40 }, x: 500, y: 500, z: 100 },
          { id: 'item', rest: { w: 30, h: 30, d: 30 }, x: 500, y: 500, z: -100 },
        ],
        relations: [
          { id: 'a1', type: 'attach', child: 'item', parent: 'p1', when: [0, 10] },
          { id: 'a2', type: 'attach', child: 'item', parent: 'p2', when: [10, 20] },
        ],
      }),
    /C2V_HANDOFF_JUMP/
  );
});

test('P2 + N2: Live Three.js WebGL2 V1 3D z-axis counterfactual probe & declarative camera keepInFrame positive/negative', async () => {
  const brief = {
    task_id: 'T3D_REL_TEST',
    brief: 'A 3D pedestal slides forward in depth carrying a mounted beacon cube beside an independent marker pillar.',
    delivery: {
      width: 1920,
      height: 1080,
      fps: 30,
      frame_count: 30,
      duration_s: [0.5, 2.0],
      video_format: 'MP4',
      audio_required: false,
    },
    assets: [],
  };
  const req = storyboardRequest(brief, { requireDirectorStaging: false, requireAudio: false });
  const storyboard = {
    briefHash: req.briefHash,
    engine: 'three',
    analysis: {
      known: [{ id: 'k1', quote: 'A 3D pedestal slides forward in depth carrying a mounted beacon cube', scope: 'global' }],
      assets: [],
      missing: [],
      choices: [{ id: 'c1', question: '3D staging', decision: 'elevated 3/4 view', why: 'shows depth clearly' }],
    },
    viewer: { audience: 'engineers', assumption: 'understands 3D depth', intent: 'verify 3D z-coupling' },
    style: { principle: 'clean studio PBR', avoid: 'flatness', accent: '#38bdf8', techniques: [{ id: 't1', method: 'PBR', effect: 'depth' }] },
    concept: '3D z-coupled pedestal and beacon',
    beats: [
      {
        id: 'b1',
        start: 0,
        end: 30,
        before: 'pedestal sits back in depth',
        focus: 'pedestal carries beacon forward in Z',
        cue: 'beacon stays locked atop pedestal',
        after: 'pedestal reaches front stop',
        action: '@pedestal moves forward along depth carrying @beacon while @pillar stands stationary.',
        copy: '3D Z-Coupling',
        present: ['pedestal', 'beacon', 'pillar'],
        techniques: ['t1'],
        known: ['k1'],
        choices: ['c1'],
        rules: [],
      },
    ],
  };

  const makeRigPlan = (camPosX = 960) => ({
    fps: 30,
    frames: 30,
    entities: [
      { id: 'pedestal', rest: { w: 180, h: 90, d: 140 }, x: 640, y: 560, z: -220 },
      { id: 'beacon', rest: { w: 90, h: 90, d: 90 }, x: 685, y: 470, z: -195 },
      { id: 'pillar', rest: { w: 110, h: 220, d: 110 }, x: 1160, y: 430, z: 40 },
    ],
    drivers: [
      { id: 'd_ped_z', target: 'pedestal.z', keys: [[0, -220], [29, 120]], easing: 'easeInOut' },
    ],
    relations: [
      { id: 'r_mount', type: 'attach', child: 'beacon', parent: 'pedestal', childAnchor: 'bottom', parentAnchor: 'top', mode: 'rigid' },
    ],
    camera: {
      fov: 40,
      position: [camPosX, 260, 1550],
      target: [960, 520, -40],
      keepInFrame: ['pedestal', 'beacon', 'pillar'],
    },
  });

  const sceneCode = `
import React, { useCallback } from 'react';
import * as THREE from 'three';
import { RigThreeStage } from './rig-three.js';

export default function Scene({ frame, beat, style, rig, audio }) {
  const setup = useCallback(ctx => {
    const { scene, userData } = ctx;
    scene.add(new THREE.AmbientLight(0xffffff, 0.9));
    const dir = new THREE.DirectionalLight(0xffffff, 1.4);
    dir.position.set(5, 8, 6);
    scene.add(dir);

    const makeBox = (w, h, d, color) =>
      new THREE.Mesh(
        new THREE.BoxGeometry(w, h, d),
        new THREE.MeshStandardMaterial({ color, metalness: 0.5, roughness: 0.35 })
      );

    userData.pedestal = makeBox(1.8, 0.9, 1.4, 0x3b82f6);
    userData.beacon = makeBox(0.9, 0.9, 0.9, 0xf59e0b);
    userData.pillar = makeBox(1.1, 2.2, 1.1, 0x94a3b8);

    scene.add(userData.pedestal, userData.beacon, userData.pillar);
    ctx.bind(userData.pedestal, 'pedestal');
    ctx.bind(userData.beacon, 'beacon');
    ctx.bind(userData.pillar, 'pillar');
  }, []);

  const update = useCallback((ctx, { rig: r }) => {
    for (const id of ['pedestal', 'beacon', 'pillar']) {
      const p = ctx.rigToWorld3D(r.entities[id]);
      const m = ctx.userData[id];
      m.visible = p.visible;
      m.position.set(p.x, p.y, p.z);
      m.rotation.set(p.rotX, p.rotY, p.rotZ, 'XYZ');
    }
  }, []);

  return <RigThreeStage frame={frame} beat={beat} style={style} rig={rig} audio={audio} setup={setup} update={update} />;
}
`;

  const tmp = await mkdtemp(join(tmpdir(), 'c2v-3d-rel-test-'));
  try {
    // P2: Good declarative camera + z-coupled rig passes V1 with true 3D `z` probe!
    const projOk = join(tmp, 'proj-ok');
    const packedOk = rigProjectFiles(brief, storyboard, makeRigPlan(960), sceneCode, { engine: 'three' });
    mkdirSync(projOk, { recursive: true });
    writeFileSync(join(projOk, 'project.json'), JSON.stringify(packedOk.project, null, 2));
    for (const [rel, content] of Object.entries(packedOk.files)) {
      const out = join(projOk, rel);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, content);
    }

    const v1 = await runV1Verification(projOk, { maxFrames: 4, maxProbes: 3 });
    assert.equal(v1.ok, true, `3D V1 failed: ${JSON.stringify(v1.diagnostics)}`);
    assert.equal(v1.dom.frustumClipIssues.length, 0);
    // Explicitly confirm at least one probe perturbed Z or X/Y in 3D space with centerScene3D accuracy!
    const zProbe = v1.counterfactual.probes.find(p => p.prop === 'z');
    assert.ok(zProbe && zProbe.ok, `Expected a live 3D prop="z" counterfactual probe to run and pass, got ${JSON.stringify(v1.counterfactual.probes)}`);
    assert.ok(Math.abs(zProbe.coupled[0].actualDelta.dz - zProbe.coupled[0].expectedDelta.dz) < 0.2);

    // N2: Camera pointed far off-stage clips keepInFrame entities -> V1 catches V1_DOM_CAMERA_FRUSTUM_CLIP!
    const projBadCam = join(tmp, 'proj-bad-cam');
    const badRig = makeRigPlan(960);
    badRig.camera.target = [4200, 520, -40]; // Look far right, pushing pedestal/beacon/pillar out of frustum!
    const packedBad = rigProjectFiles(brief, storyboard, badRig, sceneCode, { engine: 'three' });
    mkdirSync(projBadCam, { recursive: true });
    writeFileSync(join(projBadCam, 'project.json'), JSON.stringify(packedBad.project, null, 2));
    for (const [rel, content] of Object.entries(packedBad.files)) {
      const out = join(projBadCam, rel);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, content);
    }
    const domBad = await verifyV1Dom(projBadCam, { frames: [0, 15] });
    assert.equal(domBad.ok, false);
    assert.ok(domBad.diagnostics.some(d => d.code === 'V1_DOM_CAMERA_FRUSTUM_CLIP'), `Expected V1_DOM_CAMERA_FRUSTUM_CLIP, got ${JSON.stringify(domBad.diagnostics)}`);

    // N2b (Carbon P0-3): Partially clipped keepInFrame entity (~80% off right edge, stageBox still visible) MUST fail!
    const projPartialClip = join(tmp, 'proj-partial-clip');
    const partialRig = makeRigPlan(960);
    partialRig.entities.find(e => e.id === 'pillar').x = 1860; // straddles right edge of 1920x1080 frustum
    const packedPartial = rigProjectFiles(brief, storyboard, partialRig, sceneCode, { engine: 'three' });
    mkdirSync(projPartialClip, { recursive: true });
    writeFileSync(join(projPartialClip, 'project.json'), JSON.stringify(packedPartial.project, null, 2));
    for (const [rel, content] of Object.entries(packedPartial.files)) {
      const out = join(projPartialClip, rel);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, content);
    }
    const domPartial = await verifyV1Dom(projPartialClip, { frames: [0] });
    assert.equal(domPartial.ok, false, 'Partially clipped keepInFrame entity MUST trigger V1_DOM_CAMERA_FRUSTUM_CLIP');
    assert.ok(
      domPartial.diagnostics.some(d => d.code === 'V1_DOM_CAMERA_FRUSTUM_CLIP'),
      `Expected V1_DOM_CAMERA_FRUSTUM_CLIP on partial clip, got ${JSON.stringify(domPartial.diagnostics)}`
    );

    // N2c (Carbon P0-3): Mesh on right half crossing behind camera near plane MUST NOT sign-flip onto left half!
    const projNearPlane = join(tmp, 'proj-near-plane');
    const nearRig = makeRigPlan(960);
    nearRig.camera.position = [960, 540, 1000];
    nearRig.camera.target = [960, 540, 0];
    nearRig.camera.keepInFrame = [];
    // Place pillar strictly on right side (x > 960), spanning across camera z=1000 (z in [200, 1200])
    const pillarNear = nearRig.entities.find(e => e.id === 'pillar');
    pillarNear.x = 1210;
    pillarNear.y = 430;
    pillarNear.z = 200;
    pillarNear.rest = { w: 100, h: 220, d: 1000 };
    const nearScene = sceneCode.replace('makeBox(1.1, 2.2, 1.1, 0x94a3b8)', 'makeBox(1.0, 2.2, 10.0, 0x94a3b8)');
    const packedNear = rigProjectFiles(brief, storyboard, nearRig, nearScene, { engine: 'three' });
    mkdirSync(projNearPlane, { recursive: true });
    writeFileSync(join(projNearPlane, 'project.json'), JSON.stringify(packedNear.project, null, 2));
    for (const [rel, content] of Object.entries(packedNear.files)) {
      const out = join(projNearPlane, rel);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, content);
    }
    const domNear = await verifyV1Dom(projNearPlane, { frames: [0] });
    const pillarBox = domNear.samples[0].boxes.pillar;
    assert.ok(pillarBox, 'Near-plane crossing pillar should still produce a valid clipped projection');
    assert.equal(pillarBox.nearClipped, true);
    assert.ok(
      pillarBox.stageBox[0] > 960,
      `Right-half mesh crossing near plane must stay on right half (x > 960), got stageBox=${JSON.stringify(pillarBox.stageBox)}`
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('P3 + N3 (Carbon Audit Regressions): True SO(3) attach chains, rotated localMotion, zenith-smooth vertical3d IK, Z-span spring/reverse & Z audio counterfactual', () => {
  const toWorld = e => ({
    x: (e.x + e.w * 0.5 - 960) * 0.01,
    y: (540 - (e.y + e.h * 0.5)) * 0.01,
    z: (e.z + e.d * 0.5) * 0.01,
    rotX: ((e.rotX ?? 0) * Math.PI) / 180,
    rotY: ((e.rotY ?? 0) * Math.PI) / 180,
    rotZ: (-(e.rotation ?? 0) * Math.PI) / 180,
  });

  // 1. P0-2a: Single-level attach with non-zero rotYOffset on rotated parent (rotation=90) vs THREE.Group
  const cSingle = compileRig({
    fps: 30,
    frames: 5,
    entities: [
      { id: 'parent', rest: { w: 40, h: 40, d: 40 }, x: 940, y: 520, z: -20, rotation: 90 },
      { id: 'child', rest: { w: 40, h: 40, d: 100 }, x: 0, y: 0, z: 0 },
    ],
    relations: [
      { id: 'r1', type: 'attach', child: 'child', parent: 'parent', childAnchor: 'back', parentAnchor: 'center', rotYOffset: 90, mode: 'rigid' },
    ],
  });
  const gP = new THREE.Group();
  const p0 = toWorld(cSingle(0).entities.parent);
  gP.position.set(p0.x, p0.y, p0.z);
  gP.rotation.set(p0.rotX, p0.rotY, p0.rotZ, 'XYZ');
  const gC = new THREE.Group();
  gC.rotation.set(0, Math.PI / 2, 0, 'XYZ');
  const gCMesh = new THREE.Object3D();
  gCMesh.position.set(0, 0, 0.5); // child center is +0.5 ahead of child.back in child local space
  gC.add(gCMesh);
  gP.add(gC);
  gP.updateMatrixWorld(true);
  const expPos = new THREE.Vector3();
  const expQuat = new THREE.Quaternion();
  gCMesh.getWorldPosition(expPos);
  gCMesh.getWorldQuaternion(expQuat);
  const actC = toWorld(cSingle(0).entities.child);
  const actQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(actC.rotX, actC.rotY, actC.rotZ, 'XYZ'));
  assert.ok(Math.hypot(actC.x - expPos.x, actC.y - expPos.y, actC.z - expPos.z) < 1e-4, `P0-2a pos mismatch`);
  assert.ok(actQuat.angleTo(expQuat) < 1e-4, `P0-2a rot mismatch: ${actQuat.angleTo(expQuat)}`);

  // 2. P0-2b: 2-level rotated attach chain turret(rotY=60) -> boom(rotXOffset=45, d=200) -> sensor(rotationOffset=40, h=60)
  const cChain = compileRig({
    fps: 30,
    frames: 5,
    entities: [
      { id: 'turret', rest: { w: 80, h: 80, d: 80 }, x: 920, y: 500, z: -40, rotY: 60 },
      { id: 'boom', rest: { w: 40, h: 40, d: 200 }, x: 0, y: 0, z: 0 },
      { id: 'sensor', rest: { w: 30, h: 60, d: 30 }, x: 0, y: 0, z: 0 },
    ],
    relations: [
      { id: 'r1', type: 'attach', child: 'boom', parent: 'turret', childAnchor: 'back', parentAnchor: 'front', rotXOffset: 45, mode: 'rigid' },
      { id: 'r2', type: 'attach', child: 'sensor', parent: 'boom', childAnchor: 'bottom', parentAnchor: 'front', rotationOffset: 40, mode: 'rigid' },
    ],
  });
  const tTur = new THREE.Group();
  const wTur = toWorld(cChain(0).entities.turret);
  tTur.position.set(wTur.x, wTur.y, wTur.z);
  tTur.rotation.set(wTur.rotX, wTur.rotY, wTur.rotZ, 'XYZ');
  const tBoomPivot = new THREE.Group();
  tBoomPivot.position.set(0, 0, 0.4); // turret.front
  tBoomPivot.rotation.set((45 * Math.PI) / 180, 0, 0, 'XYZ');
  const tSensPivot = new THREE.Group();
  tSensPivot.position.set(0, 0, 2.0); // boom.front relative to boom.back
  tSensPivot.rotation.set(0, 0, (-40 * Math.PI) / 180, 'XYZ');
  const tSensCenter = new THREE.Object3D();
  tSensCenter.position.set(0, 0.3, 0); // sensor.center relative to sensor.bottom (Y-up!)
  tSensPivot.add(tSensCenter);
  tBoomPivot.add(tSensPivot);
  tTur.add(tBoomPivot);
  tTur.updateMatrixWorld(true);
  const expS = new THREE.Vector3();
  const expSQ = new THREE.Quaternion();
  tSensCenter.getWorldPosition(expS);
  tSensCenter.getWorldQuaternion(expSQ);
  const actS = toWorld(cChain(0).entities.sensor);
  const actSQ = new THREE.Quaternion().setFromEuler(new THREE.Euler(actS.rotX, actS.rotY, actS.rotZ, 'XYZ'));
  assert.ok(Math.hypot(actS.x - expS.x, actS.y - expS.y, actS.z - expS.z) < 1e-4, `P0-2b chain pos mismatch`);
  assert.ok(actSQ.angleTo(expSQ) < 1e-4, `P0-2b chain rot mismatch`);

  // 3. P0-2c: localMotion: true anchor target { to: 'goal.center' } on rotated parent (rotY=90)
  const cLocal = compileRig({
    fps: 30,
    frames: 10,
    entities: [
      { id: 'turret', rest: { w: 40, h: 40, d: 40 }, x: 940, y: 520, z: -20, rotY: 90 },
      { id: 'slider', rest: { w: 20, h: 20, d: 20 }, x: 0, y: 0, z: 0 },
      { id: 'goal', point: true, x: 1160, y: 540, z: 0 },
    ],
    relations: [
      { id: 'r_lm', type: 'attach', child: 'slider', parent: 'turret', childAnchor: 'center', parentAnchor: 'center', localMotion: true, mode: 'rigid' },
    ],
    drivers: [
      { id: 'dx', target: 'slider.x', keys: [[0, 0], [9, { to: 'goal.center', selfAnchor: 'center' }]] },
      { id: 'dy', target: 'slider.y', keys: [[0, 0], [9, { to: 'goal.center', selfAnchor: 'center' }]] },
      { id: 'dz', target: 'slider.z', keys: [[0, 0], [9, { to: 'goal.center', selfAnchor: 'center' }]] },
    ],
  });
  const slEnd = cLocal(9).entities.slider.anchors.center;
  assert.ok(Math.hypot(slEnd.x - 1160, slEnd.y - 540, slEnd.z - 0) < 1e-4, `P0-2c localMotion rotated target mismatch: ${JSON.stringify(slEnd)}`);

  // 4. P1-2: vertical3d IK zenith crossing z: -2 -> -1 -> 0 -> +1 -> +2 has smooth elbow (< 5px/frame, zero 349px flip!)
  const cZenith = compileRig({
    fps: 30,
    frames: 5,
    entities: [
      { id: 'base', point: true, x: 600, y: 540, z: 0 },
      { id: 'tip', point: true, x: 600, y: 200, z: -2 },
    ],
    drivers: [{ id: 'dz', target: 'tip.z', keys: [[0, -2], [4, 2]] }],
    relations: [
      { id: 'ik', type: 'reach', limb: 'arm', plane: 'vertical3d', rootAnchor: 'base.center', targetAnchor: 'tip.center', L1: 300, L2: 300, bend: 'up' },
    ],
    camera: { fov: 38, position: [600, 300, 1200], target: [600, 400, 0], keepInFrame: ['base', 'arm'] },
  });
  for (let f = 1; f < 5; f++) {
    const j0 = cZenith(f - 1).limbs.arm.joint;
    const j1 = cZenith(f).limbs.arm.joint;
    const step = Math.hypot(j1.x - j0.x, j1.y - j0.y, j1.z - j0.z);
    assert.ok(step < 5, `Zenith crossing elbow jumped ${step.toFixed(2)}px at f=${f}`);
  }
  assert.ok(cZenith(0).camera.keepInFrame.includes('arm'));

  // 5. P1-4c: Z-axis span + damped_spring volumePreserve continuity + reversed exact Z-span + audit constrainedEdges
  const spanSpec = {
    fps: 30,
    frames: 20,
    entities: [
      { id: 'wall_back', rest: { w: 100, h: 100, d: 20 }, x: 500, y: 500, z: 0 },
      { id: 'piston', rest: { w: 100, h: 100, d: 20 }, x: 500, y: 500, z: 110 },
      { id: 'cushion', rest: { w: 60, h: 60, d: 100 }, x: 520, y: 520, z: 20 },
      { id: 'rev_strut', rest: { w: 20, h: 20, d: 40 }, x: 700, y: 520, z: 0 },
    ],
    drivers: [
      { id: 'd_pis', target: 'piston.z', keys: [[0, 110], [10, 110], [11, 160]] },
      { id: 'd_spr', target: 'cushion.d', kind: 'damped_spring', startEvent: 'ev_rel', amp: 0, freqHz: 3, decay: 4, volumePreserve: 0.5 },
    ],
    relations: [
      { id: 'r_cmp', type: 'span', entity: 'cushion', axis: 'z', startAnchor: 'wall_back.front', endAnchor: 'piston.back', mode: 'compress', volumePreserve: 0.5, when: [0, 11] },
      { id: 'r_rev', type: 'span', entity: 'rev_strut', axis: 'z', startAnchor: 'piston.back', endAnchor: 'wall_back.front', mode: 'exact', requireCrossOverlap: false },
    ],
    events: [{ id: 'ev_rel', on_release: 'r_cmp' }],
  };
  const cSpanZ = compileRig(spanSpec);
  const h10 = cSpanZ(10).entities.cushion.h;
  const h11 = cSpanZ(11).entities.cushion.h;
  assert.ok(Math.abs(h11 - h10) < 0.1, `Z-spring release jumped h from ${h10} to ${h11}`);
  // Reversed exact Z-span lies strictly between wall_back.front (20) and piston.back (110)
  assert.ok(Math.abs(cSpanZ(0).entities.rev_strut.z - 20) < 1e-4);
  assert.ok(Math.abs(cSpanZ(0).entities.rev_strut.d - 90) < 1e-4);
  const edges = constrainedEdges(spanSpec);
  assert.ok(edges.get('cushion')?.has('front') && edges.get('cushion')?.has('back'));

  // 6. P1-4a: Pure Z-axis collision audio counterfactual passes with prop='z'
  const zAudioBrief = {
    task_id: 'Z_AUD_CF',
    brief: 'A puck moves along Z to hit a sensor pad and trigger a chime.',
    delivery: { width: 640, height: 360, fps: 30, frame_count: 45, duration_s: [1, 2], video_format: 'MP4', audio_required: true },
    assets: [],
  };
  const zReq = storyboardRequest(zAudioBrief, { requireDirectorStaging: false, requireAudio: false });
  const zSb = {
    briefHash: zReq.briefHash,
    engine: 'three',
    analysis: { known: [{ id: 'k1', quote: 'puck hits pad along Z', scope: 'global' }], assets: [], missing: [], choices: [{ id: 'c1', question: 'q', decision: 'd', why: 'w' }] },
    viewer: { audience: 'dev', assumption: 'none', intent: 'test' },
    style: { principle: 'clean', avoid: 'clutter', accent: '#18F2B2', techniques: [{ id: 't1', method: '3d', effect: 'depth' }] },
    concept: 'z collision chime',
    audio: { mood: 'clean', cues: [{ id: 'cue_z_hit', event: 'ev_z_hit', kind: 'chime', description: 'chime on z hit' }] },
    beats: [{
      id: 'b1', start: 0, end: 45, before: 'apart', focus: 'hit', cue: 'chime', after: 'stopped',
      action: '@puck slides along Z to strike @pad.', copy: 'Hit', present: ['puck', 'pad'],
      techniques: ['t1'], known: ['k1'], choices: ['c1'], rules: [],
      events: [{ id: 'ev_z_hit', participants: ['puck', 'pad'], source: ['k1'], summary: 'z hit' }],
    }],
  };
  const zRig = bindAudioEvents({
    fps: 30,
    frames: 45,
    entities: [
      { id: 'puck', rest: { w: 60, h: 60, d: 40 }, x: 300, y: 150, z: -200 },
      { id: 'pad', rest: { w: 100, h: 100, d: 20 }, x: 280, y: 130, z: 0 },
    ],
    drivers: [{ id: 'd_z', target: 'puck.z', keys: [[0, -200], [40, 120]], stopEvent: 'ev_z_hit', realizes: ['ev_z_hit'] }],
    events: [{ id: 'ev_z_hit', on_contact: { a: 'puck.front', b: 'pad.back', axis: 'z', tolerance: 2 }, realizes: ['ev_z_hit'] }],
    relations: [],
  }, { frames: 45, narrationSchedule: [], assets: {} });
  const zManifest = {
    fps: 30, frames: 45, narrationSchedule: [],
    assets: { sfx_cue_z_hit: { id: 'sfx_cue_z_hit', kind: 'sfx', time_base: '1/48000', ticks: 12800, durationFrames: 8, sampleCount: 12800, sampleRate: 48000, channels: 2 } },
  };
  const zAudioPlan = deriveAudioPlan(zSb, zRig, zManifest);
  const zCf = verifyV1AudioCounterfactual({ storyboard: zSb, rigPlan: zRig, audioPlan: zAudioPlan, audioManifest: zManifest });
  assert.equal(zCf.ok, true);
  assert.equal(zCf.probes[0].status, 'pass', `Expected Z audio counterfactual pass, got ${JSON.stringify(zCf.probes)}`);
  assert.ok(zCf.probes[0].prop === 'z' || zCf.probes[0].prop === 'd');
});
