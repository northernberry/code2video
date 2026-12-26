import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { digest } from '../../src/contracts.mjs';
import { publicAuthorBrief } from '../../src/author.mjs';
import { compileRig, diagnoseRig } from './compile.mjs';
import { RigGroup, RigEntity, RigPin, RigLimb, splitEntityId } from './wrappers.mjs';
import { auditRestMargins, summarizeRigForWriter } from './audit.mjs';
import {
  storyboardForm,
  directorStoryboardForm,
  storyboardRequest,
  checkStoryboard,
  checkStoryboardForRequest,
  auditRigAgainstStoryboard,
  projectStoryboardForL2,
  projectStoryboardForL3,
  rigPlanRequest,
  sceneRequest,
} from './storyboard.mjs';
import { rigProjectFiles, packageRigScene } from './package.mjs';
import { verifyV1Integrity } from './verify/v1-whitebox.mjs';
import { prepareL3RepairPacket } from './verify/v3-repair.mjs';

const approx = (a, b, tol = 1e-4) => assert.ok(Math.abs(a - b) <= tol, `Expected ${a} ≈ ${b} (tol ${tol})`);

function w0049SquashSpec({ bodyH = 200, tableY = 820, maxPressY = 710 } = {}) {
  return {
    fps: 30,
    frames: 160,
    entities: [
      { id: 'table', rest: { w: 1920, h: 260 }, x: 0, y: tableY },
      { id: 'disk', rest: { w: 360, h: 48 }, x: 780, y: 270 },
      {
        id: 'cream.body',
        rest: { w: 240, h: bodyH },
        x: 840,
        y: 0,
        anchors: { eyes: { u: 0.62, v: 0.35 }, orange: { u: 0.5, v: 0.1 } },
      },
      { id: 'cream.eyes', rest: { w: 40, h: 20 } },
    ],
    drivers: [
      // disk bottom goes from 318 -> maxPressY -> 318 (top = bottom - 48)
      { id: 'disk_y', target: 'disk.y', keys: [[0, 270], [40, maxPressY - 48], [60, maxPressY - 48], [90, 270]] },
      { id: 'cream_rebound', kind: 'damped_spring', target: 'cream.body.h', startEvent: 'e_release', amp: 45, freqHz: 2.5, decay: 3.0, volumePreserve: 0.85 },
    ],
    events: [{ id: 'e_release', on_release: 'r_press' }],
    relations: [
      { id: 'r_floor', type: 'align', target: 'cream.body.bottom', ref: 'table.top', axes: 'y', mode: 'exact' },
      { id: 'r_press', type: 'span', entity: 'cream.body', axis: 'y', startAnchor: 'disk.bottom', endAnchor: 'table.top', mode: 'compress', volumePreserve: 0.85, when: [0, 120] },
      { id: 'r_eyes_pin', type: 'attach', child: 'cream.eyes', parent: 'cream.body', childAnchor: 'center', parentAnchor: 'eyes', mode: 'pin' },
    ],
  };
}

test('W0049 squash: zero-jump one-sided contact, volume preservation, release rebound, scale invariance', () => {
  const rig = compileRig(w0049SquashSpec());

  // Frame 0: disk hovering far above (bottom=318, body rest top=620) -> body NOT stretched upward!
  const f0 = rig(0);
  approx(f0.entities['disk'].anchors.bottom.y, 318);
  approx(f0.entities['cream.body'].h, 200);
  approx(f0.entities['cream.body'].w, 240);
  approx(f0.entities['cream.body'].anchors.top.y, 620);
  approx(f0.entities['cream.body'].anchors.bottom.y, 820);

  // Frame 50 (hold at maxPressY=710): exact 0.00px contact with disk.bottom and table.top, widened for volume
  const f50 = rig(50);
  approx(f50.entities['disk'].anchors.bottom.y, 710);
  approx(f50.entities['cream.body'].anchors.top.y, 710);
  approx(f50.entities['cream.body'].anchors.bottom.y, 820);
  approx(f50.entities['cream.body'].h, 110);
  assert.ok(f50.entities['cream.body'].w > 360, 'widens to preserve volume');
  // Pinned eyes follow deformed surface WITHOUT inheriting non-uniform squash scale!
  approx(f50.entities['cream.eyes'].anchors.center.y, f50.entities['cream.body'].anchors.eyes.y);
  approx(f50.entities['cream.eyes'].scaleX, 1);
  approx(f50.entities['cream.eyes'].scaleY, 1);

  // Release event auto-detected when disk lifts back above restTop (620)
  const relF = rig.events.e_release;
  assert.ok(relF > 60 && relF < 90, `release frame ${relF} in lift window`);
  // Immediately after release, damped spring overshoots above rest height while bottom stays glued to table!
  const heightsAfter = Array.from({ length: 30 }, (_, i) => rig(relF + i).entities['cream.body'].h);
  assert.ok(Math.max(...heightsAfter) > 220, 'overshoots above rest height on rebound');
  for (let f = relF; f < relF + 30; f++) {
    approx(rig(f).entities['cream.body'].anchors.bottom.y, 820);
  }

  // Q1 Scale/layout invariance: change body height 200 -> 260 and tableY 820 -> 860 -> still exact 0px contact!
  const scaled = compileRig(w0049SquashSpec({ bodyH: 260, tableY: 860, maxPressY: 730 }));
  approx(scaled(50).entities['disk'].anchors.bottom.y, 730);
  approx(scaled(50).entities['cream.body'].anchors.top.y, 730);
  approx(scaled(50).entities['cream.body'].anchors.bottom.y, 860);
  approx(scaled(50).entities['cream.body'].h, 130);
});

test('W0049 stretch: clamp pulls forepaw horizontally, body stretches & thins, rebounds on release', () => {
  const rig = compileRig({
    fps: 30,
    frames: 120,
    entities: [
      { id: 'table', rest: { w: 1920, h: 260 }, x: 0, y: 820 },
      { id: 'anchorL', rest: { w: 0, h: 0 }, x: 500, y: 820 },
      { id: 'clamp', rest: { w: 60, h: 40 }, x: 740, y: 740 },
      { id: 'chestnut.body', rest: { w: 240, h: 180 }, x: 500, y: 640 },
    ],
    drivers: [
      { id: 'clamp_x', target: 'clamp.x', keys: [[0, 740], [30, 980], [45, 980], [60, 1080]] },
      { id: 'rebound_x', kind: 'damped_spring', target: 'chestnut.body.w', startEvent: 'e_letgo', amp: -60, freqHz: 2.5, decay: 3.0, volumePreserve: 0.75 },
    ],
    events: [{ id: 'e_letgo', on_release: 'r_stretch' }],
    relations: [
      { id: 'r_floor', type: 'align', target: 'chestnut.body.bottom', ref: 'table.top', axes: 'y', mode: 'exact' },
      { id: 'r_pin_left', type: 'align', target: 'chestnut.body.left', ref: 'anchorL.center', axes: 'x', mode: 'exact' },
      { id: 'r_stretch', type: 'span', entity: 'chestnut.body', axis: 'x', startAnchor: 'anchorL.center', endAnchor: 'clamp.left', mode: 'stretch', anchorSide: 'start', crossAnchor: 'end', volumePreserve: 0.75, when: [0, 46] },
    ],
  });

  // At frame 35 (pulled): right edge strictly touches clamp.left (980), width = 480, height thins, bottom still on table!
  const f35 = rig(35);
  approx(f35.entities['chestnut.body'].anchors.left.x, 500);
  approx(f35.entities['chestnut.body'].anchors.right.x, 980);
  approx(f35.entities['chestnut.body'].w, 480);
  assert.ok(f35.entities['chestnut.body'].h < 130);
  approx(f35.entities['chestnut.body'].anchors.bottom.y, 820);
  assert.equal(rig.events.e_letgo, 46);
  // Release inherits pre-release width 480 with zero jump, then rebounds shorter than 240 and settles
  approx(rig(46).entities['chestnut.body'].w, 480);
  assert.ok(rig(54).entities['chestnut.body'].w < 210);
});

test('W0049 causal 2-stage relay collision: shifting upstream auto-shifts both contact frames; missing target fails', () => {
  const makeRelay = (startX = 200, targetX = 1100) => ({
    fps: 30,
    frames: 150,
    entities: [
      { id: 'chestnut', rest: { w: 120, h: 100 }, x: startX, y: 720 },
      { id: 'graybrown', rest: { w: 120, h: 100 }, x: 600, y: 720 },
      { id: 'lightorange', rest: { w: 120, h: 100 }, x: 960, y: 720 },
    ],
    drivers: [
      { id: 'c_slide', target: 'chestnut.x', keys: [[0, startX], [120, targetX]], stopEvent: 'e_hit1' },
      { id: 'g_move', target: 'graybrown.x', keys: [[0, 0], [60, 500]], startEvent: 'e_hit1', stopEvent: 'e_hit2', relative: true },
      { id: 'o_move', target: 'lightorange.x', keys: [[0, 0], [30, 200]], startEvent: 'e_hit2', relative: true },
    ],
    events: [
      { id: 'e_hit1', on_contact: { a: 'chestnut.right', b: 'graybrown.left', axis: 'x', tolerance: 2 } },
      { id: 'e_hit2', on_contact: { a: 'graybrown.right', b: 'lightorange.left', axis: 'x', tolerance: 2 } },
    ],
  });

  const r1 = compileRig(makeRelay(200, 1100));
  const hit1 = r1.events.e_hit1, hit2 = r1.events.e_hit2;
  assert.ok(hit1 > 0 && hit2 > hit1, `hit1=${hit1}, hit2=${hit2}`);
  // Before hit1, graybrown has not moved!
  approx(r1(hit1 - 1).entities.graybrown.x, 600);
  // At hit1, chestnut.right is within tolerance of graybrown.left and stops cleanly (no penetration)
  assert.ok(Math.abs(r1(hit1).entities.graybrown.anchors.left.x - r1(hit1).entities.chestnut.anchors.right.x) <= 8);
  approx(r1(hit1 + 20).entities.chestnut.x, r1(hit1).entities.chestnut.x);
  // Before hit2, lightorange has not moved; after hit2, it moves!
  approx(r1(hit2 - 1).entities.lightorange.x, 960);
  assert.ok(r1(hit2 + 15).entities.lightorange.x > 1020);

  // Q2 Causal propagation: shift chestnut 90px further left -> BOTH hit1 and hit2 automatically delay!
  const r2 = compileRig(makeRelay(110, 1100));
  assert.ok(r2.events.e_hit1 > hit1);
  assert.ok(r2.events.e_hit2 > hit2);

  // Negative case: chestnut stops short and never reaches graybrown -> C2V_UNTRIGGERED_EVENT
  assert.throws(() => compileRig(makeRelay(200, 400)), err => err.code === 'C2V_UNTRIGGERED_EVENT');
});

test('W0049 tower stack: tray->bottom handoff and bottom compression propagates to top capybara', () => {
  const makeStack = (compressDelta = 20) => ({
    fps: 30,
    frames: 60,
    entities: [
      { id: 'table', rest: { w: 1920, h: 260 }, x: 0, y: 820 },
      { id: 'bottomL', rest: { w: 180, h: 140 }, x: 700, y: 680 },
      { id: 'bottomR', rest: { w: 180, h: 140 }, x: 900, y: 680 },
      { id: 'tray', rest: { w: 200, h: 20 }, x: 400, y: 500 },
      { id: 'topL', rest: { w: 160, h: 120 }, x: 0, y: 0 },
    ],
    drivers: [
      // Tray brings topL's bottom right onto bottomL.top (820 - 140 = 680, center x = 790) by frame 20
      { id: 'tray_x', target: 'tray.x', keys: [[0, 400], [20, 690], [35, 300]] },
      { id: 'tray_y', target: 'tray.y', keys: [[0, 500], [20, 680], [35, 500]] },
      // After frame 20, bottomL compresses by compressDelta
      { id: 'load_h', target: 'bottomL.h', keys: [[0, 140], [20, 140], [35, 140 - compressDelta]] },
    ],
    events: [{ id: 'e_seat', at: 20 }],
    relations: [
      { id: 'r_bl_floor', type: 'align', target: 'bottomL.bottom', ref: 'table.top', axes: 'y' },
      { id: 'r_br_floor', type: 'align', target: 'bottomR.bottom', ref: 'table.top', axes: 'y' },
      { id: 'r_br_touch', type: 'align', target: 'bottomR.left', ref: 'bottomL.right', axes: 'x' },
      { id: 'r_on_tray', type: 'attach', child: 'topL', parent: 'tray', childAnchor: 'bottom', parentAnchor: 'top', when: [0, 'e_seat'] },
      { id: 'r_on_bl', type: 'attach', child: 'topL', parent: 'bottomL', childAnchor: 'bottom', parentAnchor: 'top', when: ['e_seat', 60] },
    ],
  });

  const s1 = compileRig(makeStack(20));
  const s2 = compileRig(makeStack(35));
  // Bottom columns touch with 0px gap
  approx(s1(40).entities.bottomL.anchors.right.x, s1(40).entities.bottomR.anchors.left.x);
  // TopL stays seated on bottomL.top even as tray leaves and bottomL compresses!
  approx(s1(40).entities.topL.anchors.bottom.y, s1(40).entities.bottomL.anchors.top.y);
  approx(s1(40).entities.topL.anchors.bottom.y, 700);
  // Increasing compression by +15px automatically lowers topL by +15px
  approx(s2(40).entities.topL.anchors.bottom.y, 715);
});

test('W0303 tanghulu: walking handoff transfers F1 from stick to mouth while F2-F5 withdraw; catches teleport', () => {
  // Clean walking setup: attach stick horizontally to walking T, lift/withdraw stick vertically
  const makeWalkingTanghulu = ({ scale = 1, badHandoff = 0 } = {}) => ({
    fps: 30,
    frames: 90,
    entities: [
      { id: 'T', rest: { w: 100 * scale, h: 320 * scale }, x: 200, y: 500, anchors: { mouth: { dx: 78 * scale, dy: 43 * scale } } },
      { id: 'stick', rest: { w: 4, h: 162 * scale }, anchors: { slot_f1: { dx: 2, dy: 14 * scale }, slot_f2: { dx: 2, dy: 38 * scale } } },
      { id: 'F1', rest: { w: 22 * scale, h: 22 * scale }, state: 'intact' },
      { id: 'F2', rest: { w: 22 * scale, h: 22 * scale }, state: 'intact' },
    ],
    drivers: [
      { id: 'walk_x', target: 'T.x', keys: [[0, 200], [89, 645]] },
      // Stick vertical motion relative to T.mouth (0 = slot_f1 at mouth; +30*scale = withdrawn 30px down!)
      { id: 'stick_lift', target: 'stick.y', keys: [[0, 500 + 100 * scale], [20, 500 + 29 * scale], [35, 500 + 90 * scale], [50, 500 + 29 * scale + badHandoff], [70, 500 + 59 * scale]] },
    ],
    events: [
      { id: 'e_bite1', at: 20 },
      { id: 'e_handoff', at: 50 },
      { id: 'e_consumed', at: 75 },
    ],
    relations: [
      { id: 'r_stick_x', type: 'align', target: 'stick.slot_f1', ref: 'T.mouth', axes: 'x', offset: [5 * scale, 0] },
      { id: 'r_f2_stick', type: 'attach', child: 'F2', parent: 'stick', childAnchor: 'center', parentAnchor: 'slot_f2', when: [0, 90] },
      { id: 'r_f1_stick', type: 'attach', child: 'F1', parent: 'stick', childAnchor: 'center', parentAnchor: 'slot_f1', when: [0, 'e_handoff'] },
      { id: 'r_f1_mouth', type: 'attach', child: 'F1', parent: 'T', childAnchor: 'center', parentAnchor: 'mouth', offset: [5 * scale, 0], when: ['e_handoff', 90], maxJump: 4 },
    ],
    stateChanges: [
      { target: 'F1', at: 'e_bite1', state: 'notched' },
      { target: 'F1', at: 'e_consumed', state: 'consumed' },
    ],
  });

  // Both normal scale (1.0) and scaled character (1.35) pass with exact relative pose!
  for (const scale of [1, 1.35]) {
    const rig = compileRig(makeWalkingTanghulu({ scale }));
    // After bite 1 (f=35): F1 is notched AND lowered with stick (NOT left at mouth!)
    assert.equal(rig(35).entities.F1.state, 'notched');
    approx(rig(35).entities.F1.anchors.center.y, rig(35).entities.stick.anchors.slot_f1.y);
    assert.ok(rig(35).entities.F1.anchors.center.y - rig(35).entities.T.anchors.mouth.y > 50 * scale);
    // After bite 2 handoff & 30px withdrawal (f=70): F1 stays at mouth (offset [5*s, 0]) while walking; F2 drops with stick!
    const f70 = rig(70);
    approx(f70.entities.F1.anchors.center.x - f70.entities.T.anchors.mouth.x, 5 * scale);
    approx(f70.entities.F1.anchors.center.y - f70.entities.T.anchors.mouth.y, 0);
    approx(f70.entities.F2.anchors.center.y - f70.entities.F1.anchors.center.y, (30 + 24) * scale);
    assert.equal(rig(80).entities.F1.state, 'consumed');
  }

  // Negative case: if stick is 25px away from mouth at handoff frame -> C2V_HANDOFF_JUMP!
  assert.throws(
    () => compileRig(makeWalkingTanghulu({ scale: 1, badHandoff: 25 })),
    err => err.code === 'C2V_HANDOFF_JUMP' && err.detail.jumpPx >= 24
  );
});

test('W0100 gears couple: reverse gear ratio propagates edits accurately', () => {
  const makeGears = (endAngle = 45) => ({
    fps: 24,
    frames: 100,
    entities: [
      { id: 'gear16', rest: { w: 160, h: 160 }, x: 300, y: 200 },
      { id: 'gear10', rest: { w: 100, h: 100 }, x: 460, y: 230 },
    ],
    drivers: [{ id: 'drive', target: 'gear16.rotation', keys: [[0, 0], [80, endAngle]] }],
    relations: [{ id: 'r_ratio', type: 'couple', target: 'gear10.rotation', source: 'gear16.rotation', gain: -1.6, refFrame: 0, refValue: 0 }],
  });
  const g1 = compileRig(makeGears(45));
  approx(g1(80).entities.gear10.rotation, -72);
  // Ensure rotated RigEntity emits finite pivot coordinates (no NaN!)
  const rotHtml = renderToStaticMarkup(
    React.createElement('svg', null, React.createElement(RigEntity, { id: 'gear10', rig: g1(80) }, React.createElement('circle', { cx: 50, cy: 50, r: 50 })))
  );
  assert.ok(!rotHtml.includes('NaN'), `Rotated transform must not contain NaN: ${rotHtml}`);
  assert.match(rotHtml, /translate\(510, 280\) rotate\(-72\) translate\(-50, -50\)/);
  const g2 = compileRig(makeGears(90));
  approx(g2(80).entities.gear10.rotation, -144);
});

test('Diagnostics: C2V_CYCLE and C2V_OVERCONSTRAINED', () => {
  // Cycle
  assert.throws(() => compileRig({
    frames: 10,
    entities: [{ id: 'a', rest: { w: 10, h: 10 } }, { id: 'b', rest: { w: 10, h: 10 } }],
    relations: [
      { id: 'r1', type: 'align', target: 'a.left', ref: 'b.right', axes: 'x' },
      { id: 'r2', type: 'align', target: 'b.left', ref: 'a.right', axes: 'x' },
    ],
  }), err => err.code === 'C2V_CYCLE');

  // Over-constrained: absolute driver + exact align on same axis
  assert.throws(() => compileRig({
    frames: 10,
    entities: [{ id: 'a', rest: { w: 10, h: 10 } }, { id: 'b', rest: { w: 10, h: 10 }, x: 100 }],
    drivers: [{ id: 'dx', target: 'a.x', keys: [[0, 0], [9, 50]] }],
    relations: [{ id: 'r1', type: 'align', target: 'a.left', ref: 'b.right', axes: 'x' }],
  }), err => err.code === 'C2V_OVERCONSTRAINED');
});

test('Route A wrappers + rest-pose BBox margin auditor (F1 & F2 countermeasures)', () => {
  const spec = w0049SquashSpec();
  const rig = compileRig(spec);
  const f50 = rig(50);

  // Render thin wrappers to SVG markup via React SSR
  const html = renderToStaticMarkup(
    React.createElement(
      'svg', { viewBox: '0 0 1920 1080' },
      React.createElement(RigEntity, { id: 'cream.body', rig: f50 }, React.createElement('rect', { width: 240, height: 200 })),
      React.createElement(RigPin, { id: 'cream.eyes', host: 'cream.body', anchor: 'eyes', rig: f50 }, React.createElement('circle', { r: 6 }))
    )
  );
  assert.match(html, /data-c2v-id="cream"/);
  assert.match(html, /data-c2v-part="body"/);
  assert.match(html, /data-c2v-part="eyes"/);
  assert.match(html, /data-c2v-managed="[^"]*h[^"]*"/);
  // Body has scale(sx, sy), eyes RigPin has ONLY translate(...) (no squash!)
  assert.match(html, /data-c2v-part="body"[^>]*transform="translate\([^)]+\) scale\(/);
  assert.match(html, /data-c2v-part="eyes"[^>]*transform="translate\([^)]+\)"/);
  assert.deepEqual(splitEntityId('disk'), { 'data-c2v-id': 'disk' });

  // Rest-pose margin audit passes when drawn SVG touches constrained edges
  const okRes = auditRestMargins(spec, {
    table: { x: 0, y: 0, width: 1920, height: 260 },
    disk: { x: 0, y: 0, width: 360, height: 48 },
    'cream.body': { x: 2, y: 1, width: 236, height: 198 },
  });
  assert.equal(okRes.ok, true);

  // Rest-pose margin audit catches F1 ("drew body with 30px empty top padding inside rest box")!
  assert.throws(
    () => auditRestMargins(spec, {
      table: { x: 0, y: 0, width: 1920, height: 260 },
      disk: { x: 0, y: 0, width: 360, height: 48 },
      'cream.body': { x: 0, y: 30, width: 240, height: 170 },
    }),
    err => err.code === 'C2V_REST_MARGIN_MISMATCH' && err.violations.some(v => v.entity === 'cream.body' && v.edge === 'top' && v.gapPx === 30)
  );
});

test('Inertial persistence: rigid motion persists after attach/driver ends; elastic span/spring causes zero drift', () => {
  const rig = compileRig({
    fps: 30,
    frames: 100,
    entities: [
      { id: 'table', rest: { w: 1920, h: 200 }, x: 0, y: 800 },
      { id: 'pin', rest: { w: 0, h: 0 }, x: 200, y: 800 },
      { id: 'clamp', rest: { w: 40, h: 40 }, x: 400, y: 700 },
      { id: 'tray', rest: { w: 200, h: 10 }, x: 200, y: 800 },
      { id: 'box', rest: { w: 200, h: 150 }, x: 200, y: 650 },
    ],
    drivers: [
      { id: 'd_clamp', target: 'clamp.x', keys: [[0, 400], [15, 560], [20, 400]] },
      { id: 'd_spring', kind: 'damped_spring', target: 'box.w', startEvent: 'e_rel', amp: -50, freqHz: 2.5, decay: 3.0, volumePreserve: 0.75 },
      { id: 'd_tray', target: 'tray.x', keys: [[60, 200], [75, 520], [99, 100]] },
    ],
    events: [{ id: 'e_rel', on_release: 'r_stretch' }],
    relations: [
      { id: 'r_floor', type: 'align', target: 'box.bottom', ref: 'table.top', axes: 'y' },
      { id: 'r_stretch', type: 'span', entity: 'box', axis: 'x', startAnchor: 'pin.center', endAnchor: 'clamp.left', mode: 'stretch', anchorSide: 'start', crossAnchor: 'end', volumePreserve: 0.75, when: [0, 25] },
      { id: 'r_carry', type: 'attach', child: 'box', parent: 'tray', childAnchor: 'bottom', parentAnchor: 'top', when: [60, 76] },
    ],
  });
  // After elastic stretch + spring rebound settles (f=59): box.x is STILL exactly 200.0 (zero drift!)
  approx(rig(59).entities.box.x, 200);
  // After tray carries box to centerX=620 (x=520) and releases at f=76: box STAYS at x=520 even as tray leaves!
  approx(rig(75).entities.box.anchors.center.x, 620);
  approx(rig(95).entities.box.x, 520);
});

test('Slice 2: visibility lifecycle, localMotion walking arm, and 2-link analytical reach IK + C2V_UNREACHABLE', () => {
  const makeW0303 = ({ badReachX = 33 } = {}) => ({
    fps: 30,
    frames: 90,
    entities: [
      {
        id: 'T', rest: { w: 100, h: 320 }, x: 300, y: 510,
        anchors: { root: { dx: 50, dy: 320 }, mouth: { dx: 78, dy: 43 }, shoulder: { dx: 58, dy: 92 } },
      },
      { id: 'T.right_hand', rest: { w: 18, h: 18 }, x: 75, y: -165 },
      { id: 'stick', rest: { w: 4, h: 162 }, anchors: { grip: { dx: 2, dy: 142 }, slot_f1: { dx: 2, dy: 14 }, slot_f2: { dx: 2, dy: 38 } } },
      { id: 'F1', rest: { w: 22, h: 22 }, state: 'intact', visible: true },
      { id: 'F2', rest: { w: 22, h: 22 }, state: 'intact', visible: true },
      { id: 'idle_prop', rest: { w: 40, h: 20 }, x: 100, y: 100, visible: false },
    ],
    drivers: [
      { id: 'walk_x', target: 'T.x', keys: [[0, 300], [89, 745]] },
      { id: 'hand_lx', target: 'T.right_hand.x', keys: [[0, 75], [20, 33], [35, 75], [50, badReachX], [70, 33]] },
      { id: 'hand_ly', target: 'T.right_hand.y', keys: [[0, -165], [20, -149], [35, -165], [50, -149], [70, -119]] },
    ],
    events: [{ id: 'e_bite1', at: 20 }, { id: 'e_handoff', at: 50 }, { id: 'e_consumed', at: 75 }],
    relations: [
      { id: 'r_hand', type: 'attach', child: 'T.right_hand', parent: 'T', childAnchor: 'center', parentAnchor: 'root', localMotion: true },
      { id: 'r_arm', type: 'reach', limb: 'T.right_arm', rootAnchor: 'T.shoulder', targetAnchor: 'T.right_hand.center', L1: 60, L2: 58, bend: 'cw' },
      { id: 'r_stick', type: 'attach', child: 'stick', parent: 'T.right_hand', childAnchor: 'grip', parentAnchor: 'center' },
      { id: 'r_f2', type: 'attach', child: 'F2', parent: 'stick', childAnchor: 'center', parentAnchor: 'slot_f2' },
      { id: 'r_f1_s', type: 'attach', child: 'F1', parent: 'stick', childAnchor: 'center', parentAnchor: 'slot_f1', when: [0, 'e_handoff'] },
      { id: 'r_f1_m', type: 'attach', child: 'F1', parent: 'T', childAnchor: 'center', parentAnchor: 'mouth', offset: [5, 0], when: ['e_handoff', 90], maxJump: 4 },
    ],
    stateChanges: [
      { target: 'F1', at: 'e_bite1', state: 'notched' },
      { target: 'F1', at: 'e_consumed', state: 'consumed', visible: false },
      { target: 'idle_prop', at: 10, visible: true },
      { target: 'idle_prop', at: 30, visible: false },
    ],
  });

  const rig = compileRig(makeW0303());
  // Visibility toggling works cleanly for idle props & consumed F1
  assert.equal(rig(0).entities.idle_prop.visible, false);
  assert.equal(rig(15).entities.idle_prop.visible, true);
  assert.equal(rig(35).entities.idle_prop.visible, false);
  assert.equal(rig(70).entities.F1.visible, true);
  assert.equal(rig(75).entities.F1.visible, false);

  // Verify 2-link analytical IK segment lengths to 1e-6 across walking & withdrawal!
  for (const f of [0, 20, 50, 70]) {
    const limb = rig(f).limbs['T.right_arm'];
    approx(Math.hypot(limb.joint.x - limb.root.x, limb.joint.y - limb.root.y), 60, 1e-6);
    approx(Math.hypot(limb.end.x - limb.joint.x, limb.end.y - limb.joint.y), 58, 1e-6);
  }
  // At f=70 (stick withdrawn 30px down while walking): F1 stays at mouth + (5,0), F2 dropped 30px with stick!
  const f70 = rig(70);
  approx(f70.entities.F1.anchors.center.x - f70.entities.T.anchors.mouth.x, 5);
  approx(f70.entities.F1.anchors.center.y - f70.entities.T.anchors.mouth.y, 0);
  approx(f70.entities.F2.anchors.center.y - f70.entities.F1.anchors.center.y, 54);

  // SSR: hidden entities render empty; RigLimb renders managed reach wrapper
  const htmlHidden = renderToStaticMarkup(React.createElement('svg', null, React.createElement(RigEntity, { id: 'F1', rig: rig(80) }, React.createElement('circle', { r: 11 }))));
  assert.equal(htmlHidden, '<svg></svg>');
  const htmlLimb = renderToStaticMarkup(React.createElement('svg', null, React.createElement(RigLimb, {
    id: 'T.right_arm', rig: rig(50),
    render: ({ root, joint, end }) => React.createElement('polyline', { points: `${root.x},${root.y} ${joint.x},${joint.y} ${end.x},${end.y}` }),
  })));
  assert.match(htmlLimb, /data-c2v-id="T"/);
  assert.match(htmlLimb, /data-c2v-part="right_arm"/);
  assert.match(htmlLimb, /data-c2v-managed="reach"/);

  // Negative case: hand exceeds L1 + L2 (118px) -> C2V_UNREACHABLE!
  assert.throws(() => compileRig(makeW0303({ badReachX: 250 })), err => err.code === 'C2V_UNREACHABLE');
});

test('Rest-pose margin auditor supports center-origin RigPin constrained edges', () => {
  const spec = {
    fps: 30,
    frames: 10,
    entities: [
      { id: 'T.mouth', rest: { w: 10, h: 10 }, x: 100, y: 100 },
      { id: 'F1', rest: { w: 22, h: 22 }, x: 101, y: 94 },
    ],
    events: [{ id: 'e_bite', on_contact: { a: 'F1.left', b: 'T.mouth.left', tolerance: 2 } }],
    relations: [],
  };
  const rig = compileRig(spec);
  const htmlPin = renderToStaticMarkup(React.createElement('svg', null, React.createElement(RigPin, { id: 'T.mouth', rig: rig(0) }, React.createElement('circle', { r: 5 }))));
  assert.match(htmlPin, /data-c2v-origin="center"/);

  // Center-origin RigPin ([-5..+5]) passes cleanly when origin: 'center' is supplied
  assert.equal(auditRestMargins(spec, {
    'T.mouth': { x: -6, y: -4, width: 11, height: 8, origin: 'center' },
    F1: { x: 0, y: 0, width: 22, height: 22 },
  }).ok, true);

  // Misaligned center-origin RigPin (shifted 12px right) is still caught
  assert.throws(() => auditRestMargins(spec, {
    'T.mouth': { x: 7, y: -4, width: 11, height: 8, origin: 'center' },
    F1: { x: 0, y: 0, width: 22, height: 22 },
  }), err => err.code === 'C2V_REST_MARGIN_MISMATCH' && err.violations.some(v => v.entity === 'T.mouth' && v.edge === 'left'));
});

test('Audit P0-1: 2D cross-axis overlap prevents ghost compression/collision and stopEvent clamps overshoot', () => {
  // 1a. Shifting disk 650px horizontally away -> no horizontal overlap -> no compression!
  const sideSpec = w0049SquashSpec();
  sideSpec.entities.find(e => e.id === 'disk').x -= 650;
  // With on_release event waiting on r_squash, missing contact throws C2V_UNTRIGGERED_EVENT
  assert.throws(() => compileRig(sideSpec), err => err.code === 'C2V_UNTRIGGERED_EVENT');
  // Without release event, cream stays completely undisturbed at rest height 200
  sideSpec.events = [];
  sideSpec.drivers = sideSpec.drivers.filter(d => d.startEvent !== 'e_release');
  const sideRig = compileRig(sideSpec);
  approx(sideRig(50).entities['cream.body'].h, 200);

  // 1b. Two 10x10 blocks vertically separated by 90px (y=0..10 vs y=100..110) must NOT trigger horizontal on_contact
  const separatedBlocks = {
    fps: 30, frames: 10,
    entities: [
      { id: 'left', rest: { w: 10, h: 10 }, x: 0, y: 0 },
      { id: 'right', rest: { w: 10, h: 10 }, x: 30, y: 100 },
    ],
    drivers: [{ id: 'd_l', target: 'left.x', keys: [[0, 0], [5, 50]] }],
    events: [{ id: 'hit', on_contact: { a: 'left.right', b: 'right.left', axis: 'x', tolerance: 2 } }],
    relations: [],
  };
  assert.throws(() => compileRig(separatedBlocks), err => err.code === 'C2V_UNTRIGGERED_EVENT');

  // 1c. Same-height fast step crossing contact plane (left.right: 10 -> 37 across right.left = 30): stopEvent clamps to 0.00 px contact!
  const fastStep = {
    fps: 30, frames: 6,
    entities: [
      { id: 'left', rest: { w: 10, h: 10 }, x: 0, y: 0 },
      { id: 'right', rest: { w: 10, h: 10 }, x: 30, y: 0 },
    ],
    drivers: [{ id: 'd_l', target: 'left.x', keys: [[0, 0], [1, 27], [5, 80]], stopEvent: 'hit' }],
    events: [{ id: 'hit', on_contact: { a: 'left.right', b: 'right.left', axis: 'x', tolerance: 2 } }],
    relations: [],
  };
  const fastRig = compileRig(fastStep);
  assert.equal(fastRig.events.hit, 1);
  approx(fastRig(1).entities.left.anchors.right.x, 30);
  approx(fastRig(4).entities.left.anchors.right.x, 30);
});

test('Audit P0-2: span(compress) acts as non-penetration barrier against rebounding candidate height', () => {
  // Slow disk lift after press while spring tries to rebound taller than available clearance
  const rig = compileRig({
    fps: 30, frames: 60,
    entities: [
      { id: 'table', rest: { w: 600, h: 50 }, x: 0, y: 400 },
      { id: 'disk', rest: { w: 200, h: 20 }, x: 100, y: 230 },
      { id: 'body', rest: { w: 120, h: 150 }, x: 140, y: 250 },
    ],
    drivers: [
      // Press to y=300 (bottom=320 -> clearance=80 < 150), then lift slowly through y=230..200 (clearance=150..180)
      { id: 'd_disk', target: 'disk.y', keys: [[0, 220], [10, 300], [15, 300], [20, 230], [24, 210], [40, 100]] },
      // Strong upward spring trying to reach h = 150 + 60 = 210 while clearance is only 150..170!
      { id: 'd_spring', kind: 'damped_spring', target: 'body.h', startEvent: 'e_rel', amp: 60, freqHz: 3, decay: 1.5, volumePreserve: 0.7 },
    ],
    events: [{ id: 'e_rel', on_release: 'r_sq' }],
    relations: [
      { id: 'r_floor', type: 'align', target: 'body.bottom', ref: 'table.top', axes: 'y' },
      { id: 'r_sq', type: 'span', entity: 'body', axis: 'y', startAnchor: 'disk.bottom', endAnchor: 'table.top', mode: 'compress', volumePreserve: 0.7, when: [0, 60] },
    ],
  });
  assert.equal(rig.events.e_rel, 20);
  // Across ALL 60 frames, body.top must NEVER penetrate above disk.bottom!
  for (let f = 0; f < 60; f++) {
    const gap = rig(f).entities.body.anchors.top.y - rig(f).entities.disk.anchors.bottom.y;
    assert.ok(gap >= -1e-4, `Penetration at frame ${f}: gap=${gap}`);
  }
});

test('Audit P0-3: same-frame contact handoff, state sync, complete event timetable and rig.frames', () => {
  const rig = compileRig({
    fps: 30, frames: 6,
    entities: ['stick', 'mouth', 'F1'].map(id => ({ id, rest: { w: 10, h: 10 }, x: id === 'mouth' ? 20 : 0, y: 0, state: 'on_stick' })),
    drivers: [{ id: 'move', target: 'stick.x', keys: [[0, 0], [2, 20], [3, 10], [5, 0]] }],
    events: [{ id: 'swap', on_contact: { a: 'F1.center', b: 'mouth.center', axis: 'xy', tolerance: 0 } }],
    relations: [
      { id: 'old', type: 'attach', parent: 'stick', child: 'F1', when: [0, 'swap'] },
      { id: 'new', type: 'attach', parent: 'mouth', child: 'F1', when: ['swap', 6], maxJump: 4 },
    ],
    stateChanges: [{ target: 'F1', at: 'swap', state: 'in_mouth' }],
  });
  assert.equal(rig.events.swap, 2);
  // Same-frame consistency: at f=2 F1 is ALREADY handed off and stays at x=20 when stick withdraws at f=3!
  approx(rig(2).entities.F1.x, 20);
  assert.equal(rig(2).entities.F1.state, 'in_mouth');
  approx(rig(3).entities.F1.x, 20);
  // Complete full-clip event timetable available on EVERY frame (never null before event triggers) + per-frame triggered flag!
  assert.equal(rig(0).events.swap, 2);
  assert.equal(rig(1).triggered.swap, false);
  assert.equal(rig(2).triggered.swap, true);
  assert.equal(rig(0).frames, 6);
  assert.equal(rig(0).fps, 30);
});

test('Audit P0-4: RigGroup emits scanBindings-compatible unique data-c2v-id + nested data-c2v-part and RigPin own-rotation', () => {
  const rig = compileRig({
    fps: 30, frames: 5,
    entities: [
      { id: 'cream.body', rest: { w: 100, h: 80 }, x: 50, y: 50 },
      { id: 'cream.eyes', rest: { w: 20, h: 10 }, x: 90, y: 70, rotation: 12 },
      { id: 'clamp', rest: { w: 30, h: 20 }, x: 10, y: 60 },
    ],
    relations: [],
  });
  const html = renderToStaticMarkup(
    React.createElement(
      'svg', { viewBox: '0 0 200 200' },
      React.createElement(
        RigGroup, { id: 'cream', rig: rig(0) },
        React.createElement(RigEntity, { id: 'cream.body', rig: rig(0) }, React.createElement('rect', { width: 100, height: 80 })),
        React.createElement(RigPin, { id: 'cream.eyes', rig: rig(0) }, React.createElement('circle', { r: 5 }))
      ),
      React.createElement(RigEntity, { id: 'clamp', rig: rig(0) }, React.createElement('rect', { width: 30, height: 20 }))
    )
  );
  // Exactly ONE data-c2v-id="cream" (on RigGroup), ZERO duplicates on body/eyes!
  assert.equal((html.match(/data-c2v-id="cream"/g) ?? []).length, 1);
  assert.equal((html.match(/data-c2v-id="clamp"/g) ?? []).length, 1);
  assert.match(html, /data-c2v-part="body"/);
  assert.match(html, /data-c2v-part="eyes"/);
  assert.match(html, /data-c2v-origin="topLeft"/);
  assert.match(html, /data-c2v-origin="center"/);
  // Standalone RigPin (no host) applies entity's own solved rotation (12 deg) by default!
  assert.match(html, /data-c2v-part="eyes"[^>]*rotate\(12\)/);
});

test('Audit P1: couple+attach order, inactive refFrame snapshot, rotation/spring persistence, localMotion release, reach degenerate & multi-window, strict schema', () => {
  // P1-1: attach center->center + couple changes child width 10->50 -> center stays at 105 (not 125!)
  const rigCoupleAttach = compileRig({
    fps: 30, frames: 4,
    entities: [
      { id: 'parent', rest: { w: 10, h: 10 }, x: 100, y: 0 }, // center = 105
      { id: 'child', rest: { w: 10, h: 10 }, x: 0, y: 0 },
    ],
    drivers: [{ id: 'dw', target: 'parent.w', keys: [[0, 10], [2, 50]] }],
    relations: [
      { id: 'r_att', type: 'attach', child: 'child', parent: 'parent', childAnchor: 'center', parentAnchor: 'center' },
      { id: 'r_cpl', type: 'couple', target: 'child.w', source: 'parent.w', gain: 1, refFrame: 0, refValue: 10 },
    ],
  });
  approx(rigCoupleAttach(2).entities.child.w, 50);
  approx(rigCoupleAttach(2).entities.child.anchors.center.x, rigCoupleAttach(2).entities.parent.anchors.center.x);

  // P1-2: couple refFrame=0 snapshotted even when relation's when is [2, 5)
  const rigRefSnap = compileRig({
    fps: 30, frames: 6,
    entities: [
      { id: 'src', rest: { w: 10, h: 10 }, x: 0, y: 0, rotation: 0 },
      { id: 'dst', rest: { w: 10, h: 10 }, x: 0, y: 0, rotation: 0 },
    ],
    drivers: [{ id: 'd_r', target: 'src.rotation', keys: [[0, 0], [5, 50]] }],
    relations: [{ id: 'c1', type: 'couple', target: 'dst.rotation', source: 'src.rotation', gain: -2, refFrame: 0, refValue: 3, when: [2, 5] }],
  });
  approx(rigRefSnap(2).entities.dst.rotation, -37);
  approx(rigRefSnap(3).entities.dst.rotation, -57);
  approx(rigRefSnap(4).entities.dst.rotation, -77);

  // P1-3a: relative rotation driver persists cleanly (0 -> 10 -> 20 -> 20)
  const rigRelRot = compileRig({
    fps: 30, frames: 5,
    entities: [{ id: 'a', rest: { w: 10, h: 10 }, x: 0, y: 0, rotation: 0 }],
    drivers: [{ id: 'dr', target: 'a.rotation', relative: true, keys: [[0, 0], [2, 20]] }],
    relations: [],
  });
  approx(rigRelRot(0).entities.a.rotation, 0);
  approx(rigRelRot(1).entities.a.rotation, 10);
  approx(rigRelRot(2).entities.a.rotation, 20);
  approx(rigRelRot(4).entities.a.rotation, 20);

  // P1-3b: damped_spring on x does NOT accumulate drift into basePose (4fps, 1Hz, amp 10, decay 0, base 10 -> 10, 20, 10, 0)
  const rigSpringX = compileRig({
    fps: 4, frames: 4,
    entities: [{ id: 'a', rest: { w: 10, h: 10 }, x: 10, y: 0 }],
    drivers: [{ id: 'sx', kind: 'damped_spring', target: 'a.x', startEvent: 0, amp: 10, freqHz: 1, decay: 0 }],
    relations: [],
  });
  approx(rigSpringX(0).entities.a.x, 10);
  approx(rigSpringX(1).entities.a.x, 20);
  approx(rigSpringX(2).entities.a.x, 10);
  approx(rigSpringX(3).entities.a.x, 0);

  // P1-3c: mixing absolute + relative driver on same prop rejects symmetrically in BOTH orders
  const absDrv = { id: 'da', target: 'a.x', keys: [[0, 0], [3, 30]] };
  const relDrv = { id: 'dr', target: 'a.x', relative: true, keys: [[0, 0], [3, 15]] };
  assert.throws(() => compileRig({ fps: 30, frames: 4, entities: [{ id: 'a', rest: { w: 10, h: 10 } }], drivers: [absDrv, relDrv], relations: [] }), e => e.code === 'C2V_OVERCONSTRAINED');
  assert.throws(() => compileRig({ fps: 30, frames: 4, entities: [{ id: 'a', rest: { w: 10, h: 10 } }], drivers: [relDrv, absDrv], relations: [] }), e => e.code === 'C2V_OVERCONSTRAINED');

  // P1-4: localMotion attach release preserves world pose (105, 208) instead of snapping back to local (5, 8)
  const rigLocalRel = compileRig({
    fps: 30, frames: 5,
    entities: [
      { id: 'p', rest: { w: 0, h: 0 }, x: 100, y: 200 },
      { id: 'c', rest: { w: 0, h: 0 }, x: 105, y: 208 },
    ],
    drivers: [
      { id: 'dcx', target: 'c.x', keys: [[0, 5], [1, 5]], when: [0, 2] },
      { id: 'dcy', target: 'c.y', keys: [[0, 8], [1, 8]], when: [0, 2] },
    ],
    relations: [{ id: 'r', type: 'attach', child: 'c', parent: 'p', childAnchor: 'center', parentAnchor: 'center', localMotion: true, when: [0, 2] }],
  });
  approx(rigLocalRel(1).entities.c.x, 105);
  approx(rigLocalRel(1).entities.c.y, 208);
  approx(rigLocalRel(2).entities.c.x, 105);
  approx(rigLocalRel(2).entities.c.y, 208);

  // P1-5: reach degenerate dist=0 (L1=L2=5 preserves exact lengths 5,5), bend='down', and multi-window limb non-overwrite
  const rigReach = compileRig({
    fps: 30, frames: 6,
    entities: [
      { id: 's', rest: { w: 0, h: 0 }, x: 10, y: 10 },
      { id: 't1', rest: { w: 0, h: 0 }, x: 10, y: 10 },
      { id: 't2', rest: { w: 0, h: 0 }, x: 16, y: 4 }, // upward-right from (10,10)
    ],
    relations: [
      { id: 'r1', type: 'reach', limb: 'arm', rootAnchor: 's.center', targetAnchor: 't1.center', L1: 5, L2: 5, when: [0, 3] },
      { id: 'r2', type: 'reach', limb: 'arm', rootAnchor: 's.center', targetAnchor: 't2.center', L1: 6, L2: 6, bend: 'down', when: [3, 6] },
    ],
  });
  const l1 = rigReach(1).limbs.arm;
  assert.equal(l1.visible, true);
  approx(Math.hypot(l1.joint.x - l1.root.x, l1.joint.y - l1.root.y), 5);
  approx(Math.hypot(l1.end.x - l1.joint.x, l1.end.y - l1.joint.y), 5);
  const l4 = rigReach(4).limbs.arm;
  assert.equal(l4.visible, true);
  assert.ok(l4.joint.y > l4.root.y - 1, 'bend="down" should choose lower elbow (larger y)');

  // P1-6: strict schema validation rejects inverted when, misspelled mode, and negative driven width
  assert.throws(() => compileRig({
    fps: 30, frames: 10,
    entities: [{ id: 'a', rest: { w: 10, h: 10 } }, { id: 'b', rest: { w: 10, h: 10 } }],
    relations: [{ id: 'r', type: 'align', target: 'a.left', ref: 'b.left', axes: 'x', when: [6, 3] }],
  }), e => e.code === 'C2V_RIG_SCHEMA');
  assert.throws(() => compileRig({
    fps: 30, frames: 10,
    entities: [{ id: 'a', rest: { w: 10, h: 10 } }, { id: 'b', rest: { w: 10, h: 10 } }],
    relations: [{ id: 'r', type: 'align', target: 'a.left', ref: 'b.left', axes: 'x', mode: 'exct' }],
  }), e => e.code === 'C2V_RIG_SCHEMA');
  assert.throws(() => compileRig({
    fps: 30, frames: 10,
    entities: [{ id: 'a', rest: { w: 10, h: 10 } }],
    drivers: [{ id: 'dw', target: 'a.w', keys: [[0, 10], [5, -5]] }],
    relations: [],
  }), e => e.code === 'C2V_RIG_SCHEMA');
});

test('Layer 1 Storyboard: pure semantic/style validation, inline @id.part extraction, staging presence & L1->L2 audit', () => {
  const brief = {
    task_id: 'demo-stretch',
    brief: 'A soft clamp pulls one forepaw of the chestnut capybara, stretching its body, then a disk presses the cream capybara flat. No narration.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [4, 8], frame_count: 180, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const req = storyboardRequest(brief);
  const sb = {
    briefHash: req.briefHash,
    analysis: {
      known: [
        { id: 'K1', quote: 'A soft clamp pulls one forepaw of the chestnut capybara, stretching its body', scope: 'beat' },
        { id: 'K2', quote: 'a disk presses the cream capybara flat', scope: 'beat' },
        { id: 'K3', quote: 'No narration.', scope: 'global' },
      ],
      assets: [],
      missing: [],
      choices: [{ id: 'C1', question: 'Staging', decision: 'Show one tool per beat', why: 'Keep focus clean' }],
    },
    viewer: { audience: 'General viewers', assumption: 'Expects toys to stay rigid', intent: 'Delight in soft elastic rebound' },
    style: {
      principle: 'Warm tactile toy studio with clear force cues',
      avoid: 'Lingering idle tools',
      accent: '#E88B4D',
      techniques: [{ id: 'T1', method: 'Clean tabletop staging', effect: 'Focus on active force' }],
    },
    concept: 'Two-act elastic toy demonstration',
    beats: [
      {
        id: 'B1', start: 0, end: 90,
        before: 'Calm toy on table', focus: 'Forepaw grip', cue: 'Clamp closes and pulls', after: 'Elastic rebound surprises viewer',
        action: '软夹 @clamp 夹住栗色水豚 @chestnut 的前爪 @chestnut.paw 向右拉长躯干 @chestnut.body ，松开弹回。',
        copy: '',
        present: ['table', 'chestnut', 'clamp'],
        techniques: ['T1'],
        known: ['K1'],
        choices: ['C1'],
      },
      {
        id: 'B2', start: 90, end: 180,
        before: 'Expects next toy test', focus: 'Disk pressing down', cue: 'Flat pancake squash', after: 'Full rebound',
        action: '压盘 @disk 压扁奶油水豚 @cream 的躯干 @cream.body 。',
        copy: '',
        present: ['table', 'cream', 'disk'],
        techniques: ['T1'],
        known: ['K2'],
      },
    ],
  };

  // Global requirement K3 does NOT trigger fake unused failure!
  const ids = checkStoryboard(brief, sb);
  assert.deepEqual(ids.parts.sort(), ['chestnut.body', 'chestnut.paw', 'cream.body']);
  assert.ok(ids.entities.includes('clamp') && ids.entities.includes('disk'));

  // Rejects action mentioning @clamp when clamp is absent from beat.present
  const badPresence = structuredClone(sb);
  badPresence.beats[0].present = ['table', 'chestnut'];
  assert.throws(() => checkStoryboard(brief, badPresence), e => e.code === 'C2V_STORYBOARD_PRESENCE');

  // Rejects malformed @a.b.c mention
  const badMention = structuredClone(sb);
  badMention.beats[0].action = '拉动 @chestnut.paw.tip 。';
  assert.throws(() => checkStoryboard(brief, badMention), e => e.code === 'C2V_STORYBOARD_MENTION');

  // L1 -> L2 coverage check catches omitted chestnut.paw
  const incompleteRig = {
    fps: 30, frames: 180,
    entities: [
      { id: 'table', rest: { w: 1920, h: 200 }, x: 0, y: 800 },
      { id: 'clamp', rest: { w: 80, h: 60 }, x: 600, y: 700 },
      { id: 'disk', rest: { w: 300, h: 40 }, x: 900, y: 400 },
      { id: 'chestnut.body', rest: { w: 200, h: 140 }, x: 300, y: 660 },
      { id: 'cream.body', rest: { w: 200, h: 140 }, x: 950, y: 660 },
    ],
  };
  assert.throws(() => auditRigAgainstStoryboard(sb, incompleteRig), e => e.code === 'C2V_STORYBOARD_COVERAGE');

  // Adding chestnut.paw passes coverage AND flags off-stage lingering clamp in B2 if visible=true!
  incompleteRig.entities.push({ id: 'chestnut.paw', rest: { w: 30, h: 24 }, x: 500, y: 740 });
  const compiledIncomplete = compileRig(incompleteRig);
  const report = auditRigAgainstStoryboard(sb, incompleteRig, compiledIncomplete);
  assert.equal(report.ok, true);
  assert.ok(report.offstageLingering.some(x => x.beat === 'B2' && x.owner === 'clamp'));
});

test('Layer 2 Completion A: relative event offsets (events.after & "ev+N") shift notch & consumption automatically', () => {
  const buildBite = (approachShiftFrames = 0) => compileRig({
    fps: 30, frames: 120,
    entities: [
      { id: 'mouth', rest: { w: 20, h: 20 }, x: 100, y: 100 },
      { id: 'stick', rest: { w: 10, h: 80 }, x: 105, y: 200 },
      { id: 'F1', rest: { w: 20, h: 20 }, x: 100, y: 200, state: 'intact' },
    ],
    drivers: [
      {
        id: 'lift',
        target: 'stick.y',
        keys: [
          [0, 200],
          [30 - approachShiftFrames, 110],
          [50 - approachShiftFrames, 110],
          [70 - approachShiftFrames, 160],
        ],
      },
    ],
    events: [
      { id: 'e_bite1', on_contact: { a: 'F1.center', b: 'mouth.center', axis: 'y', tolerance: 2 } },
      { id: 'e_notched', after: { event: 'e_bite1', frames: 10 } },
    ],
    relations: [
      { id: 'r_stick', type: 'attach', parent: 'stick', child: 'F1', childAnchor: 'center', parentAnchor: 'top', when: [0, 'e_bite1+15'] },
      { id: 'r_mouth', type: 'attach', parent: 'mouth', child: 'F1', childAnchor: 'center', parentAnchor: 'center', when: ['e_bite1+15', 120], maxJump: 4 },
    ],
    stateChanges: [
      { target: 'F1', at: 'e_notched', state: 'notched' },
      { target: 'F1', at: 'e_bite1+35', state: 'consumed', visible: false },
    ],
  });

  const base = buildBite(0);
  const early = buildBite(15);
  assert.equal(base.events.e_bite1 - early.events.e_bite1, 15);
  assert.equal(base.events.e_notched, base.events.e_bite1 + 10);
  assert.equal(early.events.e_notched, early.events.e_bite1 + 10);
  // Early hand shifts notch and consumption by 15 frames too — F1 is NEVER notched mid-air after leaving!
  assert.equal(early(early.events.e_notched - 1).entities.F1.state, 'intact');
  assert.equal(early(early.events.e_notched).entities.F1.state, 'notched');
  assert.equal(early(early.events.e_bite1 + 34).entities.F1.visible, true);
  assert.equal(early(early.events.e_bite1 + 35).entities.F1.visible, false);

  // Cyclic after events throw C2V_CYCLE
  assert.throws(() => compileRig({
    fps: 30, frames: 20,
    entities: [{ id: 'a', rest: { w: 10, h: 10 } }],
    events: [
      { id: 'e1', after: { event: 'e2', frames: 2 } },
      { id: 'e2', after: { event: 'e1', frames: 2 } },
    ],
  }), e => e.code === 'C2V_CYCLE');

  // After event overflowing [0, frames) throws C2V_UNTRIGGERED_EVENT
  assert.throws(() => compileRig({
    fps: 30, frames: 20,
    entities: [{ id: 'a', rest: { w: 10, h: 10 } }],
    events: [
      { id: 'e0', at: 15 },
      { id: 'e1', after: { event: 'e0', frames: 10 } },
    ],
  }), e => e.code === 'C2V_UNTRIGGERED_EVENT');
});

test('Layer 2 Completion B: self-anchored span + active DAG enables true clamp->paw->body chain independent of ramp', () => {
  const buildTrueStretch = ({ bodyX = 400, rampX = 120 } = {}) => compileRig({
    fps: 30, frames: 100,
    entities: [
      { id: 'table', rest: { w: 1920, h: 200 }, x: 0, y: 800 },
      { id: 'ramp', rest: { w: 200, h: 120 }, x: rampX, y: 680 },
      { id: 'chestnut.body', rest: { w: 220, h: 150 }, x: bodyX, y: 650 },
      { id: 'chestnut.paw', rest: { w: 30, h: 24 }, x: bodyX + 220, y: 740 },
      { id: 'clamp', rest: { w: 60, h: 48 }, x: bodyX + 420, y: 728 },
    ],
    drivers: [
      // Clamp approaches chestnut.paw.right using anchor target (never hardcoded pixels!)
      {
        id: 'clamp_approach',
        target: 'clamp.x',
        keys: [[0, bodyX + 420], [20, { to: 'chestnut.paw.right', selfAnchor: 'left' }]],
        stopEvent: 'e_grip',
      },
      // Once gripped, clamp pulls rightward +170px
      {
        id: 'clamp_pull',
        target: 'clamp.x',
        startEvent: 'e_grip',
        relative: true,
        keys: [[0, 0], [30, 170], [40, 170]],
      },
      // Elastic rebound after release
      {
        id: 'rebound_w',
        kind: 'damped_spring',
        target: 'chestnut.body.w',
        startEvent: 'e_letgo',
        freqHz: 2.2, decay: 3.5, volumePreserve: 0.75,
      },
    ],
    events: [
      { id: 'e_grip', on_contact: { a: 'chestnut.paw.right', b: 'clamp.left', axis: 'x', tolerance: 2 } },
      { id: 'e_letgo', after: { event: 'e_grip', frames: 40 } },
    ],
    relations: [
      { id: 'r_floor', type: 'align', target: 'chestnut.body.bottom', ref: 'table.top', axes: 'y', mode: 'exact' },
      // Before grip: paw attached to body.bottomRight (constant height above floor)
      { id: 'r_paw_pre', type: 'attach', child: 'chestnut.paw', parent: 'chestnut.body', childAnchor: 'bottomLeft', parentAnchor: 'bottomRight', offset: [0, -36], when: [0, 'e_grip'] },
      // During grip: paw handed off to clamp.left (0px jump!), AND paw stretches body from self.left!
      { id: 'r_paw_grip', type: 'attach', child: 'chestnut.paw', parent: 'clamp', childAnchor: 'right', parentAnchor: 'left', when: ['e_grip', 'e_letgo'], maxJump: 2 },
      { id: 'r_body_stretch', type: 'span', entity: 'chestnut.body', axis: 'x', startAnchor: 'self.left', endAnchor: 'chestnut.paw.left', mode: 'stretch', anchorSide: 'start', crossAnchor: 'end', volumePreserve: 0.75, when: ['e_grip', 'e_letgo'] },
      // After release: strict maxJump=4 verifies continuous state inheritance (NO 170px snap-back teleport!)
      { id: 'r_paw_post', type: 'attach', child: 'chestnut.paw', parent: 'chestnut.body', childAnchor: 'bottomLeft', parentAnchor: 'bottomRight', offset: [0, -36], when: ['e_letgo', 100], maxJump: 4 },
    ],
  });

  const base = buildTrueStretch({ bodyX: 400, rampX: 120 });
  const rampMoved = buildTrueStretch({ bodyX: 400, rampX: 320 });
  const bodyMoved = buildTrueStretch({ bodyX: 520, rampX: 120 });

  const peakF = base.events.e_grip + 30;
  const relF = base.events.e_letgo;
  // 1. Clamp is locked to chestnut.paw at EXACT 0.00 px, and chestnut.paw.left is locked to chestnut.body.right at EXACT 0.00 px!
  approx(base(peakF).entities.clamp.anchors.left.x - base(peakF).entities['chestnut.paw'].anchors.right.x, 0);
  approx(base(peakF).entities['chestnut.paw'].anchors.left.x - base(peakF).entities['chestnut.body'].anchors.right.x, 0);
  approx(base(peakF).entities['chestnut.body'].w, 220 + 170);
  approx(base(peakF).entities['chestnut.body'].anchors.left.x, 400);

  // 1b. Continuous release state inheritance (GPT Gate 1): relF inherits exact 390px width & 790px paw.x with 0.00px jump, then smoothly rebounds!
  approx(base(relF - 1).entities['chestnut.body'].w, 390);
  approx(base(relF).entities['chestnut.body'].w, 390);
  approx(base(relF).entities['chestnut.paw'].x, 790);
  assert.ok(base(relF + 1).entities['chestnut.body'].w < 390 && base(relF + 1).entities['chestnut.body'].w > 340);
  assert.ok(base(relF + 8).entities['chestnut.body'].w < 200, 'Expected damped undershoot below rest width 220');
  assert.ok(Math.abs(base(99).entities['chestnut.body'].w - 220) < 12, 'Expected rebound to settle near rest width');

  // 2. Moving unrelated ramp by +200px changes chestnut.body width by EXACTLY 0.00 px!
  approx(rampMoved(peakF).entities['chestnut.body'].w, base(peakF).entities['chestnut.body'].w);

  // 3. Moving chestnut.body by +120px STILL grips paw at 0.00 px and stretches to exact same 390 px width!
  const peakMoved = bodyMoved.events.e_grip + 30;
  approx(bodyMoved(peakMoved).entities.clamp.anchors.left.x - bodyMoved(peakMoved).entities['chestnut.paw'].anchors.right.x, 0);
  approx(bodyMoved(peakMoved).entities['chestnut.body'].w, 390);
  approx(bodyMoved(peakMoved).entities['chestnut.body'].anchors.left.x, 520);

  // 4. Self-anchoring both ends of span is rejected
  assert.throws(() => compileRig({
    fps: 30, frames: 10,
    entities: [{ id: 'a', rest: { w: 100, h: 100 } }],
    relations: [{ id: 's', type: 'span', entity: 'a', axis: 'x', startAnchor: 'self.left', endAnchor: 'self.right', mode: 'stretch' }],
  }), e => e.code === 'C2V_RIG_SCHEMA');
});

test('Layer 2 Completion C: anchor-referenced driver targets propagate edits across stack handoff and localMotion walking reach', () => {
  // 1. Tower stack tray->cream handoff stays 0.00 px jump when cream shifts +120px!
  const buildStack = (creamX = 700) => compileRig({
    fps: 30, frames: 40,
    entities: [
      { id: 'cream', rest: { w: 200, h: 140 }, x: creamX, y: 660 },
      { id: 'tray', rest: { w: 200, h: 20 }, x: 200, y: 500 },
      { id: 'orange', rest: { w: 200, h: 140 }, x: 200, y: 360 },
    ],
    drivers: [
      { id: 'tray_x', target: 'tray.x', keys: [[0, 200], [20, { to: 'cream.center', selfAnchor: 'center' }]] },
      { id: 'tray_y', target: 'tray.y', keys: [[0, 500], [20, { to: 'cream.top', selfAnchor: 'top' }]] },
    ],
    events: [{ id: 'e_seat', at: 20 }],
    relations: [
      { id: 'r_tray', type: 'attach', child: 'orange', parent: 'tray', childAnchor: 'bottom', parentAnchor: 'top', when: [0, 'e_seat'] },
      { id: 'r_seat', type: 'attach', child: 'orange', parent: 'cream', childAnchor: 'bottom', parentAnchor: 'top', when: ['e_seat', 40], maxJump: 0.5 },
    ],
  });
  const s1 = buildStack(700);
  const s2 = buildStack(820);
  approx(s1(20).entities.orange.anchors.bottom.y, 660);
  approx(s2(20).entities.orange.anchors.center.x, 920);
  approx(s2(20).entities.orange.anchors.bottom.y, 660);

  // 2. localMotion walking reach: T walks right AND mouth shifts higher -> hand still hits T.mouth.center at 0.00 px!
  const buildWalkReach = (mouthV = 0.25) => compileRig({
    fps: 30, frames: 30,
    entities: [
      { id: 'T', rest: { w: 80, h: 200 }, x: 100, y: 600, anchors: { shoulder: { u: 0.5, v: 0.35 }, mouth: { u: 0.85, v: mouthV } } },
      { id: 'T.hand', rest: { w: 20, h: 20 }, x: 0, y: 0 },
    ],
    drivers: [
      { id: 'walk', target: 'T.x', keys: [[0, 100], [29, 390]] },
      { id: 'hand_x', target: 'T.hand.x', keys: [[0, 0], [15, { to: 'T.mouth', selfAnchor: 'center' }]] },
      { id: 'hand_y', target: 'T.hand.y', keys: [[0, 40], [15, { to: 'T.mouth', selfAnchor: 'center' }]] },
    ],
    relations: [
      { id: 'r_hand', type: 'attach', child: 'T.hand', parent: 'T', childAnchor: 'center', parentAnchor: 'shoulder', localMotion: true },
    ],
  });
  const w1 = buildWalkReach(0.25);
  const w2 = buildWalkReach(0.15);
  approx(w1(15).entities['T.hand'].anchors.center.x, w1(15).entities.T.anchors.mouth.x);
  approx(w1(15).entities['T.hand'].anchors.center.y, w1(15).entities.T.anchors.mouth.y);
  approx(w2(15).entities['T.hand'].anchors.center.x, w2(15).entities.T.anchors.mouth.x);
  approx(w2(15).entities['T.hand'].anchors.center.y, w2(15).entities.T.anchors.mouth.y);
});

test('Audit2 Gate 2: full-chain edit propagation from collision through tray pickup to tower seating', () => {
  const buildChain = ({ grayShift = 0, useAnchorTray = true } = {}) => ({
    fps: 30, frames: 120,
    entities: [
      { id: 'table', rest: { w: 1920, h: 200 }, x: 0, y: 800 },
      { id: 'chestnut', rest: { w: 100, h: 80 }, x: 200, y: 720 },
      { id: 'gray', rest: { w: 100, h: 80 }, x: 500 + grayShift, y: 720 },
      { id: 'orange', rest: { w: 100, h: 80 }, x: 750, y: 720 },
      { id: 'cream', rest: { w: 100, h: 80 }, x: 1100, y: 720 },
      { id: 'tray', rest: { w: 120, h: 16 }, x: 100, y: 800 },
    ],
    events: [
      { id: 'e_hit1', on_contact: { a: 'chestnut.right', b: 'gray.left', axis: 'x', tolerance: 2 } },
      { id: 'e_hit2', on_contact: { a: 'gray.right', b: 'orange.left', axis: 'x', tolerance: 2 } },
      { id: 'e_pickup', after: { event: 'e_hit2', frames: 20 } },
      { id: 'e_seat', after: { event: 'e_pickup', frames: 20 } },
    ],
    drivers: [
      { id: 'c_slide', target: 'chestnut.x', keys: [[0, 200], [50, 700]], stopEvent: 'e_hit1' },
      { id: 'g_move', target: 'gray.x', startEvent: 'e_hit1', stopEvent: 'e_hit2', relative: true, keys: [[0, 0], [40, 400]] },
      { id: 'o_move', target: 'orange.x', startEvent: 'e_hit2', relative: true, keys: [[0, 0], [15, 80]] },
      {
        id: 'tray_approach_x', target: 'tray.x', startEvent: 'e_hit2', when: ['e_hit2', 'e_pickup'],
        keys: [[0, 'current'], [19, useAnchorTray ? { to: 'chestnut.center', selfAnchor: 'center' } : 390]],
      },
      {
        id: 'tray_approach_y', target: 'tray.y', startEvent: 'e_hit2', when: ['e_hit2', 'e_pickup'],
        keys: [[0, 'current'], [19, { to: 'chestnut.bottom', selfAnchor: 'top' }]],
      },
      {
        id: 'tray_carry_x', target: 'tray.x', startEvent: 'e_pickup', when: ['e_pickup', 120],
        keys: [[0, 'current'], [20, { to: 'cream.center', selfAnchor: 'center' }]],
      },
      {
        id: 'tray_carry_y', target: 'tray.y', startEvent: 'e_pickup', when: ['e_pickup', 120],
        keys: [[0, 'current'], [20, { to: 'cream.top', selfAnchor: 'top' }]],
      },
    ],
    relations: [
      { id: 'al_c_floor', type: 'align', target: 'chestnut.bottom', ref: 'table.top', axes: 'y', mode: 'exact', when: [0, 'e_pickup'] },
      { id: 'at_c_tray', type: 'attach', child: 'chestnut', parent: 'tray', childAnchor: 'bottom', parentAnchor: 'top', when: ['e_pickup', 'e_seat'], maxJump: 4 },
      { id: 'at_c_seat', type: 'attach', child: 'chestnut', parent: 'cream', childAnchor: 'bottom', parentAnchor: 'top', when: ['e_seat', 120], maxJump: 4 },
    ],
  });

  // 1. Hardcoded tray works on baseline (grayShift=0), but MUST fail with C2V_HANDOFF_JUMP (40px) when gray shifts +40px!
  const hcBase = compileRig(buildChain({ grayShift: 0, useAnchorTray: false }));
  approx(hcBase(hcBase.events.e_pickup).entities.chestnut.x, 400);
  assert.throws(() => compileRig(buildChain({ grayShift: 40, useAnchorTray: false })),
    e => e.code === 'C2V_HANDOFF_JUMP' && Math.abs(e.detail.jumpPx - 40) < 1e-3);

  // 2. Anchor-seeking tray propagates gray +40px seamlessly from collision -> pickup -> tower seating with 0.00px jumps!
  const dynBase = compileRig(buildChain({ grayShift: 0, useAnchorTray: true }));
  const dynShift = compileRig(buildChain({ grayShift: 40, useAnchorTray: true }));
  assert.ok(dynShift.events.e_hit1 > dynBase.events.e_hit1);
  // Contact at 0.00 px, pickup at chestnut's new x=440 with 0.00 px jump, tower seating onto cream with 0.00 px jump!
  approx(dynShift(dynShift.events.e_hit1).entities.gray.anchors.left.x - dynShift(dynShift.events.e_hit1).entities.chestnut.anchors.right.x, 0);
  approx(dynShift(dynShift.events.e_hit2).entities.orange.anchors.left.x - dynShift(dynShift.events.e_hit2).entities.gray.anchors.right.x, 0);
  approx(dynShift(dynShift.events.e_pickup - 1).entities.chestnut.x, 440);
  approx(dynShift(dynShift.events.e_pickup).entities.chestnut.x, 440);
  approx(dynShift(dynShift.events.e_seat).entities.chestnut.anchors.center.x, dynShift(dynShift.events.e_seat).entities.cream.anchors.center.x);
  approx(dynShift(dynShift.events.e_seat).entities.chestnut.anchors.bottom.y, dynShift(dynShift.events.e_seat).entities.cream.anchors.top.y);
});

test('Audit2 Gate 3: storyboard audit distinguishes wrong partner/window, scans all frames, checks clock & 64+64 IDs', () => {
  const longPart = 'p'.repeat(63);
  const brief = {
    task_id: 'audit2-g3',
    brief: 'Soft clamp pulls chestnut forepaw.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [28, 36], frame_count: 960, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const req = storyboardRequest(brief);
  const sb = {
    briefHash: req.briefHash,
    analysis: { known: [{ id: 'K1', quote: 'Soft clamp pulls chestnut forepaw.', scope: 'beat' }], assets: [], missing: [], choices: [] },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#112233', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'c',
    beats: [
      { id: 'B1', start: 0, end: 78, before: 'a', focus: 'b', cue: 'c', after: 'd', action: '桌面 @table 上 @chestnut 静止。', copy: '', present: ['table', 'chestnut'], techniques: ['T1'] },
      { id: 'B2', start: 78, end: 150, before: 'a', focus: 'b', cue: 'c', after: 'd', action: '软夹 @clamp 夹住 @chestnut 的 @chestnut.paw 拉长 @chestnut.body 。', copy: '', present: ['table', 'chestnut', 'clamp'], techniques: ['T1'], known: ['K1'] },
      { id: 'B3', start: 150, end: 960, before: 'a', focus: 'b', cue: 'c', after: 'd', action: '@chestnut 在 @table 上恢复。', copy: '', present: ['table', 'chestnut'], techniques: ['T1'] },
    ],
  };
  checkStoryboard(brief, sb);

  const mkRig = (parent, when, extraStateChanges = []) => ({
    fps: 30, frames: 960,
    entities: [
      { id: 'table', rest: { w: 10, h: 10 }, x: 0, y: 0 },
      { id: 'clamp', rest: { w: 10, h: 10 }, x: 500, y: 0, visible: false },
      { id: 'chestnut.body', rest: { w: 10, h: 10 }, x: 0, y: 0 },
      { id: 'chestnut.paw', rest: { w: 10, h: 10 }, x: 0, y: 0 },
    ],
    relations: [{ id: 'hold', type: 'attach', parent, child: 'chestnut.paw', childAnchor: 'right', parentAnchor: 'left', when, maxJump: 1000 }],
    stateChanges: [
      { target: 'clamp', at: 78, visible: true },
      { target: 'clamp', at: 150, visible: false },
      ...extraStateChanges,
    ],
  });

  const repGood = auditRigAgainstStoryboard(sb, mkRig('clamp', [78, 150]), compileRig(mkRig('clamp', [78, 150])));
  const repWrongParent = auditRigAgainstStoryboard(sb, mkRig('table', [78, 150]), compileRig(mkRig('table', [78, 150])));
  const repWrongWindow = auditRigAgainstStoryboard(sb, mkRig('clamp', [900, 960]), compileRig(mkRig('clamp', [900, 960])));

  // Three cases produce distinct partner/window audit reports (NEVER identical!)
  assert.deepEqual(repGood.partParticipation['chestnut.paw'].relations[0].partners, ['clamp']);
  assert.deepEqual(repGood.partParticipation['chestnut.paw'].relations[0].when, [78, 150]);
  assert.deepEqual(repWrongParent.partParticipation['chestnut.paw'].relations[0].partners, ['table']);
  assert.deepEqual(repWrongWindow.partParticipation['chestnut.paw'].relations[0].when, [900, 960]);

  // Full-frame visibility scan catches lingering clamp on [151, 554) even though B3 midpoint is 555!
  const lingerRig = mkRig('clamp', [78, 150], [{ target: 'clamp', at: 151, visible: true }, { target: 'clamp', at: 554, visible: false }]);
  const repLinger = auditRigAgainstStoryboard(sb, lingerRig, compileRig(lingerRig));
  assert.ok(repLinger.offstageLingering.some(x => x.beat === 'B3' && x.owner === 'clamp' && x.visibleFrames === 403));

  // Bidirectional check catches declared present prop staying permanently invisible!
  const hiddenRig = mkRig('clamp', [78, 150]);
  hiddenRig.stateChanges = [];
  const repHidden = auditRigAgainstStoryboard(sb, hiddenRig, compileRig(hiddenRig));
  assert.ok(repHidden.missingPresence.some(x => x.beat === 'B2' && x.owner === 'clamp'));

  // Clock mismatch rejected
  const shortRig = mkRig('clamp', [78, 150]);
  shortRig.frames = 900;
  assert.throws(() => auditRigAgainstStoryboard(sb, shortRig), e => e.code === 'C2V_STORYBOARD_CLOCK');

  // 64+64 char entity.part ID accepted consistently in compileRig
  const longRig = compileRig({ fps: 30, frames: 4, entities: [{ id: `chestnut.${longPart}`, rest: { w: 10, h: 10 } }] });
  assert.ok(longRig(0).entities[`chestnut.${longPart}`]);
});

test('Audit2 Solver Counterexamples: bypass, stop-first, localMotion->normal, order-invariant handoff, align+span, minScale infeasible, rel w/h, inverted event when, size/rot target driver, hit+0, stop+when, spring when', () => {
  const box = (id, x, y = 0, w = 10, h = 10) => ({ id, x, y, rest: { w, h } });
  const hit = (id, b, tol = 0) => ({ id, on_contact: { a: 'a.right', b: `${b}.left`, axis: 'x', tolerance: tol } });

  // 1. Bypass ("绕过"): flying underneath B to x=80 then returning to y=0 MUST NOT trigger contact or teleport back!
  assert.throws(() => compileRig({
    frames: 4, entities: [box('a', 0, 100), box('b', 30)], events: [hit('ab', 'b')],
    drivers: [
      { id: 'x', target: 'a.x', keys: [[0, 0], [1, 80]], stopEvent: 'ab' },
      { id: 'y', target: 'a.y', keys: [[0, 100], [2, 100], [3, 0]] },
    ],
  }), e => e.code === 'C2V_UNTRIGGERED_EVENT');

  // 2. Stop-first ("先停"): stepping 0->70 past B@30 and C@60 with stopEvent:'ab' stops at 30 and NEVER fires 'ac'!
  assert.throws(() => compileRig({
    frames: 3, entities: [box('a', 0), box('b', 30), box('c', 60)],
    events: [hit('ab', 'b'), hit('ac', 'c')],
    drivers: [{ id: 'x', target: 'a.x', keys: [[0, 0], [1, 70]], stopEvent: 'ab' }],
  }), e => e.code === 'C2V_UNTRIGGERED_EVENT' && e.detail.event === 'ac');

  // 3. localMotion -> normal attach ("换父"): stationary handoff at q=105 passes, 100px jump at q=205 throws!
  const mkSwitch = (qx) => compileRig({
    frames: 4, entities: [box('p', 100), box('c', 105), box('q', qx)],
    drivers: [{ id: 'dc', target: 'c.x', keys: [[0, 5], [1, 5]], when: [0, 2] }],
    relations: [
      { id: 'old', type: 'attach', parent: 'p', child: 'c', localMotion: true, when: [0, 2] },
      { id: 'next', type: 'attach', parent: 'q', child: 'c', maxJump: 4, when: [2, 4] },
    ],
  });
  approx(mkSwitch(105)(2).entities.c.x, 105);
  assert.throws(() => mkSwitch(205), e => e.code === 'C2V_HANDOFF_JUMP');

  // 4. Moving-parent handoff is 100% invariant to entity declaration order!
  const mkMovingHandoff = (order, newX) => compileRig({
    frames: 4,
    entities: order.map(id => id === 'old' ? box('old', 105) : id === 'new' ? box('new', newX) : box('child', 105)),
    drivers: [{ id: 'move_old', target: 'old.x', keys: [[0, 105], [1, 105], [2, 125], [3, 125]] }],
    relations: [
      { id: 'r1', type: 'attach', parent: 'old', child: 'child', when: [0, 2] },
      { id: 'r2', type: 'attach', parent: 'new', child: 'child', when: [2, 4], maxJump: 4 },
    ],
  });
  approx(mkMovingHandoff(['old', 'new', 'child'], 125)(2).entities.child.x, 125);
  approx(mkMovingHandoff(['new', 'child', 'old'], 125)(2).entities.child.x, 125);
  assert.throws(() => mkMovingHandoff(['old', 'new', 'child'], 105), e => e.code === 'C2V_HANDOFF_JUMP');
  assert.throws(() => mkMovingHandoff(['new', 'child', 'old'], 105), e => e.code === 'C2V_HANDOFF_JUMP');

  // 5. Same-frame cross-axis align + span ("压盘"): evaluates true same-frame x position on frame 0!
  const mkAlignSpan = (x, to) => compileRig({
    frames: 2,
    entities: [box('desk', 0, 100, 200, 20), box('press', 20, 85, 20, 10), box('body', x, 90, 20, 10), box('slot', to, 100, 20, 10)],
    relations: [
      { id: 'load', type: 'span', axis: 'y', entity: 'body', mode: 'compress', startAnchor: 'press.bottom', endAnchor: 'desk.top' },
      { id: 'floor', type: 'align', axes: 'y', target: 'body.bottom', ref: 'desk.top' },
      { id: 'ax', type: 'align', axes: 'x', target: 'body.center', ref: 'slot.center' },
    ],
  });
  approx(mkAlignSpan(20, 100)(0).entities.body.h, 10);
  approx(mkAlignSpan(100, 20)(0).entities.body.h, 5);

  // 6. minScale vs non-penetration ("最小尺寸"): gap < minDim throws C2V_INFEASIBLE unless allowPenetration!
  const mkMinScale = (pressY) => compileRig({
    frames: 4,
    entities: [box('desk', 0, 100, 200, 20), box('press', 20, pressY, 40, 10), box('body', 20, 0, 40, 100)],
    relations: [
      { id: 'floor', type: 'align', axes: 'y', target: 'body.bottom', ref: 'desk.top' },
      { id: 'load', type: 'span', axis: 'y', entity: 'body', mode: 'compress', minScale: 0.3, startAnchor: 'press.bottom', endAnchor: 'desk.top' },
    ],
  });
  approx(mkMinScale(60)(0).entities.body.h, 30); // gap = 100 - 70 = 30 == minDim -> OK
  assert.throws(() => mkMinScale(61), e => e.code === 'C2V_INFEASIBLE'); // gap = 29 < 30 -> INFEASIBLE

  // 7. Relative w/h driver ("相对尺寸"): persists cleanly as 10 -> 20 -> 30 -> 30!
  const relW = compileRig({
    frames: 4, entities: [box('a', 0, 0, 10, 10)],
    events: [{ id: 'e0', at: 0 }],
    drivers: [{ id: 'dw', target: 'a.w', startEvent: 'e0', relative: true, keys: [[0, 0], [2, 20]] }],
  });
  assert.deepEqual([0, 1, 2, 3].map(f => relW(f).entities.a.w), [10, 20, 30, 30]);

  // 8. Event-resolved inverted/empty when window ("事件时窗") rejected!
  assert.throws(() => compileRig({
    frames: 6, entities: [box('a', 0), box('b', 20)],
    events: [{ id: 'e4', at: 4 }, { id: 'e1', at: 1 }],
    relations: [{ id: 'r', type: 'align', target: 'a.left', ref: 'b.left', axes: 'x', when: ['e4', 'e1'] }],
  }), e => e.code === 'C2V_RIG_SCHEMA');

  // 9. Same-frame size/rotation + anchor-target driver AND stopEvent "hit+0" + stopEvent with when:[..., stopEvent] + spring when!
  const dynTarget = compileRig({
    frames: 3, entities: [box('a', 0, 0, 10, 10), box('t', 100, 0, 10, 10)],
    drivers: [
      { id: 'dw', target: 'a.w', keys: [[0, 10], [1, 30], [2, 10]] },
      { id: 'dr', target: 'a.rotation', keys: [[0, 0], [1, 0], [2, 90]] },
      { id: 'dx', target: 'a.x', keys: [[0, 0], [1, { to: 't.left', selfAnchor: 'right' }], [2, { to: 't.left', selfAnchor: 'right' }]] },
    ],
  });
  approx(dynTarget(1).entities.a.anchors.right.x, 100);
  approx(dynTarget(2).entities.a.anchors.right.x, 100);

  // stopEvent "hit+0" behaves identically to "hit", and when:[0, "hit"] still commits contact plane on hit frame!
  const stopZero = compileRig({
    frames: 5, entities: [box('a', 0), box('b', 30)],
    events: [hit('hit', 'b', 2)],
    drivers: [
      { id: 'dx', target: 'a.x', keys: [[0, 0], [1, 27], [4, 80]], stopEvent: 'hit+0', when: [0, 'hit+0'] },
      { id: 'sp', kind: 'damped_spring', target: 'a.h', startEvent: 'hit', amp: 5, freqHz: 2, decay: 0, when: ['hit', 3] },
    ],
  });
  approx(stopZero(1).entities.a.anchors.right.x, 30);
  approx(stopZero(2).entities.a.anchors.right.x, 30);
  approx(stopZero(4).entities.a.h, 10); // damped_spring stopped respecting when:[hit, 3]
});

test('v3 Field Bugs: normal->localMotion reset, attached-child on_contact parent clamp, and default enter-attach jump guard', () => {
  const box = (id, x, y = 0, w = 20, h = 20) => ({ id, x, y, rest: { w, h } });

  // 1. normal attach -> localMotion:true MUST reset local offset to (0,0,0) instead of adding world coords twice!
  const enterLocal = compileRig({
    fps: 30, frames: 8,
    entities: [box('body', 500, 300, 100, 80), box('paw', 600, 360, 20, 20)],
    drivers: [
      { id: 'tuck', target: 'paw.x', startEvent: 'e_tuck', relative: true, keys: [[0, 0], [3, -15]], when: ['e_tuck', 8] },
    ],
    events: [{ id: 'e_tuck', at: 4 }],
    relations: [
      { id: 'r_pre', type: 'attach', child: 'paw', parent: 'body', childAnchor: 'bottomLeft', parentAnchor: 'bottomRight', when: [0, 'e_tuck'] },
      { id: 'r_tuck', type: 'attach', child: 'paw', parent: 'body', childAnchor: 'bottomLeft', parentAnchor: 'bottomRight', localMotion: true, when: ['e_tuck', 8], maxJump: 1 },
    ],
  });
  approx(enterLocal(3).entities.paw.x, 600);
  approx(enterLocal(4).entities.paw.x, 600); // 0.00 px jump (not 1200!)
  approx(enterLocal(7).entities.paw.x, 585); // tucked -15 px smoothly

  // 2. on_contact referencing attached child (paw.right vs target.left) clamps parent body's stopEvent driver to 0.00 px!
  const childContact = compileRig({
    fps: 30, frames: 6,
    entities: [box('body', 0, 0, 100, 50), box('paw', 100, 30, 20, 20), box('target', 147, 0, 50, 50)],
    events: [{ id: 'e_hit', on_contact: { a: 'paw.right', b: 'target.left', axis: 'x', tolerance: 2 } }],
    drivers: [
      { id: 'glide', target: 'body.x', keys: [[0, 0], [5, 100]], stopEvent: 'e_hit' }, // 20px/frame -> overshoots 147 at f=2 (paw.right=160)
    ],
    relations: [
      { id: 'r_paw', type: 'attach', child: 'paw', parent: 'body', childAnchor: 'bottomLeft', parentAnchor: 'bottomRight' },
    ],
  });
  assert.equal(childContact.events.e_hit, 2);
  approx(childContact(2).entities.paw.anchors.right.x, 147); // clamped cleanly from 160 back to exact 147!
  approx(childContact(2).entities.body.x, 27);
  approx(childContact(5).entities.paw.anchors.right.x, 147);

  // 3. Default enter-attach jump guard catches visible free->attach teleport even when maxJump is omitted!
  assert.throws(() => compileRig({
    fps: 30, frames: 6,
    entities: [box('tray', 200, 100, 60, 10), box('item', 100, 80, 40, 20)],
    relations: [
      { id: 'r_pick', type: 'attach', child: 'item', parent: 'tray', childAnchor: 'bottom', parentAnchor: 'top', when: [3, 6] },
    ],
  }), e => e.code === 'C2V_HANDOFF_JUMP');

  // Invisible prop spawning directly into attach at f=3 is NOT falsely rejected
  const spawnAttach = compileRig({
    fps: 30, frames: 6,
    entities: [box('tray', 200, 100, 60, 10), { ...box('fx', 0, 0, 10, 10), visible: false }],
    relations: [
      { id: 'r_fx', type: 'attach', child: 'fx', parent: 'tray', childAnchor: 'center', parentAnchor: 'center', when: [3, 6] },
    ],
    stateChanges: [{ target: 'fx', at: 3, visible: true }],
  });
  approx(spawnAttach(3).entities.fx.anchors.center.x, 230);

  // 4. Expired on_contact search window fails fast with C2V_UNTRIGGERED_EVENT instead of downstream C2V_OVERCONSTRAINED!
  assert.throws(() => compileRig({
    fps: 30, frames: 12,
    entities: [box('disk', 500, 0, 20, 10), box('body', 0, 80, 20, 20), box('table', 0, 100, 200, 20), box('tray', 0, 100, 40, 10)],
    events: [{ id: 'e_hit', on_contact: { a: 'disk.bottom', b: 'body.top', axis: 'y', when: [0, 4] } }],
    relations: [
      { id: 'r_floor', type: 'align', target: 'body.bottom', ref: 'table.top', axes: 'y', when: [0, 'e_hit'] },
      { id: 'r_tray', type: 'attach', child: 'body', parent: 'tray', childAnchor: 'bottom', parentAnchor: 'top', when: [8, 12] },
    ],
  }), e => e.code === 'C2V_UNTRIGGERED_EVENT' && e.detail.event === 'e_hit');

  // 5. Easing extensions (easeIn, easeOut, and per-segment 3-tuple easing) without new primitives
  const eased = compileRig({
    fps: 30, frames: 21,
    entities: [box('a', 0, 0), box('b', 0, 0), box('c', 0, 0)],
    drivers: [
      { id: 'in_d', target: 'a.x', easing: 'easeIn', keys: [[0, 0], [10, 100]] },
      { id: 'out_d', target: 'b.x', easing: 'easeOut', keys: [[0, 0], [10, 100]] },
      { id: 'seg_d', target: 'c.x', easing: 'linear', keys: [[0, 0], [10, 100, 'easeOut'], [20, 0, 'easeIn']] },
    ],
  });
  approx(eased(5).entities.a.x, 25);  // quadratic easeIn: 0.5^2 = 0.25
  approx(eased(5).entities.b.x, 75);  // quadratic easeOut: 1 - 0.5^2 = 0.75
  approx(eased(5).entities.c.x, 75);  // segment 0->10 uses easeOut
  approx(eased(15).entities.c.x, 75); // segment 10->20 uses easeIn: 100 + (-100)*0.25 = 75
  assert.throws(() => compileRig({
    fps: 30, frames: 5, entities: [box('a', 0)],
    drivers: [{ id: 'bad', target: 'a.x', easing: 'bounce', keys: [[0, 0], [4, 10]] }],
  }), e => e.code === 'C2V_RIG_SCHEMA');
  assert.throws(() => compileRig({
    fps: 30, frames: 5, entities: [box('a', 0)],
    drivers: [{ id: 'bad2', target: 'a.x', keys: [[0, 0], [4, 10, 'cubic']] }],
  }), e => e.code === 'C2V_RIG_SCHEMA');

  // 6. W0303 Field Bug: localMotion:true at f=0 MUST start local delta at (0,0,0) regardless of world e.x/e.y
  //    so a 1-axis delayed tremor driver (only y on [3,6)) NEVER adds world x=450 as a local offset!
  const oneAxisTremor = compileRig({
    fps: 30, frames: 8,
    entities: [box('legs', 458, 720, 44, 110), box('torso', 450, 615, 60, 105)],
    drivers: [
      { id: 'walk', target: 'legs.x', keys: [[0, 458], [7, 528]] },
      { id: 'tremor', target: 'torso.y', keys: [[3, 0], [4, -3], [5, 0]], when: [3, 6] },
    ],
    relations: [
      { id: 'att', type: 'attach', child: 'torso', parent: 'legs', childAnchor: 'bottom', parentAnchor: 'top', localMotion: true },
    ],
  });
  approx(oneAxisTremor(0).entities.torso.anchors.bottom.x, oneAxisTremor(0).entities.legs.anchors.top.x);
  approx(oneAxisTremor(0).entities.torso.anchors.bottom.y, oneAxisTremor(0).entities.legs.anchors.top.y);
  approx(oneAxisTremor(4).entities.torso.anchors.bottom.x, oneAxisTremor(4).entities.legs.anchors.top.x);
  approx(oneAxisTremor(4).entities.torso.anchors.bottom.y, oneAxisTremor(4).entities.legs.anchors.top.y - 3);
  approx(oneAxisTremor(7).entities.torso.anchors.bottom.x, oneAxisTremor(7).entities.legs.anchors.top.x);
});

test('L2->L3 Interface Closure: derived 1st-order kinematics (vx, vy, speed) & summarizeRigForWriter extractedParts contract', () => {
  const box = (id, x, y = 0, w = 20, h = 20, anchors) => ({ id, x, y, rest: { w, h }, ...(anchors ? { anchors } : {}) });

  // 1. Derived vx, vy, speed (frame 0 forward diff, mid-walk exact velocity, stopped exact 0, single-frame safe 0)
  const walkRig = compileRig({
    fps: 30, frames: 10,
    entities: [box('A.legs', 100, 700, 40, 100), box('still', 0, 0, 10, 10)],
    drivers: [
      { id: 'w', target: 'A.legs.x', keys: [[0, 100], [5, 115], [9, 115]] }, // +3 px/frame on [0..5], 0 on [6..9]
    ],
  });
  approx(walkRig(0).entities['A.legs'].vx, 3);
  approx(walkRig(0).entities['A.legs'].vy, 0);
  approx(walkRig(0).entities['A.legs'].speed, 3);
  approx(walkRig(3).entities['A.legs'].vx, 3);
  approx(walkRig(6).entities['A.legs'].vx, 0);
  approx(walkRig(6).entities['A.legs'].speed, 0);
  approx(walkRig(0).entities.still.speed, 0);

  const singleF = compileRig({ fps: 30, frames: 1, entities: [box('a', 10, 20)] });
  assert.deepEqual([singleF(0).entities.a.vx, singleF(0).entities.a.vy, singleF(0).entities.a.speed], [0, 0, 0]);

  // 2. summarizeRigForWriter: deduplicates reach limbs, preserves exact custom anchors, derives extractedParts cleanly
  const spec = {
    fps: 30, frames: 4,
    entities: [
      box('table', 0, 800, 1920, 200),
      box('T.legs', 400, 680, 40, 120),
      box('T.torso', 395, 540, 50, 140, { shoulder: { u: 0.65, v: 0.25 }, bagMount: { u: 0.1, v: 0.45 } }),
      box('T.right_arm', 420, 580, 12, 100), // also declared as reach limb -> MUST be deduplicated out of entities!
      box('T.right_hand', 460, 640, 18, 18, { gripCenter: { u: 0.5, v: 0.5 } }),
      box('BAG_T', 350, 560, 50, 80),
    ],
    relations: [
      { id: 'r_t', type: 'attach', child: 'T.torso', parent: 'T.legs', childAnchor: 'bottom', parentAnchor: 'top' },
      { id: 'r_b', type: 'attach', child: 'BAG_T', parent: 'T.torso', childAnchor: 'right', parentAnchor: 'bagMount' },
      { id: 'r_h', type: 'attach', child: 'T.right_hand', parent: 'T.torso', childAnchor: 'center', parentAnchor: 'shoulder', offset: [30, 50], localMotion: true },
      { id: 'ik_a', type: 'reach', limb: 'T.right_arm', rootAnchor: 'T.torso.shoulder', targetAnchor: 'T.right_hand.gripCenter', L1: 50, L2: 50, bend: 'down' },
    ],
  };
  const compiled = compileRig(spec);
  const summary = summarizeRigForWriter(spec, compiled);
  assert.deepEqual(summary.standaloneEntities, ['table', 'BAG_T']);
  assert.deepEqual(summary.multiPartGroups.T.sort(), ['T.legs', 'T.right_arm', 'T.right_hand', 'T.torso']);
  assert.ok(!summary.entities.some(e => e.id === 'T.right_arm'), 'reach limb must not be duplicated in entities');
  assert.equal(summary.reachLimbs.length, 1);
  assert.equal(summary.reachLimbs[0].id, 'T.right_arm');
  const torsoSum = summary.entities.find(e => e.id === 'T.torso');
  assert.deepEqual(torsoSum.anchors.shoulder, { u: 0.65, v: 0.25 });
  assert.ok(torsoSum.extractedParts.includes('BAG_T'));
  assert.ok(torsoSum.extractedParts.includes('T.right_arm'));
  assert.ok(torsoSum.extractedParts.includes('T.right_hand'));
  assert.ok(torsoSum.extractedParts.includes('T.legs'));
  const handSum = summary.entities.find(e => e.id === 'T.right_hand');
  assert.deepEqual(handSum.extractedParts, []);
});

// Helper to load real read-only historical artifacts for offline zero-false-kill & mutation testing
const loadArtifactJson = (rel) => JSON.parse(readFileSync(new URL(`../../artifacts/${rel}`, import.meta.url), 'utf8'));

test('L1 Form Revision: rules recovery, beat-scoped known & choices unused checks, global known review, optional events mechanical gate', () => {
  const mkBrief = (requirements) => ({
    task_id: 'l1-rev-test',
    brief: 'A soft clamp pulls chestnut forepaw, then releases it. Keep flat studio tone.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [4, 8], frame_count: 180, audio_required: false, video_format: 'MP4' },
    assets: [],
    ...(requirements !== undefined ? { requirements } : {}),
  });

  const reqRule = [{ id: 'R_clamp_vis', rule: { type: 'visible_interval', id: 'clamp', start: 0, end: 90, tolerance: 2 } }];
  const briefWithRules = mkBrief(reqRule);
  const sbReq = storyboardRequest(briefWithRules);
  assert.match(sbReq.fieldGuide.rules, /R_clamp_vis/);

  const baseSb = {
    briefHash: sbReq.briefHash,
    analysis: {
      known: [
        { id: 'K_pull', quote: 'A soft clamp pulls chestnut forepaw', scope: 'beat' },
        { id: 'K_rel', quote: 'then releases it' }, // omitted scope defaults to beat-scoped -> MUST be referenced
        { id: 'K_tone', quote: 'Keep flat studio tone.', scope: 'global' },
      ],
      assets: [],
      missing: [],
      choices: [{ id: 'C_pace', question: 'Pacing', decision: 'Hold before release', why: 'Clear timing' }],
    },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: {
      principle: 'Clean matte staging',
      avoid: 'Harsh glossy plastic highlights',
      accent: '#E88B4D',
      techniques: [{ id: 'T1', method: 'Hold pause', effect: 'Clear readability' }],
    },
    concept: 'Pull and release',
    beats: [
      {
        id: 'B1', start: 0, end: 90,
        before: 'a', focus: 'b', cue: 'c', after: 'd',
        action: '软夹 @clamp 夹住 @chestnut 的 @chestnut.paw 拉长 @chestnut.body 。',
        copy: '',
        present: ['table', 'chestnut', 'clamp'],
        techniques: ['T1'],
        known: ['K_pull'],
        choices: ['C_pace'],
        rules: ['R_clamp_vis'],
        events: [
          { id: 'ev_pull', participants: ['clamp', 'chestnut.paw', 'chestnut.body'], source: ['K_pull', 'R_clamp_vis'], summary: 'Clamp grips paw and stretches body' },
          { id: 'ev_hold', participants: ['clamp', 'chestnut.paw'], after: 'ev_pull', source: ['C_pace'], summary: 'Hold stretched state briefly' },
        ],
      },
      {
        id: 'B2', start: 90, end: 180,
        before: 'a', focus: 'b', cue: 'c', after: 'd',
        action: '软夹撤出， @chestnut 的 @chestnut.body 在 @table 上回弹恢复。',
        copy: '',
        present: ['table', 'chestnut'],
        techniques: ['T1'],
        known: ['K_rel'],
        choices: [],
        rules: [],
        events: [
          { id: 'ev_recover', participants: ['chestnut.body'], after: ['ev_hold'], source: ['K_rel'], summary: 'Chestnut rebounds to rest' },
        ],
      },
    ],
  };

  // 1. Valid storyboard passes & surfaces global known for review
  const res = checkStoryboard(briefWithRules, baseSb);
  assert.equal(res.events.length, 3);
  assert.deepEqual(res.globalKnownForReview, [{ id: 'K_tone', quote: 'Keep flat studio tone.' }]);
  assert.deepEqual(res.rules, ['R_clamp_vis']);

  // 2. rules checks: missing rule, undeclared rule, invalid non-ID sentence
  const missRule = structuredClone(baseSb);
  missRule.beats[0].rules = [];
  assert.throws(() => checkStoryboard(briefWithRules, missRule),
    e => e.code === 'C2V_STORYBOARD_REF' && e.problems.some(p => p.field === 'rules' && p.kind === 'unused' && p.id === 'R_clamp_vis'));

  const undRule = structuredClone(baseSb);
  undRule.beats[0].rules.push('R_invented');
  assert.throws(() => checkStoryboard(briefWithRules, undRule),
    e => e.code === 'C2V_STORYBOARD_REF' && e.problems.some(p => p.field === 'rules' && p.kind === 'undeclared' && p.id === 'R_invented'));

  const badRule = structuredClone(baseSb);
  badRule.beats[0].rules.push('Never show real animals');
  assert.throws(() => checkStoryboard(briefWithRules, badRule),
    e => e.code === 'C2V_STORYBOARD_REF' && e.problems.some(p => p.field === 'rules' && p.kind === 'invalid'));

  // Empty brief.requirements requires empty beats[].rules
  const openBrief = mkBrief([]);
  const openSb = structuredClone(baseSb);
  openSb.briefHash = storyboardRequest(openBrief).briefHash;
  openSb.beats[0].events[0].source = ['K_pull'];
  assert.throws(() => checkStoryboard(openBrief, openSb),
    e => e.code === 'C2V_STORYBOARD_REF' && e.problems.some(p => p.field === 'rules' && p.kind === 'undeclared' && p.id === 'R_clamp_vis'));
  openSb.beats[0].rules = [];
  assert.ok(checkStoryboard(openBrief, openSb));

  // 3. Unused known (beat-scoped and omitted-scope) and unused choices are rejected
  const unusedKnown = structuredClone(baseSb);
  unusedKnown.beats[1].known = [];
  assert.throws(() => checkStoryboard(briefWithRules, unusedKnown),
    e => e.code === 'C2V_STORYBOARD_REF' && e.problems.some(p => p.field === 'known' && p.kind === 'unused' && p.id === 'K_rel'));

  const unusedChoice = structuredClone(baseSb);
  unusedChoice.beats[0].choices = [];
  assert.throws(() => checkStoryboard(briefWithRules, unusedChoice),
    e => e.code === 'C2V_STORYBOARD_REF' && e.problems.some(p => p.field === 'choices' && p.kind === 'unused' && p.id === 'C_pace'));

  // 4. Optional events mechanical-only hard rejects: kind forbidden, unknown source/participant/after, duplicate ID, offstage participant, after cycle
  const withKind = structuredClone(baseSb);
  withKind.beats[0].events[0].kind = 'interaction';
  assert.throws(() => checkStoryboard(briefWithRules, withKind), e => e.code === 'C2V_STORYBOARD_SCHEMA');

  const badSource = structuredClone(baseSb);
  badSource.beats[0].events[0].source = ['K_unknown'];
  assert.throws(() => checkStoryboard(briefWithRules, badSource), e => e.code === 'C2V_STORYBOARD_EVENT' && e.detail.kind === 'unknown_source');

  const badPart = structuredClone(baseSb);
  badPart.beats[0].events[0].participants.push('chestnut.tail');
  assert.throws(() => checkStoryboard(briefWithRules, badPart), e => e.code === 'C2V_STORYBOARD_EVENT' && e.detail.kind === 'unknown_participant');

  const offstagePart = structuredClone(baseSb);
  offstagePart.beats[1].events[0].participants.push('clamp');
  assert.throws(() => checkStoryboard(briefWithRules, offstagePart), e => e.code === 'C2V_STORYBOARD_PRESENCE' && e.detail.kind === 'offstage_participant');

  const dupEv = structuredClone(baseSb);
  dupEv.beats[1].events[0].id = 'ev_pull';
  assert.throws(() => checkStoryboard(briefWithRules, dupEv), e => e.code === 'C2V_STORYBOARD_DUP' && e.detail.kind === 'event');

  const badAfter = structuredClone(baseSb);
  badAfter.beats[0].events[1].after = 'ev_missing';
  assert.throws(() => checkStoryboard(briefWithRules, badAfter), e => e.code === 'C2V_STORYBOARD_EVENT' && e.detail.kind === 'unknown_after');

  const cycleAfter = structuredClone(baseSb);
  cycleAfter.beats[0].events[0].after = 'ev_recover';
  assert.throws(() => checkStoryboard(briefWithRules, cycleAfter), e => e.code === 'C2V_STORYBOARD_CYCLE' && e.detail.cycle.length >= 3);

  const selfCycle = structuredClone(baseSb);
  selfCycle.beats[0].events[0].after = 'ev_pull';
  assert.throws(() => checkStoryboard(briefWithRules, selfCycle), e => e.code === 'C2V_STORYBOARD_CYCLE');

  // 5. No 1-4 cap on events per beat (6 events in one beat accepted cleanly)
  const manyEvents = structuredClone(baseSb);
  manyEvents.beats[0].events = Array.from({ length: 6 }, (_, i) => ({
    id: `ev_step_${i}`,
    participants: ['clamp', 'chestnut.paw'],
    ...(i > 0 ? { after: `ev_step_${i - 1}` } : {}),
    source: ['K_pull'],
    summary: `Step ${i}`,
  }));
  manyEvents.beats[1].events = [];
  assert.equal(checkStoryboard(briefWithRules, manyEvents).events.length, 6);
});

test('compile.mjs traceability metadata: accepts optional realizes & unmanaged with bit-identical solving, rejects malformed entries', () => {
  const plainSpec = {
    fps: 30, frames: 20,
    entities: [
      { id: 'a', rest: { w: 20, h: 20 }, x: 0, y: 0 },
      { id: 'b', rest: { w: 20, h: 20 }, x: 50, y: 0 },
    ],
    events: [{ id: 'e_hit', on_contact: { a: 'a.right', b: 'b.left', axis: 'x', tolerance: 1 } }],
    drivers: [{ id: 'd_a', target: 'a.x', keys: [[0, 0], [10, 60]], stopEvent: 'e_hit' }],
    relations: [{ id: 'r_y', type: 'align', target: 'a.bottom', ref: 'b.bottom', axes: 'y' }],
    stateChanges: [{ target: 'b', at: 'e_hit', state: 'bumped' }],
  };
  const annotatedSpec = structuredClone(plainSpec);
  annotatedSpec.events[0].realizes = ['ev_bump'];
  annotatedSpec.drivers[0].realizes = ['ev_bump'];
  annotatedSpec.relations[0].realizes = ['ev_ground'];
  annotatedSpec.stateChanges[0].realizes = ['ev_bump'];
  annotatedSpec.unmanaged = [{ event: 'ev_gaze', reason: 'Pure visual glance without 2D constraint' }];

  const r1 = compileRig(plainSpec);
  const r2 = compileRig(annotatedSpec);
  assert.deepEqual(r1.events, r2.events);
  for (let f = 0; f < 20; f++) {
    assert.deepEqual(r1(f).entities, r2(f).entities);
  }

  // Malformed realizes & unmanaged rejected with C2V_RIG_SCHEMA
  const badRealizes = structuredClone(plainSpec);
  badRealizes.events[0].realizes = 'ev_bump';
  assert.throws(() => compileRig(badRealizes), e => e.code === 'C2V_RIG_SCHEMA');

  const dupRealizes = structuredClone(plainSpec);
  dupRealizes.relations[0].realizes = ['ev_a', 'ev_a'];
  assert.throws(() => compileRig(dupRealizes), e => e.code === 'C2V_RIG_SCHEMA');

  const badUnmanaged = structuredClone(plainSpec);
  badUnmanaged.unmanaged = [{ event: 'ev_x', reason: '   ' }];
  assert.throws(() => compileRig(badUnmanaged), e => e.code === 'C2V_RIG_SCHEMA');

  const dupUnmanaged = structuredClone(plainSpec);
  dupUnmanaged.unmanaged = [{ event: 'ev_x', reason: 'a' }, { event: 'ev_x', reason: 'b' }];
  assert.throws(() => compileRig(dupUnmanaged), e => e.code === 'C2V_RIG_SCHEMA');
});

test('P0-5 Positive Suite (0 false kills): real W0049 v6, real W0303 v2 (F1 hidden attach), Draft §5 3-person handholding (off-L1 helpers), boundary release, straight-slope {to}', () => {
  // --- Positive 1 & 2: Real W0049 v6 original artifact (raw + annotated with realistic L1 events incl. 6 events in B07) ---
  const w0049Brief = loadArtifactJson('g0-recheck-sample-20261221-1Dwf5Mg5/W0049/brief.json');
  const w0049SbRaw = loadArtifactJson('rig-l1-l2-w0049-v6-20261223/storyboard.json');
  const w0049RigRaw = loadArtifactJson('rig-l1-l2-w0049-v6-20261223/rig-plan.json');

  checkStoryboard(w0049Brief, w0049SbRaw);
  const w0049CompiledRaw = compileRig(w0049RigRaw);
  const w0049AuditRaw = auditRigAgainstStoryboard(w0049SbRaw, w0049RigRaw, w0049CompiledRaw);
  assert.equal(w0049AuditRaw.ok, true);
  assert.equal(w0049AuditRaw.diagnosticScope, 'l1-l2-consistency-only');
  assert.deepEqual(w0049AuditRaw.offstageLingering, []);
  assert.deepEqual(w0049AuditRaw.missingPresence, []);
  assert.deepEqual(w0049AuditRaw.offstageDependencies, []);
  assert.deepEqual(w0049AuditRaw.orphanContacts, []);
  assert.equal(w0049AuditRaw.globalKnownForReview.length, 9);

  // Annotated W0049 v6 (in-memory only): realistic L1 events (B07 has 6 coupling events -> tests no 1-4 cap!)
  const w0049Sb = structuredClone(w0049SbRaw);
  const w0049Rig = structuredClone(w0049RigRaw);
  const beatOf = (sb, id) => sb.beats.find(b => b.id === id);
  beatOf(w0049Sb, 'B02_stretch_pull').events = [
    { id: 'ev_stretch_pull', participants: ['clamp', 'chestnut.paw', 'chestnut.body'], source: ['K_stretch', 'K_tools'], summary: 'Soft clamp pulls chestnut forepaw stretching body' },
  ];
  beatOf(w0049Sb, 'B03_stretch_recover').events = [
    { id: 'ev_stretch_release', participants: ['clamp', 'chestnut.paw', 'chestnut.body'], after: 'ev_stretch_pull', source: ['K_stretch', 'K_damping'], summary: 'Clamp releases paw and chestnut rebounds' },
  ];
  beatOf(w0049Sb, 'B04_compress_press').events = [
    { id: 'ev_compress_press', participants: ['disk', 'cream.body'], source: ['K_compress', 'K_tools'], summary: 'Disk presses cream flat' },
  ];
  beatOf(w0049Sb, 'B05_compress_recover').events = [
    { id: 'ev_compress_release', participants: ['disk', 'cream.body'], after: 'ev_compress_press', source: ['K_compress', 'K_damping'], summary: 'Disk lifts away and cream springs upward' },
  ];
  beatOf(w0049Sb, 'B06_collision_chain').events = [
    { id: 'ev_ramp_slide', participants: ['chestnut.body', 'ramp'], source: ['K_collide'], summary: 'Chestnut slides off inclined ramp' },
    { id: 'ev_hit_gray', participants: ['chestnut.body', 'graybrown.body'], after: 'ev_ramp_slide', source: ['K_collide', 'K_wide_collision'], summary: 'Chestnut collides with graybrown' },
    { id: 'ev_hit_orange', participants: ['graybrown.body', 'orange.body'], after: 'ev_hit_gray', source: ['K_collide', 'K_wide_collision'], summary: 'Graybrown bumps orange' },
  ];
  beatOf(w0049Sb, 'B07_stack_assemble').events = [
    { id: 'ev_tray_pick_ch', participants: ['tray', 'chestnut.body'], source: ['K_tray', 'C_stack_order'], summary: 'Tray picks chestnut' },
    { id: 'ev_seat_ch_cr', participants: ['chestnut.body', 'cream.body'], after: 'ev_tray_pick_ch', source: ['K_stack', 'K_tower_phys'], summary: 'Chestnut seats onto cream' },
    { id: 'ev_tray_pick_gb', participants: ['tray', 'graybrown.body'], after: 'ev_seat_ch_cr', source: ['K_tray', 'C_stack_order'], summary: 'Tray picks graybrown' },
    { id: 'ev_seat_gb_ch', participants: ['graybrown.body', 'chestnut.body'], after: 'ev_tray_pick_gb', source: ['K_stack', 'K_tower_phys'], summary: 'Graybrown seats onto chestnut' },
    { id: 'ev_tray_pick_or', participants: ['tray', 'orange.body'], after: 'ev_seat_gb_ch', source: ['K_tray', 'C_stack_order'], summary: 'Tray picks orange' },
    { id: 'ev_seat_or_gb', participants: ['orange.body', 'graybrown.body'], after: 'ev_tray_pick_or', source: ['K_stack', 'K_tower_phys'], summary: 'Orange seats onto graybrown' },
  ];
  beatOf(w0049Sb, 'B08_tower_hold').events = [
    { id: 'ev_tower_hold', participants: ['cream.body', 'chestnut.body', 'graybrown.body', 'orange.body'], after: 'ev_seat_or_gb', source: ['K_ending_hold'], summary: 'Four-tier tower holds stable and relaxes' },
  ];

  const tagById = (arr, id, evId) => { const x = arr.find(i => i.id === id); x.realizes = [...(x.realizes ?? []), evId]; };
  tagById(w0049Rig.events, 'e_clamp_grab', 'ev_stretch_pull');
  tagById(w0049Rig.relations, 'r_paw_in_clamp', 'ev_stretch_pull');
  tagById(w0049Rig.relations, 'r_stretch_body', 'ev_stretch_pull');
  tagById(w0049Rig.events, 'e_clamp_release', 'ev_stretch_release');
  tagById(w0049Rig.events, 'e_body_stretch_release', 'ev_stretch_release');
  tagById(w0049Rig.drivers, 's_chestnut_stretch_w', 'ev_stretch_release');
  tagById(w0049Rig.events, 'e_disk_touch', 'ev_compress_press');
  tagById(w0049Rig.relations, 'r_compress_cream', 'ev_compress_press');
  tagById(w0049Rig.events, 'e_cream_release', 'ev_compress_release');
  tagById(w0049Rig.drivers, 's_cream_rebound_h', 'ev_compress_release');
  tagById(w0049Rig.events, 'e_hit_gray', 'ev_hit_gray');
  tagById(w0049Rig.events, 'e_hit_orange', 'ev_hit_orange');
  tagById(w0049Rig.relations, 'r_chestnut_on_tray', 'ev_tray_pick_ch');
  tagById(w0049Rig.relations, 'r_align_chestnut_on_cream', 'ev_seat_ch_cr');
  tagById(w0049Rig.relations, 'r_gray_on_tray', 'ev_tray_pick_gb');
  tagById(w0049Rig.relations, 'r_align_gray_on_chestnut', 'ev_seat_gb_ch');
  tagById(w0049Rig.relations, 'r_orange_on_tray', 'ev_tray_pick_or');
  tagById(w0049Rig.relations, 'r_align_orange_on_gray', 'ev_seat_or_gb');
  // B08 relief stateChanges realize ev_tower_hold
  w0049Rig.stateChanges.find(sc => sc.target === 'cream.body' && sc.state === 'relieved').realizes = ['ev_tower_hold'];
  // Honest unmanaged declaration for v6's absolute-keyframe ramp slide
  w0049Rig.unmanaged = [{ event: 'ev_ramp_slide', reason: 'v6 used absolute keyframes without ramp anchor coupling' }];

  checkStoryboard(w0049Brief, w0049Sb);
  const w0049Audit = auditRigAgainstStoryboard(w0049Sb, w0049Rig, compileRig(w0049Rig));
  assert.equal(w0049Audit.offstageDependencies.length, 0);
  assert.equal(w0049Audit.eventCoverage.managed.length, 13);
  assert.equal(w0049Audit.eventCoverage.consistentCount, 13);
  assert.equal(w0049Audit.eventCoverage.inconsistentCount, 0);
  assert.equal(w0049Audit.eventCoverage.declaredUnmanaged.length, 1);
  assert.equal(w0049Audit.eventCoverage.silentUnmanaged.length, 0);
  // Multi-subject unmanaged event (ramp slide) is surfaced for P1 review
  assert.ok(w0049Audit.eventCoverage.multiSubjectUnmanagedForReview.some(x => x.id === 'ev_ramp_slide'));
  for (const m of w0049Audit.eventCoverage.managed) {
    assert.equal(m.consistent, true, `W0049 managed ${m.id} must be consistent (issues: ${m.issues})`);
    assert.deepEqual(m.issues, []);
    assert.equal(m.connected, true, `W0049 managed ${m.id} must be connected`);
    assert.equal(m.partConnected, true, `W0049 managed ${m.id} must be partConnected`);
    assert.deepEqual(m.viaHelpers, []);
    assert.equal(m.inBeatWindow, true, `W0049 managed ${m.id} must be inBeatWindow`);
    assert.equal(m.proximity.ok, true, `W0049 managed ${m.id} must satisfy proximity (got ${m.proximity.minDistancePx})`);
    assert.equal(m.carryingShortcutSuspect, false, `W0049 managed ${m.id} must not false-flag carryingShortcut`);
    assert.deepEqual(m.outOfWindowRealizers, [], `W0049 managed ${m.id} outOfWindowRealizers`);
  }
  assert.equal(w0049Audit.eventCoverage.managed.find(m => m.id === 'ev_stretch_release').releaseDetected, true);
  assert.equal(w0049Audit.eventCoverage.managed.find(m => m.id === 'ev_compress_release').releaseDetected, true);
  // Every mapped afterCheck is 'ok'; only ev_hit_gray after unmanaged ev_ramp_slide is 'unverified'
  assert.ok(w0049Audit.afterChecks.every(a => a.status === 'ok' || (a.event === 'ev_hit_gray' && a.after === 'ev_ramp_slide' && a.status === 'unverified')));

  // --- Positive 3 & 4: Real W0303 v2 original artifact (proves F1 hidden after f=458 with attach_F1_at_mouth [407,720) has 0 false kills!) ---
  const w0303Brief = loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/brief.json');
  const w0303SbRaw = loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/storyboard.json');
  const w0303RigRaw = loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/rig-plan.json');

  checkStoryboard(w0303Brief, w0303SbRaw);
  const w0303CompiledRaw = compileRig(w0303RigRaw);
  const w0303AuditRaw = auditRigAgainstStoryboard(w0303SbRaw, w0303RigRaw, w0303CompiledRaw);
  assert.equal(w0303AuditRaw.ok, true);
  assert.deepEqual(w0303AuditRaw.offstageLingering, []);
  assert.deepEqual(w0303AuditRaw.missingPresence, []);
  assert.deepEqual(w0303AuditRaw.offstageDependencies, [], 'Hidden F1 staying attached to T.mouth after f=458 MUST NOT false-flag offstageDependencies!');
  assert.deepEqual(w0303AuditRaw.orphanContacts, []);

  // Annotated W0303 v2 (in-memory only): tests part-chain [T.right_arm, stick], S05a lower-after-bite1 (no frame-0 inversion!), F1 handoff & consumption
  const w0303Sb = structuredClone(w0303SbRaw);
  const w0303Rig = structuredClone(w0303RigRaw);
  beatOf(w0303Sb, 'S04b').events = [
    { id: 'ev_follow', participants: ['A', 'B', 'T'], source: ['K_FOLLOW_SMIRK'], summary: 'A and B quietly follow T along canteen path' },
  ];
  beatOf(w0303Sb, 'S05a').events = [
    { id: 'ev_bite1', participants: ['T.right_arm', 'T.mouth', 'stick', 'F1'], source: ['K_FIRST_BITE'], summary: 'T brings F1 to mouth and takes first bite leaving notch' },
    { id: 'ev_lower1', participants: ['T.right_hand', 'stick', 'F1'], after: 'ev_bite1', source: ['K_FIRST_BITE'], summary: 'T lowers stick with notched F1 still attached' },
  ];
  beatOf(w0303Sb, 'S06a').events = [
    { id: 'ev_bite2_handoff', participants: ['T.mouth', 'F1', 'stick', 'T.right_hand'], after: 'ev_lower1', source: ['K_SECOND_BITE'], summary: 'Second bite hands off F1 to mouth while stick withdraws 30px' },
    { id: 'ev_f1_consumed', participants: ['T.mouth', 'F1'], after: 'ev_bite2_handoff', source: ['K_SECOND_BITE'], summary: 'F1 finishes chewing and disappears leaving F2-F5' },
  ];

  tagById(w0303Rig.events, 'e_contact1', 'ev_bite1');
  tagById(w0303Rig.events, 'e_first_bite', 'ev_bite1');
  w0303Rig.stateChanges.find(sc => sc.target === 'F1' && sc.state === 'notched').realizes = ['ev_bite1'];
  tagById(w0303Rig.drivers, 'rh_x_lower1', 'ev_lower1');
  tagById(w0303Rig.drivers, 'rh_y_lower1', 'ev_lower1');
  tagById(w0303Rig.events, 'e_contact2', 'ev_bite2_handoff');
  tagById(w0303Rig.relations, 'attach_F1_at_mouth', 'ev_bite2_handoff');
  tagById(w0303Rig.drivers, 'rh_y_withdraw', 'ev_bite2_handoff');
  tagById(w0303Rig.events, 'e_chew_finish', 'ev_f1_consumed');
  w0303Rig.stateChanges.find(sc => sc.target === 'F1' && sc.state === 'consumed').realizes = ['ev_f1_consumed'];
  w0303Rig.unmanaged = [{ event: 'ev_follow', reason: 'Visual following along shared canteen_path without rigid cross-person coupling' }];

  checkStoryboard(w0303Brief, w0303Sb);
  const w0303Audit = auditRigAgainstStoryboard(w0303Sb, w0303Rig, compileRig(w0303Rig));
  assert.deepEqual(w0303Audit.offstageDependencies, []);
  assert.equal(w0303Audit.eventCoverage.managed.length, 4);
  assert.equal(w0303Audit.eventCoverage.consistentCount, 4);
  assert.equal(w0303Audit.eventCoverage.inconsistentCount, 0);
  assert.equal(w0303Audit.eventCoverage.declaredUnmanaged.length, 1);
  assert.equal(w0303Audit.eventCoverage.silentUnmanaged.length, 0);
  assert.ok(w0303Audit.eventCoverage.multiSubjectUnmanagedForReview.some(x => x.id === 'ev_follow'));
  for (const m of w0303Audit.eventCoverage.managed) {
    assert.equal(m.consistent, true, `W0303 managed ${m.id} consistent (issues: ${m.issues})`);
    assert.deepEqual(m.issues, []);
    assert.equal(m.connected, true, `W0303 managed ${m.id} connected`);
    assert.equal(m.partConnected, true, `W0303 managed ${m.id} partConnected (incl. T.right_arm->T.right_hand->stick!)`);
    assert.equal(m.inBeatWindow, true, `W0303 managed ${m.id} inBeatWindow`);
    assert.equal(m.proximity.ok, true, `W0303 managed ${m.id} proximity`);
    assert.equal(m.carryingShortcutSuspect, false, `W0303 managed ${m.id} no carrying shortcut false positive`);
  }
  assert.equal(w0303Audit.eventCoverage.managed.find(m => m.id === 'ev_bite1').hasCausalTrigger, true);
  // P0-3: ev_lower1 (260) after ev_bite1 (235) is 'ok', NOT falsely inverted from frame-0 attach!
  const lowerAfter = w0303Audit.afterChecks.find(a => a.event === 'ev_lower1' && a.after === 'ev_bite1');
  assert.equal(lowerAfter.status, 'ok');
  assert.equal(lowerAfter.prereqStart, 235);
  assert.equal(lowerAfter.eventStart, 260);
  assert.ok(w0303Audit.afterChecks.every(a => a.status === 'ok'));

  // --- Positive 5: Draft §5 Case 6 — Three people holding hands via off-L1 auxiliary entities hold_L / hold_R ---
  const handBrief = {
    task_id: 'w0448-hands',
    brief: 'Adult left, child, and adult right hold hands together on the ground.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [2, 4], frame_count: 90, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const handReq = storyboardRequest(handBrief);
  const handSb = {
    briefHash: handReq.briefHash,
    analysis: { known: [{ id: 'K_hold', quote: 'Adult left, child, and adult right hold hands together on the ground.', scope: 'beat' }], assets: [], missing: [], choices: [] },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#336699', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'Three-person hand holding',
    beats: [{
      id: 'B1', start: 0, end: 90, before: 'a', focus: 'b', cue: 'c', after: 'd',
      action: '在 @ground 上， @adultL 伸出 @adultL.right_arm 牵住 @child 的 @child.left_arm ，同时 @child 的 @child.right_arm 牵住 @adultR 的 @adultR.left_arm 。',
      copy: '',
      present: ['ground', 'adultL', 'child', 'adultR'],
      techniques: ['T1'],
      known: ['K_hold'],
      events: [
        { id: 'ev_hold_L', participants: ['adultL.right_arm', 'child.left_arm'], source: ['K_hold'], summary: 'Adult left holds child left hand' },
        { id: 'ev_hold_R', participants: ['child.right_arm', 'adultR.left_arm'], source: ['K_hold'], summary: 'Child holds adult right hand' },
      ],
    }],
  };
  checkStoryboard(handBrief, handSb);
  const handRig = {
    fps: 30, frames: 90,
    entities: [
      { id: 'ground', rest: { w: 1920, h: 100 }, x: 0, y: 980 },
      { id: 'adultL', rest: { w: 80, h: 240 }, x: 500, y: 740, anchors: { rShoulder: { u: 0.85, v: 0.25 } } },
      { id: 'child', rest: { w: 60, h: 170 }, x: 700, y: 810, anchors: { lShoulder: { u: 0.15, v: 0.25 }, rShoulder: { u: 0.85, v: 0.25 } } },
      { id: 'adultR', rest: { w: 80, h: 240 }, x: 880, y: 740, anchors: { lShoulder: { u: 0.15, v: 0.25 } } },
      // Off-L1 auxiliary hold anchors (NOT in L1 storyboard identity table!)
      { id: 'hold_L', rest: { w: 0, h: 0 }, x: 640, y: 840, visible: false },
      { id: 'hold_R', rest: { w: 0, h: 0 }, x: 820, y: 840, visible: false },
    ],
    relations: [
      { id: 'r_g_al', type: 'align', target: 'adultL.bottom', ref: 'ground.top', axes: 'y' },
      { id: 'r_g_ch', type: 'align', target: 'child.bottom', ref: 'ground.top', axes: 'y' },
      { id: 'r_g_ar', type: 'align', target: 'adultR.bottom', ref: 'ground.top', axes: 'y' },
      { id: 'ik_al_r', type: 'reach', limb: 'adultL.right_arm', rootAnchor: 'adultL.rShoulder', targetAnchor: 'hold_L.center', L1: 60, L2: 60, bend: 'down', realizes: ['ev_hold_L'] },
      { id: 'ik_ch_l', type: 'reach', limb: 'child.left_arm', rootAnchor: 'child.lShoulder', targetAnchor: 'hold_L.center', L1: 50, L2: 50, bend: 'down', realizes: ['ev_hold_L'] },
      { id: 'ik_ch_r', type: 'reach', limb: 'child.right_arm', rootAnchor: 'child.rShoulder', targetAnchor: 'hold_R.center', L1: 50, L2: 50, bend: 'down', realizes: ['ev_hold_R'] },
      { id: 'ik_ar_l', type: 'reach', limb: 'adultR.left_arm', rootAnchor: 'adultR.lShoulder', targetAnchor: 'hold_R.center', L1: 60, L2: 60, bend: 'down', realizes: ['ev_hold_R'] },
    ],
  };
  const handAudit = auditRigAgainstStoryboard(handSb, handRig, compileRig(handRig));
  assert.deepEqual(handAudit.offstageDependencies, []);
  assert.equal(handAudit.eventCoverage.managed.length, 2);
  assert.equal(handAudit.eventCoverage.consistentCount, 2);
  assert.equal(handAudit.eventCoverage.inconsistentCount, 0);
  const holdLEv = handAudit.eventCoverage.managed.find(m => m.id === 'ev_hold_L');
  const holdREv = handAudit.eventCoverage.managed.find(m => m.id === 'ev_hold_R');
  assert.deepEqual(holdLEv.viaHelpers, ['hold_L']);
  assert.deepEqual(holdREv.viaHelpers, ['hold_R']);
  for (const m of handAudit.eventCoverage.managed) {
    assert.equal(m.consistent, true);
    assert.deepEqual(m.issues, []);
    assert.equal(m.connected, true);
    assert.equal(m.partConnected, true);
    assert.equal(m.proximity.ok, true);
    approx(m.proximity.minDistancePx, 0, 1e-2);
  }

  // --- Positive 6: Release landing right on beat boundary (0-frame overlap with next beat!) ---
  const bndBrief = {
    task_id: 'boundary-rel',
    brief: 'Clamp pulls paw then releases at beat boundary.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [8, 12], frame_count: 300, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const bndReq = storyboardRequest(bndBrief);
  const bndSb = {
    briefHash: bndReq.briefHash,
    analysis: { known: [{ id: 'K1', quote: 'Clamp pulls paw then releases at beat boundary.', scope: 'beat' }], assets: [], missing: [], choices: [] },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#112233', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'Boundary release',
    beats: [
      {
        id: 'B1', start: 0, end: 195, before: 'a', focus: 'b', cue: 'c', after: 'd',
        action: '@clamp 拉动 @chestnut 的 @chestnut.paw 。', copy: '',
        present: ['chestnut', 'clamp'], techniques: ['T1'], known: ['K1'],
        events: [{ id: 'ev_pull', participants: ['clamp', 'chestnut.paw'], source: ['K1'], summary: 'Pull paw' }],
      },
      {
        id: 'B2', start: 195, end: 300, before: 'a', focus: 'b', cue: 'c', after: 'd',
        action: '@clamp 在边界松开 @chestnut 的 @chestnut.paw 。', copy: '',
        present: ['chestnut', 'clamp'], techniques: ['T1'], known: ['K1'],
        events: [{ id: 'ev_release', participants: ['clamp', 'chestnut.paw'], after: 'ev_pull', source: ['K1'], summary: 'Release right at frame 195 boundary' }],
      },
    ],
  };
  checkStoryboard(bndBrief, bndSb);
  const bndRig = {
    fps: 30, frames: 300,
    entities: [
      { id: 'clamp', rest: { w: 40, h: 40 }, x: 200, y: 500 },
      { id: 'chestnut.paw', rest: { w: 30, h: 30 }, x: 240, y: 505 },
    ],
    relations: [
      // Ends at EXACT frame 195 (0 frames active inside B2 [195, 300)!)
      { id: 'r_grip', type: 'attach', child: 'chestnut.paw', parent: 'clamp', childAnchor: 'left', parentAnchor: 'right', when: [100, 195], realizes: ['ev_pull', 'ev_release'] },
    ],
  };
  const bndAudit = auditRigAgainstStoryboard(bndSb, bndRig, compileRig(bndRig));
  const evRel = bndAudit.eventCoverage.managed.find(m => m.id === 'ev_release');
  assert.equal(evRel.consistent, true);
  assert.equal(evRel.connected, true);
  assert.equal(evRel.releaseDetected, true);
  assert.equal(evRel.hasCausalTrigger, true);
  assert.equal(evRel.inBeatWindow, true);
  assert.equal(evRel.proximity.ok, true);
  assert.equal(bndAudit.afterChecks[0].status, 'ok');
  assert.equal(bndAudit.afterChecks[0].eventStart, 195);

  // --- Positive 7: Straight slope via { to } endpoint anchor targets couples chestnut to ramp with parameter propagation ---
  const slopeBrief = {
    task_id: 'straight-slope',
    brief: 'Chestnut slides down ramp onto table.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [2, 4], frame_count: 60, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const slopeReq = storyboardRequest(slopeBrief);
  const slopeSb = {
    briefHash: slopeReq.briefHash,
    analysis: { known: [{ id: 'K1', quote: 'Chestnut slides down ramp onto table.', scope: 'beat' }], assets: [], missing: [], choices: [] },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#112233', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'Coupled straight slope',
    beats: [{
      id: 'B1', start: 0, end: 60, before: 'a', focus: 'b', cue: 'c', after: 'd',
      action: '@chestnut 沿 @ramp 滑下到 @table 。', copy: '',
      present: ['table', 'ramp', 'chestnut'], techniques: ['T1'], known: ['K1'],
      events: [{ id: 'ev_slide', participants: ['chestnut', 'ramp'], source: ['K1'], summary: 'Chestnut slides down straight ramp' }],
    }],
  };
  checkStoryboard(slopeBrief, slopeSb);
  const mkSlopeRig = (rampX = 100) => ({
    fps: 30, frames: 60,
    entities: [
      { id: 'table', rest: { w: 1920, h: 200 }, x: 0, y: 800 },
      { id: 'ramp', rest: { w: 300, h: 120 }, x: rampX, y: 680, anchors: { slopeTop: { u: 0.1, v: 0 }, slopeBottom: { u: 1, v: 1 } } },
      { id: 'chestnut', rest: { w: 100, h: 80 }, x: rampX, y: 600 },
    ],
    drivers: [
      { id: 'd_sx', target: 'chestnut.x', when: [0, 40], easing: 'easeIn', realizes: ['ev_slide'], keys: [[0, { to: 'ramp.slopeTop', selfAnchor: 'bottom' }], [39, { to: 'ramp.slopeBottom', selfAnchor: 'bottom' }]] },
      { id: 'd_sy', target: 'chestnut.y', when: [0, 40], easing: 'easeIn', realizes: ['ev_slide'], keys: [[0, { to: 'ramp.slopeTop', selfAnchor: 'bottom' }], [39, { to: 'ramp.slopeBottom', selfAnchor: 'bottom' }]] },
    ],
  });
  const sBase = compileRig(mkSlopeRig(100));
  const sShift = compileRig(mkSlopeRig(220));
  approx(sShift(20).entities.chestnut.x - sBase(20).entities.chestnut.x, 120);
  const slopeAudit = auditRigAgainstStoryboard(slopeSb, mkSlopeRig(100), sBase);
  const evSlide = slopeAudit.eventCoverage.managed[0];
  assert.equal(evSlide.connected, true);
  assert.equal(evSlide.proximity.ok, true);
  assert.ok(evSlide.relationTypes.includes('driver_anchor_target'));
});

test('P0-5 Adversarial Mutation Suite: detects wrong partner (table), shifted window [900,960), orphan contact, glue attach vs collision, uncoupled ramp, paw u=0.96->0.85 (44.5px), carrying shortcut, offstage parent dep, after inverted/unverified', () => {
  // --- Mutation 1: Wrong partner (re-attach chestnut.paw to table instead of clamp) ---
  const briefSimple = {
    task_id: 'mut-suite',
    brief: 'Clamp pulls chestnut forepaw; chestnut hits graybrown.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [28, 36], frame_count: 960, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const reqSimple = storyboardRequest(briefSimple);
  const sbSimple = {
    briefHash: reqSimple.briefHash,
    analysis: {
      known: [
        { id: 'K_pull', quote: 'Clamp pulls chestnut forepaw', scope: 'beat' },
        { id: 'K_hit', quote: 'chestnut hits graybrown', scope: 'beat' },
      ],
      assets: [], missing: [], choices: [],
    },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#112233', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'Mutations',
    beats: [
      { id: 'B1', start: 0, end: 78, before: 'a', focus: 'b', cue: 'c', after: 'd', action: '@table 上 @chestnut @graybrown 就位。', copy: '', present: ['table', 'chestnut', 'graybrown'], techniques: ['T1'] },
      {
        id: 'B2', start: 78, end: 150, before: 'a', focus: 'b', cue: 'c', after: 'd',
        action: '@clamp 夹住 @chestnut 的 @chestnut.paw 拉动 @chestnut.body 。', copy: '',
        present: ['table', 'chestnut', 'graybrown', 'clamp'], techniques: ['T1'], known: ['K_pull'],
        events: [{ id: 'ev_pull', participants: ['clamp', 'chestnut.paw'], source: ['K_pull'], summary: 'Clamp grips paw' }],
      },
      {
        id: 'B3', start: 150, end: 960, before: 'a', focus: 'b', cue: 'c', after: 'd',
        action: '@chestnut.body 撞向 @graybrown.body 。', copy: '',
        present: ['table', 'chestnut', 'graybrown'], techniques: ['T1'], known: ['K_hit'],
        events: [{ id: 'ev_hit', participants: ['chestnut.body', 'graybrown.body'], after: 'ev_pull', source: ['K_hit'], summary: 'Chestnut collides with graybrown' }],
      },
    ],
  };
  checkStoryboard(briefSimple, sbSimple);

  const mkSimpleRig = ({ holdParent = 'clamp', holdWhen = [78, 150], hitMode = 'contact', hitConsumed = true } = {}) => {
    const spec = {
      fps: 30, frames: 960,
      entities: [
        { id: 'table', rest: { w: 1920, h: 100 }, x: 0, y: 800 },
        { id: 'clamp', rest: { w: 40, h: 40 }, x: 500, y: 740, visible: false },
        { id: 'chestnut.body', rest: { w: 100, h: 80 }, x: 100, y: 720 },
        { id: 'chestnut.paw', rest: { w: 20, h: 20 }, x: 200, y: 750 },
        { id: 'graybrown.body', rest: { w: 100, h: 80 }, x: 400, y: 720 },
      ],
      events: [],
      drivers: [],
      relations: [
        { id: 'r_floor_c', type: 'align', target: 'chestnut.body.bottom', ref: 'table.top', axes: 'y' },
        { id: 'r_floor_g', type: 'align', target: 'graybrown.body.bottom', ref: 'table.top', axes: 'y' },
        { id: 'hold', type: 'attach', child: 'chestnut.paw', parent: holdParent, childAnchor: 'right', parentAnchor: 'left', when: holdWhen, maxJump: 1000, realizes: ['ev_pull'] },
      ],
      stateChanges: [
        { target: 'clamp', at: 78, visible: true },
        { target: 'clamp', at: 150, visible: false },
      ],
    };
    if (hitMode === 'contact') {
      spec.events.push({ id: 'e_hit', on_contact: { a: 'chestnut.body.right', b: 'graybrown.body.left', axis: 'x', tolerance: 2, when: [200, 320] }, realizes: ['ev_hit'] });
      spec.drivers.push({ id: 'd_slide', target: 'chestnut.body.x', when: [200, 320], keys: [[200, 100], [280, 420]], ...(hitConsumed ? { stopEvent: 'e_hit' } : {}) });
      if (hitConsumed) {
        spec.drivers.push({ id: 'd_g_push', target: 'graybrown.body.x', startEvent: 'e_hit', relative: true, when: ['e_hit', 350], keys: [[0, 0], [30, 80]] });
      }
    } else if (hitMode === 'glue_attach') {
      spec.relations.push({ id: 'r_glue', type: 'attach', child: 'graybrown.body', parent: 'chestnut.body', childAnchor: 'left', parentAnchor: 'right', when: [220, 300], maxJump: 1000, realizes: ['ev_hit'] });
    }
    return spec;
  };

  // Baseline sanity
  const goodSpec = mkSimpleRig();
  const goodAudit = auditRigAgainstStoryboard(sbSimple, goodSpec, compileRig(goodSpec));
  const goodPull = goodAudit.eventCoverage.managed.find(m => m.id === 'ev_pull');
  const goodHit = goodAudit.eventCoverage.managed.find(m => m.id === 'ev_hit');
  assert.equal(goodPull.connected, true);
  assert.equal(goodPull.proximity.ok, true);
  assert.equal(goodHit.connected, true);
  assert.equal(goodHit.hasContactTrigger, true);
  assert.ok(goodHit.relationTypes.includes('on_contact'));

  // N1: Re-attach to table -> disconnected & proximity fails!
  const tableSpec = mkSimpleRig({ holdParent: 'table' });
  const tableAudit = auditRigAgainstStoryboard(sbSimple, tableSpec, compileRig(tableSpec));
  const tablePull = tableAudit.eventCoverage.managed.find(m => m.id === 'ev_pull');
  assert.equal(tablePull.consistent, false);
  assert.ok(tablePull.issues.includes('participants_disconnected'));
  assert.ok(tablePull.issues.includes('proximity_exceeded'));
  assert.equal(tableAudit.eventCoverage.inconsistentCount, 1);
  assert.equal(tablePull.connected, false);
  assert.equal(tablePull.partConnected, false);
  assert.equal(tablePull.proximity.ok, false);

  // N2: Shift window to [900, 960) -> out of beat window, disconnected, proximity fails!
  const shiftedSpec = mkSimpleRig({ holdWhen: [900, 960] });
  const shiftedAudit = auditRigAgainstStoryboard(sbSimple, shiftedSpec, compileRig(shiftedSpec));
  const shiftedPull = shiftedAudit.eventCoverage.managed.find(m => m.id === 'ev_pull');
  assert.equal(shiftedPull.inBeatWindow, false);
  assert.equal(shiftedPull.connected, false);
  assert.equal(shiftedPull.outOfWindowRealizers.length, 1);
  assert.equal(shiftedPull.proximity.ok, false);

  // N3: Orphan on_contact (unconsumed, even if chained to an unconsumed after event) -> excluded from causal edges + flagged in orphanContacts!
  const orphanSpec = mkSimpleRig({ hitMode: 'contact', hitConsumed: false });
  orphanSpec.events.push({ id: 'e_hit_echo', after: { event: 'e_hit', frames: 5 } });
  const orphanAudit = auditRigAgainstStoryboard(sbSimple, orphanSpec, compileRig(orphanSpec));
  assert.ok(orphanAudit.orphanContacts.some(c => c.id === 'e_hit'));
  const orphanHit = orphanAudit.eventCoverage.managed.find(m => m.id === 'ev_hit');
  assert.equal(orphanHit.connected, false);
  assert.equal(orphanHit.hasContactTrigger, false);
  assert.ok(orphanHit.orphanContacts.some(c => c.id === 'e_hit'));
  assert.deepEqual(orphanHit.orphanRealizerContacts, ['e_hit']);

  // N4: Glue attach instead of collision -> diagnostic explicitly exposes relationTypes difference (attach vs on_contact)!
  const glueSpec = mkSimpleRig({ hitMode: 'glue_attach' });
  const glueAudit = auditRigAgainstStoryboard(sbSimple, glueSpec, compileRig(glueSpec));
  const glueHit = glueAudit.eventCoverage.managed.find(m => m.id === 'ev_hit');
  assert.equal(glueHit.hasContactTrigger, false);
  assert.deepEqual(glueHit.relationTypes, ['attach']);
  assert.notDeepEqual(glueHit.relationTypes, goodHit.relationTypes);

  // N5: Hand-written ramp slide uncoupled from ramp (on real W0049 v6!)
  const w0049Brief = loadArtifactJson('g0-recheck-sample-20261221-1Dwf5Mg5/W0049/brief.json');
  const w0049SbRamp = structuredClone(loadArtifactJson('rig-l1-l2-w0049-v6-20261223/storyboard.json'));
  const w0049RigRamp = structuredClone(loadArtifactJson('rig-l1-l2-w0049-v6-20261223/rig-plan.json'));
  w0049SbRamp.beats.find(b => b.id === 'B06_collision_chain').events = [
    { id: 'ev_ramp_slide', participants: ['chestnut.body', 'ramp'], source: ['K_collide'], summary: 'Chestnut slides off ramp' },
  ];
  w0049RigRamp.drivers.find(d => d.id === 'd_chestnut_ramp_x').realizes = ['ev_ramp_slide'];
  w0049RigRamp.drivers.find(d => d.id === 'd_chestnut_ramp_y').realizes = ['ev_ramp_slide'];
  checkStoryboard(w0049Brief, w0049SbRamp);
  const rampAudit = auditRigAgainstStoryboard(w0049SbRamp, w0049RigRamp, compileRig(w0049RigRamp));
  const rampEv = rampAudit.eventCoverage.managed.find(m => m.id === 'ev_ramp_slide');
  assert.equal(rampEv.connected, false);
  assert.equal(rampEv.partConnected, false);

  // N6: GPT §6.5 third control — real Step 2 plan paw anchor u: 0.96 -> 0.85 (44.5 px gap at peak f=112!)
  const step2BaseRig = loadArtifactJson('rig-step2-w0049-helium-high-64k-20261223/rig-plan.json');
  const step2Sb = {
    briefHash: reqSimple.briefHash,
    analysis: { known: [{ id: 'K_pull', quote: 'Clamp pulls chestnut forepaw', scope: 'beat' }], assets: [], missing: [], choices: [] },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#112233', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'Step 2 paw anchor control',
    beats: [
      { id: 'B1', start: 0, end: 78, before: 'a', focus: 'b', cue: 'c', after: 'd', action: '@table 上 @chestnut @clamp 就位。', copy: '', present: ['table', 'chestnut', 'clamp'], techniques: ['T1'] },
      {
        id: 'B2', start: 78, end: 150, before: 'a', focus: 'b', cue: 'c', after: 'd',
        action: '@clamp 夹住 @chestnut.paw 拉长 @chestnut.body 。', copy: '',
        present: ['table', 'chestnut', 'clamp'], techniques: ['T1'], known: ['K_pull'],
        events: [{ id: 'ev_grip_paw', participants: ['clamp', 'chestnut.paw'], source: ['K_pull'], summary: 'Clamp stays attached to chestnut forepaw during pull' }],
      },
      { id: 'B3', start: 150, end: 960, before: 'a', focus: 'b', cue: 'c', after: 'd', action: '@chestnut 恢复。', copy: '', present: ['table', 'chestnut', 'clamp'], techniques: ['T1'] },
    ],
  };
  const step2RigGood = structuredClone(step2BaseRig);
  step2RigGood.relations.find(r => r.id === 'r_stretch').realizes = ['ev_grip_paw'];
  const step2RigBad = structuredClone(step2RigGood);
  step2RigBad.entities.find(e => e.id === 'chestnut.body').anchors.forepaw.u = 0.85; // GPT §6.5 mutation: 0.96 -> 0.85!

  const step2GoodCompiled = compileRig(step2RigGood);
  const step2BadCompiled = compileRig(step2RigBad);
  // Confirm exact 44.5 px solved gap at f=112 matching GPT §6.5
  const f112Bad = step2BadCompiled(112).entities;
  approx(f112Bad.clamp.anchors.left.x - f112Bad['chestnut.paw'].anchors.right.x, 44.5, 1e-2);

  const step2AuditGood = auditRigAgainstStoryboard(step2Sb, step2RigGood, step2GoodCompiled);
  const step2AuditBad = auditRigAgainstStoryboard(step2Sb, step2RigBad, step2BadCompiled);
  assert.equal(step2AuditGood.eventCoverage.managed[0].consistent, true);
  assert.equal(step2AuditGood.eventCoverage.managed[0].proximity.ok, true);
  assert.equal(step2AuditBad.eventCoverage.managed[0].consistent, false);
  assert.ok(step2AuditBad.eventCoverage.managed[0].issues.includes('proximity_exceeded'));
  assert.equal(step2AuditBad.eventCoverage.managed[0].connected, true, 'Topology unchanged on u=0.85');
  assert.equal(step2AuditBad.eventCoverage.managed[0].proximity.ok, false, 'Proximity catches u=0.96->0.85!');
  assert.ok(step2AuditBad.eventCoverage.managed[0].proximity.minDistancePx > 8);
  assert.ok(step2AuditBad.eventCoverage.managed[0].proximity.namedPartPairs[0].maxDistancePx >= 44.4);

  // N7: Carrying shortcut on real W0303 v2 (delete e_contact1 + hardcode F1 notch at absolute frame 248, participants [T, stick, F1])
  const w0303Brief = loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/brief.json');
  const w0303SbCarry = structuredClone(loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/storyboard.json'));
  const w0303RigCarry = structuredClone(loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/rig-plan.json'));
  w0303SbCarry.beats.find(b => b.id === 'S05a').events = [
    { id: 'ev_bite1', participants: ['T', 'stick', 'F1'], source: ['K_FIRST_BITE'], summary: 'First bite notches F1' },
  ];
  // Remove e_contact1 & e_first_bite; rewrite dependent drivers/stateChanges to hardcoded absolute frames
  w0303RigCarry.events = w0303RigCarry.events.filter(e => e.id !== 'e_contact1' && e.id !== 'e_first_bite');
  for (const d of w0303RigCarry.drivers) {
    if (d.stopEvent === 'e_contact1') { delete d.stopEvent; d.when = [200, 236]; }
    if (d.startEvent === 'e_contact1+1') { d.startEvent = 236; d.when = [236, 260]; }
    if (d.startEvent === 'e_contact1+25') { d.startEvent = 260; d.when = [260, 365]; }
  }
  for (const sc of w0303RigCarry.stateChanges) {
    if (sc.at === 'e_first_bite') { sc.at = 248; sc.realizes = ['ev_bite1']; }
    if (sc.at === 'e_contact1') sc.at = 235;
    if (sc.at === 'e_contact1+25') sc.at = 260;
  }
  checkStoryboard(w0303Brief, w0303SbCarry);
  const carryAudit = auditRigAgainstStoryboard(w0303SbCarry, w0303RigCarry, compileRig(w0303RigCarry));
  const carryEv = carryAudit.eventCoverage.managed.find(m => m.id === 'ev_bite1');
  assert.equal(carryEv.crossSubjectEdgesPersistentOnly, true);
  assert.equal(carryEv.hasContactTrigger, false);
  assert.equal(carryEv.carryingShortcutSuspect, true);
  assert.equal(carryEv.absoluteFrameRealizerStateChanges.length, 1);

  // N8: On-stage visible entity depending on off-stage parent (caught by offstageDependencies!)
  const offDepRig = mkSimpleRig({ holdParent: 'clamp', holdWhen: [78, 220] }); // clamp exits at 150 (absent from B3 [150,960)), while visible chestnut.paw stays attached until 220!
  const offDepAudit = auditRigAgainstStoryboard(sbSimple, offDepRig, compileRig(offDepRig));
  assert.ok(offDepAudit.offstageDependencies.some(d => d.beat === 'B3' && d.dependent === 'chestnut.paw' && d.dependency === 'clamp'));

  // N9: after inverted (diagnostic 'inverted'), unmapped ('unverified'), persistent-only realizer ('unverified'), and stray/conflicting metadata
  const sbAfterTest = structuredClone(sbSimple);
  // Invert order: ev_pull (at 78) claims after ev_hit (at ~250), and add an unmapped event + persistent-only event
  sbAfterTest.beats[1].events = [
    { id: 'ev_pull', participants: ['clamp', 'chestnut.paw'], after: 'ev_hit', source: ['K_pull'], summary: 'Inverted order test' },
  ];
  sbAfterTest.beats[2].events = [
    { id: 'ev_hit', participants: ['chestnut.body', 'graybrown.body'], source: ['K_hit'], summary: 'Collision' },
    { id: 'ev_unmapped', participants: ['chestnut.body'], after: 'ev_hit', source: ['K_hit'], summary: 'Not mapped in L2' },
    { id: 'ev_persist_only', participants: ['chestnut.body', 'table'], after: 'ev_hit', source: ['K_hit'], summary: 'Only realized by frame-0 floor align' },
  ];
  checkStoryboard(briefSimple, sbAfterTest);
  const specAfterMeta = structuredClone(goodSpec);
  specAfterMeta.relations.find(r => r.id === 'r_floor_c').realizes = ['ev_persist_only', 'ev_ghost_realize'];
  specAfterMeta.unmanaged = [
    { event: 'ev_ghost_unmanaged', reason: 'Dangling unmanaged' },
    { event: 'ev_hit', reason: 'Conflicting with realizes' },
  ];
  const afterAudit = auditRigAgainstStoryboard(sbAfterTest, specAfterMeta, compileRig(specAfterMeta));
  const invCheck = afterAudit.afterChecks.find(a => a.event === 'ev_pull' && a.after === 'ev_hit');
  assert.equal(invCheck.status, 'inverted');
  assert.ok(invCheck.eventStart < invCheck.prereqStart);
  const unvCheck = afterAudit.afterChecks.find(a => a.event === 'ev_unmapped' && a.after === 'ev_hit');
  assert.equal(unvCheck.status, 'unverified');
  const persistUnv = afterAudit.afterChecks.find(a => a.event === 'ev_persist_only' && a.after === 'ev_hit');
  assert.equal(persistUnv.status, 'unverified', 'Pre-existing frame-0 persistent relation must NOT guess frame 0!');
  assert.ok(afterAudit.eventCoverage.silentUnmanaged.some(s => s.id === 'ev_unmapped'));
  assert.ok(afterAudit.eventCoverage.strayRealizes.some(s => s.event === 'ev_ghost_realize'));
  assert.ok(afterAudit.eventCoverage.strayUnmanaged.some(s => s.event === 'ev_ghost_unmanaged'));
  assert.ok(afterAudit.eventCoverage.conflictingDeclarations.some(c => c.event === 'ev_hit'));
});

test('package.mjs: unified direction.json hashes, receipt-only compiledEvents, entry.jsx props, and packageRigScene contract check', () => {
  const briefWithReq = {
    task_id: 'pkg-test',
    brief: 'A soft clamp pulls chestnut forepaw.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [2, 6], frame_count: 90, audio_required: false, video_format: 'MP4' },
    assets: [],
    requirements: [
      { id: 'R_clamp_vis', rule: { type: 'visible_interval', id: 'clamp', start: 0, end: 90, tolerance: 2 } },
    ],
  };
  const req = storyboardRequest(briefWithReq);
  const sb = {
    briefHash: req.briefHash,
    analysis: { known: [{ id: 'K1', quote: 'A soft clamp pulls chestnut forepaw.', scope: 'beat' }], assets: [], missing: [], choices: [] },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#E88B4D', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'Package test',
    beats: [{
      id: 'B1', start: 0, end: 90, before: 'a', focus: 'b', cue: 'c', after: 'd',
      action: '@clamp 拉动 @chestnut.paw 。', copy: 'Test',
      present: ['clamp', 'chestnut'], techniques: ['T1'], known: ['K1'], rules: ['R_clamp_vis'],
    }],
  };
  const rigPlan = {
    fps: 30, frames: 90,
    entities: [
      { id: 'clamp', rest: { w: 40, h: 40 }, x: 200, y: 500 },
      { id: 'chestnut.paw', rest: { w: 20, h: 20 }, x: 240, y: 510 },
    ],
    events: [{ id: 'e_pull', at: 30 }],
    relations: [{ id: 'r_grip', type: 'attach', child: 'chestnut.paw', parent: 'clamp', childAnchor: 'left', parentAnchor: 'right' }],
  };
  const sceneCode = "import React from 'react'; export default function Scene({ frame, beat, style, rig }) { return <svg data-c2v-id=\"scene-root\" />; }\n";

  // 1. packageRigScene validates against checkAuthorResponse when requirements are supplied (and strips private brief fields)
  const pkg = packageRigScene({ ...briefWithReq, privateRubric: 'secret' }, sb, rigPlan, sceneCode);
  assert.equal(pkg.project.entry, 'entry.jsx');
  assert.deepEqual(pkg.editable, ['Scene.jsx']);
  assert.deepEqual(pkg.contract.constraints, briefWithReq.requirements.map(r => r.rule));

  // Verify entry.jsx passes frame, beat, style, rig
  const entry = pkg.files['entry.jsx'];
  assert.match(entry, /<Scene frame=\{frame\} beat=\{beat\} style=\{direction\.storyboard\.style\} rig=\{sampleRig\(frame\)\} \/>/);

  // Verify direction.json hashes (incl. wrappers.mjs), private field stripping, & receiptOnly compiledEvents
  const direction = JSON.parse(pkg.files['direction.json']);
  assert.equal(direction.brief.privateRubric, undefined);
  assert.equal(direction.hashes.brief, digest(JSON.stringify(publicAuthorBrief(briefWithReq))));
  assert.equal(direction.hashes.brief, sb.briefHash);
  assert.equal(direction.hashes.storyboard, digest(JSON.stringify(sb)));
  assert.equal(direction.hashes.rigPlan, digest(JSON.stringify(rigPlan)));
  assert.equal(direction.hashes.compiler, digest(pkg.files['rig-compile.js']));
  assert.equal(direction.hashes.wrappers, digest(pkg.files['rig-wrappers.js']));
  assert.equal(direction.compiledEvents.receiptOnly, true);
  assert.deepEqual(direction.compiledEvents.events, compileRig(direction.rigPlan).events);

  // 2. Open brief (no requirements): rigProjectFiles works without contract, packageRigScene refuses self-contracting
  const openBrief = { ...briefWithReq, requirements: [] };
  const openSb = structuredClone(sb);
  openSb.briefHash = storyboardRequest(openBrief).briefHash;
  openSb.beats[0].rules = [];
  const openFiles = rigProjectFiles(openBrief, openSb, rigPlan, sceneCode);
  assert.equal(openFiles.contract, undefined);
  assert.ok(openFiles.files['direction.json']);
  assert.throws(() => packageRigScene(openBrief, openSb, rigPlan, sceneCode), /No approved rules/);

  // 3. Real W0303 v2 packages cleanly with publicDir:'public' and stays well under 256 KB per file
  const w0303Brief = loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/brief.json');
  const w0303Sb = loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/storyboard.json');
  const w0303Rig = loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/rig-plan.json');
  const w0303Pkg = rigProjectFiles(w0303Brief, w0303Sb, w0303Rig, sceneCode);
  assert.equal(w0303Pkg.project.publicDir, 'public');
  for (const [fname, content] of Object.entries(w0303Pkg.files)) {
    assert.ok(Buffer.byteLength(content) <= 256 * 1024, `${fname} exceeds 256KB`);
  }
});

test('P1 Refinements: visible off-L1 ground2 forbidden, lifting-driver & boundary-release carrying shortcut exposed via hasCausalTrigger, unresolvable realizer window, co-visible proximity', () => {
  // 1. Visible off-L1 helper (ground2) MUST NOT be allowed to bridge characters (only invisible off-L1 helpers allowed)
  const g2Brief = {
    task_id: 'p1-ground2',
    brief: 'A and B interact on the stage.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [2, 4], frame_count: 60, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const g2Req = storyboardRequest(g2Brief);
  const g2Sb = {
    briefHash: g2Req.briefHash,
    analysis: { known: [{ id: 'K1', quote: 'A and B interact on the stage.', scope: 'beat' }], assets: [], missing: [], choices: [] },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#112233', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'Off-L1 visible floor test',
    beats: [{
      id: 'B1', start: 0, end: 60, before: 'a', focus: 'b', cue: 'c', after: 'd',
      action: '@A 与 @B 在舞台互动。', copy: '',
      present: ['A', 'B'], techniques: ['T1'], known: ['K1'],
      events: [{ id: 'ev_ab', participants: ['A', 'B'], source: ['K1'], summary: 'A interacts with B' }],
    }],
  };
  checkStoryboard(g2Brief, g2Sb);
  const g2Rig = {
    fps: 30, frames: 60,
    entities: [
      { id: 'A', rest: { w: 40, h: 100 }, x: 200, y: 700 },
      { id: 'B', rest: { w: 40, h: 100 }, x: 600, y: 700 },
      // Visible off-L1 second floor (not in L1 identity table, visible defaults to true!)
      { id: 'ground2', rest: { w: 1920, h: 100 }, x: 0, y: 800, visible: true },
    ],
    relations: [
      { id: 'r_a_g2', type: 'align', target: 'A.bottom', ref: 'ground2.top', axes: 'y', realizes: ['ev_ab'] },
      { id: 'r_b_g2', type: 'align', target: 'B.bottom', ref: 'ground2.top', axes: 'y', realizes: ['ev_ab'] },
    ],
  };
  const g2Audit = auditRigAgainstStoryboard(g2Sb, g2Rig, compileRig(g2Rig));
  const g2Ev = g2Audit.eventCoverage.managed[0];
  assert.equal(g2Ev.connected, false, 'Visible off-L1 ground2 must NOT bridge A and B');
  assert.equal(g2Ev.partConnected, false);
  assert.deepEqual(g2Ev.viaHelpers, []);
  assert.equal(g2Ev.consistent, false);
  assert.ok(g2Ev.issues.includes('participants_disconnected'));
  assert.equal(g2Audit.eventCoverage.inconsistentCount, 1);

  // 2. Lifting-driver + boundary-ending release CANNOT hide carrying shortcut (hasCausalTrigger stays false & carryingShortcutSuspect stays true!)
  const w0303Brief = loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/brief.json');
  const w0303Sb = structuredClone(loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/storyboard.json'));
  const w0303Rig = structuredClone(loadArtifactJson('rig-l1-l2-l3-w0303-v2-20261223/rig-plan.json'));
  w0303Sb.beats.find(b => b.id === 'S05a').events = [
    { id: 'ev_bite1', participants: ['T', 'stick', 'F1'], source: ['K_FIRST_BITE'], summary: 'First bite notches F1' },
  ];
  w0303Rig.events = w0303Rig.events.filter(e => e.id !== 'e_contact1' && e.id !== 'e_first_bite');
  for (const d of w0303Rig.drivers) {
    if (d.stopEvent === 'e_contact1') {
      delete d.stopEvent;
      d.when = [200, 236];
      d.realizes = ['ev_bite1']; // Adversary tags lifting drivers into realizes to try to mask the carrying shortcut!
    }
    if (d.startEvent === 'e_contact1+1') { d.startEvent = 236; d.when = [236, 260]; }
    if (d.startEvent === 'e_contact1+25') { d.startEvent = 260; d.when = [260, 365]; }
  }
  for (const sc of w0303Rig.stateChanges) {
    if (sc.at === 'e_first_bite') { sc.at = 248; sc.realizes = ['ev_bite1']; }
    if (sc.at === 'e_contact1') sc.at = 235;
    if (sc.at === 'e_contact1+25') sc.at = 260;
  }
  // Also add an unrelated same-subject relation ending right on S05a's beat boundary (f=295) to trigger releaseDetected: true!
  w0303Rig.entities.push({ id: 'T.collar', rest: { w: 10, h: 10 }, x: 873, y: 570, visible: false });
  w0303Rig.relations.push({ id: 'r_collar_tmp', type: 'attach', child: 'T.collar', parent: 'T.torso', childAnchor: 'center', parentAnchor: 'top', when: [200, 295], maxJump: 1000 });
  checkStoryboard(w0303Brief, w0303Sb);
  const liftAudit = auditRigAgainstStoryboard(w0303Sb, w0303Rig, compileRig(w0303Rig));
  const liftEv = liftAudit.eventCoverage.managed.find(m => m.id === 'ev_bite1');
  assert.equal(liftEv.releaseDetected, true, 'Unrelated boundary relation fired releaseDetected');
  assert.equal(liftEv.hasCausalTrigger, false, 'hasCausalTrigger MUST stay false despite lifting drivers & unrelated boundary release');
  assert.equal(liftEv.carryingShortcutSuspect, true, 'Boundary release MUST NOT mask carryingShortcutSuspect');
  assert.equal(liftEv.consistent, false);
  assert.ok(liftEv.issues.includes('carrying_shortcut_suspect'));

  // 3. Unresolvable realizer time window (compiledRig=null + event-based when) -> inBeatWindow: null (NEVER true!) & recorded in issues
  const unresRig = {
    fps: 30, frames: 60,
    entities: [
      { id: 'A', rest: { w: 40, h: 40 }, x: 100, y: 100 },
      { id: 'B', rest: { w: 40, h: 40 }, x: 140, y: 100 },
    ],
    events: [{ id: 'e_touch', on_contact: { a: 'A.right', b: 'B.left', axis: 'x', tolerance: 2 } }],
    relations: [{ id: 'r_ev', type: 'attach', child: 'B', parent: 'A', childAnchor: 'left', parentAnchor: 'right', when: ['e_touch', 50], realizes: ['ev_ab'] }],
  };
  const unresAudit = auditRigAgainstStoryboard(g2Sb, unresRig, null);
  const unresEv = unresAudit.eventCoverage.managed[0];
  assert.equal(unresEv.inBeatWindow, null);
  assert.deepEqual(unresEv.unresolvableRealizers, ['relation:r_ev']);
  assert.equal(unresEv.consistent, false);
  assert.ok(unresEv.issues.includes('unresolvable_realizer_window'));

  // 4. Hidden participant in beat (no co-visible frames) -> proximity returns status:'no_co_visible_frames', ok:null (no false proximity_exceeded!)
  const hiddenRig = {
    fps: 30, frames: 60,
    entities: [
      { id: 'A', rest: { w: 40, h: 40 }, x: 100, y: 100, visible: true },
      { id: 'B', rest: { w: 40, h: 40 }, x: 500, y: 100, visible: false },
    ],
    relations: [{ id: 'r_ab', type: 'align', target: 'B.left', ref: 'A.right', axes: 'x', realizes: ['ev_ab'] }],
  };
  const hiddenAudit = auditRigAgainstStoryboard(g2Sb, hiddenRig, compileRig(hiddenRig));
  const hiddenEv = hiddenAudit.eventCoverage.managed[0];
  assert.equal(hiddenEv.proximity.checked, true);
  assert.equal(hiddenEv.proximity.status, 'no_co_visible_frames');
  assert.equal(hiddenEv.proximity.ok, null);
  assert.ok(!hiddenEv.issues.includes('proximity_exceeded'), 'Hidden participant must NOT trigger false proximity_exceeded');
  assert.ok(hiddenAudit.missingPresence.some(m => m.owner === 'B'), 'Missing visibility is caught by missingPresence instead');
});

test('diagnoseRig: multi-act multi-class aggregation, deduplication, fatal errors, and exact equivalence with compileRig', () => {
  // 1. Positive equivalence on complex squash+rebound rig & same-frame on_contact handoff (zero iter=0 false diagnostics)
  const squashSpec = w0049SquashSpec();
  const diagOk = diagnoseRig(squashSpec);
  const directOk = compileRig(squashSpec);
  assert.equal(diagOk.ok, true);
  assert.deepEqual(diagOk.diagnostics, []);
  assert.deepEqual(diagOk.compiledRig.events, directOk.events);
  for (let f = 0; f < squashSpec.frames; f += 7) {
    assert.deepEqual(diagOk.compiledRig(f), directOk(f));
  }

  const sameFrameHandoffSpec = {
    fps: 30, frames: 30,
    entities: [
      { id: 'ball', rest: { w: 20, h: 20 }, x: 0, y: 100 },
      { id: 'hand', rest: { w: 20, h: 20 }, x: 80, y: 100 },
    ],
    events: [{ id: 'e_catch', on_contact: { a: 'ball.right', b: 'hand.left', axis: 'x', tolerance: 2, when: [0, 20] } }],
    drivers: [{ id: 'd_ball', target: 'ball.x', keys: [[0, 0], [10, 80]], stopEvent: 'e_catch', when: [0, 15] }],
    relations: [{ id: 'r_hold', type: 'attach', child: 'ball', parent: 'hand', childAnchor: 'right', parentAnchor: 'left', when: ['e_catch+1', 30] }],
  };
  const diagHandoff = diagnoseRig(sameFrameHandoffSpec);
  assert.equal(diagHandoff.ok, true);
  assert.deepEqual(diagHandoff.diagnostics, []);
  assert.deepEqual(diagHandoff.compiledRig.events, compileRig(sameFrameHandoffSpec).events);

  // 2. Multi-act broken spec with 5 independent errors across separate acts -> ALL 5 collected in a single diagnoseRig pass!
  const multiActBroken = {
    fps: 30, frames: 90,
    entities: [
      // Act 1 (f=5..12): overconstrained driver + attach on e1
      { id: 'host1', rest: { w: 40, h: 40 }, x: 100, y: 100 },
      { id: 'e1', rest: { w: 20, h: 20 }, x: 100, y: 100 },
      // Act 2 (f=25): handoff jump on e2 entering attach to host2 (50px jump)
      { id: 'host2', rest: { w: 40, h: 40 }, x: 300, y: 100 },
      { id: 'e2', rest: { w: 20, h: 20 }, x: 250, y: 100 },
      // Act 3 (f=40..48): span compress infeasible (gap 10px < minScale 0.2 * 100 = 20px)
      { id: 'floor3', rest: { w: 200, h: 20 }, x: 400, y: 300 },
      { id: 'press3', rest: { w: 200, h: 20 }, x: 400, y: 150 },
      { id: 'blob3', rest: { w: 80, h: 100 }, x: 460, y: 200 },
      // Act 4 (f=55..64): reach IK unreachable across 10 frames (dist grows from 120px to 150px > L1+L2=100px)
      { id: 'shoulder4', rest: { w: 20, h: 20 }, x: 700, y: 200 },
      { id: 'hand4', rest: { w: 20, h: 20 }, x: 820, y: 200 },
      // Act 5 (f=70..80): on_contact never triggers (different y lanes, everCrossOverlap=false)
      { id: 'a5', rest: { w: 20, h: 20 }, x: 900, y: 100 },
      { id: 'b5', rest: { w: 20, h: 20 }, x: 960, y: 300 },
    ],
    events: [
      { id: 'e_miss', on_contact: { a: 'a5.right', b: 'b5.left', axis: 'x', tolerance: 2, when: [70, 80] } },
    ],
    drivers: [
      { id: 'd_e1_conflict', target: 'e1.x', keys: [[5, 100], [12, 130]], when: [5, 13] },
      { id: 'd_press3', target: 'press3.y', keys: [[40, 265], [45, 272]], when: [40, 49] },
      { id: 'd_hand4', target: 'hand4.x', keys: [[55, 820], [64, 850]], when: [55, 65] },
      { id: 'd_a5', target: 'a5.x', keys: [[70, 900], [79, 980]], when: [70, 80] },
    ],
    relations: [
      { id: 'r_e1_attach', type: 'attach', child: 'e1', parent: 'host1', childAnchor: 'topLeft', parentAnchor: 'topLeft', when: [5, 13] },
      { id: 'r_e2_jump', type: 'attach', child: 'e2', parent: 'host2', childAnchor: 'topLeft', parentAnchor: 'topLeft', when: [25, 35] },
      { id: 'r_blob3_span', type: 'span', entity: 'blob3', axis: 'y', startAnchor: 'press3.bottom', endAnchor: 'floor3.top', mode: 'compress', when: [40, 49] },
      { id: 'r_arm4', type: 'reach', limb: 'arm4', rootAnchor: 'shoulder4.center', targetAnchor: 'hand4.center', L1: 50, L2: 50, when: [55, 65] },
    ],
  };

  // compileRig MUST remain fail-fast on Act 1
  assert.throws(() => compileRig(multiActBroken), e => e.code === 'C2V_OVERCONSTRAINED' && e.detail.frame === 5);

  // diagnoseRig collects ALL 5 independent errors in one pass, deduplicated, and MUST return compiledRig: null
  const res = diagnoseRig(multiActBroken);
  assert.equal(res.ok, false);
  assert.equal(res.compiledRig, null);
  const byCode = new Map(res.diagnostics.map(d => [d.code, d]));
  assert.equal(res.diagnostics.length, 5, `Expected 5 distinct diagnostics, got: ${JSON.stringify(res.diagnostics)}`);
  assert.ok(byCode.has('C2V_OVERCONSTRAINED'));
  assert.equal(byCode.get('C2V_OVERCONSTRAINED').firstFrame, 5);
  assert.equal(byCode.get('C2V_OVERCONSTRAINED').lastFrame, 12);
  assert.equal(byCode.get('C2V_OVERCONSTRAINED').count, 8);

  assert.ok(byCode.has('C2V_HANDOFF_JUMP'));
  assert.equal(byCode.get('C2V_HANDOFF_JUMP').firstFrame, 25);
  assert.equal(byCode.get('C2V_HANDOFF_JUMP').detail.child, 'e2');
  assert.ok(byCode.get('C2V_HANDOFF_JUMP').detail.jumpPx > 45);

  assert.ok(byCode.has('C2V_INFEASIBLE'));
  assert.equal(byCode.get('C2V_INFEASIBLE').firstFrame, 40);
  assert.equal(byCode.get('C2V_INFEASIBLE').peakFrame, 45);
  assert.equal(byCode.get('C2V_INFEASIBLE').detail.relation, 'r_blob3_span');

  assert.ok(byCode.has('C2V_UNREACHABLE'));
  assert.equal(byCode.get('C2V_UNREACHABLE').firstFrame, 55);
  assert.equal(byCode.get('C2V_UNREACHABLE').lastFrame, 64);
  assert.equal(byCode.get('C2V_UNREACHABLE').peakFrame, 64);
  assert.equal(byCode.get('C2V_UNREACHABLE').count, 10);
  assert.equal(byCode.get('C2V_UNREACHABLE').detail.limb, 'arm4');

  assert.ok(byCode.has('C2V_UNTRIGGERED_EVENT'));
  assert.equal(byCode.get('C2V_UNTRIGGERED_EVENT').detail.event, 'e_miss');
  assert.equal(byCode.get('C2V_UNTRIGGERED_EVENT').detail.everCrossOverlap, false);
  assert.ok(byCode.get('C2V_UNTRIGGERED_EVENT').detail.minAxisGapPx <= 5);

  // 3. Fatal static structural errors (schema + cycle) return { ok: false, compiledRig: null, diagnostics } without throwing
  const schemaBad = diagnoseRig({ fps: 30, frames: 10, entities: [{ id: 'a', rest: { w: 10, h: 10 } }], relations: [{ id: 'r1', type: 'attach', child: 'a', parent: 'missing' }] });
  assert.equal(schemaBad.ok, false);
  assert.equal(schemaBad.compiledRig, null);
  assert.equal(schemaBad.diagnostics.length, 1);
  assert.equal(schemaBad.diagnostics[0].code, 'C2V_RIG_SCHEMA');

  const cycleBad = diagnoseRig({
    fps: 30, frames: 10,
    entities: [
      { id: 'a', rest: { w: 10, h: 10 } },
      { id: 'b', rest: { w: 10, h: 10 } },
    ],
    relations: [
      { id: 'r1', type: 'attach', child: 'a', parent: 'b' },
      { id: 'r2', type: 'attach', child: 'b', parent: 'a' },
    ],
  });
  assert.equal(cycleBad.ok, false);
  assert.equal(cycleBad.compiledRig, null);
  assert.equal(cycleBad.diagnostics.length, 1);
  assert.equal(cycleBad.diagnostics[0].code, 'C2V_CYCLE');
});

test('Point anchors (point:true & rest:{w:0,h:0}): attach/align/reach/couple/on_contact work; span rejects zero-size entity', () => {
  const spec = {
    fps: 30,
    frames: 30,
    entities: [
      { id: 'table', rest: { w: 1920, h: 100 }, x: 0, y: 800 },
      { id: 'carrier', rest: { w: 80, h: 120 }, x: 200, y: 680, anchors: { shoulder: { u: 0.75, v: 0.25 } } },
      // point: true omitting rest entirely, with custom {dx, dy} offset
      { id: 'mouthPt', point: true, x: 0, y: 0, anchors: { lipTip: { dx: 10, dy: -5 } } },
      // point: true acting as animated reach target + on_contact collider
      { id: 'handPt', point: true, x: 290, y: 740 },
      // legacy rest: { w: 0, h: 0 } point anchor coupled in x
      { id: 'echoPt', rest: { w: 0, h: 0 }, x: 0, y: 740 },
      // point: true as parent of a button prop
      { id: 'button', rest: { w: 16, h: 16 }, x: 0, y: 0 },
      // non-zero box using point anchor as span endpoint (allowed!)
      { id: 'anchorEnd', point: true, x: 600, y: 750 },
      { id: 'band', rest: { w: 100, h: 20 }, x: 500, y: 740 },
    ],
    drivers: [
      { id: 'd_carrier', target: 'carrier.x', keys: [[0, 200], [20, 240]] },
      { id: 'd_hand_x', target: 'handPt.x', keys: [[0, 290], [20, 250]], stopEvent: 'e_touch' },
      { id: 'd_mouth_rot', target: 'mouthPt.rotation', keys: [[0, 0], [10, 90]] },
    ],
    events: [
      { id: 'e_touch', on_contact: { a: 'handPt.center', b: 'mouthPt.center', axis: 'xy', tolerance: 2 } },
    ],
    relations: [
      // attach point child to box parent (inheritRotation: false so mouthPt.rotation can drive independently)
      { id: 'r_mouth_att', type: 'attach', child: 'mouthPt', parent: 'carrier', childAnchor: 'center', parentAnchor: 'right', offset: [0, 0], mode: 'pin' },
      // attach box child to point parent
      { id: 'r_btn_att', type: 'attach', child: 'button', parent: 'mouthPt', childAnchor: 'center', parentAnchor: 'lipTip', mode: 'rigid' },
      // align point to box surface
      { id: 'r_hand_y', type: 'align', target: 'handPt.center', ref: 'mouthPt.center', axes: 'y' },
      // couple point x to carrier x
      { id: 'r_echo', type: 'couple', target: 'echoPt.x', source: 'carrier.x', gain: 0.5, refFrame: 0, refValue: 100 },
      // reach from box anchor to point target
      { id: 'r_arm', type: 'reach', limb: 'carrier.arm', rootAnchor: 'carrier.shoulder', targetAnchor: 'handPt.center', L1: 60, L2: 60, bend: 'down' },
      // span on non-zero band anchored to point anchorEnd is valid
      { id: 'r_band', type: 'span', entity: 'band', axis: 'x', startAnchor: 'self.left', endAnchor: 'anchorEnd.center', mode: 'exact' },
    ],
  };

  const rig = compileRig(spec);
  const f0 = rig(0);
  const m0 = f0.entities.mouthPt;
  assert.equal(m0.point, true);
  assert.deepEqual(m0.rest, { w: 0, h: 0 });
  approx(m0.scaleX, 1);
  approx(m0.scaleY, 1);
  // Every standard anchor on a point entity equals (x, y)
  for (const name of ['topLeft', 'top', 'topRight', 'left', 'center', 'right', 'bottomLeft', 'bottom', 'bottomRight']) {
    approx(m0.anchors[name].x, m0.x);
    approx(m0.anchors[name].y, m0.y);
  }
  // Custom {dx, dy} offset works unrotated (f=0) and rotated 90 deg (f=10)
  approx(m0.anchors.lipTip.x, m0.x + 10);
  approx(m0.anchors.lipTip.y, m0.y - 5);
  const f10 = rig(10);
  const m10 = f10.entities.mouthPt;
  // Rotating (10, -5) by +90 deg gives (5, 10)
  approx(m10.anchors.lipTip.x, m10.x + 5, 1e-4);
  approx(m10.anchors.lipTip.y, m10.y + 10, 1e-4);
  // Button attached to mouthPt.lipTip follows exact rotated offset
  approx(f10.entities.button.anchors.center.x, m10.anchors.lipTip.x, 1e-4);
  approx(f10.entities.button.anchors.center.y, m10.anchors.lipTip.y, 1e-4);
  // Legacy rest:{w:0,h:0} point flag & couple work
  assert.equal(f10.entities.echoPt.point, true);
  approx(rig(20).entities.echoPt.x, 120);
  // Reach IK hits point target with exact segment lengths
  const limb = f0.limbs['carrier.arm'];
  approx(limb.end.x, f0.entities.handPt.x);
  approx(limb.end.y, f0.entities.handPt.y);
  approx(Math.hypot(limb.joint.x - limb.root.x, limb.joint.y - limb.root.y), 60, 1e-5);
  approx(Math.hypot(limb.end.x - limb.joint.x, limb.end.y - limb.joint.y), 60, 1e-5);
  // on_contact between two point entities fires & stops handPt
  assert.ok(Number.isInteger(rig.events.e_touch) && rig.events.e_touch > 0 && rig.events.e_touch < 20);
  // auditRestMargins gracefully skips point:true entities without rest
  assert.equal(auditRestMargins(spec, { band: { x: 0, y: 0, width: 100, height: 20 } }).ok, true);
  // summarizeRigForWriter normalizes rest:{w:0,h:0} and point:true
  const summary = summarizeRigForWriter(spec, rig);
  const mSum = summary.entities.find(e => e.id === 'mouthPt');
  assert.equal(mSum.point, true);
  assert.deepEqual(mSum.rest, { w: 0, h: 0 });

  // Negative 1: span on point:true entity (both x and y axes) MUST be rejected with C2V_RIG_SCHEMA
  for (const axis of ['x', 'y']) {
    assert.throws(() => compileRig({
      fps: 30, frames: 10,
      entities: [
        { id: 'pt', point: true, x: 100, y: 100 },
        { id: 'ref', rest: { w: 40, h: 40 }, x: 200, y: 100 },
      ],
      relations: [{ id: 'r_bad', type: 'span', entity: 'pt', axis, startAnchor: 'self.center', endAnchor: 'ref.center', mode: 'exact' }],
    }), e => e.code === 'C2V_RIG_SCHEMA');
  }
  // Negative 2: span on rest:{w:0,h:0} or zero-on-axis rest:{w:0,h:50} rejected
  assert.throws(() => compileRig({
    fps: 30, frames: 10,
    entities: [
      { id: 'zero', rest: { w: 0, h: 0 }, x: 100, y: 100 },
      { id: 'ref', rest: { w: 40, h: 40 }, x: 200, y: 100 },
    ],
    relations: [{ id: 'r_bad', type: 'span', entity: 'zero', axis: 'x', startAnchor: 'self.left', endAnchor: 'ref.left', mode: 'stretch' }],
  }), e => e.code === 'C2V_RIG_SCHEMA');
  assert.throws(() => compileRig({
    fps: 30, frames: 10,
    entities: [
      { id: 'thin', rest: { w: 0, h: 50 }, x: 100, y: 100 },
      { id: 'ref', rest: { w: 40, h: 50 }, x: 200, y: 100 },
    ],
    relations: [{ id: 'r_bad', type: 'span', entity: 'thin', axis: 'x', startAnchor: 'self.left', endAnchor: 'ref.left', mode: 'stretch' }],
  }), e => e.code === 'C2V_RIG_SCHEMA');
  // Negative 3: contradictory point:true + non-zero rest, or non-boolean point rejected
  assert.throws(() => compileRig({
    fps: 30, frames: 10,
    entities: [{ id: 'bad', point: true, rest: { w: 10, h: 10 } }],
  }), e => e.code === 'C2V_RIG_SCHEMA');
  assert.throws(() => compileRig({
    fps: 30, frames: 10,
    entities: [{ id: 'bad', point: 'yes' }],
  }), e => e.code === 'C2V_RIG_SCHEMA');
});

test('attach.layer ("front"|"behind"): schema validation, per-frame read-only output, dynamic switch, and summarizeRigForWriter.attachLayers', () => {
  const spec = {
    fps: 30,
    frames: 40,
    entities: [
      { id: 'torso', rest: { w: 80, h: 140 }, x: 400, y: 500 },
      { id: 'backpack', rest: { w: 50, h: 70 }, x: 380, y: 530 },
      { id: 'badge', point: true, x: 440, y: 540 },
      { id: 'scarf', rest: { w: 40, h: 20 }, x: 420, y: 510 },
    ],
    events: [{ id: 'e_flip', at: 15 }],
    relations: [
      { id: 'att_bag_behind', type: 'attach', child: 'backpack', parent: 'torso', childAnchor: 'center', parentAnchor: 'left', layer: 'behind', when: [0, 'e_flip'] },
      { id: 'att_bag_front', type: 'attach', child: 'backpack', parent: 'torso', childAnchor: 'center', parentAnchor: 'left', layer: 'front', when: ['e_flip', 30] },
      { id: 'att_badge', type: 'attach', child: 'badge', parent: 'torso', childAnchor: 'center', parentAnchor: 'center', layer: 'front' },
      { id: 'att_scarf_plain', type: 'attach', child: 'scarf', parent: 'torso', childAnchor: 'center', parentAnchor: 'top' },
    ],
  };

  const rig = compileRig(spec);
  assert.equal(rig(0).entities.backpack.layer, 'behind');
  assert.equal(rig(14).entities.backpack.layer, 'behind');
  assert.equal(rig(15).entities.backpack.layer, 'front');
  assert.equal(rig(29).entities.backpack.layer, 'front');
  assert.equal(rig(30).entities.backpack.layer, null);
  assert.equal(rig(39).entities.backpack.layer, null);
  assert.equal(rig(10).entities.badge.layer, 'front');
  assert.equal(rig(10).entities.scarf.layer, null);
  assert.equal(rig(10).entities.torso.layer, null);
  assert.equal(Object.isFrozen(rig(10).entities.backpack), true);

  // summarizeRigForWriter exposes attachLayers with resolved windows (compiled) and symbolic windows (uncompiled)
  const summary = summarizeRigForWriter(spec, rig);
  assert.deepEqual(summary.attachLayers, [
    { id: 'att_bag_behind', child: 'backpack', parent: 'torso', layer: 'behind', when: [0, 15] },
    { id: 'att_bag_front', child: 'backpack', parent: 'torso', layer: 'front', when: [15, 30] },
    { id: 'att_badge', child: 'badge', parent: 'torso', layer: 'front', when: [0, 40] },
  ]);
  const summaryUncompiled = summarizeRigForWriter(spec);
  assert.deepEqual(summaryUncompiled.attachLayers[0].when, [0, 'e_flip']);
  assert.deepEqual(summaryUncompiled.attachLayers[1].when, ['e_flip', 30]);

  // Negative cases: invalid attach.layer values rejected with C2V_RIG_SCHEMA
  for (const badLayer of ['middle', 'back', '', null, 1, true]) {
    assert.throws(() => compileRig({
      fps: 30, frames: 10,
      entities: [
        { id: 'p', rest: { w: 40, h: 40 }, x: 0, y: 0 },
        { id: 'c', rest: { w: 20, h: 20 }, x: 0, y: 0 },
      ],
      relations: [{ id: 'r', type: 'attach', child: 'c', parent: 'p', layer: badLayer }],
    }), e => e.code === 'C2V_RIG_SCHEMA', `Expected C2V_RIG_SCHEMA for layer=${JSON.stringify(badLayer)}`);
  }
});

test('reach full extension (dist === L1 + L2): zero NaN across orientations, bends, and animated straight-out reach', () => {
  const cases = [
    { L1: 60, L2: 40, dx: 100, dy: 0 },                           // exact horizontal
    { L1: 60, L2: 58, dx: 0, dy: 118 },                           // exact vertical
    { L1: 60, L2: 40, dx: 60, dy: 80 },                           // exact 3-4-5 diagonal
    { L1: 53.7, L2: 49.3, dx: 103 * Math.cos(0.7), dy: 103 * Math.sin(0.7) }, // non-integer float diagonal
    { L1: 50, L2: 50, dx: 100.0005, dy: 0 },                      // within 1e-3 boundary tolerance
  ];

  for (const bend of ['cw', 'ccw', 'down', 'up']) {
    for (const { L1, L2, dx, dy } of cases) {
      const rig = compileRig({
        fps: 30, frames: 11,
        entities: [
          { id: 'root', point: true, x: 300, y: 400 },
          { id: 'tip', point: true, x: 300 + dx * 0.6, y: 400 + dy * 0.6 },
        ],
        drivers: [
          { id: 'tx', target: 'tip.x', keys: [[0, 300 + dx * 0.6], [5, 300 + dx], [10, 300 + dx * 0.7]] },
          { id: 'ty', target: 'tip.y', keys: [[0, 400 + dy * 0.6], [5, 400 + dy], [10, 400 + dy * 0.7]] },
        ],
        relations: [
          { id: 'ik', type: 'reach', limb: 'arm', rootAnchor: 'root.center', targetAnchor: 'tip.center', L1, L2, bend },
        ],
      });
      for (let f = 0; f <= 10; f++) {
        const l = rig(f).limbs.arm;
        for (const v of [l.root.x, l.root.y, l.joint.x, l.joint.y, l.end.x, l.end.y, l.angle1, l.angle2]) {
          assert.ok(Number.isFinite(v), `Non-finite reach value at f=${f}, bend=${bend}: ${JSON.stringify(l)}`);
        }
        approx(Math.hypot(l.joint.x - l.root.x, l.joint.y - l.root.y), L1, 1e-3);
        approx(Math.hypot(l.end.x - l.joint.x, l.end.y - l.joint.y), L2, 1e-3);
      }
      // At f=5 (fully extended), joint lies collinearly on root -> end and angle1 === angle2
      const ext = rig(5).limbs.arm;
      const dist = Math.hypot(dx, dy);
      approx(ext.joint.x, ext.root.x + (L1 / dist) * dx, 1e-3);
      approx(ext.joint.y, ext.root.y + (L1 / dist) * dy, 1e-3);
      approx(ext.angle1, ext.angle2, 1e-2);
    }
  }

  // Negative case: exceeding L1 + L2 + 1e-3 still throws C2V_UNREACHABLE
  assert.throws(() => compileRig({
    fps: 30, frames: 4,
    entities: [
      { id: 'root', point: true, x: 0, y: 0 },
      { id: 'tip', point: true, x: 100.05, y: 0 },
    ],
    relations: [{ id: 'ik', type: 'reach', limb: 'arm', rootAnchor: 'root.center', targetAnchor: 'tip.center', L1: 60, L2: 40 }],
  }), e => e.code === 'C2V_UNREACHABLE');
});

test('summarizeRigForWriter: preserves dual-window FK/IK entities with ikWindows & reachLimbs.when; keeps pure full-clip IK dedup and free Scene packaging', () => {
  const spec = {
    fps: 30,
    frames: 80,
    entities: [
      { id: 'Q.torso', rest: { w: 60, h: 120 }, x: 300, y: 500, anchors: { shoulder: { u: 0.7, v: 0.25 } } },
      // Dual-window FK/IK limb with FK driver: FK on [0, 40), IK on [40, 80) -> MUST NOT be deleted from summary.entities!
      { id: 'Q.arms', rest: { w: 20, h: 80 }, x: 340, y: 530 },
      { id: 'targetPt', point: true, x: 400, y: 550 },
      // Dual-window FK/IK limb WITHOUT drivers (attach-only FK on [0, 40), IK on [40, 80)) -> MUST ALSO stay in summary.entities!
      { id: 'S.torso', rest: { w: 60, h: 120 }, x: 450, y: 500, anchors: { shoulder: { u: 0.7, v: 0.25 } } },
      { id: 'S.arms', rest: { w: 20, h: 80 }, x: 490, y: 530 },
      { id: 'sTip', point: true, x: 540, y: 550 },
      // Full-clip IK WITH independent FK driver -> MUST stay in summary.entities with ikWindows!
      { id: 'R.torso', rest: { w: 60, h: 120 }, x: 600, y: 500, anchors: { shoulder: { u: 0.5, v: 0.25 } } },
      { id: 'R.arm', rest: { w: 16, h: 80 }, x: 630, y: 530 },
      { id: 'rTip', point: true, x: 690, y: 550 },
      // Pure full-clip IK (two contiguous windows [0, 30) + [30, 80), no FK driver) -> deduplicated out of entities
      { id: 'P.torso', rest: { w: 60, h: 120 }, x: 900, y: 500, anchors: { shoulder: { u: 0.5, v: 0.25 } } },
      { id: 'P.arm', rest: { w: 16, h: 80 }, x: 930, y: 530 },
      { id: 'pTip', point: true, x: 990, y: 550 },
    ],
    events: [{ id: 'e_reach_on', at: 40 }],
    drivers: [
      { id: 'd_q_fk', target: 'Q.arms.rotation', keys: [[0, 0], [39, 15]], when: [0, 'e_reach_on'] },
      { id: 'd_r_fk', target: 'R.arm.rotation', keys: [[0, 0], [79, 20]] },
    ],
    relations: [
      { id: 'att_q_fk', type: 'attach', child: 'Q.arms', parent: 'Q.torso', childAnchor: 'top', parentAnchor: 'shoulder', mode: 'pin', when: [0, 'e_reach_on'] },
      { id: 'ik_q', type: 'reach', limb: 'Q.arms', rootAnchor: 'Q.torso.shoulder', targetAnchor: 'targetPt.center', L1: 45, L2: 45, bend: 'down', when: ['e_reach_on', 80] },
      { id: 'att_s_fk', type: 'attach', child: 'S.arms', parent: 'S.torso', childAnchor: 'top', parentAnchor: 'shoulder', when: [0, 'e_reach_on'] },
      { id: 'ik_s', type: 'reach', limb: 'S.arms', rootAnchor: 'S.torso.shoulder', targetAnchor: 'sTip.center', L1: 45, L2: 45, bend: 'down', when: ['e_reach_on', 80] },
      { id: 'ik_r', type: 'reach', limb: 'R.arm', rootAnchor: 'R.torso.shoulder', targetAnchor: 'rTip.center', L1: 45, L2: 45, bend: 'down' },
      { id: 'ik_p1', type: 'reach', limb: 'P.arm', rootAnchor: 'P.torso.shoulder', targetAnchor: 'pTip.center', L1: 45, L2: 45, bend: 'down', when: [0, 30] },
      { id: 'ik_p2', type: 'reach', limb: 'P.arm', rootAnchor: 'P.torso.shoulder', targetAnchor: 'pTip.center', L1: 45, L2: 45, bend: 'down', when: [30, 80] },
    ],
  };

  const compiled = compileRig(spec);
  const summary = summarizeRigForWriter(spec, compiled);

  // 1. Q.arms & S.arms (both dual-window FK/IK) are KEPT in summary.entities with ikWindows: [[40, 80]], and appear ONCE in multiPartGroups
  const qArms = summary.entities.find(e => e.id === 'Q.arms');
  assert.ok(qArms, 'Dual-window FK/IK entity Q.arms must NOT be dropped from summary.entities');
  assert.deepEqual(qArms.ikWindows, [[40, 80]]);
  assert.deepEqual(summary.multiPartGroups.Q.filter(x => x === 'Q.arms'), ['Q.arms']);
  const qLimb = summary.reachLimbs.find(l => l.id === 'Q.arms');
  assert.deepEqual(qLimb.when, [40, 80]);

  const sArms = summary.entities.find(e => e.id === 'S.arms');
  assert.ok(sArms, 'Attach-only dual-window FK/IK entity S.arms must NOT be dropped from summary.entities');
  assert.deepEqual(sArms.ikWindows, [[40, 80]]);
  assert.deepEqual(summary.multiPartGroups.S.filter(x => x === 'S.arms'), ['S.arms']);

  // 2. R.arm (full-clip reach + independent FK driver) is KEPT in summary.entities with ikWindows: [[0, 80]]
  const rArm = summary.entities.find(e => e.id === 'R.arm');
  assert.ok(rArm, 'Entity with independent FK driver must NOT be dropped from summary.entities');
  assert.deepEqual(rArm.ikWindows, [[0, 80]]);

  // 3. P.arm (pure full-clip contiguous reach [0,30) + [30,80), no FK driver) IS deduplicated out of summary.entities
  assert.ok(!summary.entities.some(e => e.id === 'P.arm'), 'Pure full-clip IK limb should be deduplicated from entities');
  const pLimbs = summary.reachLimbs.filter(l => l.id === 'P.arm');
  assert.deepEqual(pLimbs.map(l => l.when), [[0, 30], [30, 80]]);

  // 4. Uncompiled summary (compiledRig=null) conservatively preserves symbolic-window Q.arms with symbolic ikWindows
  const uncompiledSum = summarizeRigForWriter(spec);
  const qUncomp = uncompiledSum.entities.find(e => e.id === 'Q.arms');
  assert.ok(qUncomp);
  assert.deepEqual(qUncomp.ikWindows, [['e_reach_on', 80]]);

  // 5. package.mjs rigProjectFiles supports free native SVG Scene({ frame, beat, style, rig }) without importing rig-wrappers.js
  const brief = {
    task_id: 'free-scene-pkg',
    brief: 'Hero carries backpack behind torso and touches marker.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [2, 4], frame_count: 60, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const sbReq = storyboardRequest(brief);
  const sb = {
    briefHash: sbReq.briefHash,
    analysis: { known: [{ id: 'K1', quote: 'Hero carries backpack behind torso and touches marker.', scope: 'beat' }], assets: [], missing: [], choices: [] },
    viewer: { audience: 'a', assumption: 'b', intent: 'c' },
    style: { principle: 'p', avoid: 'a', accent: '#E88B4D', techniques: [{ id: 'T1', method: 'm', effect: 'e' }] },
    concept: 'Free native scene packaging',
    beats: [{
      id: 'B1', start: 0, end: 60, before: 'a', focus: 'b', cue: 'c', after: 'd',
      action: '@hero 背着 @bag ，伸出 @hero.hand 触碰 @marker 。', copy: '',
      present: ['hero', 'bag', 'marker'], techniques: ['T1'], known: ['K1'],
    }],
  };
  const freeRigPlan = {
    fps: 30, frames: 60,
    entities: [
      { id: 'hero.body', rest: { w: 80, h: 180 }, x: 400, y: 600 },
      { id: 'hero.hand', point: true, x: 520, y: 660 },
      { id: 'bag', rest: { w: 45, h: 65 }, x: 380, y: 630 },
      { id: 'marker', point: true, x: 520, y: 660 },
    ],
    relations: [
      { id: 'r_bag', type: 'attach', child: 'bag', parent: 'hero.body', childAnchor: 'right', parentAnchor: 'left', layer: 'behind' },
      { id: 'r_hand', type: 'align', target: 'hero.hand.center', ref: 'marker.center', axes: 'xy' },
    ],
  };
  const freeSceneCode = [
    "import React from 'react';",
    'export default function Scene({ frame, beat, style, rig }) {',
    "  const h = rig.entities['hero.body'];",
    "  const bag = rig.entities.bag;",
    "  const hand = rig.entities['hero.hand'];",
    '  return (',
    '    <svg data-c2v-id="scene-root" viewBox="0 0 1920 1080" width="1920" height="1080">',
    '      <g data-c2v-id="camera">',
    '        {bag.layer === "behind" && <g data-c2v-id="bag"><rect x={bag.x} y={bag.y} width={bag.w} height={bag.h} /></g>}',
    '        <g data-c2v-id="hero">',
    '          <g data-c2v-part="body"><rect x={h.x} y={h.y} width={h.w} height={h.h} /></g>',
    '          <g data-c2v-part="hand"><circle cx={hand.x} cy={hand.y} r={8} /></g>',
    '        </g>',
    '      </g>',
    '    </svg>',
    '  );',
    '}',
  ].join('\n');
  const pkg = rigProjectFiles(brief, sb, freeRigPlan, freeSceneCode);
  assert.ok(!pkg.files['entry.jsx'].includes('rig-wrappers'), 'entry.jsx must not force-import rig-wrappers.js');
  assert.match(pkg.files['entry.jsx'], /<Scene frame=\{frame\} beat=\{beat\} style=\{direction\.storyboard\.style\} rig=\{sampleRig\(frame\)\} \/>/);
  assert.ok(pkg.files['rig-wrappers.js']);
  const dir = JSON.parse(pkg.files['direction.json']);
  assert.deepEqual(Object.keys(dir.hashes).sort(), ['brief', 'compiler', 'rigPlan', 'storyboard', 'wrappers']);
  assert.equal(dir.hashes.compiler, digest(pkg.files['rig-compile.js']));
  assert.equal(dir.hashes.wrappers, digest(pkg.files['rig-wrappers.js']));
});

function createDirectorStoryboardFixture() {
  const brief = {
    task_id: 'l1-director-fixture',
    brief: 'A courier walks across a sunlit courtyard carrying a lantern and sets it on a stone plinth. No narration.',
    delivery: { width: 1920, height: 1080, fps: 30, duration_s: [4, 8], frame_count: 180, audio_required: false, video_format: 'MP4' },
    assets: [],
  };
  const req = storyboardRequest(brief);
  const sb = {
    briefHash: req.briefHash,
    analysis: {
      known: [
        { id: 'K_walk', quote: 'A courier walks across a sunlit courtyard carrying a lantern', scope: 'beat' },
        { id: 'K_place', quote: 'sets it on a stone plinth', scope: 'beat' },
        { id: 'K_silent', quote: 'No narration.', scope: 'global' },
      ],
      assets: [],
      missing: [],
      choices: [
        { id: 'C_light', question: 'Time of day?', decision: 'Late afternoon golden courtyard sun.', why: 'Gives clear silhouette and warm lantern contrast.' },
      ],
    },
    viewer: {
      audience: 'General animation viewers (UNIQUE_VIEWER_SENTINEL)',
      assumption: 'Assumes the lantern is merely decorative background.',
      intent: 'Feel the quiet weight and care of placing the lantern on the plinth.',
    },
    style: {
      principle: 'Matte editorial gouache illustration with bold clear silhouettes.',
      avoid: 'Tiny stick figures or glossy plastic highlights.',
      accent: '#E07A38',
      techniques: [
        { id: 'T_silhouette', method: 'Hold 10 frames before lantern release with gentle settling ease (UNIQUE_TECH_METHOD)', effect: 'Immediate figure-ground clarity (UNIQUE_TECH_EFFECT)' },
      ],
      palette: {
        ground: 'Warm limestone cream #F4EAD5 (UNIQUE_PALETTE_GROUND)',
        primary: 'Deep indigo cloak #23314A',
        secondary: 'Terracotta courtyard walls #C97A5B',
        moodProgression: 'Bright golden afternoon warming into amber dusk glow (UNIQUE_MOOD_PROG)',
      },
      visualGrammar: {
        medium: 'Matte gouache vector illustration (UNIQUE_MEDIUM)',
        lineAndFinish: 'Soft charcoal 2px ink contour with subtle paper grain (UNIQUE_LINE_FINISH)',
        figureScale: 'Medium-wide framing where courier stands 46%-52% of 1080p frame height',
      },
      lookSheet: [
        {
          target: 'courier',
          visualCues: 'Layered indigo travel cloak, leather satchel strap, windswept scarf (UNIQUE_LOOK_COURIER)',
          proportion: 'Head-to-body ratio 1:5.5; occupies roughly half frame height in medium shot',
        },
        {
          target: 'courier.hand',
          visualCues: 'Wrapped fingerless linen glove gripping brass handle (UNIQUE_LOOK_HAND)',
        },
        {
          target: 'lantern',
          visualCues: 'Hexagonal brass frame with frosted amber glass panes',
          proportion: 'Roughly one-quarter of courier torso height',
        },
        {
          target: 'plinth',
          visualCues: 'Weathered carved limestone pedestal with beveled cap',
          proportion: 'Waist-high relative to courier',
        },
      ],
    },
    concept: 'A courier carries a glowing lantern across a courtyard and settles it gently onto a stone plinth.',
    arc: 'Unobstructed sunlit traversal builds quiet anticipation, culminating in a warm grounded stillness as the lantern meets stone (UNIQUE_ARC_SENTINEL).',
    beats: [
      {
        id: 'B1_walk',
        start: 0,
        end: 90,
        before: 'Quiet courtyard awaits entry.',
        focus: 'Courier stride and swaying lantern.',
        cue: 'Steady left-to-right walk toward plinth.',
        after: 'Viewer anticipates lantern placement.',
        action: '信使 @courier 从左侧步入庭院，用右手 @courier.hand 提着灯笼 @lantern 稳定走向石台 @plinth 。',
        copy: 'COURTYARD DUSK (UNIQUE_COPY_SENTINEL)',
        present: ['courier', 'lantern', 'plinth'],
        techniques: ['T_silhouette'],
        known: ['K_walk'],
        choices: ['C_light'],
        rules: [],
        events: [
          { id: 'ev_carry', participants: ['courier.hand', 'lantern'], source: ['K_walk'], summary: 'Courier carries lantern across courtyard' },
        ],
        staging: {
          framing: 'Medium-wide shot; courier fills ~48% frame height on left-third walking toward plinth on right-third.',
          camera: 'Gentle rightward tracking pan keeping courier and plinth balanced in frame.',
          environment: {
            background: 'Sun-washed ochre stucco courtyard wall with distant cypress crowns against pale sky (UNIQUE_ENV_BG).',
            midground: 'Flagstone pavers, terracotta planters, and arched wooden doorway casting soft diagonal shadows (UNIQUE_ENV_MG).',
            lighting: 'Low warm afternoon key light from upper-left with cool slate ambient bounce in shadow (UNIQUE_ENV_LIGHT).',
          },
          blocking: 'Courier starts screen-left facing right along consistent 180-degree axis toward plinth on screen-right.',
          transition: 'Continuous camera motion into Beat 2 with zero cut.',
        },
      },
      {
        id: 'B2_place',
        start: 90,
        end: 180,
        before: 'Courier arrives beside plinth.',
        focus: 'Lantern base meeting stone cap.',
        cue: 'Controlled lowering and gentle release.',
        after: 'Calm settled composition.',
        action: '信使 @courier 停在石台 @plinth 左侧，右手 @courier.hand 将灯笼 @lantern 稳稳放到 @plinth 顶面并松手停驻。',
        copy: '',
        present: ['courier', 'lantern', 'plinth'],
        techniques: ['T_silhouette'],
        known: ['K_place'],
        choices: [],
        rules: [],
        events: [
          { id: 'ev_set_down', participants: ['courier.hand', 'lantern', 'plinth'], after: 'ev_carry', source: ['K_place'], summary: 'Courier places lantern onto stone plinth' },
        ],
        staging: {
          framing: 'Medium two-shot holding courier and plinth centered with ~52% subject height.',
          camera: 'Subtle slow push-in settling to static hold as lantern rests.',
          environment: {
            background: 'Deepening amber courtyard wall with trailing ivy silhouettes.',
            midground: 'Textured flagstone floor and distant courtyard arcade receding into soft warmth.',
            lighting: 'Afternoon sun dips lower while lantern casts a focused amber pool over the stone cap.',
          },
          blocking: 'Courier remains screen-left facing right; plinth stays anchored screen-right with hand lowering vertically.',
          transition: 'Hold clean final composition to end of clip (no blank fade-out).',
        },
      },
    ],
  };
  return { brief, req, sb };
}

test('L1 Director Storyboard: full art direction + staging passes default & strict mode; storyboardRequest defaults strict; legacy passes default and fails strict mode', () => {
  const { brief, req, sb } = createDirectorStoryboardFixture();

  // Option 1 (P1-7 / P1-B): new storyboardRequest defaults requireDirectorStaging: true with strict directorStoryboardForm
  assert.equal(req.requireDirectorStaging, true);
  assert.equal(req.form, directorStoryboardForm);
  assert.ok(req.form.required.includes('arc'));
  assert.ok(req.form.properties.style.required.includes('palette'));
  assert.ok(req.form.properties.style.required.includes('visualGrammar'));
  assert.ok(req.form.properties.style.required.includes('lookSheet'));
  assert.ok(req.form.properties.beats.items.required.includes('staging'));

  const relaxedReq = storyboardRequest(brief, { requireDirectorStaging: false });
  assert.equal(relaxedReq.requireDirectorStaging, false);
  assert.equal(relaxedReq.form, storyboardForm);
  assert.ok(!relaxedReq.form.required.includes('arc'));
  assert.equal(storyboardRequest(brief, null).requireDirectorStaging, true);

  // storyboardRequest fieldGuide documents all new director fields & I/O ownership
  for (const key of ['style.palette', 'style.visualGrammar', 'style.lookSheet', 'arc', 'beats[].staging']) {
    assert.equal(typeof req.fieldGuide[key], 'string', `fieldGuide must document ${key}`);
    assert.ok(req.fieldGuide[key].trim().length > 0);
  }

  // Full new director storyboard passes BOTH default and strict requireDirectorStaging mode
  const resDefault = checkStoryboard(brief, sb);
  const resStrict = checkStoryboard(brief, sb, { requireDirectorStaging: true });
  assert.deepEqual(resStrict.entities.sort(), ['courier', 'lantern', 'plinth']);
  assert.deepEqual(resStrict.parts, ['courier.hand']);
  assert.deepEqual(resDefault.keys.sort(), resStrict.keys.sort());

  // Legacy storyboard without palette / visualGrammar / lookSheet / arc / staging
  const legacySb = structuredClone(sb);
  delete legacySb.style.palette;
  delete legacySb.style.visualGrammar;
  delete legacySb.style.lookSheet;
  delete legacySb.arc;
  for (const b of legacySb.beats) delete b.staging;

  // 100% backward compatible in default mode and with options=null (P2-2: zero TypeError!)
  assert.ok(checkStoryboard(brief, legacySb));
  assert.ok(checkStoryboard(brief, legacySb, null));
  assert.ok(checkStoryboardForRequest(relaxedReq, legacySb));

  // Request-bound checker enforces strictness carried by req (P1-B: prevents runners from forgetting strict flag)
  assert.ok(checkStoryboardForRequest(req, sb));
  assert.throws(
    () => checkStoryboardForRequest(req, legacySb),
    err => err.code === 'C2V_STORYBOARD_DIRECTOR_INCOMPLETE' && err.detail.missing.includes('arc')
  );

  // Rejected in strict mode with exact missing field list
  assert.throws(
    () => checkStoryboard(brief, legacySb, { requireDirectorStaging: true }),
    err => {
      assert.equal(err.code, 'C2V_STORYBOARD_DIRECTOR_INCOMPLETE');
      assert.deepEqual(err.detail.missing, ['style.palette', 'style.visualGrammar', 'style.lookSheet', 'arc', 'beats[].staging']);
      assert.deepEqual(err.detail.missingStagingBeats, ['B1_walk', 'B2_place']);
      assert.match(err.message, /style\.palette/);
      assert.match(err.message, /style\.visualGrammar/);
      assert.match(err.message, /style\.lookSheet/);
      assert.match(err.message, /\barc\b/);
      assert.match(err.message, /beats\[\]\.staging/);
      return true;
    }
  );

  // Single missing director field (only arc missing) reports exact item
  const missingArc = structuredClone(sb);
  delete missingArc.arc;
  assert.throws(
    () => checkStoryboard(brief, missingArc, { requireDirectorStaging: true }),
    err => err.code === 'C2V_STORYBOARD_DIRECTOR_INCOMPLETE' && err.detail.missing.length === 1 && err.detail.missing[0] === 'arc'
  );
});

test('L1 Director Storyboard negative 1 & 2: partial staging -> C2V_STORYBOARD_STAGING_INCOMPLETE; undeclared/duplicate lookSheet -> C2V_STORYBOARD_LOOKSHEET', () => {
  const { brief, sb } = createDirectorStoryboardFixture();

  // Negative 1: partial beat staging (B1 has staging, B2 missing staging)
  const partial1 = structuredClone(sb);
  delete partial1.beats[1].staging;
  assert.throws(
    () => checkStoryboard(brief, partial1),
    err => err.code === 'C2V_STORYBOARD_STAGING_INCOMPLETE' && err.detail.missingBeats.includes('B2_place')
  );

  // Partial beat staging reversed (B1 missing staging, B2 has staging)
  const partial2 = structuredClone(sb);
  delete partial2.beats[0].staging;
  assert.throws(
    () => checkStoryboard(brief, partial2),
    err => err.code === 'C2V_STORYBOARD_STAGING_INCOMPLETE' && err.detail.missingBeats.includes('B1_walk')
  );

  // Negative 2a: lookSheet target referencing undeclared entity
  const undeclaredEnt = structuredClone(sb);
  undeclaredEnt.style.lookSheet.push({ target: 'fountain', visualCues: 'Mossy basin' });
  assert.throws(
    () => checkStoryboard(brief, undeclaredEnt),
    err => err.code === 'C2V_STORYBOARD_LOOKSHEET' && err.detail.kind === 'undeclared_target' && err.detail.target === 'fountain'
  );

  // Negative 2b: lookSheet target referencing undeclared part of declared entity
  const undeclaredPart = structuredClone(sb);
  undeclaredPart.style.lookSheet.push({ target: 'courier.boots', visualCues: 'Worn leather boots' });
  assert.throws(
    () => checkStoryboard(brief, undeclaredPart),
    err => err.code === 'C2V_STORYBOARD_LOOKSHEET' && err.detail.kind === 'undeclared_target' && err.detail.target === 'courier.boots'
  );

  // Negative 2c: duplicate lookSheet target
  const dupTarget = structuredClone(sb);
  dupTarget.style.lookSheet.push({ target: 'lantern', visualCues: 'Duplicate entry' });
  assert.throws(
    () => checkStoryboard(brief, dupTarget),
    err => err.code === 'C2V_STORYBOARD_LOOKSHEET' && err.detail.kind === 'duplicate_target' && err.detail.target === 'lantern'
  );
});

test('L1 Director Storyboard negative 3: full beats[].staging @id firewall -> C2V_STORYBOARD_STAGING_MENTION (blocking, fullwidth ＠, 2@lamp, foo_@lamp; emails & @2x safe)', () => {
  const { brief, sb } = createDirectorStoryboardFixture();

  // Valid emails & scale tags across staging slots MUST NOT trigger false positives
  const withEmails = structuredClone(sb);
  withEmails.beats[0].staging.environment.background = 'Notice board displaying hello@example.com and support+1@sub.domain.org under warm stucco.';
  withEmails.beats[0].staging.environment.midground = 'Painted shop sign reading a@b.com beside potted terracotta olive trees at @2x crispness.';
  withEmails.beats[0].staging.environment.lighting = 'Golden sunset light modeled at 60fps@1080p clarity with contact contact_team@studio.io watermark absent.';
  withEmails.beats[0].staging.blocking = 'Courier walks left to right past shop sign a@b.com at @2x resolution.';
  assert.ok(checkStoryboard(brief, withEmails, { requireDirectorStaging: true }));

  // Standalone @prop in environment.background -> rejected
  const bgMention = structuredClone(sb);
  bgMention.beats[0].staging.environment.background = 'Courtyard archway framing @prop against warm wall.';
  assert.throws(
    () => checkStoryboard(brief, bgMention),
    err => err.code === 'C2V_STORYBOARD_STAGING_MENTION'
      && err.detail.beat === 'B1_walk'
      && err.detail.field === 'environment.background'
      && err.detail.token === '@prop'
  );

  // @entity.part in environment.midground -> rejected
  const mgMention = structuredClone(sb);
  mgMention.beats[1].staging.environment.midground = 'Flagstone courtyard beside (@courier.hand) shadow.';
  assert.throws(
    () => checkStoryboard(brief, mgMention),
    err => err.code === 'C2V_STORYBOARD_STAGING_MENTION'
      && err.detail.beat === 'B2_place'
      && err.detail.field === 'environment.midground'
      && err.detail.token === '@courier.hand'
  );

  // CJK-adjacent @id in environment.lighting -> rejected
  const lightMention = structuredClone(sb);
  lightMention.beats[1].staging.environment.lighting = '黄昏暖光照亮角落@lantern并拉出柔和投影。';
  assert.throws(
    () => checkStoryboard(brief, lightMention),
    err => err.code === 'C2V_STORYBOARD_STAGING_MENTION'
      && err.detail.beat === 'B2_place'
      && err.detail.field === 'environment.lighting'
      && err.detail.token === '@lantern'
  );

  // P1-2: @id in blocking, framing, camera, transition -> ALL rejected with C2V_STORYBOARD_STAGING_MENTION
  for (const field of ['blocking', 'framing', 'camera', 'transition']) {
    const bad = structuredClone(sb);
    bad.beats[0].staging[field] = `Reference to @lamp inside ${field}.`;
    assert.throws(
      () => checkStoryboard(brief, bad),
      err => err.code === 'C2V_STORYBOARD_STAGING_MENTION'
        && err.detail.beat === 'B1_walk'
        && err.detail.field === field
        && err.detail.token === '@lamp',
      `Expected C2V_STORYBOARD_STAGING_MENTION for staging.${field}`
    );
  }

  // P2-1: Fullwidth ＠lamp, digit-prefixed 2@lamp / 2@T.mouth, and underscore-prefixed foo_@lamp / foo_@T.mouth -> ALL rejected
  for (const [label, sample, expectedToken] of [
    ['fullwidth', '背景墙角挂着全角＠lamp散发暖光', '＠lamp'],
    ['digit-prefixed', '左侧有2@lamp照亮走廊', '@lamp'],
    ['underscore-prefixed', '右侧靠着foo_@lamp装饰灯', '@lamp'],
    ['digit-prefixed-part', '靠近2@T.mouth的暖光反射', '@T.mouth'],
    ['underscore-prefixed-part', '映在foo_@T.mouth附近的投影', '@T.mouth'],
  ]) {
    const bad = structuredClone(sb);
    bad.beats[0].staging.environment.midground = sample;
    assert.throws(
      () => checkStoryboard(brief, bad),
      err => err.code === 'C2V_STORYBOARD_STAGING_MENTION' && err.detail.token === expectedToken,
      `Expected C2V_STORYBOARD_STAGING_MENTION for ${label} case: ${sample}`
    );
  }
});

test('L1 Director Storyboard negative 4: strict schema rejects duplicate accent in palette, extra keys, empty lookSheet, and blank strings', () => {
  const { brief, sb } = createDirectorStoryboardFixture();

  // Duplicate accent inside style.palette -> C2V_STORYBOARD_SCHEMA
  const dupAccent = structuredClone(sb);
  dupAccent.style.palette.accent = '#FF5500';
  assert.throws(() => checkStoryboard(brief, dupAccent), err => err.code === 'C2V_STORYBOARD_SCHEMA');

  // Empty lookSheet -> C2V_STORYBOARD_SCHEMA (minItems: 1)
  const emptyLook = structuredClone(sb);
  emptyLook.style.lookSheet = [];
  assert.throws(() => checkStoryboard(brief, emptyLook), err => err.code === 'C2V_STORYBOARD_SCHEMA');

  // Blank whitespace proportion in lookSheet -> C2V_STORYBOARD_SCHEMA
  const blankProp = structuredClone(sb);
  blankProp.style.lookSheet[0].proportion = '   ';
  assert.throws(() => checkStoryboard(brief, blankProp), err => err.code === 'C2V_STORYBOARD_SCHEMA');

  // Blank arc -> C2V_STORYBOARD_SCHEMA
  const blankArc = structuredClone(sb);
  blankArc.arc = '  \t ';
  assert.throws(() => checkStoryboard(brief, blankArc), err => err.code === 'C2V_STORYBOARD_SCHEMA');

  // Extra property in staging.environment -> C2V_STORYBOARD_SCHEMA
  const extraEnv = structuredClone(sb);
  extraEnv.beats[0].staging.environment.foreground = 'Extra forbidden key';
  assert.throws(() => checkStoryboard(brief, extraEnv), err => err.code === 'C2V_STORYBOARD_SCHEMA');

  // Missing required field in staging -> C2V_STORYBOARD_SCHEMA
  const missingTrans = structuredClone(sb);
  delete missingTrans.beats[0].staging.transition;
  assert.throws(() => checkStoryboard(brief, missingTrans), err => err.code === 'C2V_STORYBOARD_SCHEMA');
});

test('L1 I/O projections: projectStoryboardForL2 retains beat techniques & strips art/scenery noise; projectStoryboardForL3 preserves known quotes, assets & full style/arc/staging', () => {
  const { sb } = createDirectorStoryboardFixture();
  // Add a non-empty asset to verify L3 assets projection preserves exact { path, use }
  sb.analysis.assets = [{ path: 'refs/courtyard-palette.png', use: 'Reference courtyard ochre texture' }];

  // 1. projectStoryboardForL2 exact shape, beat techniques {id, method}, & strict noise exclusion
  const l2 = projectStoryboardForL2(sb);
  assert.deepEqual(Object.keys(l2).sort(), ['beats', 'briefHash', 'concept', 'scaleGuidance']);
  assert.equal(l2.briefHash, sb.briefHash);
  assert.equal(l2.concept, sb.concept);
  assert.deepEqual(Object.keys(l2.scaleGuidance).sort(), ['figureScale', 'lookSheetProportions']);
  assert.equal(l2.scaleGuidance.figureScale, sb.style.visualGrammar.figureScale);
  assert.deepEqual(l2.scaleGuidance.lookSheetProportions, {
    courier: sb.style.lookSheet[0].proportion,
    lantern: sb.style.lookSheet[2].proportion,
    plinth: sb.style.lookSheet[3].proportion,
  });
  assert.equal(Object.hasOwn(l2.scaleGuidance.lookSheetProportions, 'courier.hand'), false);
  assert.equal(l2.beats.length, 2);
  assert.deepEqual(
    Object.keys(l2.beats[0]).sort(),
    ['action', 'blocking', 'camera', 'end', 'events', 'framing', 'id', 'present', 'start', 'techniques', 'transition']
  );
  assert.deepEqual(l2.beats[0].techniques, [
    { id: 'T_silhouette', method: sb.style.techniques[0].method },
  ]);
  assert.equal(l2.beats[0].framing, sb.beats[0].staging.framing);
  assert.equal(l2.beats[0].camera, sb.beats[0].staging.camera);
  assert.equal(l2.beats[0].blocking, sb.beats[0].staging.blocking);
  assert.equal(l2.beats[0].transition, sb.beats[0].staging.transition);
  assert.equal(l2.beats[0].events.length, 1);

  // Verify ZERO leakage of environment, palette, medium/lineAndFinish, visualCues, technique effect, copy, viewer, arc, analysis
  const l2Json = JSON.stringify(l2);
  for (const forbidden of [
    'environment', 'palette', 'copy', 'viewer', 'lookSheet"', 'courtyard-palette.png',
    'UNIQUE_ENV_BG', 'UNIQUE_ENV_MG', 'UNIQUE_ENV_LIGHT',
    'UNIQUE_PALETTE_GROUND', 'UNIQUE_MOOD_PROG',
    'UNIQUE_MEDIUM', 'UNIQUE_LINE_FINISH',
    'UNIQUE_LOOK_COURIER', 'UNIQUE_LOOK_HAND',
    'UNIQUE_COPY_SENTINEL', 'UNIQUE_VIEWER_SENTINEL', 'UNIQUE_TECH_EFFECT', 'UNIQUE_ARC_SENTINEL',
  ]) {
    assert.ok(!l2Json.includes(forbidden), `L2 projection must not leak "${forbidden}"`);
  }

  // 2. projectStoryboardForL3 exact shape: preserves verbatim known quotes & assets + full art direction, strips raw analysis
  const l3 = projectStoryboardForL3(sb);
  assert.deepEqual(Object.keys(l3).sort(), ['arc', 'assets', 'beats', 'briefHash', 'concept', 'known', 'style', 'viewer']);
  assert.equal(Object.hasOwn(l3, 'analysis'), false);
  assert.equal(l3.briefHash, sb.briefHash);
  assert.deepEqual(l3.known, [
    { id: 'K_walk', quote: 'A courier walks across a sunlit courtyard carrying a lantern', scope: 'beat' },
    { id: 'K_place', quote: 'sets it on a stone plinth', scope: 'beat' },
    { id: 'K_silent', quote: 'No narration.', scope: 'global' },
  ]);
  assert.deepEqual(l3.assets, [{ path: 'refs/courtyard-palette.png', use: 'Reference courtyard ochre texture' }]);
  assert.equal(l3.concept, sb.concept);
  assert.equal(l3.arc, sb.arc);
  assert.deepEqual(l3.viewer, sb.viewer);
  assert.deepEqual(l3.style, sb.style);
  assert.equal(l3.beats.length, 2);
  assert.deepEqual(
    Object.keys(l3.beats[0]).sort(),
    ['action', 'after', 'before', 'copy', 'cue', 'end', 'focus', 'id', 'present', 'staging', 'start', 'techniques']
  );
  assert.deepEqual(l3.beats[0].staging, sb.beats[0].staging);
  assert.equal(Object.hasOwn(l3.beats[0], 'known'), false);
  assert.equal(Object.hasOwn(l3.beats[0], 'choices'), false);
  assert.equal(Object.hasOwn(l3.beats[0], 'rules'), false);
  assert.equal(Object.hasOwn(l3.beats[0], 'events'), false);

  // Immutability check: mutating projections leaves original storyboard untouched
  l2.beats[0].present.push('mutated');
  l3.known[0].quote = 'mutated';
  l3.assets[0].path = 'mutated';
  l3.style.palette.ground = 'mutated';
  l3.beats[0].staging.environment.background = 'mutated';
  assert.ok(!sb.beats[0].present.includes('mutated'));
  assert.notEqual(sb.analysis.known[0].quote, 'mutated');
  assert.notEqual(sb.analysis.assets[0].path, 'mutated');
  assert.notEqual(sb.style.palette.ground, 'mutated');
  assert.notEqual(sb.beats[0].staging.environment.background, 'mutated');

  // Legacy storyboard projection returns clean nulls / empty maps without crashing
  const legacy = structuredClone(sb);
  delete legacy.style.palette;
  delete legacy.style.visualGrammar;
  delete legacy.style.lookSheet;
  delete legacy.arc;
  for (const b of legacy.beats) delete b.staging;
  const l2Legacy = projectStoryboardForL2(legacy);
  assert.deepEqual(l2Legacy.scaleGuidance, { figureScale: null, lookSheetProportions: {} });
  assert.equal(l2Legacy.beats[0].framing, null);
  assert.equal(l2Legacy.beats[0].camera, null);
  assert.equal(l2Legacy.beats[0].blocking, null);
  assert.equal(l2Legacy.beats[0].transition, null);
  assert.deepEqual(l2Legacy.beats[0].techniques, [{ id: 'T_silhouette', method: sb.style.techniques[0].method }]);
  const l3Legacy = projectStoryboardForL3(legacy);
  assert.equal(l3Legacy.arc, null);
  assert.equal(l3Legacy.beats[0].staging, null);
  assert.equal(l3Legacy.known.length, 3);
});

test('L1->L2->L3 formal request constructors: rigPlanRequest & sceneRequest validate storyboard, strip private brief fields, and wire projections', () => {
  const { brief, sb } = createDirectorStoryboardFixture();
  const briefWithSecret = { ...brief, privateRubric: 'DO_NOT_LEAK', hiddenScore: 99 };
  const rigPlan = {
    fps: 30,
    frames: 180,
    entities: [
      { id: 'courier.body', rest: { w: 140, h: 520 }, x: 300, y: 400, anchors: { handAnchor: { u: 0.85, v: 0.52 } } },
      { id: 'courier.hand', point: true, x: 419, y: 670 },
      { id: 'lantern', rest: { w: 72, h: 110 }, x: 383, y: 670 },
      { id: 'plinth', rest: { w: 180, h: 240 }, x: 1180, y: 680 },
    ],
    relations: [
      { id: 'r_hand', type: 'attach', child: 'courier.hand', parent: 'courier.body', childAnchor: 'center', parentAnchor: 'handAnchor' },
      { id: 'r_lantern', type: 'attach', child: 'lantern', parent: 'courier.hand', childAnchor: 'top', parentAnchor: 'center', layer: 'front' },
    ],
  };
  const compiled = compileRig(rigPlan);

  // 1. rigPlanRequest returns public brief + L2 projection + prompt.md instructions
  const l2Req = rigPlanRequest(briefWithSecret, sb, { requireDirectorStaging: true });
  assert.deepEqual(Object.keys(l2Req).sort(), ['briefHash', 'input', 'instructions', 'storyboardForL2']);
  assert.equal(l2Req.briefHash, sb.briefHash);
  assert.equal(l2Req.input.privateRubric, undefined);
  assert.equal(l2Req.input.brief, brief.brief);
  assert.deepEqual(l2Req.storyboardForL2, projectStoryboardForL2(sb));
  assert.match(l2Req.instructions, /projectStoryboardForL2/);

  // 2. sceneRequest returns public brief + L3 projection (incl. known/assets) + summarizeRigForWriter + writer-prompt.md
  const l3Req = sceneRequest(briefWithSecret, sb, rigPlan, compiled, { requireDirectorStaging: true });
  assert.deepEqual(Object.keys(l3Req).sort(), ['briefHash', 'input', 'instructions', 'rigSummary', 'storyboardForL3']);
  assert.equal(l3Req.briefHash, sb.briefHash);
  assert.equal(l3Req.input.privateRubric, undefined);
  assert.equal(l3Req.input.brief, brief.brief);
  assert.deepEqual(l3Req.storyboardForL3, projectStoryboardForL3(sb));
  assert.equal(l3Req.storyboardForL3.known.length, 3);
  assert.deepEqual(l3Req.rigSummary, summarizeRigForWriter(rigPlan, compiled));
  assert.match(l3Req.instructions, /权威优先级/);

  // 2b. P1-A: sceneRequest compiles rigPlan automatically when compiled=null and hard-rejects compile/clock/coverage errors
  const l3AutoCompile = sceneRequest(briefWithSecret, sb, rigPlan, null, null);
  assert.deepEqual(l3AutoCompile.rigSummary.resolvedEvents, compiled.events);

  const wrongClockRig = { ...structuredClone(rigPlan), frames: 120 };
  assert.throws(() => sceneRequest(brief, sb, wrongClockRig), err => err.code === 'C2V_STORYBOARD_CLOCK');

  const missingIdentityRig = structuredClone(rigPlan);
  missingIdentityRig.entities = missingIdentityRig.entities.filter(e => e.id !== 'plinth');
  assert.throws(() => sceneRequest(brief, sb, missingIdentityRig), err => err.code === 'C2V_STORYBOARD_COVERAGE');

  const badCompileRig = structuredClone(rigPlan);
  badCompileRig.relations.push({ id: 'r_cycle', type: 'attach', child: 'courier.body', parent: 'courier.hand' });
  assert.throws(() => sceneRequest(brief, sb, badCompileRig), err => err.code === 'C2V_CYCLE');

  // 3. Legacy storyboard works in default mode (incl. options=null) and fails when strict=true is passed
  const legacySb = structuredClone(sb);
  delete legacySb.style.palette;
  delete legacySb.style.visualGrammar;
  delete legacySb.style.lookSheet;
  delete legacySb.arc;
  for (const b of legacySb.beats) delete b.staging;
  assert.ok(rigPlanRequest(brief, legacySb, null));
  assert.ok(sceneRequest(brief, legacySb, rigPlan, compiled, null));
  assert.throws(() => rigPlanRequest(brief, legacySb, { requireDirectorStaging: true }), err => err.code === 'C2V_STORYBOARD_DIRECTOR_INCOMPLETE');
  assert.throws(() => sceneRequest(brief, legacySb, rigPlan, compiled, { requireDirectorStaging: true }), err => err.code === 'C2V_STORYBOARD_DIRECTOR_INCOMPLETE');
});

test('P1-3 auditRigAgainstStoryboard relaxedHandoffs: distinguishes beat-boundary cut relaxation from mid-beat relaxation', () => {
  const { sb } = createDirectorStoryboardFixture();
  sb.beats[0].staging.transition = 'Hard cut at beat boundary to courtyard close-up.';
  sb.beats[1].staging.transition = 'Cut in on close-up; hold cleanly to clip end.';

  const rigPlan = {
    fps: 30,
    frames: 180,
    entities: [
      { id: 'courier.body', rest: { w: 140, h: 520 }, x: 300, y: 400, anchors: { handAnchor: { u: 0.85, v: 0.52 } } },
      { id: 'courier.hand', point: true, x: 419, y: 670 },
      { id: 'lantern', rest: { w: 72, h: 110 }, x: 383, y: 670 },
      { id: 'plinth', rest: { w: 180, h: 240 }, x: 1180, y: 680 },
    ],
    events: [
      { id: 'e_mid', at: 45 },
      { id: 'e_cut', at: 90 },
      { id: 'e_normal', at: 135 },
    ],
    relations: [
      { id: 'r_hand_base', type: 'attach', child: 'courier.hand', parent: 'courier.body', childAnchor: 'center', parentAnchor: 'handAnchor' },
      // Normal default maxJump (<= 4) -> must NOT appear in relaxedHandoffs
      { id: 'r_lantern_init', type: 'attach', child: 'lantern', parent: 'courier.hand', childAnchor: 'top', parentAnchor: 'center', when: [0, 'e_mid'], maxJump: 4 },
      // Off-boundary relaxation at f=45 (45 frames away from boundaries 0 and 90!) -> nearBeatBoundary: false & in offBoundaryRelaxedHandoffs
      { id: 'r_lantern_mid_relax', type: 'attach', child: 'lantern', parent: 'plinth', childAnchor: 'bottom', parentAnchor: 'top', when: ['e_mid', 'e_cut'], maxJump: 1200 },
      // Beat-boundary cut relaxation at f=90 (0 frames from boundary 90) -> nearBeatBoundary: true & NOT in offBoundaryRelaxedHandoffs
      { id: 'r_lantern_cut_relax', type: 'attach', child: 'lantern', parent: 'courier.hand', childAnchor: 'top', parentAnchor: 'center', when: ['e_cut', 'e_normal'], maxJump: 1200 },
      // Normal close handoff (omitted maxJump) -> must NOT appear in relaxedHandoffs
      { id: 'r_lantern_end', type: 'attach', child: 'lantern', parent: 'courier.hand', childAnchor: 'top', parentAnchor: 'center', when: ['e_normal', 180] },
    ],
  };

  const compiled = compileRig(rigPlan);
  const audit = auditRigAgainstStoryboard(sb, rigPlan, compiled);
  assert.equal(audit.relaxedHandoffs.length, 2);
  assert.equal(audit.offBoundaryRelaxedHandoffs.length, 1);

  const midEntry = audit.relaxedHandoffs.find(x => x.relationId === 'r_lantern_mid_relax');
  assert.equal(midEntry.child, 'lantern');
  assert.equal(midEntry.parent, 'plinth');
  assert.equal(midEntry.maxJump, 1200);
  assert.equal(midEntry.startFrame, 45);
  assert.equal(midEntry.distanceToBoundaryFrames, 45);
  assert.equal(midEntry.nearBeatBoundary, false);
  assert.equal(midEntry.beatTransition, sb.beats[0].staging.transition);
  assert.deepEqual(audit.offBoundaryRelaxedHandoffs, [midEntry]);

  const cutEntry = audit.relaxedHandoffs.find(x => x.relationId === 'r_lantern_cut_relax');
  assert.equal(cutEntry.startFrame, 90);
  assert.equal(cutEntry.nearestBeatBoundary, 90);
  assert.equal(cutEntry.distanceToBoundaryFrames, 0);
  assert.equal(cutEntry.nearBeatBoundary, true);
  assert.match(cutEntry.beatTransition, /Hard cut at beat boundary/);
  assert.match(cutEntry.beatTransition, /Cut in on close-up/);
});

test('L1 Director Storyboard end-to-end packaging: rigProjectFiles + verifyV1Integrity passes with zero downstream regression', async () => {
  const { brief, sb } = createDirectorStoryboardFixture();
  const rigPlan = {
    fps: 30,
    frames: 180,
    entities: [
      { id: 'courier.body', rest: { w: 140, h: 520 }, x: 300, y: 400, anchors: { handAnchor: { u: 0.85, v: 0.52 } } },
      { id: 'courier.hand', point: true, x: 420, y: 670 },
      { id: 'lantern', rest: { w: 72, h: 110 }, x: 420, y: 670 },
      { id: 'plinth', rest: { w: 180, h: 240 }, x: 1180, y: 680 },
    ],
    events: [
      { id: 'e_arrive', at: 90 },
      { id: 'e_settle', at: 135 },
    ],
    drivers: [
      { id: 'd_walk', target: 'courier.body.x', keys: [[0, 300], [89, 1020]], when: [0, 90], easing: 'easeInOut' },
      { id: 'd_hand_x', target: 'courier.hand.x', keys: [[90, 'current'], [134, { to: 'plinth.top', selfAnchor: 'center' }]], when: [90, 135], easing: 'easeOut' },
      { id: 'd_hand_y', target: 'courier.hand.y', keys: [[90, 'current'], [134, { to: 'plinth.top', selfAnchor: 'center', offset: -110 }]], when: [90, 135], easing: 'easeOut' },
    ],
    relations: [
      { id: 'r_hand_walk', type: 'attach', child: 'courier.hand', parent: 'courier.body', childAnchor: 'center', parentAnchor: 'handAnchor', when: [0, 'e_arrive'] },
      { id: 'r_lantern_carry', type: 'attach', child: 'lantern', parent: 'courier.hand', childAnchor: 'top', parentAnchor: 'center', when: [0, 'e_settle'], realizes: ['ev_carry'] },
      { id: 'r_lantern_plinth', type: 'attach', child: 'lantern', parent: 'plinth', childAnchor: 'bottom', parentAnchor: 'top', when: ['e_settle', 180], maxJump: 4, realizes: ['ev_set_down'] },
    ],
  };

  const sceneCode = [
    "import React from 'react';",
    'export default function Scene({ frame, beat, style, rig }) {',
    "  const c = rig.entities['courier.body'];",
    "  const h = rig.entities['courier.hand'];",
    '  const l = rig.entities.lantern;',
    '  const p = rig.entities.plinth;',
    '  return (',
    '    <svg data-c2v-id="scene-root" viewBox="0 0 1920 1080" width="1920" height="1080">',
    '      <rect width="1920" height="1080" fill="#F4EAD5" />',
    '      <g data-c2v-id="camera">',
    '        <g data-c2v-id="plinth"><rect x={p.x} y={p.y} width={p.w} height={p.h} fill="#C97A5B" /></g>',
    '        <g data-c2v-id="courier">',
    '          <g data-c2v-part="body"><rect x={c.x} y={c.y} width={c.w} height={c.h} fill="#23314A" /></g>',
    '          <g data-c2v-part="hand"><circle cx={h.x} cy={h.y} r={12} fill="#E07A38" /></g>',
    '        </g>',
    '        <g data-c2v-id="lantern"><rect x={l.x} y={l.y} width={l.w} height={l.h} fill={style.accent} /></g>',
    '      </g>',
    '    </svg>',
    '  );',
    '}',
  ].join('\n');

  const pkg = rigProjectFiles(brief, sb, rigPlan, sceneCode);
  const tmpDir = await mkdtemp(join(tmpdir(), 'c2v-l1-director-v1-'));
  try {
    await writeFile(join(tmpDir, 'project.json'), JSON.stringify(pkg.project, null, 2));
    for (const [name, content] of Object.entries(pkg.files)) {
      await writeFile(join(tmpDir, name), content);
    }
    const v1 = verifyV1Integrity(tmpDir);
    assert.equal(v1.ok, true, `Expected verifyV1Integrity ok=true, got diagnostics: ${JSON.stringify(v1.diagnostics)}`);
    assert.equal(v1.hashes.ok, true);
    assert.equal(v1.compiledEventsCheck.ok, true);
    assert.deepEqual(v1.diagnostics, []);
    assert.equal(v1.direction.storyboard.arc, sb.arc);
    assert.deepEqual(v1.direction.storyboard.style.palette, sb.style.palette);
    assert.deepEqual(v1.direction.storyboard.style.visualGrammar, sb.style.visualGrammar);
    assert.deepEqual(v1.direction.storyboard.style.lookSheet, sb.style.lookSheet);
    assert.deepEqual(v1.direction.storyboard.beats[0].staging, sb.beats[0].staging);

    // P1-1: V3 prepareL3RepairPacket exposes authoritative l3Storyboard projection alongside brief & storyboard
    const repairPacket = prepareL3RepairPacket(tmpDir);
    assert.equal(repairPacket.routingDecision, 'no_repair_needed');
    assert.deepEqual(repairPacket.l3Storyboard, projectStoryboardForL3(sb));
    assert.equal(Object.hasOwn(repairPacket.l3Storyboard, 'analysis'), false);
    assert.equal(repairPacket.l3Storyboard.known.length, 3);
    assert.deepEqual(repairPacket.l3Storyboard.style, sb.style);
    assert.equal(repairPacket.brief.brief, brief.brief);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('C1 velocity inheritance (initialVelocity: "inherit" | number): seamless momentum continuity across stopEvent->startEvent contact handoff + negative schema gates', () => {
  const baseSpec = {
    fps: 30,
    frames: 120,
    entities: [
      { id: 'puck', rest: { w: 40, h: 40, d: 40 }, x: 0, y: 0, z: 0 },
      { id: 'bumper', rest: { w: 60, h: 60, d: 100 }, x: 0, y: 0, z: 200 },
      { id: 'wall', rest: { w: 80, h: 80, d: 20 }, x: 0, y: 0, z: 300 },
    ],
    events: [
      { id: 'ev_hit', on_contact: { a: 'puck.front', b: 'bumper.back', axis: 'z', tolerance: 1, requireCrossOverlap: true } },
    ],
    relations: [
      { id: 'rel_compress', type: 'span', entity: 'bumper', axis: 'z', startAnchor: 'puck.front', endAnchor: 'wall.back', mode: 'compress', anchorSide: 'end', volumePreserve: 0.5, when: ['ev_hit', 120] },
    ],
    drivers: [
      { id: 'drv_launch', target: 'puck.z', easing: 'easeIn', keys: [[0, 0], [45, 220]], stopEvent: 'ev_hit', relative: true },
      { id: 'drv_compress', target: 'puck.z', startEvent: 'ev_hit', relative: true, initialVelocity: 'inherit', keys: [[0, 0], [20, 50]] },
    ],
  };

  const compiled = compileRig(baseSpec);
  const fHit = compiled.events.ev_hit;
  assert.ok(Number.isInteger(fHit) && fHit > 25 && fHit < 45, `Expected contact event, got ${fHit}`);

  const vBefore = compiled(fHit - 1).entities.puck.z - compiled(fHit - 2).entities.puck.z;
  const vAfter = compiled(fHit + 1).entities.puck.z - compiled(fHit).entities.puck.z;
  assert.ok(vBefore > 6.0, `Expected high incoming velocity before impact, got ${vBefore}`);
  assert.ok(vAfter > 5.0, `Expected inherited high velocity right after impact (no free-space hesitation!), got ${vAfter}`);
  assert.ok(Math.abs(vAfter - vBefore) < 1.2, `Expected smooth C1 velocity continuity across impact (vBefore=${vBefore.toFixed(3)}, vAfter=${vAfter.toFixed(3)})`);

  // Immediate bumper compression on the very next frame after contact + smooth zero-velocity rest at peak
  const dAtHit = compiled(fHit).entities.bumper.d;
  const dNext = compiled(fHit + 1).entities.bumper.d;
  assert.ok(dAtHit - dNext > 4.0, `Expected immediate compression on fHit+1 (dAtHit=${dAtHit}, dNext=${dNext})`);

  const vAtPeak = compiled(fHit + 20).entities.puck.z - compiled(fHit + 19).entities.puck.z;
  assert.ok(Math.abs(vAtPeak) < 0.35, `Expected smooth deceleration to rest at peak compression, got vAtPeak=${vAtPeak}`);
  assert.ok(Math.abs((compiled(fHit + 20).entities.puck.z - compiled(fHit).entities.puck.z) - 50) < 1e-6);

  // Explicit numeric initialVelocity matches derivative at t=0
  const explicitSpec = {
    fps: 30,
    frames: 40,
    entities: [{ id: 'box', rest: { w: 20, h: 20 }, x: 0, y: 0 }],
    events: [],
    relations: [],
    drivers: [{ id: 'd_num', target: 'box.x', initialVelocity: 10, keys: [[0, 0], [20, 100]] }],
  };
  const explicitRig = compileRig(explicitSpec);
  const step0 = explicitRig(1).entities.box.x - explicitRig(0).entities.box.x;
  assert.ok(Math.abs(step0 - 9.75) < 0.5, `Expected explicit Hermite initial slope ~10 px/f, got ${step0}`);
  assert.ok(Math.abs(explicitRig(20).entities.box.x - 100) < 1e-6);

  // Negative schema gates: invalid initialVelocity type / < 2 keys rejected with C2V_RIG_SCHEMA
  const badType = structuredClone(explicitSpec);
  badType.drivers[0].initialVelocity = 'auto';
  assert.throws(() => compileRig(badType), e => e.code === 'C2V_RIG_SCHEMA');

  const tooFewKeys = structuredClone(explicitSpec);
  tooFewKeys.drivers[0].keys = [[0, 0]];
  assert.throws(() => compileRig(tooFewKeys), e => e.code === 'C2V_RIG_SCHEMA');
});
