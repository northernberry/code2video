// Code2Video v4.0 — Step 1 Zero-Generation Historical Replay Probe.
// Runs V1-Engine directly on REAL untouched historical benchmark projects (zero source code edits!)
// to empirically verify BOTH positive defect catches AND zero false positives on clean/hold projects.
//
// Run: node generation/v4/replay-probe.mjs [outReportJson]

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runV1Engine } from './hot-inspector.mjs';
import { localizeDefectsToSource } from './v2-v3-surgical.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const CASES = [
  {
    id: 'W0063_ours_v3_v0',
    role: 'positive',
    expectedSignal: '3D post-processing bloom blowout / HUD provenance',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v3-4arm-20261228/tasks/W0063/arms/ours_v3/v0/project'),
    options: { gridStepFrames: 20, maxFrames: 40, continueOnFirewallError: true },
    probeDefect: {
      id: 'P_W0063',
      severity: 'critical',
      artifact: 'code_module',
      kind: 'static',
      frames: [240],
      cropBox: [280, 260, 520, 560],
      observation: 'Foreground 3D voxel figure is washed out and loses contrast under excessive bloom glare.',
      expected: 'Crisp studio figure silhouette with preserved dark outlines and natural contrast.',
    },
  },
  {
    id: 'W0063_naive_v1',
    role: 'negative_clean',
    expectedSignal: 'Clean studio / dark ending hold -> ZERO blowout & ZERO freeze false positives',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v3-4arm-20261228/tasks/W0063/arms/naive_v1/project'),
    options: { gridStepFrames: 20, maxFrames: 40, continueOnFirewallError: true },
  },
  {
    id: 'W0074_ours_v3_v0',
    role: 'positive',
    expectedSignal: 'Audio loudness out of range (~ -29 LUFS)',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v3-4arm-20261228/tasks/W0074/arms/ours_v3/v0/project'),
    options: { gridStepFrames: 20, maxFrames: 40, continueOnFirewallError: true },
  },
  {
    id: 'W0074_naive_v1',
    role: 'negative_clean',
    expectedSignal: 'Clean 3D crayon rocket -> ZERO blowout & ZERO dead-freeze false positives',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v3-4arm-20261228/tasks/W0074/arms/naive_v1/project'),
    options: { gridStepFrames: 20, maxFrames: 40, continueOnFirewallError: true },
  },
  {
    id: 'D0030_naive',
    role: 'positive',
    expectedSignal: 'Massive ~19s dead-freeze during active scene',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v2-3arm-20261228/tasks/D0030/arms/naive/project'),
    options: { gridStepFrames: 30, maxFrames: 48, continueOnFirewallError: true },
  },
  {
    id: 'W0053_naive',
    role: 'positive',
    expectedSignal: 'Real Tier-1 typography/layout/freeze telemetry',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v2-3arm-20261228/tasks/W0053/arms/naive/project'),
    options: { gridStepFrames: 25, maxFrames: 40, continueOnFirewallError: true },
  },
  // === v4.1 Golden Real-Experiment Regressions (from eval-v4-3track-20261229) ===
  {
    id: 'D0099_vibevideoagent_fp_elimination',
    role: 'negative_false_positive_regression',
    expectedSignal: 'Eliminate ~96 v4.0 false positives (inline <strong> overlap & 4px container border overflow) while retaining true dead-freeze detection',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v4-3track-20261229/track1_hard/D0099/arms/vibevideoagent/project'),
    options: { gridStepFrames: 30, maxFrames: 64, continueOnFirewallError: true },
  },
  {
    id: 'D0099_ours_v4_fn_graphic_occlusion',
    role: 'positive_graphic_occlusion_regression',
    expectedSignal: 'Catch the 4s Scene-2 gray rigid bar occluding "constraining" (~f470) that v4.0 missed with 0 advisories!',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v4-3track-20261229/track1_hard/D0099/arms/ours_v4/project'),
    options: { gridStepFrames: 24, maxFrames: 80, maxAblationFrames: 20, continueOnFirewallError: true },
  },
  {
    id: 'FV_cat_and_coffee_naive_ast_boundary',
    role: 'negative_ast_boundary_regression',
    expectedSignal: 'Exclude unimported root render.mjs Date.now() from scene determinism firewall (v1HardOk=true) and skip Shot12CGI shadow-text false overlap',
    projectDir: join(REPO_ROOT, 'artifacts/eval-v4-3track-20261229/track1_hard/FV_cat_and_coffee/arms/naive/project'),
    options: { gridStepFrames: 18, maxFrames: 36, continueOnFirewallError: false },
  },
];

const outPath = process.argv[2]
  ? resolve(process.argv[2])
  : join(REPO_ROOT, 'artifacts/v4.1-replay-probe-20261229/replay-probe-summary.json');
const witnessBaseDir = join(dirname(outPath), 'witnesses');

const results = [];
for (const c of CASES) {
  const t0 = Date.now();
  if (!existsSync(c.projectDir)) {
    results.push({ id: c.id, role: c.role, skipped: true, reason: `Missing directory: ${c.projectDir}` });
    continue;
  }
  console.log(`\n[ReplayProbe] Running V1-Engine on ${c.id} (${c.role})...`);
  try {
    const rep = await runV1Engine(c.projectDir, {
      ...c.options,
      outWitnessDir: join(witnessBaseDir, c.id),
    });

    const fr = rep.flightRecorder;
    const advCounts = {};
    for (const a of rep.advisories ?? []) {
      advCounts[a.code] = (advCounts[a.code] ?? 0) + 1;
    }

    let localization = null;
    if (c.probeDefect) {
      // Pick first blowout frame if detected, else default probeDefect frame
      const blowoutFrame = fr?.three?.postprocessDiffs?.find(p => p.bloomBlowoutSuspect)?.frame;
      const probe = {
        ...c.probeDefect,
        frames: [Number.isFinite(blowoutFrame) ? blowoutFrame : c.probeDefect.frames[0]],
      };
      localization = localizeDefectsToSource([probe], rep, { projectDir: c.projectDir })[0];
    }

    const summary = {
      id: c.id,
      role: c.role,
      expectedSignal: c.expectedSignal,
      mode: rep.mode,
      elapsedMs: Date.now() - t0,
      v1HardOk: rep.ok,
      hardFailureCodes: (rep.hardFailures ?? []).map(h => h.code),
      advisoryCounts: advCounts,
      delivery: fr?.delivery ?? null,
      determinismOk: fr?.determinismCheck?.ok ?? null,
      audio: fr?.audio ?? null,
      freezeSuspects: fr?.freezeAnalysis?.deadFreezeSuspects ?? [],
      longestFreezeSec: fr?.freezeAnalysis?.longestSuspectSec ?? 0,
      three: fr?.three
        ? {
            active: fr.three.active,
            hasOffscreenPostprocess: fr.three.hasOffscreenPostprocess,
            blowoutSuspectCount: fr.three.blowoutSuspectCount,
            frustumClipCount: fr.three.frustumClips?.length ?? 0,
            approxBoundsCount: fr.three.approxBoundsNodes?.length ?? 0,
            postprocessDiffs: fr.three.postprocessDiffs?.slice(0, 4) ?? [],
          }
        : null,
      provenanceSampleCount: Object.keys(rep.provenanceIndex ?? {}).length,
      autoWitnessCount: fr?.autoWitnesses?.length ?? 0,
      graphicOcclusions: (rep.advisories ?? [])
        .filter(a => a.code === 'V1_GRAPHIC_OCCLUDES_TEXT')
        .slice(0, 8)
        .map(a => ({ frame: a.frame, word: a.occludedWord, textSrc: a.textSrc, occluderSrc: a.occluderSrc, tag: a.occluderTag })),
      localization,
    };
    results.push(summary);
    console.log(
      `  -> [${summary.elapsedMs}ms] mode=${summary.mode} hardOk=${summary.v1HardOk} three=${summary.three?.active}(post=${summary.three?.hasOffscreenPostprocess},blowout=${summary.three?.blowoutSuspectCount}) freezeMax=${summary.longestFreezeSec}s lufs=${summary.audio?.integratedLufs} advisories=${JSON.stringify(summary.advisoryCounts)}`
    );
  } catch (err) {
    results.push({ id: c.id, role: c.role, error: String(err?.stack || err), elapsedMs: Date.now() - t0 });
    console.error(`  -> ERROR on ${c.id}:`, err?.message || err);
  }
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2), 'utf8');
console.log(`\nSaved replay probe summary to ${outPath}`);
