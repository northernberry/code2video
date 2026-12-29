#!/usr/bin/env node
// Code2Video v4.1 Unified CLI
// Commands:
//   compile-plan   <planJson> <outDir> [--tts kokoro_onnx|mock] [--prevTimeline <json>] [--changedBeats a,b] [--minDur <json>] [--costLedger <json>]
//   patch-turn     <prevPlanJson> <patchJson> <outDir> [--tts kokoro_onnx|mock] [--prevTimeline <json>] [--prevAudioDir <dir>] [--costLedger <json>]
//   package        <srcDir> <planOutDir> <packagedDir> [--costLedger <json>]
//   inspect-still  <projectDir> <frame> <outPng> [--cacheDir <dir>] [--costLedger <json>]
//   inspect-stills <projectDir> --frames f1,f2,... --outDir <dir> [--contactSheet <png>] [--cacheDir <dir>] [--costLedger <json>]
//   v1-engine      <projectDir> <reportJson> [--witnessDir <dir>] [--gridStep <N>] [--maxFrames <N>] [--entry <rel>] [--cacheDir <dir>] [--continueOnFirewall] [--costLedger <json>]
//   prove-locality <prevProjectDir> <nextProjectDir> <outJson> [--editedBeats a,b] [--samples <N>] [--maxMad <float>] [--cacheDir <dir>] [--costLedger <json>]
//   v2-pack        <packagedDir> <briefTxt> <v1ReportJson> <v2OutDir> [--scale 0.5] [--witnessDir <dir>] [--cacheDir <dir>] [--costLedger <json>]
//   v2-validate    <auditJson> <planJson> [<v1ReportJson>] [--project <packagedDir>]
//   v3-localize    <v2AuditJson> <v1ReportJson> <outJson> [--project <packagedDir>]
//   v3-audio-patch <planJson> <prevTimelineJson> <editsJson> <outDir> [--tts kokoro_onnx|mock] [--prevAudioDir <dir>] [--minDur <json>] [--costLedger <json>]
//   render-final   <packagedDir> <outMp4> [--crf 18] [--cacheDir <dir>] [--costLedger <json>]
//   seal-final     <packagedDir> <finalMp4> <receiptJson> --v1 <v1.json> [--plan <plan.json>] [--v2 <v2-audit.json>] [--locality <loc.json>] [--renderFinal] [--cacheDir <dir>] [--costLedger <json>] [--maxRoundsReached] [--allowSkipV2ForUnitTest]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { digest } from '../../src/contracts.mjs';
import { measureCanonicalWav } from '../rig/audio-assets.mjs';
import { applyTurnLedgerPatch, compileV4Plan, prepareSpokenText, validateV4Plan } from './timeline-ledger.mjs';
import { computeLivePackagedHash, packageV4Project } from './package.mjs';
import { inspectStill, inspectStillsBatch, proveEditLocality, runV1Engine } from './hot-inspector.mjs';
import {
  appendCostLedger,
  applyV4IncrementalAudioPatch,
  buildV4BlindPack,
  fileByteSize,
  localizeDefectsToSource,
  renderV4FinalMp4,
  sha256FileHex,
  shouldStopRepair,
  validateV4BlindAudit,
  verifySealGate,
} from './v2-v3-surgical.mjs';

function getArg(args, flag, fallback = null) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

function hydrateWavCacheFromDir(prevDir, fps = 30) {
  const cache = new Map();
  if (!prevDir || !existsSync(join(prevDir, 'audio-manifest.json'))) return cache;
  try {
    const prevManifest = JSON.parse(readFileSync(join(prevDir, 'audio-manifest.json'), 'utf8'));
    for (const asset of Object.values(prevManifest.assets ?? {})) {
      if (asset?.kind !== 'narration' || !asset.publicPath) continue;
      const wavPath = join(prevDir, asset.publicPath);
      if (!existsSync(wavPath)) continue;
      const wav = readFileSync(wavPath);
      const measured = measureCanonicalWav(wav, fps);
      const lang = asset.language ?? asset.provenance?.language ?? 'en';
      const speaker = asset.speaker ?? asset.provenance?.speaker ?? null;
      const rateScale = asset.rateScale ?? asset.provenance?.rateFactor ?? 1.0;
      const persistedTtsMode = asset.ttsMode ?? asset.provenance?.provider ?? 'kokoro_onnx';
      const spokenText = asset.spokenText ?? asset.provenance?.spokenText ?? prepareSpokenText({ text: asset.text, language: lang });
      const key = digest(JSON.stringify({
        id: asset.narrationId,
        text: asset.text,
        spokenText,
        language: lang,
        speaker,
        rateScale,
        ttsMode: persistedTtsMode,
      }));
      cache.set(key, {
        key,
        wav,
        measured,
        language: lang,
        speaker,
        rateScale,
        ttsMode: persistedTtsMode,
        spokenText,
        provenance: asset.provenance ?? { provider: persistedTtsMode, rateFactor: rateScale, language: lang, speaker, spokenText },
      });
    }
  } catch {
    // Clean fallback on unreadable cache
  }
  return cache;
}

function writeCompiledArtifacts(outDir, plan, built) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8');
  writeFileSync(join(outDir, 'timeline.compiled.json'), JSON.stringify(built.timeline, null, 2), 'utf8');
  writeFileSync(join(outDir, 'audio-manifest.json'), JSON.stringify(built.audioManifest, null, 2), 'utf8');
  for (const [rel, buf] of Object.entries(built.wavBuffers ?? {})) {
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
  }
}

const [, , cmd, ...rest] = process.argv;
if (!cmd) {
  console.error('Usage: node generation/v4/cli.mjs <compile-plan|patch-turn|package|inspect-still|inspect-stills|v1-engine|prove-locality|v2-pack|v2-validate|v3-localize|v3-audio-patch|seal-final> ...');
  process.exit(1);
}
const costLedgerPath = getArg(rest, '--costLedger', null);
const cacheDirArg = getArg(rest, '--cacheDir', null);
const cmdStartMs = Date.now();

if (cmd === 'compile-plan') {
  const plan = JSON.parse(readFileSync(resolve(rest[0]), 'utf8'));
  const outDir = resolve(rest[1]);
  const ttsMode = getArg(rest, '--tts', 'kokoro_onnx');
  const prevPath = getArg(rest, '--prevTimeline', null);
  const changedRaw = getArg(rest, '--changedBeats', '');
  const minDurPath = getArg(rest, '--minDur', null);
  const prevTimeline = prevPath && existsSync(prevPath) ? JSON.parse(readFileSync(prevPath, 'utf8')) : null;
  const changedBeatIds = changedRaw ? changedRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
  const minDurByBeat = minDurPath && existsSync(minDurPath) ? JSON.parse(readFileSync(minDurPath, 'utf8')) : {};
  const existingAssetCache = hydrateWavCacheFromDir(outDir, Number(plan?.delivery?.fps ?? 30));

  const check = validateV4Plan(plan);
  if (!check.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'validate_plan', ...check }, null, 2));
    process.exit(2);
  }
  const built = compileV4Plan(plan, { ttsMode, prevTimeline, changedBeatIds, minDurByBeat, existingAssetCache });
  if (!built.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'stn_solve', timeline: built.timeline }, null, 2));
    process.exit(3);
  }
  writeCompiledArtifacts(outDir, plan, built);
  appendCostLedger(costLedgerPath, {
    cmd: 'compile-plan',
    wallMs: Date.now() - cmdStartMs,
    ttsSynthesized: built.cacheStats?.synthesized ?? 0,
    ttsCacheHits: built.cacheStats?.hits ?? 0,
  });
  console.log(JSON.stringify({
    ok: true,
    summary: check.summary,
    totalFrames: built.timeline.totalFrames,
    durationSec: built.timeline.durationSec,
    transitions: built.timeline.transitions?.length ?? 0,
    fallbackStepUsed: built.timeline.fallbackStepUsed,
    l1Objective: built.timeline.l1Objective,
    audioActive: built.audioManifest.active,
    loudnessNorm: built.audioManifest.loudnessNorm,
    cacheStats: built.cacheStats,
  }, null, 2));
  process.exit(0);
}

if (cmd === 'patch-turn') {
  const prevPlanPath = resolve(rest[0]);
  const prevPlan = JSON.parse(readFileSync(prevPlanPath, 'utf8'));
  const patch = JSON.parse(readFileSync(resolve(rest[1]), 'utf8'));
  const outDir = resolve(rest[2]);
  const ttsMode = getArg(rest, '--tts', 'kokoro_onnx');
  const prevTlPath = getArg(rest, '--prevTimeline', join(dirname(prevPlanPath), 'timeline.compiled.json'));
  const prevAudioDir = getArg(rest, '--prevAudioDir', dirname(prevPlanPath));
  const prevTimeline = prevTlPath && existsSync(prevTlPath) ? JSON.parse(readFileSync(prevTlPath, 'utf8')) : null;

  const patched = applyTurnLedgerPatch(prevPlan, patch);
  const check = validateV4Plan(patched.plan);
  if (!check.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'validate_patched_plan', ...check }, null, 2));
    process.exit(2);
  }
  const existingAssetCache = hydrateWavCacheFromDir(prevAudioDir, Number(patched.plan?.delivery?.fps ?? 30));
  const built = compileV4Plan(patched.plan, {
    ttsMode,
    prevTimeline,
    changedBeatIds: patched.editedBeatIds,
    existingAssetCache,
  });
  if (!built.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'stn_solve', timeline: built.timeline }, null, 2));
    process.exit(3);
  }
  writeCompiledArtifacts(outDir, patched.plan, built);
  writeFileSync(join(outDir, 'turn-diff.json'), JSON.stringify({
    turn: patched.turn,
    editedBeatIds: patched.editedBeatIds,
    untouchedBeatIds: patched.untouchedBeatIds,
  }, null, 2), 'utf8');
  appendCostLedger(costLedgerPath, {
    cmd: 'patch-turn',
    wallMs: Date.now() - cmdStartMs,
    ttsSynthesized: built.cacheStats?.synthesized ?? 0,
    ttsCacheHits: built.cacheStats?.hits ?? 0,
  });
  console.log(JSON.stringify({
    ok: true,
    turn: patched.turn,
    editedBeatIds: patched.editedBeatIds,
    untouchedBeatIds: patched.untouchedBeatIds,
    totalFrames: built.timeline.totalFrames,
    l1Objective: built.timeline.l1Objective,
    loudnessNorm: built.audioManifest.loudnessNorm,
    cacheStats: built.cacheStats,
  }, null, 2));
  process.exit(0);
}

if (cmd === 'package') {
  const srcDir = resolve(rest[0]);
  const planOutDir = resolve(rest[1]);
  const packagedDir = resolve(rest[2]);
  const plan = JSON.parse(readFileSync(join(planOutDir, 'plan.json'), 'utf8'));
  const timeline = JSON.parse(readFileSync(join(planOutDir, 'timeline.compiled.json'), 'utf8'));
  const audioManifest = JSON.parse(readFileSync(join(planOutDir, 'audio-manifest.json'), 'utf8'));
  const wavBuffers = {};
  if (audioManifest.mixPath && existsSync(join(planOutDir, audioManifest.mixPath))) {
    wavBuffers[audioManifest.mixPath] = readFileSync(join(planOutDir, audioManifest.mixPath));
  }
  const pkg = packageV4Project({ srcFiles: srcDir, outDir: packagedDir, plan, timeline, audioManifest, wavBuffers });
  appendCostLedger(costLedgerPath, {
    cmd: 'package',
    wallMs: Date.now() - cmdStartMs,
  });
  console.log(JSON.stringify(pkg, null, 2));
  process.exit(pkg.ok ? 0 : 2);
}

if (cmd === 'inspect-still') {
  const projectDir = resolve(rest[0]);
  const frame = Number(rest[1] ?? 0);
  const outPng = rest[2] && !rest[2].startsWith('--') ? resolve(rest[2]) : null;
  const res = await inspectStill(projectDir, frame, outPng, { cacheDir: cacheDirArg });
  appendCostLedger(costLedgerPath, {
    cmd: 'inspect-still',
    wallMs: Date.now() - cmdStartMs,
    bundleMs: res.bundleMs ?? 0,
    bundled: !res.bundleCacheHit,
    bundleCacheHit: Boolean(res.bundleCacheHit),
    framesRasterized: 1,
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 2);
}

if (cmd === 'inspect-stills') {
  const projectDir = resolve(rest[0]);
  const framesRaw = getArg(rest, '--frames', '0');
  const outDir = getArg(rest, '--outDir', null);
  const contactSheetPath = getArg(rest, '--contactSheet', null);
  const frames = framesRaw.split(',').map(s => Number(s.trim())).filter(Number.isFinite);
  const res = await inspectStillsBatch(projectDir, frames, outDir, {
    contactSheetPath,
    cacheDir: cacheDirArg,
  });
  appendCostLedger(costLedgerPath, {
    cmd: 'inspect-stills',
    wallMs: Date.now() - cmdStartMs,
    bundleMs: res.bundleMs ?? 0,
    bundled: !res.bundleCacheHit,
    bundleCacheHit: Boolean(res.bundleCacheHit),
    framesRasterized: res.framesRasterized,
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 2);
}

if (cmd === 'v1-engine') {
  const projectDir = resolve(rest[0]);
  const reportJson = resolve(rest[1]);
  const witnessDir = getArg(rest, '--witnessDir', null);
  const gridStep = getArg(rest, '--gridStep', null);
  const maxFrames = getArg(rest, '--maxFrames', null);
  const entryRel = getArg(rest, '--entry', null);
  const continueOnFirewall = rest.includes('--continueOnFirewall');
  const report = await runV1Engine(projectDir, {
    ...(witnessDir ? { outWitnessDir: resolve(witnessDir) } : {}),
    ...(gridStep ? { gridStepFrames: Number(gridStep) } : {}),
    ...(maxFrames ? { maxFrames: Number(maxFrames) } : {}),
    ...(entryRel ? { entryRel } : {}),
    ...(cacheDirArg ? { cacheDir: cacheDirArg } : {}),
    continueOnFirewallError: continueOnFirewall,
  });
  mkdirSync(dirname(reportJson), { recursive: true });
  writeFileSync(reportJson, JSON.stringify(report, null, 2), 'utf8');
  appendCostLedger(costLedgerPath, {
    cmd: 'v1-engine',
    wallMs: Date.now() - cmdStartMs,
    bundleMs: report.timing?.bundleMs ?? 0,
    bundled: (report.timing?.bundleMs ?? 0) > 0,
    bundleCacheHit: (report.timing?.bundleMs ?? 0) === 0 && Boolean(cacheDirArg),
    framesRasterized: (report.timing?.sampledFrameCount ?? 0) + (report.timing?.ablationCount ?? 0),
  });
  console.log(JSON.stringify({
    ok: report.ok,
    mode: report.mode,
    hardFailures: report.hardFailures?.length ?? 0,
    advisories: report.advisories?.length ?? 0,
    graphicOcclusions: (report.advisories ?? []).filter(a => a.code === 'V1_GRAPHIC_OCCLUDES_TEXT').length,
    freezeSuspects: report.flightRecorder?.freezeAnalysis?.deadFreezeSuspects?.length ?? 0,
    threeActive: report.flightRecorder?.three?.active ?? false,
    blowoutSuspects: report.flightRecorder?.three?.blowoutSuspectCount ?? 0,
    integratedLufs: report.flightRecorder?.audio?.integratedLufs ?? null,
    autoWitnesses: report.flightRecorder?.autoWitnesses?.length ?? 0,
    timing: report.timing,
  }, null, 2));
  process.exit(report.ok ? 0 : 2);
}

if (cmd === 'prove-locality') {
  const prevDir = resolve(rest[0]);
  const nextDir = resolve(rest[1]);
  const outJson = resolve(rest[2]);
  const editedRaw = getArg(rest, '--editedBeats', '');
  const samples = Number(getArg(rest, '--samples', '3'));
  const maxMad = Number(getArg(rest, '--maxMad', '0.0015'));
  const editedBeatIds = editedRaw ? editedRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
  const res = await proveEditLocality(prevDir, nextDir, {
    editedBeatIds,
    samplesPerBeat: samples,
    maxAllowedMad: maxMad,
    cacheDir: cacheDirArg,
  });
  mkdirSync(dirname(outJson), { recursive: true });
  writeFileSync(outJson, JSON.stringify(res, null, 2), 'utf8');
  appendCostLedger(costLedgerPath, {
    cmd: 'prove-locality',
    wallMs: Date.now() - cmdStartMs,
    bundleMs: res.timing?.bundleMs ?? 0,
    bundled: (res.timing?.bundleCount ?? 0) > 0,
    bundleCacheHit: (res.timing?.bundleCacheHits ?? 0) > 0,
    framesRasterized: res.untouchedBeatCount * samples * 2,
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 2);
}

if (cmd === 'v2-pack') {
  const packagedDir = resolve(rest[0]);
  const briefTxt = readFileSync(resolve(rest[1]), 'utf8');
  const v1Report = JSON.parse(readFileSync(resolve(rest[2]), 'utf8'));
  const v2OutDir = resolve(rest[3]);
  const scale = Number(getArg(rest, '--scale', '0.5'));
  const witnessDir = getArg(rest, '--witnessDir', null);
  const res = await buildV4BlindPack(packagedDir, briefTxt, v1Report, v2OutDir, {
    scale,
    witnessSrcDir: witnessDir ? resolve(witnessDir) : null,
    cacheDir: cacheDirArg,
  });
  appendCostLedger(costLedgerPath, {
    cmd: 'v2-pack',
    wallMs: Date.now() - cmdStartMs,
    bundleMs: res.timing?.bundleMs ?? 0,
    bundleCacheHit: Boolean(res.timing?.bundleCacheHit),
    bundled: !res.timing?.bundleCacheHit,
    framesRasterized: res.timing?.framesRasterized ?? 0,
    previewRenders: 1,
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (cmd === 'v2-validate') {
  const audit = JSON.parse(readFileSync(resolve(rest[0]), 'utf8'));
  const plan = JSON.parse(readFileSync(resolve(rest[1]), 'utf8'));
  const v1Arg = rest[2] && !rest[2].startsWith('--') ? rest[2] : null;
  const v1Report = v1Arg && existsSync(resolve(v1Arg)) ? JSON.parse(readFileSync(resolve(v1Arg), 'utf8')) : null;
  const projArg = getArg(rest, '--project', null);
  const validation = validateV4BlindAudit(audit, plan);
  let hashFresh = true;
  if (projArg && existsSync(join(resolve(projArg), 'v4-direction.json'))) {
    const liveHash = computeLivePackagedHash(resolve(projArg));
    if (liveHash && audit.projectHash !== liveHash) {
      hashFresh = false;
      validation.ok = false;
      validation.errors.push(`Stale V2 audit projectHash (${audit.projectHash || 'missing'}) != live packaged projectHash (${liveHash})`);
    }
  }
  const decision = v1Report ? shouldStopRepair({ v1Report, v2Validation: validation, v2Audit: audit }) : null;
  console.log(JSON.stringify({ ...validation, hashFresh, stopDecision: decision }, null, 2));
  process.exit(validation.ok ? 0 : 2);
}

if (cmd === 'render-final') {
  const packagedDir = resolve(rest[0]);
  const outMp4 = resolve(rest[1]);
  const crf = Number(getArg(rest, '--crf', '18'));
  const res = await renderV4FinalMp4(packagedDir, outMp4, { cacheDir: cacheDirArg, crf });
  appendCostLedger(costLedgerPath, {
    cmd: 'render-final',
    wallMs: Date.now() - cmdStartMs,
    bundleMs: res.timing?.bundleMs ?? 0,
    bundled: !res.timing?.bundleCacheHit,
    bundleCacheHit: Boolean(res.timing?.bundleCacheHit),
    framesRasterized: res.timing?.framesRasterized ?? 0,
    finalRenders: 1,
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 2);
}

if (cmd === 'seal-final') {
  const packagedDir = resolve(rest[0]);
  const finalMp4 = resolve(rest[1]);
  const receiptJson = resolve(rest[2]);
  const v1Path = getArg(rest, '--v1', null);
  const v2Path = getArg(rest, '--v2', null);
  const planPath = getArg(rest, '--plan', null);
  const locPath = getArg(rest, '--locality', null);
  const renderFinalFlag = rest.includes('--renderFinal');
  const maxRoundsReached = rest.includes('--maxRoundsReached');
  const allowSkipV2ForUnitTest = rest.includes('--allowSkipV2ForUnitTest');

  if (!renderFinalFlag && !existsSync(finalMp4)) {
    console.log(JSON.stringify({ ok: false, error: `V4_SEAL_MP4_MISSING: ${finalMp4}` }, null, 2));
    process.exit(2);
  }
  const v1Report = v1Path && existsSync(resolve(v1Path)) ? JSON.parse(readFileSync(resolve(v1Path), 'utf8')) : null;
  const v2Audit = v2Path && existsSync(resolve(v2Path)) ? JSON.parse(readFileSync(resolve(v2Path), 'utf8')) : null;
  const plan = planPath && existsSync(resolve(planPath))
    ? JSON.parse(readFileSync(resolve(planPath), 'utf8'))
    : null;
  const localityReport = locPath && existsSync(resolve(locPath)) ? JSON.parse(readFileSync(resolve(locPath), 'utf8')) : null;

  const preGate = verifySealGate({
    projectDir: packagedDir,
    v1Report,
    v2Audit,
    plan,
    localityReport,
    maxRepairRoundsReached: maxRoundsReached,
    allowSkipV2ForUnitTest,
    finalMp4Path: renderFinalFlag ? null : (allowSkipV2ForUnitTest ? null : finalMp4),
  });
  if (!preGate.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'seal_gate', ...preGate }, null, 2));
    process.exit(2);
  }

  let renderRes = null;
  if (renderFinalFlag) {
    renderRes = await renderV4FinalMp4(packagedDir, finalMp4, { cacheDir: cacheDirArg });
  }

  const gate = renderFinalFlag
    ? verifySealGate({
        projectDir: packagedDir,
        v1Report,
        v2Audit,
        plan,
        localityReport,
        maxRepairRoundsReached: maxRoundsReached,
        allowSkipV2ForUnitTest,
        finalMp4Path: finalMp4,
      })
    : preGate;
  if (!gate.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'seal_gate_post_render', ...gate }, null, 2));
    process.exit(2);
  }

  const costSummary = appendCostLedger(costLedgerPath, {
    cmd: 'seal-final',
    wallMs: Date.now() - cmdStartMs,
    bundleMs: renderRes?.timing?.bundleMs ?? 0,
    bundled: renderRes ? !renderRes.timing?.bundleCacheHit : false,
    bundleCacheHit: renderRes ? Boolean(renderRes.timing?.bundleCacheHit) : false,
    framesRasterized: renderRes?.timing?.framesRasterized ?? 0,
    finalRenders: renderRes ? 1 : 0,
  });

  const receipt = {
    version: 'c2v-delivery-receipt-v4.1',
    sealedAt: new Date().toISOString(),
    projectHash: gate.projectHash,
    turn: gate.turn,
    mp4Path: finalMp4,
    mp4Sha256: sha256FileHex(finalMp4),
    bytes: fileByteSize(finalMp4),
    mp4Probe: gate.mp4Probe,
    gateChecks: gate.checks,
    stopDecision: gate.stopDecision,
    costLedger: costSummary,
  };
  mkdirSync(dirname(receiptJson), { recursive: true });
  writeFileSync(receiptJson, JSON.stringify(receipt, null, 2), 'utf8');
  console.log(JSON.stringify({ ok: true, receipt }, null, 2));
  process.exit(0);
}

if (cmd === 'v3-localize') {
  const audit = JSON.parse(readFileSync(resolve(rest[0]), 'utf8'));
  const v1Report = JSON.parse(readFileSync(resolve(rest[1]), 'utf8'));
  const outJson = resolve(rest[2]);
  const projArg = getArg(rest, '--project', null);
  const localized = localizeDefectsToSource(audit.defects ?? [], v1Report, {
    projectDir: projArg ? resolve(projArg) : null,
  });
  mkdirSync(dirname(outJson), { recursive: true });
  writeFileSync(outJson, JSON.stringify({ localized }, null, 2), 'utf8');
  console.log(JSON.stringify({ localized }, null, 2));
  process.exit(0);
}

if (cmd === 'v3-audio-patch') {
  const planPath = resolve(rest[0]);
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  const prevTimeline = JSON.parse(readFileSync(resolve(rest[1]), 'utf8'));
  const edits = JSON.parse(readFileSync(resolve(rest[2]), 'utf8'));
  const outDir = resolve(rest[3]);
  const ttsMode = getArg(rest, '--tts', 'kokoro_onnx');
  const prevAudioDir = getArg(rest, '--prevAudioDir', dirname(planPath));
  const minDurPath = getArg(rest, '--minDur', null);
  const minDurByBeat = minDurPath && existsSync(minDurPath) ? JSON.parse(readFileSync(minDurPath, 'utf8')) : {};
  const existingAssetCache = hydrateWavCacheFromDir(prevAudioDir, Number(plan?.delivery?.fps ?? 30));
  const res = applyV4IncrementalAudioPatch(plan, prevTimeline, edits, { ttsMode, existingAssetCache, minDurByBeat });
  if (!res.ok) {
    console.log(JSON.stringify({ ok: false, code: res.code, message: res.message, timeline: res.timeline }, null, 2));
    process.exit(3);
  }
  writeCompiledArtifacts(outDir, res.plan, res);
  appendCostLedger(costLedgerPath, {
    cmd: 'v3-audio-patch',
    wallMs: Date.now() - cmdStartMs,
    ttsSynthesized: res.cacheStats?.synthesized ?? 0,
    ttsCacheHits: res.cacheStats?.hits ?? 0,
  });
  console.log(JSON.stringify({
    ok: true,
    changedBeatIds: res.changedBeatIds,
    totalFrames: res.timeline.totalFrames,
    l1Objective: res.timeline.l1Objective,
    loudnessNorm: res.audioManifest.loudnessNorm,
    cacheStats: res.cacheStats,
  }, null, 2));
  process.exit(0);
}

console.error(`Unknown v4 CLI command: ${cmd}`);
process.exit(1);
