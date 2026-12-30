// Code2Video v5.2 (Lean Frozen MVP) — Unit & Adversarial Positive/Negative Tests
// Verifies the 4 high-ROI additions converged from independent Neon & Carbon reviews:
//   1. Deterministic trajectory pre-baker (`bakeSimulation` + seeded RNG + memoization)
//   2. Pure deterministic WCAG 2.1 text-vs-rendered-background pixel contrast (`STL_TEXT_LOW_CONTRAST`)
//   3. High-SNR Stage-2 blind pack (720p proxy + 4 native key stills + contact sheet) & `sourceAnchor` auto-downgrade
//   4. Bounded 2-tool active inspector (`inspectFrame` zoom + `inspectBurst` clamp + 2-turn/3-call hard budget)
//   5. L1.5 sparse full-quality Blender look-dev probe (`blender_lookdev_probe.py` + adapter wiring)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bakeSimulation, clearMemoizedBakes, createMemoizedBake, createSeededRng } from './primitives/bake-sim.mjs';
import { evaluateTextContrastOnFrame, scanVideoTextContrast, wcagContrastRatio, wcagRelativeLuminance } from './text-contrast.mjs';
import { buildStage2BlindPack, evaluateLexicographicGate, verifySourceAnchor } from './v2-blind-pack.mjs';
import { createInspectionBudget, inspectBurst, inspectFrame } from './v2-inspect-tool.mjs';
import { runEngineSpecificChecks } from './engine-adapters.mjs';
import { aggregateGeometryTimeline } from './geometry-stl.mjs';
import { encodePngRgba } from './diffusion-tool.mjs';
import { resolveMediaTools } from './media-utils.mjs';
import { decodePngRgba } from '../v3/v1-monitor.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI = path.join(REPO_ROOT, 'generation/v5/cli.mjs');

function makeSyntheticMp4(tmpDir, { width = 320, height = 180, frames = 90, fps = 30, paintFrame }) {
  const framesDir = path.join(tmpDir, 'frames');
  fs.mkdirSync(framesDir, { recursive: true });
  for (let f = 0; f < frames; f++) {
    const rgba = new Uint8Array(width * height * 4);
    paintFrame(rgba, width, height, f);
    fs.writeFileSync(path.join(framesDir, `f_${String(f).padStart(4, '0')}.png`), encodePngRgba(width, height, rgba));
  }
  const mp4Path = path.join(tmpDir, 'synth.mp4');
  const { ffmpeg, env } = resolveMediaTools();
  execFileSync(ffmpeg, [
    '-y', '-v', 'error', '-framerate', String(fps),
    '-i', path.join(framesDir, 'f_%04d.png'),
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4Path,
  ], { env });
  return mp4Path;
}

// ---------------------------------------------------------------------------
// 1. Deterministic Trajectory Pre-Baker (`bakeSimulation`)
// ---------------------------------------------------------------------------
test('V52-1: bakeSimulation gives bit-exact out-of-order O(1) lookup for stateful physics ODEs', () => {
  clearMemoizedBakes();
  const cfg = {
    totalFrames: 90,
    fps: 30,
    substeps: 4,
    seed: 1337,
    init: (rng) => ({ x: 0, vx: 120 + rng() * 20, y: 100, vy: 0 }),
    step: (s, dt, { rng }) => {
      const gravity = 400;
      s.vy += gravity * dt;
      s.x += s.vx * dt + (rng() - 0.5) * 0.2;
      s.y += s.vy * dt;
      if (s.y > 300) {
        s.y = 300;
        s.vy = -s.vy * 0.72;
      }
    },
    snapshot: (s, frame) => ({ frame, x: +s.x.toFixed(4), y: +s.y.toFixed(4), vy: +s.vy.toFixed(4) }),
  };

  const runA = bakeSimulation(cfg);
  const runB = bakeSimulation(cfg);
  const runDiffSeed = bakeSimulation({ ...cfg, seed: 9999 });

  // Out-of-order parallel frame access must match identically
  for (const f of [89, 12, 0, 45, 73, 1, 89]) {
    assert.deepEqual(runA.at(f), runB.at(f), `Frame ${f} drifted between identical seeded bakes`);
  }
  assert.notEqual(runA.at(45).x, runDiffSeed.at(45).x, 'Different seeds must produce distinct trajectories');
  assert.deepEqual(runA.at(-5), runA.at(0), 'Negative frame clamps cleanly to 0');
  assert.deepEqual(runA.at(999), runA.at(89), 'Overflow frame clamps cleanly to totalFrames-1');

  let calls = 0;
  const m1 = createMemoizedBake('spring_v1', () => { calls++; return bakeSimulation(cfg); });
  const m2 = createMemoizedBake('spring_v1', () => { calls++; return bakeSimulation(cfg); });
  assert.equal(calls, 1, 'createMemoizedBake must run ODE bake exactly once per cacheKey');
  assert.strictEqual(m1, m2);

  // Verify PRNG determinism directly
  const r1 = createSeededRng(42);
  const r2 = createSeededRng(42);
  for (let i = 0; i < 10; i++) assert.equal(r1(), r2());
});

// ---------------------------------------------------------------------------
// 2. Deterministic WCAG 2.1 Text-vs-Rendered-Background Pixel Contrast
// ---------------------------------------------------------------------------
test('V52-2: text-contrast catches glare/shadow-swallowed text and passes high-contrast pills & outlined subtitles', () => {
  assert.ok(wcagContrastRatio(wcagRelativeLuminance(255, 255, 255), wcagRelativeLuminance(0, 0, 0)) > 20.9);

  const w = 240, h = 120;
  const fillRect = (rgba, x0, y0, rw, rh, [r, g, b]) => {
    for (let y = y0; y < Math.min(h, y0 + rh); y++) {
      for (let x = x0; x < Math.min(w, x0 + rw); x++) {
        const o = (y * w + x) * 4;
        rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
      }
    }
  };
  // Paint synthetic stroke bars occupying ~22% of box area
  const paintStrokes = (rgba, x0, y0, rw, rh, rgb) => {
    for (let x = x0 + 4; x < x0 + rw - 4; x += 10) {
      fillRect(rgba, x, y0 + 4, 3, rh - 8, rgb);
    }
  };

  // Positive control 1: white text on dark pill over bright glare -> PASS
  const rgbaClean = new Uint8Array(w * h * 4);
  fillRect(rgbaClean, 0, 0, w, h, [245, 245, 245]); // bright glare scene
  fillRect(rgbaClean, 16, 16, 128, 36, [18, 22, 32]); // dark pill
  paintStrokes(rgbaClean, 20, 20, 120, 28, [255, 255, 255]);
  const resClean = evaluateTextContrastOnFrame({
    width: w,
    height: h,
    rgba: rgbaClean,
    texts: [{ text: 'Phase +90°', box: [20, 20, 120, 28], fgRgb: [255, 255, 255], fontSizePx: 20 }],
    frame: 10,
    timeSec: 0.33,
  });
  assert.equal(resClean.findings.length, 0, `High-contrast dark pill must pass, got: ${JSON.stringify(resClean.findings)}`);
  assert.ok(resClean.minContrastRatio >= 10, `Expected high contrast >= 10, got ${resClean.minContrastRatio}`);

  // Negative control 1: white text directly on bright floor glare (no pill, no shadow) -> MUST CATCH major!
  const rgbaGlare = new Uint8Array(w * h * 4);
  fillRect(rgbaGlare, 0, 0, w, h, [238, 240, 242]);
  paintStrokes(rgbaGlare, 20, 20, 120, 28, [255, 255, 255]);
  const resGlare = evaluateTextContrastOnFrame({
    width: w,
    height: h,
    rgba: rgbaGlare,
    texts: [{ text: 'Lost White Subtitle', box: [20, 20, 120, 28], fgRgb: [255, 255, 255], fontSizePx: 20 }],
    frame: 45,
    timeSec: 1.5,
  });
  assert.equal(resGlare.findings.length, 1);
  assert.equal(resGlare.findings[0].code, 'STL_TEXT_LOW_CONTRAST');
  assert.equal(resGlare.findings[0].severity, 'major');
  assert.ok(resGlare.findings[0].contrastRatio < 1.3);

  // Negative control 2: dark gray text directly over deep shadow -> MUST CATCH major!
  const rgbaShadow = new Uint8Array(w * h * 4);
  fillRect(rgbaShadow, 0, 0, w, h, [18, 20, 24]);
  paintStrokes(rgbaShadow, 20, 60, 120, 28, [46, 48, 52]);
  const resShadow = evaluateTextContrastOnFrame({
    width: w,
    height: h,
    rgba: rgbaShadow,
    texts: [{ text: 'Dark On Shadow', box: [20, 60, 120, 28], fgRgb: [46, 48, 52], fontSizePx: 18 }],
    frame: 60,
    timeSec: 2.0,
  });
  assert.equal(resShadow.findings[0]?.code, 'STL_TEXT_LOW_CONTRAST');
  assert.equal(resShadow.findings[0]?.severity, 'major');

  // End-to-end MP4 scan via scanVideoTextContrast
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-v52-contrast-'));
  try {
    const mp4Path = makeSyntheticMp4(tmpDir, {
      width: 320,
      height: 180,
      frames: 30,
      fps: 30,
      paintFrame: (rgba, mw, mh) => {
        for (let i = 0; i < mw * mh; i++) {
          rgba[i * 4] = 240; rgba[i * 4 + 1] = 242; rgba[i * 4 + 2] = 244; rgba[i * 4 + 3] = 255;
        }
      },
    });
    const scan = scanVideoTextContrast({
      mp4Path,
      geometry: {
        width: 320,
        height: 180,
        textSamples: [{ frame: 10, timeSec: 0.33, texts: [{ text: 'WhiteOnWhite', box: [40, 40, 160, 26], fgRgb: [252, 252, 252], fontSizePx: 18 }] }],
      },
    });
    assert.equal(scan.status, 'completed');
    assert.ok(scan.defects.some((d) => d.code === 'STL_TEXT_LOW_CONTRAST' && d.severity === 'major'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. High-SNR Stage-2 Blind Pack + Deterministic `sourceAnchor` Auto-Downgrade
// ---------------------------------------------------------------------------
test('V52-3: High-SNR Stage-2 pack builds 720p proxy + key stills sheet, and sourceAnchor auto-downgrades ungrounded nitpicks', () => {
  const brief = 'Create a 10-second scientific explainer showing a water-triggered hinge folding from 0 to 90 degrees with calm voiceover.';

  // Direct unit tests for verifySourceAnchor
  assert.equal(
    verifySourceAnchor({ sourceAnchor: { type: 'explicit_brief', verbatimQuote: 'folding from 0 to 90 degrees' } }, brief).grounded,
    true
  );
  assert.equal(
    verifySourceAnchor({ sourceAnchor: { type: 'explicit_brief', verbatimQuote: 'golden sunset fireworks in background' } }, brief).grounded,
    false
  );
  assert.equal(
    verifySourceAnchor({ sourceAnchor: { type: 'universal_baseline', baselineId: 'motion_naturalness' } }, brief).grounded,
    true
  );
  assert.equal(
    verifySourceAnchor({ sourceAnchor: { type: 'aesthetic_preference', verbatimQuote: null } }, brief).grounded,
    false
  );

  const s1Clean = { temporal: { defects: [] }, audio: { defects: [] }, geometry: { defects: [] }, textContrast: { defects: [] } };

  // Hallucinated brief quote & personal aesthetic nitpick marked major -> MUST auto-downgrade to minor and PASS!
  const nitpickAudit = {
    overallVerdict: 'needs_fix',
    defects: [
      {
        timestamp: '00:04',
        severity: 'major',
        category: 'visual_craft',
        sourceAnchor: { type: 'explicit_brief', verbatimQuote: 'neon purple cyberpunk lighting' },
        description: 'Background should be neon purple instead of slate blue.',
      },
      {
        timestamp: '00:07',
        severity: 'major',
        category: 'visual_craft',
        sourceAnchor: { type: 'aesthetic_preference', verbatimQuote: null },
        description: 'I personally prefer a serif font here.',
      },
    ],
  };
  const gateDowngraded = evaluateLexicographicGate(s1Clean, nitpickAudit, { briefText: brief, enforceSourceAnchor: true });
  assert.equal(gateDowngraded.passed, true, `Ungrounded nitpicks should auto-downgrade and pass: ${JSON.stringify(gateDowngraded)}`);
  assert.equal(gateDowngraded.tier2.downgradedCount, 2);

  // Legitimately grounded universal_baseline OR real verbatim brief violation -> MUST STILL BLOCK!
  const realAudit = {
    overallVerdict: 'needs_fix',
    defects: [
      {
        timestamp: '00:05',
        severity: 'major',
        category: 'brief_adherence',
        sourceAnchor: { type: 'explicit_brief', verbatimQuote: 'folding from 0 to 90 degrees' },
        description: 'Hinge stops at 35 degrees and never reaches 90 degrees.',
      },
    ],
  };
  const gateBlocked = evaluateLexicographicGate(s1Clean, realAudit, { briefText: brief, enforceSourceAnchor: true });
  assert.equal(gateBlocked.passed, false);
  assert.equal(gateBlocked.tier2.downgradedCount, 0);
  assert.equal(gateBlocked.tier2.major, 1);

  // Real Stage-2 blind pack build test
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-v52-pack-'));
  try {
    const mp4Path = makeSyntheticMp4(tmpDir, {
      width: 640,
      height: 360,
      frames: 60,
      fps: 30,
      paintFrame: (rgba, mw, mh, f) => {
        for (let y = 0; y < mh; y++) {
          for (let x = 0; x < mw; x++) {
            const o = (y * mw + x) * 4;
            rgba[o] = (20 + f * 3) & 255;
            rgba[o + 1] = 60;
            rgba[o + 2] = 130;
            rgba[o + 3] = 255;
          }
        }
      },
    });
    const pack = buildStage2BlindPack({
      mp4Path,
      briefText: brief,
      outDir: path.join(tmpDir, 'pack'),
      highRiskWindows: [{ windowId: 'win_1', startSec: 0.2, endSec: 1.8, peakSec: 1.0 }],
    });
    assert.ok(fs.existsSync(pack.manifest.fullProxyPath));
    assert.equal(pack.manifest.keyStills.length, 4);
    assert.ok(fs.existsSync(pack.manifest.keyStillsSheetPath));
    assert.equal(pack.manifest.boundedInspectionTools.maxTurns, 2);
    assert.equal(pack.manifest.boundedInspectionTools.maxCalls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Bounded 2-Tool Inspector (`inspectFrame` + `inspectBurst` + Budget Guard)
// ---------------------------------------------------------------------------
test('V52-4: Bounded 2-tool inspector crops/zooms native frames, clamps burst duration <=2.5s, and enforces budget caps', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-v52-insp-'));
  try {
    // Paint a bright red badge in top-right quadrant [0.75..1.0, 0.0..0.25] on dark blue background
    const mp4Path = makeSyntheticMp4(tmpDir, {
      width: 320,
      height: 180,
      frames: 120,
      fps: 30,
      paintFrame: (rgba, mw, mh) => {
        for (let y = 0; y < mh; y++) {
          for (let x = 0; x < mw; x++) {
            const o = (y * mw + x) * 4;
            const inBadge = x >= 250 && x <= 310 && y >= 5 && y <= 40;
            rgba[o] = inBadge ? 235 : 20;
            rgba[o + 1] = inBadge ? 40 : 30;
            rgba[o + 2] = inBadge ? 40 : 60;
            rgba[o + 3] = 255;
          }
        }
      },
    });

    const zoomedPath = path.join(tmpDir, 'zoom_badge.png');
    const frameRes = inspectFrame({
      mp4Path,
      timeSec: 1.0,
      cropBox: [0.75, 0.0, 1.0, 0.25],
      zoom: 2,
      outPath: zoomedPath,
    });
    assert.equal(frameRes.cropped, true);
    assert.equal(frameRes.width, 160);
    assert.equal(frameRes.height, 90);
    const decodedZoom = decodePngRgba(fs.readFileSync(zoomedPath));
    // Center of cropped top-right quadrant should be bright red!
    const co = (Math.floor(decodedZoom.height / 2) * decodedZoom.width + Math.floor(decodedZoom.width / 2)) * 4;
    assert.ok(decodedZoom.rgba[co] > 180 && decodedZoom.rgba[co + 2] < 90, 'Zoomed crop must capture top-right red badge');

    // Burst request asking for 8 seconds MUST clamp strictly to <= 2.5s
    const burstRes = inspectBurst({
      mp4Path,
      startSec: 0.5,
      endSec: 8.5,
      fps: 6,
      outDir: path.join(tmpDir, 'burst'),
    });
    assert.ok(burstRes.clampedDurationSec <= 2.5, `Expected burst <=2.5s, got ${burstRes.clampedDurationSec}`);
    assert.ok(fs.existsSync(burstRes.clipPath));
    assert.ok(fs.existsSync(burstRes.stripPath));
    assert.ok(burstRes.framePaths.length >= 2 && burstRes.framePaths.length <= 6);

    // Budget guard MUST enforce maxTurns=2, maxCalls=3
    const budget = createInspectionBudget({ maxTurns: 2, maxCalls: 3 });
    budget.beginTurn();
    budget.runTool('inspect_frame', () => 'ok1');
    budget.runTool('inspect_burst', () => 'ok2');
    budget.beginTurn();
    budget.runTool('inspect_frame', () => 'ok3');
    assert.throws(() => budget.runTool('inspect_frame', () => 'fail'), (e) => e.code === 'INSPECTION_BUDGET_EXCEEDED');
    assert.throws(() => budget.beginTurn(), (e) => e.code === 'INSPECTION_BUDGET_EXCEEDED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. L1.5 Blender Look-Dev Probe Compilation & Engine-Adapter Wiring
// ---------------------------------------------------------------------------
test('V52-5: blender_lookdev_probe.py compiles cleanly and engine-adapters enforces L1.5 look-dev photometry defects', () => {
  const probePath = path.join(REPO_ROOT, 'generation/v5/blender_lookdev_probe.py');
  execFileSync('python3', ['-m', 'py_compile', probePath]);

  const minimalIr = {
    engine: 'blender',
    width: 1280,
    height: 720,
    fps: 30,
    floorZ: 0,
    blenderDiagnostics: { pillowShadingRisks: [], unassignedMaterials: [], cameraClipViolations: [] },
    frames: [{ frame: 0, timeSec: 0, subjects: [{ id: 'Body', box: [400, 200, 400, 300], rawBox: [400, 200, 400, 300], worldMinY: 0.1 }] }],
  };

  // Negative control: L1.5 crushed dark & clipped highlight MUST block Stage-1!
  const badLookdev = {
    version: 'c2v-v5.2-lookdev-l15-v1',
    stills: [{ frame: 20 }, { frame: 150 }],
    defects: [
      { code: 'LOOKDEV_CRUSHED_DARK', severity: 'major', frame: 20, timeSec: 0.67, message: 'Dead-black metallic shader' },
      { code: 'LOOKDEV_CLIPPED_HIGHLIGHT', severity: 'major', frame: 150, timeSec: 5.0, message: 'Blown-out emission' },
    ],
  };
  const badRes = runEngineSpecificChecks({ engine: 'blender', geometryIrPayload: minimalIr, lookdevReportPayload: badLookdev });
  assert.ok(badRes.defects.some((d) => d.code === 'LOOKDEV_CRUSHED_DARK'));
  assert.ok(badRes.defects.some((d) => d.code === 'LOOKDEV_CLIPPED_HIGHLIGHT'));

  // Positive control: clean L1.5 look-dev passes with 0 defects
  const cleanRes = runEngineSpecificChecks({
    engine: 'blender',
    geometryIrPayload: minimalIr,
    lookdevReportPayload: { version: 'c2v-v5.2-lookdev-l15-v1', stills: [{ frame: 20 }], defects: [] },
  });
  assert.equal(cleanRes.defects.length, 0);
});

// ---------------------------------------------------------------------------
// 6. Carbon Pre-Freeze Audit Regression Tests (P0-1, P0-2, P1-1..P1-4, P2-1..P2-2)
// ---------------------------------------------------------------------------
test('V52-6 (P0-1): Missing --brief never washes out explicit_brief defects; curly quotes/dashes/Markdown match cleanly', () => {
  const richBrief = 'Animate Newton’s cradle and a hinge folding **0–90 degrees** smoothly.';
  assert.equal(
    verifySourceAnchor({ sourceAnchor: { type: 'explicit_brief', verbatimQuote: "Newton's cradle" } }, richBrief).grounded,
    true
  );
  assert.equal(
    verifySourceAnchor({ sourceAnchor: { type: 'explicit_brief', verbatimQuote: 'folding 0-90 degrees' } }, richBrief).grounded,
    true
  );

  // Real CLI test: omitting --brief with explicit_brief major + needs_fix MUST fail closed (exit 1, NOT exit 0!)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-v52-p01-'));
  try {
    const mp4Path = makeSyntheticMp4(tmpDir, {
      width: 160, height: 90, frames: 20, fps: 20,
      paintFrame: (rgba, w, h, f) => {
        for (let i = 0; i < w * h; i++) { rgba[i * 4] = 40 + f; rgba[i * 4 + 1] = 80; rgba[i * 4 + 2] = 120; rgba[i * 4 + 3] = 255; }
      },
    });
    const v2AuditPath = path.join(tmpDir, 'v2.json');
    fs.writeFileSync(v2AuditPath, JSON.stringify({
      overallVerdict: 'needs_fix',
      defects: [{
        timestamp: '00:01',
        severity: 'major',
        category: 'brief_adherence',
        sourceAnchor: { type: 'explicit_brief', verbatimQuote: 'folding 0-90 degrees' },
        description: 'Hinge never folds.',
      }],
    }));
    const rNoBrief = spawnSync(process.execPath, [CLI, 'verify-video', '--mp4', mp4Path, '--v2-audit', v2AuditPath, '--enforce-anchor', '--no-pack'], { encoding: 'utf8' });
    assert.equal(rNoBrief.status, 1, `Missing --brief must NEVER fail-open to exit 0! stdout=${rNoBrief.stdout}`);

    // Mistyped --brief path MUST fail closed (exit 2)
    const rBadBrief = spawnSync(process.execPath, [CLI, 'verify-video', '--mp4', mp4Path, '--brief', path.join(tmpDir, 'missing_brief.txt'), '--no-pack'], { encoding: 'utf8' });
    assert.notEqual(rBadBrief.status, 0, 'Non-existent --brief path must fail closed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V52-7 (P0-2): Default --engine auto runs --lookdev-report and arbitrary-named --geometry-ir without silent drop', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-v52-p02-'));
  try {
    const mp4Path = makeSyntheticMp4(tmpDir, {
      width: 160, height: 90, frames: 20, fps: 20,
      paintFrame: (rgba, w, h, f) => {
        for (let i = 0; i < w * h; i++) { rgba[i * 4] = 50 + f; rgba[i * 4 + 1] = 90; rgba[i * 4 + 2] = 130; rgba[i * 4 + 3] = 255; }
      },
    });
    const ldPath = path.join(tmpDir, 'report_l15.json');
    fs.writeFileSync(ldPath, JSON.stringify({
      version: 'c2v-v5.2-lookdev-l15-v1',
      stills: [{ frame: 5 }],
      defects: [{ code: 'LOOKDEV_CRUSHED_DARK', severity: 'major', frame: 5, timeSec: 0.25, message: 'Dead black render' }],
    }));
    // Default --engine auto (NO --engine blender passed!) MUST detect blender & exit 1!
    const r = spawnSync(process.execPath, [CLI, 'verify-video', '--mp4', mp4Path, '--lookdev-report', ldPath, '--no-pack'], { encoding: 'utf8' });
    assert.equal(r.status, 1, `Default --engine auto must enforce --lookdev-report defects! stdout=${r.stdout}`);
    assert.ok(r.stdout.includes('LOOKDEV_CRUSHED_DARK'));

    // Arbitrary-named IR file (no "blender" in filename) with engine:"blender" inside JSON MUST also be audited!
    const irPath = path.join(tmpDir, 'scene_diag_42.json');
    fs.writeFileSync(irPath, JSON.stringify({
      engine: 'blender',
      width: 1280, height: 720, fps: 30, floorZ: 0,
      blenderDiagnostics: { pillowShadingRisks: [], unassignedMaterials: ['MainGear'], cameraClipViolations: [] },
      frames: [{ frame: 0, timeSec: 0, subjects: [{ id: 'MainGear', box: [400, 200, 300, 300], rawBox: [400, 200, 300, 300], worldMinY: 0.1 }] }],
    }));
    const rIr = runEngineSpecificChecks({ engine: 'auto', geometryIrPath: irPath });
    assert.equal(rIr.detectedEngine, 'blender');
    assert.ok(rIr.defects.some((d) => d.code === 'BLENDER_UNASSIGNED_MATERIAL'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V52-8 (P1-1): text-contrast blocks occluded white DOM text, skips fade-in frames, catches half-glare wide subtitles, and reports exact minor threshold', () => {
  const w = 360, h = 120;
  const fill = (rgba, x0, y0, rw, rh, [r, g, b]) => {
    for (let y = y0; y < Math.min(h, y0 + rh); y++) {
      for (let x = x0; x < Math.min(w, x0 + rw); x++) {
        const o = (y * w + x) * 4;
        rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
      }
    }
  };

  // 1. Occluded white DOM text (fgRgb=[255,255,255], but rendered pixels are uniform dark [20,20,20]) -> MUST CATCH (no 21:1 bypass!)
  const rgbaOccluded = new Uint8Array(w * h * 4);
  fill(rgbaOccluded, 0, 0, w, h, [20, 20, 20]);
  const rOcc = evaluateTextContrastOnFrame({
    width: w, height: h, rgba: rgbaOccluded,
    texts: [{ text: 'Occluded Label', box: [20, 20, 140, 24], fgRgb: [255, 255, 255], opacity: 1.0, fontSizePx: 18 }],
  });
  assert.equal(rOcc.findings[0]?.code, 'STL_TEXT_LOW_CONTRAST');
  assert.equal(rOcc.findings[0]?.severity, 'major');

  // 2. Mid-fade-in badge (opacity=0.27) -> MUST be skipped (0 false positive!)
  const rFade = evaluateTextContrastOnFrame({
    width: w, height: h, rgba: rgbaOccluded,
    texts: [{ text: 'Fading Title', box: [20, 20, 140, 24], fgRgb: [255, 255, 255], opacity: 0.27, fontSizePx: 24 }],
  });
  assert.equal(rFade.findings.length, 0, 'Mid-fade-in text must not trigger false positive');

  // 3. Wide subtitle: left half readable (white on dark), right half swallowed by white glare -> MUST CATCH!
  const rgbaHalfGlare = new Uint8Array(w * h * 4);
  fill(rgbaHalfGlare, 0, 0, 150, h, [18, 22, 30]);
  fill(rgbaHalfGlare, 150, 0, w - 150, h, [242, 244, 246]);
  for (let x = 24; x < 316; x += 10) fill(rgbaHalfGlare, x, 44, 3, 18, [255, 255, 255]);
  const rHalf = evaluateTextContrastOnFrame({
    width: w, height: h, rgba: rgbaHalfGlare,
    texts: [{ text: 'Long subtitle spanning dark and glare', box: [20, 40, 300, 26], fgRgb: [255, 255, 255], opacity: 1.0, fontSizePx: 18 }],
  });
  assert.equal(rHalf.findings[0]?.code, 'STL_TEXT_LOW_CONTRAST');
  assert.equal(rHalf.findings[0]?.severity, 'major');
  assert.ok(rHalf.findings[0]?.sliceCount >= 2);

  // 4. Minor range (~3.0:1 between 2.6 and 3.5) MUST report threshold === 3.5, never 2.6!
  const rgbaMinor = new Uint8Array(w * h * 4);
  fill(rgbaMinor, 0, 0, w, h, [130, 130, 130]); // L ≈ 0.223
  for (let x = 24; x < 136; x += 10) fill(rgbaMinor, x, 24, 3, 16, [235, 235, 235]); // L ≈ 0.831 -> ratio ~3.23
  const rMin = evaluateTextContrastOnFrame({
    width: w, height: h, rgba: rgbaMinor,
    texts: [{ text: 'Mid Contrast', box: [20, 20, 120, 22], opacity: 1.0, fontSizePx: 16 }],
  });
  assert.equal(rMin.findings[0]?.severity, 'minor');
  assert.equal(rMin.findings[0]?.threshold, 3.5);
  assert.ok(rMin.findings[0]?.message.includes('< 3.5:1'));
});

test('V52-9 (P1-2 + P2-1): EOF inspectFrame/inspectBurst never crash ENOENT; pixel endpoint crop & CLI budget-file enforce caps', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2v-v52-eof-'));
  try {
    const mp4Path = makeSyntheticMp4(tmpDir, {
      width: 320, height: 180, frames: 90, fps: 30, // exact 3.000s duration
      paintFrame: (rgba, w, h, f) => {
        for (let i = 0; i < w * h; i++) { rgba[i * 4] = 30 + f; rgba[i * 4 + 1] = 70; rgba[i * 4 + 2] = 140; rgba[i * 4 + 3] = 255; }
      },
    });
    // Exact EOF timeSec=3.0 & endSec=3.0 MUST NOT throw ENOENT!
    const fRes = inspectFrame({ mp4Path, timeSec: 3.0, outPath: path.join(tmpDir, 'eof_still.png') });
    assert.ok(fs.existsSync(fRes.outPath));
    const bRes = inspectBurst({ mp4Path, startSec: 2.5, endSec: 3.0, fps: 6, outDir: path.join(tmpDir, 'eof_burst') });
    assert.ok(bRes.clampedDurationSec > 0.2);
    assert.ok(fs.existsSync(bRes.stripPath));

    // Pixel endpoint array [240, 10, 300, 40] -> w=60, h=30 (NOT w=300, h=40!), zoom=2 -> 120x60
    const pxCrop = inspectFrame({ mp4Path, timeSec: 1.0, cropBox: [240, 10, 300, 40], zoom: 2, outPath: path.join(tmpDir, 'px_crop.png') });
    assert.deepEqual(pxCrop.cropPixels, [240, 10, 60, 30]);
    assert.equal(pxCrop.width, 120);
    assert.equal(pxCrop.height, 60);

    // Wide strip uniform scaling (no vertical stretching!)
    const wideCrop = inspectFrame({ mp4Path, timeSec: 1.0, cropBox: [0, 150, 320, 170], zoom: 4, outPath: path.join(tmpDir, 'wide.png') });
    assert.equal(Math.round((wideCrop.width / wideCrop.height) * 10), Math.round((320 / 20) * 10));

    // Invalid NaN crop throws cleanly
    assert.throws(() => inspectFrame({ mp4Path, timeSec: 1.0, cropBox: [0, 0, Number.NaN, 10], outPath: path.join(tmpDir, 'bad.png') }));

    // Real CLI cross-process --budget-file blocks 3rd call when --max-calls 2
    const budgetFile = path.join(tmpDir, 'budget.json');
    const c1 = spawnSync(process.execPath, [CLI, 'inspect-frame', '--mp4', mp4Path, '--time', '1.0', '--crop', '240,10,300,40', '--budget-file', budgetFile, '--max-calls', '2', '--out', path.join(tmpDir, 'c1.png')], { encoding: 'utf8' });
    const c2 = spawnSync(process.execPath, [CLI, 'inspect-burst', '--mp4', mp4Path, '--start', '2.5', '--end', '3.0', '--budget-file', budgetFile, '--max-calls', '2', '--out', path.join(tmpDir, 'c2_burst')], { encoding: 'utf8' });
    const c3 = spawnSync(process.execPath, [CLI, 'inspect-frame', '--mp4', mp4Path, '--time', '1.5', '--budget-file', budgetFile, '--max-calls', '2', '--out', path.join(tmpDir, 'c3.png')], { encoding: 'utf8' });
    assert.equal(c1.status, 0, c1.stderr);
    assert.equal(c2.status, 0, c2.stderr);
    assert.notEqual(c3.status, 0, '3rd CLI inspect call exceeding --max-calls 2 must fail closed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V52-10 (P1-4 + P2-2): Unsigned numeric text counters group across frames; string RNG seeds diverge deterministically', () => {
  const frames = [0, 1, 2, 3].map((f) => ({
    frame: f,
    timeSec: f / 30,
    bones: [],
    findings: [{
      code: 'STL_TEXT_SHAPE_COLLISION',
      severity: 'major',
      frame: f,
      timeSec: f / 30,
      marginPx: -5,
      entityA: `text:"Angle ${57 + f}°"`,
      entityB: 'svg:rect',
      message: `Angle ${57 + f}° overlaps bar`,
    }],
  }));
  const agg = aggregateGeometryTimeline(frames, { coarseStride: 1 });
  assert.equal(agg.defects.length, 1, 'Unsigned dynamic numeric labels must aggregate into 1 persistent defect');
  assert.equal(agg.defects[0].durationFrames, 4);

  const ra1 = createSeededRng('boids_scene_alpha');
  const ra2 = createSeededRng('boids_scene_alpha');
  const rb1 = createSeededRng('boids_scene_beta');
  assert.equal(ra1(), ra2());
  assert.notEqual(ra1(), rb1());
});
