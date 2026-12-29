import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compileRig } from './compile.mjs';
import {
  alignNarrationWords,
  decodeWavPcm16,
  resolveAudioManifest,
  synthesizePreset,
} from './audio-assets.mjs';
import {
  bindAudioEvents,
  compileAudioPlan,
  deriveAudioPlan,
  measureLoudnessLufs,
  mixAudioPlan,
} from './audio.mjs';
import { rigProjectFiles } from './package.mjs';
import { storyboardRequest } from './storyboard.mjs';
import { runV1Verification } from './verify/v1-whitebox.mjs';

test('Phase 1A: couple.blendFrames achieves exact C0+C1 ramp with zero steady-state phase drift + camera.safeZones schema', () => {
  const spec = {
    fps: 30,
    frames: 90,
    entities: [
      { id: 'field', rest: { w: 100, h: 100, d: 20 }, x: 400, y: 300, z: 0 },
      { id: 'rotor', rest: { w: 80, h: 80, d: 20 }, x: 410, y: 310, z: 0 },
    ],
    events: [{ id: 'ev_match', at: 30 }],
    drivers: [
      { id: 'd_field', target: 'field.rotation', easing: 'linear', keys: [[0, 0], [89, 890]] }, // 10 deg/frame
    ],
    relations: [
      { id: 'r_slip', type: 'couple', target: 'rotor.rotation', source: 'field.rotation', gain: 0.5, refFrame: 0, refValue: 0, when: [0, 'ev_match'] },
      { id: 'r_match', type: 'couple', target: 'rotor.rotation', source: 'field.rotation', gain: 1.0, refFrame: 'ev_match', refValue: 150, blendFrames: 12, when: ['ev_match', 90] },
    ],
    camera: {
      fov: 38,
      position: [960, 540, 1400],
      target: [960, 540, 0],
      keepInFrame: ['field', 'rotor'],
      safeZones: [{ id: 'hud_top', x: 40, y: 40, w: 500, h: 110, when: [0, 90], excludeEntities: ['field'] }],
    },
  };

  const rig = compileRig(spec);
  // C0 exact match at f=30
  assert.ok(Math.abs(rig(30).entities.rotor.rotation - 150) < 1e-6);
  // Pre-transition speed = 5 deg/frame; first step after f=30 must stay close to 5 deg/frame (NOT jump straight to 10!)
  const vBefore = rig(30).entities.rotor.rotation - rig(29).entities.rotor.rotation;
  const vFirst = rig(31).entities.rotor.rotation - rig(30).entities.rotor.rotation;
  const vMid = rig(36).entities.rotor.rotation - rig(35).entities.rotor.rotation;
  const vAfter = rig(43).entities.rotor.rotation - rig(42).entities.rotor.rotation;
  assert.ok(Math.abs(vBefore - 5.0) < 1e-6, `Expected vBefore=5, got ${vBefore}`);
  assert.ok(vFirst > 4.5 && vFirst < 6.5, `Expected C1 smooth entry near 5 deg/f (not instant step to 10!), got ${vFirst}`);
  assert.ok(vMid > vFirst && vMid > 8.0, `Expected smooth acceleration through blend window, got vMid=${vMid}`);
  assert.ok(Math.abs(vAfter - 10.0) < 1e-6, `Expected exact locked target slope 10 deg/f after blendFrames, got ${vAfter}`);
  // Zero steady-state phase drift at f=42 (exact 150 + 1.0 * (420 - 300) = 270)
  assert.ok(Math.abs(rig(42).entities.rotor.rotation - 270) < 1e-6);
  // Active safeZone exposed on compiled camera
  assert.equal(rig(10).camera.safeZones.length, 1);
  assert.equal(rig(10).camera.safeZones[0].id, 'hud_top');

  // Negative schema gates
  const badBlend = structuredClone(spec);
  badBlend.relations[1].blendFrames = 0;
  assert.throws(() => compileRig(badBlend), e => e.code === 'C2V_RIG_SCHEMA');

  const badSafeZone = structuredClone(spec);
  badSafeZone.camera.safeZones[0].w = -10;
  assert.throws(() => compileRig(badSafeZone), e => e.code === 'C2V_RIG_SCHEMA');

  const badExclude = structuredClone(spec);
  badExclude.camera.safeZones[0].excludeEntities = ['nonexistent'];
  assert.throws(() => compileRig(badExclude), e => e.code === 'C2V_RIG_SCHEMA');
});

test('Phase 1B+1C (Live Chrome WebGL2): Studio PMREM IBL, ctx.cad kit, synchronous hudAnchors RigCallout, and V1_DOM_3D_HUD_COLLISION positive/negative', async () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v2-p1-three-'));
  try {
    const buildProject = (dirName, boxStartY) => {
      const projDir = join(work, dirName);
      mkdirSync(projDir, { recursive: true });
      const brief = {
        task_id: `TEST_P1_${dirName}`,
        brief: 'Show a chamfered titanium block mounted above a machined ring in a studio environment with a world-locked 3D callout and clear top-left HUD.',
        delivery: { width: 1280, height: 720, fps: 30, duration_s: [1, 2], video_format: 'MP4', editable_project: true, audio_required: false, frame_count: 30 },
        assets: [],
      };
      const sb = {
        briefHash: storyboardRequest(brief).briefHash,
        engine: 'three',
        analysis: {
          known: [{ id: 'K_block', quote: brief.brief, scope: 'global' }],
          assets: [],
          missing: [],
          choices: [{ id: 'C_studio', question: 'Lighting', decision: 'Industrial PMREM softbox studio', why: 'Crisp metallic reflection' }],
        },
        viewer: { audience: 'Engineers', assumption: 'Basic 3D familiarity', intent: 'Read chamfered CAD part and callout' },
        style: {
          principle: 'Clean studio CAD rendering with world-locked callout.',
          avoid: 'HUD overlap',
          accent: '#22D3EE',
          techniques: [{ id: 'T_ibl', method: 'PMREM softbox lighting', effect: 'Realistic metal reflections' }],
          palette: { ground: '#0b111c', primary: '#cbd5e1', secondary: '#475569', moodProgression: 'Steady studio clarity' },
          visualGrammar: { medium: 'Three.js PBR', lineAndFinish: 'Chamfered anodized steel', figureScale: 'Centered hero assembly' },
          lookSheet: [
            { target: 'base_ring', visualCues: 'Machined chamfered ring', proportion: 'Lower mounting ring' },
            { target: 'hero_block', visualCues: 'Chamfered titanium block', proportion: 'Upper block aligned to ring' },
          ],
        },
        concept: 'Studio CAD block above base ring.',
        arc: 'Static hero inspection.',
        beats: [{
          id: 'b1_show',
          start: 0,
          end: 30,
          before: 'Blank stage',
          focus: 'Chamfered assembly',
          cue: 'Clean studio highlight',
          after: 'Clear inspection',
          action: 'The @hero_block sits centered directly above @base_ring inside the studio frame.',
          copy: 'Studio CAD Inspection',
          present: ['base_ring', 'hero_block'],
          techniques: ['T_ibl'],
          known: ['K_block'],
          choices: ['C_studio'],
          rules: [],
          events: [{ id: 'ev_show', participants: ['base_ring', 'hero_block'], source: ['K_block'], summary: 'Assembly established' }],
          staging: {
            framing: 'Medium hero',
            camera: 'Static 3/4 view',
            environment: { background: 'Dark studio', midground: 'Shadow floor', lighting: 'PMREM softboxes' },
            blocking: 'Centered assembly below top-left title',
            transition: 'Clean hold',
          },
        }],
      };
      const rigPlan = {
        fps: 30,
        frames: 30,
        entities: [
          { id: 'base_ring', rest: { w: 220, h: 60, d: 220 }, x: 530, y: boxStartY + 130, z: 0 },
          { id: 'hero_block', rest: { w: 160, h: 120, d: 160 }, x: 560, y: boxStartY, z: 0 },
        ],
        events: [{ id: 'ev_show', at: 0, realizes: ['ev_show'] }],
        drivers: [],
        relations: [
          { id: 'r_stack', type: 'align', target: 'hero_block.bottom', ref: 'base_ring.top', axes: 'xyz', when: [0, 30], realizes: ['ev_show'] },
        ],
        camera: {
          fov: 38,
          position: [640, 360, 1200],
          target: [640, 360, 0],
          keepInFrame: ['base_ring', 'hero_block'],
          safeZones: [{ id: 'top_title_zone', x: 30, y: 20, w: 620, h: 120 }],
        },
      };
      const sceneCode = `
import React, { useCallback } from 'react';
import { RigThreeStage, RigCallout } from './rig-three.js';

export default function Scene({ frame, beat, style, rig, width = 1280, height = 720 }) {
  const setup = useCallback((ctx) => {
    const { THREE, scene, cad } = ctx;
    scene.add(new THREE.AmbientLight(0xffffff, 0.35));
    const key = new THREE.DirectionalLight(0xffffff, 1.5);
    key.position.set(4, 6, 8);
    scene.add(key);

    const matSteel = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.85, roughness: 0.25 });
    const matRing = new THREE.MeshStandardMaterial({ color: 0x38bdf8, metalness: 0.78, roughness: 0.30 });

    const blockMesh = new THREE.Mesh(cad.chamferBox(1.6, 1.2, 1.6, 0.08, 2), matSteel);
    const ringMesh = new THREE.Mesh(cad.chamferRing(1.1, 0.7, 0.6, 0.04, 36), matRing);
    ringMesh.rotation.x = Math.PI * 0.5;
    const shadow = cad.softContactShadow(3.6, 3.6, { opacity: 0.4 });
    shadow.position.set(0, -1.6, 0);

    scene.add(shadow);
    scene.add(ringMesh);
    scene.add(blockMesh);
    ctx.bind(ringMesh, 'base_ring');
    ctx.bind(blockMesh, 'hero_block');
    ctx.userData.meshes = { base_ring: ringMesh, hero_block: blockMesh };
  }, []);

  const update = useCallback((ctx, { rig: r }) => {
    for (const id of ['base_ring', 'hero_block']) {
      const p = ctx.rigToWorld3D(r.entities[id]);
      const m = ctx.userData.meshes[id];
      m.position.set(p.x, p.y, p.z);
      m.visible = p.visible;
    }
  }, []);

  const renderHud = useCallback(({ hudAnchors }) => (
    <g>
      <g data-c2v-safe-zone="hud_dom_header" transform="translate(36, 28)">
        <rect x="0" y="0" width="420" height="64" rx="8" fill="rgba(15,23,42,0.82)" />
        <text x="16" y="40" fill="#f8fafc" fontSize="24" fontWeight="700">Studio CAD Inspection</text>
      </g>
      <RigCallout
        anchor={hudAnchors?.hero_block?.top}
        dx={110}
        dy={-54}
        label="TITANIUM BLOCK"
        value="160 × 120 mm"
        accent="#22D3EE"
      />
    </g>
  ), []);

  return (
    <RigThreeStage
      width={width}
      height={height}
      originX={640}
      originY={360}
      frame={frame}
      beat={beat}
      style={style}
      rig={rig}
      studioEnvironment="industrial"
      environmentIntensity={1.15}
      setup={setup}
      update={update}
      renderHud={renderHud}
    />
  );
}
`;
      const pkg = rigProjectFiles(brief, sb, rigPlan, sceneCode);
      writeFileSync(join(projDir, 'project.json'), JSON.stringify(pkg.project, null, 2));
      for (const [name, content] of Object.entries(pkg.files)) {
        const out = join(projDir, name);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, content);
      }
      return projDir;
    };

    // Positive: centered hero block cleanly below top HUD -> 0 collisions, full V1 pass!
    const cleanDir = buildProject('clean', 310);
    const cleanV1 = await runV1Verification(cleanDir, { maxFrames: 4, maxProbes: 1 });
    assert.equal(cleanV1.ok, true, JSON.stringify(cleanV1.diagnostics, null, 2));
    assert.equal(cleanV1.dom.hudCollisionIssues.length, 0);

    // Negative: hero block positioned high enough to intrude into top HUD safe zone -> V1_DOM_3D_HUD_COLLISION!
    const collideDir = buildProject('collide', 40);
    const collideV1 = await runV1Verification(collideDir, { maxFrames: 3, maxProbes: 0 });
    assert.equal(collideV1.ok, false);
    assert.ok(
      collideV1.diagnostics.some(d => d.code === 'V1_DOM_3D_HUD_COLLISION' && d.layer === 'L2_relation'),
      `Expected V1_DOM_3D_HUD_COLLISION routed to L2_relation, got ${JSON.stringify(collideV1.diagnostics)}`
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Phase 1D: Studio Foley presets, local foleyDir pack, L2 speed modulation, pure-Node -14 LUFS, and non-polluting Phase-1 word alignment', () => {
  const work = mkdtempSync(join(tmpdir(), 'c2v-v2-p1-audio-'));
  try {
    // 1. All 7 physical-modeling studio Foley presets produce valid non-silent 48kHz stereo WAVs
    for (const preset of ['studio_impact', 'studio_slide', 'studio_servo', 'studio_launch', 'studio_spring', 'studio_detent', 'studio_riser']) {
      const wav = synthesizePreset(preset, { seed: 'p1' });
      const pcm = decodeWavPcm16(wav);
      assert.equal(pcm.sampleRate, 48000);
      assert.equal(pcm.channels, 2);
      assert.ok(pcm.frames > 1920, `Preset ${preset} too short`);
      let peak = 0;
      for (let i = 0; i < pcm.frames; i++) peak = Math.max(peak, Math.abs(pcm.left[i]));
      assert.ok(peak > 0.3 && peak < 0.9, `Preset ${preset} peak out of studio bounds: ${peak}`);
    }

    // 2. Local CC0 foleyDir loader + Phase-1 frozen word alignment (never injects word events into rigPlan.events!)
    const foleyDir = join(work, 'foley');
    mkdirSync(foleyDir, { recursive: true });
    writeFileSync(join(foleyDir, 'impact.wav'), synthesizePreset('studio_impact', { seed: 'custom-cc0' }));

    const brief = {
      task_id: 'TEST_P1_AUDIO',
      brief: 'Striker hits bumper with studio foley and narration.',
      delivery: { width: 1280, height: 720, fps: 30, duration_s: [4, 5], video_format: 'MP4', editable_project: true, audio_required: true, frame_count: 120 },
      assets: [],
    };
    const sb = {
      briefHash: storyboardRequest(brief).briefHash,
      analysis: {
        known: [{ id: 'K_1', quote: brief.brief, scope: 'global' }],
        assets: [],
        missing: [],
        choices: [{ id: 'C_1', question: 'Style', decision: 'Minimal', why: 'Test' }],
      },
      viewer: { audience: 'Test', assumption: 'None', intent: 'Test' },
      style: {
        principle: 'Clean',
        avoid: 'Clutter',
        accent: '#22D3EE',
        techniques: [{ id: 'T_1', method: 'Clean motion', effect: 'Clarity' }],
        palette: { ground: '#0f172a', primary: '#f8fafc', secondary: '#64748b', moodProgression: 'Steady' },
        visualGrammar: { medium: 'Vector', lineAndFinish: 'Crisp', figureScale: 'Medium' },
        lookSheet: [
          { target: 'puck', visualCues: 'Cyan puck', proportion: 'Small' },
          { target: 'wall', visualCues: 'Steel wall', proportion: 'Tall' },
        ],
      },
      concept: 'Impact test.',
      arc: 'Hit.',
      audio: {
        mood: 'Dry precision studio',
        bgm: { style: 'Subtle warm pad', duckOnSpeech: true },
        cues: [{ id: 'cue_hit', event: 'ev_hit', beat: 'b1', kind: 'impact', description: 'Damped mechanical impact thud' }],
      },
      beats: [{
        id: 'b1',
        start: 0,
        end: 120,
        before: 'Ready',
        focus: 'Impact',
        cue: 'Thud',
        after: 'Done',
        action: 'The @puck impacts @wall.',
        copy: 'Impact',
        present: ['puck', 'wall'],
        techniques: ['T_1'],
        known: ['K_1'],
        choices: ['C_1'],
        rules: [],
        events: [{ id: 'ev_hit', participants: ['puck', 'wall'], source: ['K_1'], summary: 'Puck impacts wall' }],
        staging: { framing: 'Wide', camera: 'Static', environment: { background: 'Dark', midground: 'Floor', lighting: 'Key' }, blocking: 'Left to right', transition: 'Hold' },
        narration: { id: 'nar_1', text: 'Titanium puck strikes the steel anchor cleanly.', language: 'en', padBeforeFrames: 4, padAfterFrames: 4 },
      }],
    };

    const { manifest, assetBuffers } = resolveAudioManifest(brief, sb, { ttsMode: 'mock_speech_tone', foleyDir });
    assert.equal(manifest.assets.sfx_cue_hit.provenance.provider, 'foley_pack');
    const words = manifest.narrationSchedule[0].words;
    assert.equal(words.length, 7, `Expected 7 aligned words, got ${JSON.stringify(words)}`);
    for (let i = 1; i < words.length; i++) {
      assert.ok(words[i].startFrame >= words[i - 1].startFrame, 'Words must be monotonically ordered');
    }

    // Build fast vs slow rig to verify L2 physical velocity modulation!
    const makeRigSpec = (fast) => ({
      fps: 30,
      frames: 120,
      entities: [
        { id: 'puck', rest: { w: 40, h: 40, d: 40 }, x: fast ? 0 : 480, y: 300, z: 0 },
        { id: 'wall', rest: { w: 40, h: 120, d: 80 }, x: 600, y: 260, z: 0 },
      ],
      events: [{ id: 'ev_hit', on_contact: { a: 'puck.right', b: 'wall.left', axis: 'x', tolerance: 2 }, realizes: ['ev_hit'] }],
      drivers: [{ id: 'd_move', target: 'puck.x', keys: [[0, fast ? 0 : 480], [40, 620]], stopEvent: 'ev_hit', realizes: ['ev_hit'] }],
      relations: [],
    });

    const boundFast = bindAudioEvents(makeRigSpec(true), manifest);
    // CRITICAL Carbon trap check: ZERO word events leaked into rigPlan.events!
    assert.equal(boundFast.events.filter(e => e.id.includes('_word_')).length, 0);

    const compFast = compileRig(boundFast);
    const compSlow = compileRig(bindAudioEvents(makeRigSpec(false), manifest));
    const planFast = deriveAudioPlan(sb, boundFast, manifest, {
      cues: { cue_hit: { modulateByEntity: 'puck' } },
      masterTargetLufs: -14,
    });
    const planSlow = deriveAudioPlan(sb, bindAudioEvents(makeRigSpec(false), manifest), manifest, {
      cues: { cue_hit: { modulateByEntity: 'puck' } },
    });
    const caFast = compileAudioPlan(compFast, planFast, manifest, sb.beats);
    const caSlow = compileAudioPlan(compSlow, planSlow, manifest, sb.beats);

    const modFast = caFast.clips.find(c => c.cueId === 'cue_hit').modulation;
    const modSlow = caSlow.clips.find(c => c.cueId === 'cue_hit').modulation;
    assert.ok(modFast.measuredSpeed > modSlow.measuredSpeed * 3, 'Fast puck must have much higher measured speed');
    assert.ok(modFast.gainDbOffset > modSlow.gainDbOffset + 2, `Fast impact should be louder (${modFast.gainDbOffset} vs ${modSlow.gainDbOffset})`);
    assert.ok(modFast.lpfCutoffHz > modSlow.lpfCutoffHz + 1000, `Fast impact should be brighter (${modFast.lpfCutoffHz} vs ${modSlow.lpfCutoffHz})`);
    assert.ok(modFast.pitchRate > modSlow.pitchRate, `Fast impact should pitch slightly higher (${modFast.pitchRate} vs ${modSlow.pitchRate})`);

    // Pure-Node ITU-R BS.1770 -14 LUFS mastering brings integrated loudness right into target band while respecting -1.5 dBFS ceiling
    const mixDefault = mixAudioPlan(caSlow, manifest, assetBuffers);
    const mixMastered = mixAudioPlan(caFast, manifest, assetBuffers);
    assert.ok(Number.isFinite(mixDefault.stats.integratedLufs));
    assert.ok(mixMastered.stats.integratedLufs > mixDefault.stats.integratedLufs + 2, `Mastered LUFS (${mixMastered.stats.integratedLufs}) should lift above raw (${mixDefault.stats.integratedLufs})`);
    assert.ok(mixMastered.stats.integratedLufs >= -16.0 && mixMastered.stats.integratedLufs <= -12.5, `Expected ~-14 LUFS, got ${mixMastered.stats.integratedLufs}`);
    assert.ok(mixMastered.stats.peakDbfs <= -1.49, `Peak must respect -1.5 dBFS ceiling, got ${mixMastered.stats.peakDbfs}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
