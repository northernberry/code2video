#!/usr/bin/env node
// Code2Video v3.0 Unified CLI (powers both `ours_v3` and the `naive_v1` attribution baseline).
// Commands:
//   node generation/v3/cli.mjs compile-contract <promptTxt> <contractJson> <outDir> [--tts kokoro_onnx|mock] [--prevTimeline <json>] [--changedBeats a,b] [--minDur <json>]
//   node generation/v3/cli.mjs check-crosscheck <crossCheckJson>
//   node generation/v3/cli.mjs package <srcDir> <contractOutDir> <packagedDir>
//   node generation/v3/cli.mjs v1-monitor <projectDir> <reportJson> [--gridStep <N>] [--maxFrames <N>] [--entry <rel>]
//   node generation/v3/cli.mjs v2-pack <packagedDir> <promptTxt> <v1ReportJson> <v2OutDir> [--scale 0.5]
//   node generation/v3/cli.mjs v2-validate <auditJson> <contractJson>
//   node generation/v3/cli.mjs v3-prepare <previewMp4> <v2AuditJson> <v3OutDir> [--project <packagedDir>] [--contract <contractJson>]
//   node generation/v3/cli.mjs v3-audio-patch <contractJson> <prevTimelineJson> <editsJson> <outDir> [--tts kokoro_onnx|mock] [--prevAudioDir <dir>] [--minDur <json>]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { digest } from '../../src/contracts.mjs';
import { measureCanonicalWav } from '../rig/audio-assets.mjs';
import { buildV3AudioAndTimeline, validateContract, validateObligationCrossCheck } from './contract.mjs';
import { packageV3Project } from './package.mjs';
import { runV1Monitor } from './v1-monitor.mjs';
import {
  applyIncrementalAudioRepair,
  buildV2BlindPack,
  extractV3DetailEvidence,
  routeV3SurgicalActions,
  validateV2BlindAudit,
} from './v2-v3.mjs';

function getArg(args, flag, fallback = null) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const [, , cmd, ...rest] = process.argv;
if (!cmd) {
  console.error('Usage: node generation/v3/cli.mjs <compile-contract|check-crosscheck|package|v1-monitor|v2-pack|v2-validate|v3-prepare|v3-audio-patch> ...');
  process.exit(1);
}

function hydrateWavCacheFromDir(prevDir, contract, ttsMode) {
  const cache = new Map();
  if (!prevDir || !existsSync(join(prevDir, 'audio-manifest.json'))) return cache;
  try {
    const prevManifest = JSON.parse(readFileSync(join(prevDir, 'audio-manifest.json'), 'utf8'));
    const fps = Number(contract?.delivery?.fps ?? 30);
    for (const asset of Object.values(prevManifest.assets ?? {})) {
      if (asset?.kind !== 'narration' || !asset.publicPath) continue;
      const wavPath = join(prevDir, asset.publicPath);
      if (!existsSync(wavPath)) continue;
      const wav = readFileSync(wavPath);
      const measured = measureCanonicalWav(wav, fps);
      const b = (contract.beats ?? []).find(x => x.narration?.id === asset.narrationId);
      const rateScale = asset.provenance?.rateFactor ?? 1.0;
      const key = digest(JSON.stringify({
        id: asset.narrationId,
        text: asset.text,
        language: b?.narration?.language ?? asset.provenance?.language ?? 'en',
        speaker: b?.narration?.speaker ?? null,
        rateScale,
        ttsMode,
      }));
      cache.set(key, { key, wav, measured, provenance: asset.provenance ?? { provider: ttsMode, rateFactor: rateScale } });
    }
  } catch {
    // Fallback cleanly to empty cache on corrupt manifest
  }
  return cache;
}

if (cmd === 'compile-contract') {
  const promptTxt = readFileSync(resolve(rest[0]), 'utf8');
  const contract = JSON.parse(readFileSync(resolve(rest[1]), 'utf8'));
  const outDir = resolve(rest[2]);
  const ttsMode = getArg(rest, '--tts', 'kokoro_onnx');
  const prevPath = getArg(rest, '--prevTimeline', null);
  const changedRaw = getArg(rest, '--changedBeats', '');
  const minDurPath = getArg(rest, '--minDur', null);
  const prevTimeline = prevPath && existsSync(prevPath) ? JSON.parse(readFileSync(prevPath, 'utf8')) : null;
  const changedBeatIds = changedRaw ? changedRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
  const minDurByBeat = minDurPath && existsSync(minDurPath) ? JSON.parse(readFileSync(minDurPath, 'utf8')) : {};
  const existingAssetCache = hydrateWavCacheFromDir(outDir, contract, ttsMode);

  const check = validateContract(promptTxt, contract.delivery, contract);
  if (!check.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'validate_contract', ...check }, null, 2));
    process.exit(2);
  }
  const built = buildV3AudioAndTimeline(contract, { ttsMode, prevTimeline, changedBeatIds, minDurByBeat, existingAssetCache });
  if (!built.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'stn_solve', timeline: built.timeline }, null, 2));
    process.exit(3);
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  writeFileSync(join(outDir, 'timeline.compiled.json'), JSON.stringify(built.timeline, null, 2), 'utf8');
  writeFileSync(join(outDir, 'audio-manifest.json'), JSON.stringify(built.audioManifest, null, 2), 'utf8');
  for (const [rel, buf] of Object.entries(built.wavBuffers)) {
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
  }
  console.log(JSON.stringify({
    ok: true,
    summary: check.summary,
    warnings: check.warnings,
    totalFrames: built.timeline.totalFrames,
    durationSec: built.timeline.durationSec,
    fallbackStepUsed: built.timeline.fallbackStepUsed,
    l1Objective: built.timeline.l1Objective,
    audioActive: built.audioManifest.active,
  }, null, 2));
  process.exit(0);
}

if (cmd === 'check-crosscheck') {
  const report = JSON.parse(readFileSync(resolve(rest[0]), 'utf8'));
  const res = validateObligationCrossCheck(report);
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 2);
}

if (cmd === 'package') {
  const srcDir = resolve(rest[0]);
  const contractOutDir = resolve(rest[1]);
  const packagedDir = resolve(rest[2]);
  const contract = JSON.parse(readFileSync(join(contractOutDir, 'contract.json'), 'utf8'));
  const timeline = JSON.parse(readFileSync(join(contractOutDir, 'timeline.compiled.json'), 'utf8'));
  const audioManifest = JSON.parse(readFileSync(join(contractOutDir, 'audio-manifest.json'), 'utf8'));
  const wavBuffers = {};
  if (audioManifest.mixPath && existsSync(join(contractOutDir, audioManifest.mixPath))) {
    wavBuffers[audioManifest.mixPath] = readFileSync(join(contractOutDir, audioManifest.mixPath));
  }
  const pkg = packageV3Project({ srcFiles: srcDir, outDir: packagedDir, contract, timeline, audioManifest, wavBuffers });
  console.log(JSON.stringify(pkg, null, 2));
  process.exit(pkg.ok ? 0 : 2);
}

if (cmd === 'v1-monitor') {
  const projectDir = resolve(rest[0]);
  const reportJson = resolve(rest[1]);
  const gridStep = getArg(rest, '--gridStep', null);
  const maxFrames = getArg(rest, '--maxFrames', null);
  const entryRel = getArg(rest, '--entry', null);
  const report = await runV1Monitor(projectDir, {
    ...(gridStep ? { gridStepFrames: Number(gridStep) } : {}),
    ...(maxFrames ? { maxFrames: Number(maxFrames) } : {}),
    ...(entryRel ? { entryRel } : {}),
  });
  mkdirSync(dirname(reportJson), { recursive: true });
  writeFileSync(reportJson, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({
    ok: report.ok,
    mode: report.mode ?? 'v3_contract',
    timing: report.timing,
    clauseCount: report.clauseResults?.length ?? 0,
    clausesFailed: (report.clauseResults ?? []).filter(c => !c.ok).length,
    mutationOk: report.mutationGate?.ok,
    acousticOk: report.acousticResult?.ok,
    loopOk: report.loopResult ? report.loopResult.ok : null,
    p2Blocking: (report.p2Diagnostics ?? []).filter(d => d.severity !== 'minor').length,
    witnessCount: report.witnessFrames?.length ?? 0,
  }, null, 2));
  process.exit(report.ok ? 0 : 2);
}

if (cmd === 'v2-pack') {
  const packagedDir = resolve(rest[0]);
  const promptTxt = readFileSync(resolve(rest[1]), 'utf8');
  const v1Report = JSON.parse(readFileSync(resolve(rest[2]), 'utf8'));
  const v2OutDir = resolve(rest[3]);
  const scale = Number(getArg(rest, '--scale', '0.5'));
  const res = await buildV2BlindPack(packagedDir, promptTxt, v1Report, v2OutDir, { scale });
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (cmd === 'v2-validate') {
  const audit = JSON.parse(readFileSync(resolve(rest[0]), 'utf8'));
  const contract = JSON.parse(readFileSync(resolve(rest[1]), 'utf8'));
  const res = validateV2BlindAudit(audit, contract);
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 2);
}

if (cmd === 'v3-prepare') {
  const previewMp4 = resolve(rest[0]);
  const audit = JSON.parse(readFileSync(resolve(rest[1]), 'utf8'));
  const v3OutDir = resolve(rest[2]);
  const projArg = getArg(rest, '--project', null);
  const contractArg = getArg(rest, '--contract', null);
  let stageWidth = null;
  let stageHeight = null;
  if (contractArg && existsSync(resolve(contractArg))) {
    const c = JSON.parse(readFileSync(resolve(contractArg), 'utf8'));
    stageWidth = Number(c?.delivery?.width || 0) || null;
    stageHeight = Number(c?.delivery?.height || 0) || null;
  }
  const routing = routeV3SurgicalActions(audit);
  const details = await extractV3DetailEvidence(previewMp4, audit.defects ?? [], join(v3OutDir, 'detail'), {
    packagedDir: projArg ? resolve(projArg) : null,
    stageWidth,
    stageHeight,
  });
  const packet = { routing, details };
  mkdirSync(v3OutDir, { recursive: true });
  writeFileSync(join(v3OutDir, 'v3-repair-packet.json'), JSON.stringify(packet, null, 2), 'utf8');
  console.log(JSON.stringify(packet, null, 2));
  process.exit(0);
}

if (cmd === 'v3-audio-patch') {
  const contractPath = resolve(rest[0]);
  const contract = JSON.parse(readFileSync(contractPath, 'utf8'));
  const prevTimeline = JSON.parse(readFileSync(resolve(rest[1]), 'utf8'));
  const edits = JSON.parse(readFileSync(resolve(rest[2]), 'utf8'));
  const outDir = resolve(rest[3]);
  const ttsMode = getArg(rest, '--tts', 'kokoro_onnx');
  const prevAudioDir = getArg(rest, '--prevAudioDir', dirname(contractPath));
  const minDurPath = getArg(rest, '--minDur', null);
  const minDurByBeat = minDurPath && existsSync(minDurPath) ? JSON.parse(readFileSync(minDurPath, 'utf8')) : {};
  const existingAssetCache = hydrateWavCacheFromDir(prevAudioDir, contract, ttsMode);
  const hydratedCacheEntries = existingAssetCache.size;
  const res = applyIncrementalAudioRepair(contract, prevTimeline, edits, { ttsMode, existingAssetCache, minDurByBeat });
  if (!res.ok) {
    console.log(JSON.stringify({ ok: false, code: res.code, message: res.message, timeline: res.timeline }, null, 2));
    process.exit(3);
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'contract.json'), JSON.stringify(res.contract, null, 2), 'utf8');
  writeFileSync(join(outDir, 'timeline.compiled.json'), JSON.stringify(res.timeline, null, 2), 'utf8');
  writeFileSync(join(outDir, 'audio-manifest.json'), JSON.stringify(res.audioManifest, null, 2), 'utf8');
  for (const [rel, buf] of Object.entries(res.wavBuffers)) {
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
  }
  console.log(JSON.stringify({
    ok: true,
    changedBeatIds: res.changedBeatIds,
    hydratedCacheEntries,
    cacheHits: res.cacheStats?.hits ?? 0,
    synthesizedCount: res.cacheStats?.synthesized ?? 0,
    totalFrames: res.timeline.totalFrames,
    l1Objective: res.timeline.l1Objective,
    fallbackStepUsed: res.timeline.fallbackStepUsed,
  }, null, 2));
  process.exit(0);
}

console.error(`Unknown v3 CLI command: ${cmd}`);
process.exit(1);
