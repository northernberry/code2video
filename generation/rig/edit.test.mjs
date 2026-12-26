import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveAudioManifest, synthesizePreset } from './audio-assets.mjs';
import { bindAudioEvents, deriveAudioPlan } from './audio.mjs';
import { rigProjectFiles } from './package.mjs';
import { storyboardRequest } from './storyboard.mjs';
import { compileRig } from './compile.mjs';
import {
  applySurgicalEdit,
  computeCausalDiff,
  EDIT_SCOPES,
  inspectProjectForEdit,
  verifySurgicalEdit,
} from './edit.mjs';

function buildFixtureProject(rootDir) {
  const brief = {
    task_id: 'TEST_SURGICAL_EDIT',
    brief: 'A blue striker glides horizontally along a track and hits an amber bumper, triggering a synchronized impact sound and narration.',
    delivery: {
      width: 1280,
      height: 720,
      fps: 30,
      duration_s: [5, 7],
      video_format: 'MP4',
      editable_project: true,
      audio_required: true,
      frame_count: 180,
    },
    assets: [],
  };
  const sreq = storyboardRequest(brief);

  const storyboard = {
    briefHash: sreq.briefHash,
    analysis: {
      known: [
        { id: 'K1', quote: 'A blue striker glides horizontally along a track and hits an amber bumper', scope: 'beat' },
      ],
      assets: [],
      missing: [],
      choices: [
        { id: 'C1', question: 'Palette?', decision: 'Dark studio with sky-blue striker and amber bumper.', why: 'High contrast.' },
      ],
    },
    viewer: { audience: 'Test', assumption: 'None', intent: 'Verify scope-locked surgical editing.' },
    style: {
      principle: 'Crisp geometric lab motion graphics on dark slate.',
      avoid: 'Clutter.',
      accent: '#10b981',
      techniques: [{ id: 'T1', method: 'Vector contact cards', effect: 'Clear impact feedback.' }],
    },
    concept: 'Striker hits bumper with synchronized sound and narration.',
    audio: {
      mood: 'precision lab',
      bgm: { style: 'minimal_pulse', duckOnSpeech: true },
      cues: [
        { id: 'cue_hit', kind: 'impact', event: 'ev_hit', description: 'Striker hits bumper' },
      ],
    },
    beats: [
      {
        id: 'b1_approach',
        start: 0,
        end: 75,
        before: 'Striker starts left.',
        focus: 'Striker moves smoothly right.',
        cue: 'Motion begins.',
        after: 'Striker approaches bumper.',
        copy: 'STAGE ONE: APPROACH',
        action: '@striker moves smoothly toward @bumper on the track.',
        present: ['striker', 'bumper'],
        techniques: ['T1'],
        known: ['K1'],
        choices: ['C1'],
        rules: [],
        events: [{ id: 'ev_start', participants: ['striker'], source: ['K1'], summary: 'Approach starts' }],
        narration: {
          id: 'nar_1',
          text: 'Striker glides right.',
          language: 'en',
          padBeforeFrames: 4,
          padAfterFrames: 6,
        },
      },
      {
        id: 'b2_impact',
        start: 75,
        end: 180,
        before: 'Striker closes gap.',
        focus: 'Striker impacts bumper.',
        cue: 'Contact impact and highlight.',
        after: 'Striker stopped flush against bumper.',
        copy: 'STAGE TWO: IMPACT',
        action: '@striker contacts @bumper triggering impact.',
        present: ['striker', 'bumper'],
        techniques: ['T1'],
        known: ['K1'],
        choices: ['C1'],
        rules: [],
        events: [{ id: 'ev_hit', participants: ['striker', 'bumper'], source: ['K1'], summary: 'Striker contacts bumper' }],
        narration: {
          id: 'nar_2',
          text: 'Impact locked.',
          language: 'en',
          padBeforeFrames: 4,
          padAfterFrames: 6,
        },
      },
    ],
  };

  const rawRig = {
    fps: 30,
    frames: 180,
    entities: [
      { id: 'striker', rest: { w: 120, h: 80 }, x: 160, y: 320, visible: true, state: 'gliding' },
      { id: 'bumper', rest: { w: 100, h: 140 }, x: 880, y: 290, visible: true, state: 'idle' },
    ],
    events: [
      { id: 'ev_start', at: 10, realizes: ['ev_start'] },
      {
        id: 'ev_hit',
        on_contact: { a: 'striker.right', b: 'bumper.left', axis: 'x', tolerance: 4, requireCrossOverlap: true, when: [70, 150] },
        realizes: ['ev_hit'],
      },
    ],
    drivers: [
      {
        id: 'drv_striker_x',
        target: 'striker.x',
        when: [10, 150],
        stopEvent: 'ev_hit',
        keys: [[10, 160], [130, 820]],
        realizes: ['ev_start', 'ev_hit'],
      },
    ],
    relations: [
      {
        id: 'rel_bumper_keep_y',
        type: 'align',
        target: 'bumper.center',
        ref: 'striker.center',
        axes: 'y',
        when: [0, 180],
      },
    ],
    stateChanges: [
      { target: 'bumper', at: 'ev_hit', state: 'hit', realizes: ['ev_hit'] },
      { target: 'striker', at: 'ev_hit', state: 'stopped', realizes: ['ev_hit'] },
    ],
  };

  const sceneCode = `import React from 'react';
import { RigEntity } from './rig-wrappers.js';

export default function Scene({ frame = 0, beat, style, rig }) {
  const bg = style?.palette?.ground ?? '#0f172a';
  const primary = style?.palette?.primary ?? '#38bdf8';
  const secondary = style?.palette?.secondary ?? '#f59e0b';
  const accent = style?.palette?.accent ?? '#10b981';
  const hit = Boolean(rig?.triggered?.ev_hit);
  const badgeColor = hit ? accent : '#334155';
  const copyText = beat?.copy ?? '';

  return (
    <svg data-c2v-id="scene-root" viewBox="0 0 1280 720" width="1280" height="720" style={{ display: 'block', background: bg }}>
      <rect x="0" y="0" width="1280" height="720" fill={bg} />
      <rect x="48" y="36" width="420" height="52" rx="8" fill={badgeColor} />
      <text x="68" y="69" fill="#ffffff" fontSize="22" fontFamily="sans-serif" fontWeight="700">{copyText}</text>
      <RigEntity id="striker" rig={rig}>
        <rect x="0" y="0" width="120" height="80" rx="10" fill={primary} />
      </RigEntity>
      <RigEntity id="bumper" rig={rig}>
        <rect x="0" y="0" width="100" height="140" rx="10" fill={hit ? accent : secondary} />
      </RigEntity>
    </svg>
  );
}
`;

  const resolved = resolveAudioManifest(brief, storyboard, { ttsMode: 'mock_speech_tone' });
  const boundRig = bindAudioEvents(rawRig, resolved.manifest);
  const audioPlan = deriveAudioPlan(storyboard, boundRig, resolved.manifest);
  const packed = rigProjectFiles(brief, storyboard, boundRig, sceneCode, {
    audioManifest: resolved.manifest,
    audioPlan,
    sourceBuffers: resolved.assetBuffers,
  });

  const projDir = join(rootDir, 'base');
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, 'project.json'), JSON.stringify(packed.project, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(packed.files)) {
    const full = join(projDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  for (const [rel, buf] of Object.entries(packed.generatedAssets ?? {})) {
    const full = join(projDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, buf);
  }
  return projDir;
}

test('P1: L2_audio event-anchored narration + foley swap, then cascading L2_rig depth/pos shift (0 bytes Scene.jsx touched, 0.000 Chrome preservation MAD)', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-edit-p1-'));
  try {
    const baseDir = buildFixtureProject(work);
    const manifest = inspectProjectForEdit(baseDir);
    assert.equal(manifest.rig.compiledEvents.ev_hit, 119);
    assert.equal(manifest.audio.clips.find(c => c.cueId === 'nar_2').masterIn, 79);

    // 1a. Pure L2_audio surgical edit: re-anchor nar_2 onto ev_hit + swap cue_hit to new mechanical 'launch' foley
    const editAudio = applySurgicalEdit(
      baseDir,
      {
        scope: 'L2_audio',
        audioOverrides: {
          narration: { nar_2: { event: 'ev_hit', offsetFrames: 0 } },
        },
        sfxPresets: {
          cue_hit: 'launch',
        },
      },
      join(work, 'edits'),
      { editLabel: 'e1-audio-sync' }
    );
    assert.equal(editAudio.ok, true, JSON.stringify(editAudio.violations));
    assert.equal(editAudio.scopeLockOk, true);
    assert.equal(editAudio.sceneBytesTouched, 0);
    assert.equal(editAudio.causalDiff.audioDiff.mixChanged, true);
    const nar2Shift = editAudio.causalDiff.audioDiff.narrationShifts.find(s => s.cueId === 'nar_2');
    assert.equal(nar2Shift.beforeIn, 79);
    assert.equal(nar2Shift.afterIn, 119);
    assert.equal(nar2Shift.deltaFrames, 40);
    const sfxSwap = editAudio.causalDiff.audioDiff.sfxShifts.find(s => s.cueId === 'cue_hit');
    assert.equal(sfxSwap.assetChanged, true);

    const verAudio = await verifySurgicalEdit(baseDir, editAudio, {
      v1Options: { maxFrames: 6, maxProbes: 2 },
      maxControlFrames: 2,
      maxTargetFrames: 1,
    });
    assert.equal(verAudio.ok, true, JSON.stringify(verAudio.violations));
    assert.equal(verAudio.preservationOk, true);
    assert.equal(verAudio.maxObservedUnaffectedMad, 0);

    // 1b. Pure L2_rig surgical edit ON TOP of the L2_audio snapshot:
    // Move bumper.x from 880 -> 760 (-120 px) -> ev_hit, cue_hit SFX, AND event-bound nar_2 ALL shift earlier together!
    const editRig = applySurgicalEdit(
      editAudio.snapshotDir,
      {
        scope: 'L2_rig',
        rigPatch: {
          entities: { bumper: { x: 760 } },
        },
      },
      join(work, 'edits'),
      { editLabel: 'e2-rig-cascade' }
    );
    assert.equal(editRig.ok, true, JSON.stringify(editRig.violations));
    assert.equal(editRig.scopeLockOk, true);
    assert.equal(editRig.sceneBytesTouched, 0);
    assert.equal(editRig.causalDiff.eventShifts.ev_hit.before, 119);
    assert.ok(editRig.causalDiff.eventShifts.ev_hit.after < 119, 'ev_hit must shift earlier');
    const expectedDelta = editRig.causalDiff.eventShifts.ev_hit.deltaFrames;
    assert.equal(editRig.causalDiff.audioDiff.sfxShifts.find(s => s.cueId === 'cue_hit').deltaFrames, expectedDelta);
    assert.equal(editRig.causalDiff.audioDiff.narrationShifts.find(s => s.cueId === 'nar_2').deltaFrames, expectedDelta);

    const verRig = await verifySurgicalEdit(editAudio.snapshotDir, editRig, {
      v1Options: { maxFrames: 6, maxProbes: 2 },
      maxControlFrames: 2,
      maxTargetFrames: 2,
      diffSheetPath: join(work, 'edits/e2-diff.png'),
    });
    assert.equal(verRig.ok, true, JSON.stringify(verRig.violations));
    assert.equal(verRig.targetEffectOk, true);
    assert.ok(verRig.maxObservedTargetMad > 0.1, `Expected visible target pixel shift, got ${verRig.maxObservedTargetMad}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('P2: L3_visual targeted patch & L1_copy_style beat copy patch (0 bytes Scene.jsx touched, untouched beat 0.000 MAD)', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-edit-p2-'));
  try {
    const baseDir = buildFixtureProject(work);

    // 2a. L3_visual targeted patch changing ONLY post-hit badge color (Beat 1 frame 20 stays 0.000 MAD; post-hit frame 140 changes!)
    const editVisual = applySurgicalEdit(
      baseDir,
      {
        scope: 'L3_visual',
        sceneCode: {
          edits: [
            {
              target: `const badgeColor = hit ? accent : '#334155';`,
              replacement: `const badgeColor = hit ? '#ef4444' : '#334155';`,
            },
          ],
        },
      },
      join(work, 'edits'),
      { editLabel: 'e3-l3-visual' }
    );
    assert.equal(editVisual.ok, true, JSON.stringify(editVisual.violations));
    assert.equal(editVisual.scopeLockOk, true);
    assert.equal(editVisual.baseFingerprints.rigPlan, editVisual.nextFingerprints.rigPlan);
    assert.equal(editVisual.baseFingerprints.mixWav, editVisual.nextFingerprints.mixWav);

    const verVisual = await verifySurgicalEdit(baseDir, editVisual, {
      v1Options: { maxFrames: 6, maxProbes: 2 },
      explicitControlFrames: [20],
      explicitTargetFrames: [140],
    });
    assert.equal(verVisual.ok, true, JSON.stringify(verVisual.violations));
    assert.equal(verVisual.maxObservedUnaffectedMad, 0);
    assert.ok(verVisual.maxObservedTargetMad > 0.05);

    // 2b. L1_copy_style editing ONLY Beat 2 copy -> Scene.jsx 0 bytes touched, Beat 1 stays 0.000 MAD, Beat 2 updates!
    const editCopy = applySurgicalEdit(
      baseDir,
      {
        scope: 'L1_copy_style',
        storyboardCopyStyle: {
          beats: { b2_impact: { copy: 'STAGE TWO: LOCKED CONTACT' } },
        },
      },
      join(work, 'edits'),
      { editLabel: 'e4-l1-copy' }
    );
    assert.equal(editCopy.ok, true, JSON.stringify(editCopy.violations));
    assert.equal(editCopy.scopeLockOk, true);
    assert.equal(editCopy.sceneBytesTouched, 0);
    assert.equal(editCopy.baseFingerprints.l2Projection, editCopy.nextFingerprints.l2Projection);
    assert.equal(editCopy.baseFingerprints.mixWav, editCopy.nextFingerprints.mixWav);

    const verCopy = await verifySurgicalEdit(baseDir, editCopy, {
      v1Options: { maxFrames: 6, maxProbes: 2 },
      maxControlFrames: 2,
      maxTargetFrames: 2,
    });
    assert.equal(verCopy.ok, true, JSON.stringify(verCopy.violations));
    assert.equal(verCopy.preservationOk, true);
    assert.equal(verCopy.maxObservedUnaffectedMad, 0);
    assert.ok(verCopy.maxObservedTargetMad > 0.01);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('N1: Adversarial negative gates (scope violations, broken physics, narration overlap/cycle, preservation regression, new foley presets)', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-edit-n1-'));
  try {
    const baseDir = buildFixtureProject(work);

    // 1. Forbidden payload outside declared scope -> V3_EDIT_SCOPE_VIOLATION
    const badScope1 = applySurgicalEdit(
      baseDir,
      { scope: 'L2_rig', rigPatch: { entities: { bumper: { x: 820 } } }, sceneCode: '/* illegal */' },
      join(work, 'edits'),
      { editLabel: 'bad-scope-1' }
    );
    assert.equal(badScope1.ok, false);
    assert.equal(badScope1.violations[0].code, 'V3_EDIT_SCOPE_VIOLATION');

    const badScope2 = applySurgicalEdit(
      baseDir,
      { scope: 'L3_visual', rigPatch: { entities: { bumper: { x: 820 } } } },
      join(work, 'edits'),
      { editLabel: 'bad-scope-2' }
    );
    assert.equal(badScope2.ok, false);
    assert.equal(badScope2.violations[0].code, 'V3_EDIT_SCOPE_VIOLATION');

    // 2. Illegal non-copy beat field inside L1_copy_style -> throws V3_EDIT_SCOPE_VIOLATION
    assert.throws(
      () =>
        applySurgicalEdit(
          baseDir,
          { scope: 'L1_copy_style', storyboardCopyStyle: { beats: { b1_approach: { end: 90 } } } },
          join(work, 'edits'),
          { editLabel: 'bad-l1-field' }
        ),
      err => err.code === 'V3_EDIT_SCOPE_VIOLATION'
    );

    // 3. Broken physics edit (bumper unreachable -> C2V_UNTRIGGERED_EVENT) rejected cleanly
    const brokenPhysics = applySurgicalEdit(
      baseDir,
      { scope: 'L2_rig', rigPatch: { entities: { bumper: { x: 1180 } } } },
      join(work, 'edits'),
      { editLabel: 'bad-physics' }
    );
    assert.equal(brokenPhysics.ok, false);
    assert.ok(brokenPhysics.violations.some(v => v.code === 'C2V_UNTRIGGERED_EVENT'));

    // 4. Narration overlap caused by aggressive audio re-anchor -> C2V_AUDIO_OVERLAP
    assert.throws(
      () =>
        applySurgicalEdit(
          baseDir,
          { scope: 'L2_audio', audioOverrides: { narration: { nar_2: { frame: 10 } } } },
          join(work, 'edits'),
          { editLabel: 'bad-nar-overlap' }
        ),
      err => err.code === 'C2V_AUDIO_OVERLAP'
    );

    // 5. Self-referential narration trigger cycle -> C2V_AUDIO_NARRATION_CYCLE
    assert.throws(
      () =>
        applySurgicalEdit(
          baseDir,
          { scope: 'L2_audio', audioOverrides: { narration: { nar_1: { event: 'aud_nar_1_start' } } } },
          join(work, 'edits'),
          { editLabel: 'bad-nar-cycle' }
        ),
      err => err.code === 'C2V_AUDIO_NARRATION_CYCLE'
    );

    // 6. Preservation regression gate catches visual drift on a frame declared unaffected
    const globalBgEdit = applySurgicalEdit(
      baseDir,
      {
        scope: 'L3_visual',
        sceneCode: {
          edits: [{ target: `const bg = style?.palette?.ground ?? '#0f172a';`, replacement: `const bg = '#1e293b';` }],
        },
      },
      join(work, 'edits'),
      { editLabel: 'bad-preservation' }
    );
    assert.equal(globalBgEdit.ok, true);
    const badPres = await verifySurgicalEdit(baseDir, globalBgEdit, {
      v1Options: { maxFrames: 4, maxProbes: 1 },
      explicitControlFrames: [20],
      explicitTargetFrames: [140],
    });
    assert.equal(badPres.ok, false);
    assert.equal(badPres.preservationOk, false);
    assert.ok(badPres.violations.some(v => v.code === 'V3_EDIT_PRESERVATION_REGRESSION'));

    // 7. Verify all 4 new mechanical/editorial foley presets synthesize valid canonical 48kHz stereo WAVs
    for (const preset of ['servo', 'slide', 'launch', 'detent']) {
      const wav = synthesizePreset(preset, { seed: 'unit' });
      assert.ok(Buffer.isBuffer(wav) && wav.length > 44, `Preset ${preset} must produce valid WAV`);
    }
    assert.ok(Object.keys(EDIT_SCOPES).length >= 4);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('P4: computeCausalDiff accurately partitions 3D declarative camera {x,y,z} edits', () => {
  const baseSpec = {
    fps: 30,
    frames: 30,
    entities: [{ id: 'cube', rest: { w: 100, h: 100, d: 100 }, x: 0, y: 0, z: 0 }],
    events: [],
    relations: [],
    drivers: [],
    camera: {
      fov: 40,
      position: [0, 0, -600],
      target: [0, 0, 0],
      keepInFrame: ['cube'],
      drivers: [{ id: 'cam_x', target: 'position.x', keys: [[0, 0], [15, 0], [29, 200]] }],
    },
  };
  const editedSpec = structuredClone(baseSpec);
  editedSpec.camera.drivers[0].keys = [[0, 0], [15, 0], [29, 450]];

  const diff = computeCausalDiff(compileRig(baseSpec), compileRig(editedSpec), null, null);
  assert.equal(diff.camera.changedFramesCount, 14);
  assert.equal(diff.camera.firstChangedFrame, 16);
  assert.equal(diff.camera.lastChangedFrame, 29);
  assert.equal(diff.unaffectedFrames.length, 16);
  assert.equal(diff.rigAffectedFrames.length, 14);
});
