#!/usr/bin/env node
// Code2Video v5.2 Unified CLI — Spatiotemporal Compiler & AI-Native Verification Entry Point
// Commands:
//   verify-video         --mp4 <path> [--stems <manifest>] [--cuts <s1,s2>] [--brief <file>] [--lookdev-report <json>] [--enforce-anchor] [--out <dir>]
//   verify-project       --project <dir> --mp4 <path> [--stems <manifest>] [--stride <n>] [--out <dir>]
//   verify-locality      --prev <mp4> --next <mp4> --spec <json> [--out <file>]
//   inspect-frame        --mp4 <path> --time <sec> [--crop x0,y0,x1,y1] [--zoom 2] --out <png>
//   inspect-burst        --mp4 <path> --start <sec> --end <sec> [--fps 6] --out <dir>
//   diffusion-check      --cache <dir> --spec <json>
//   diffusion-register   --cache <dir> --spec <json> --image <path> [--id <logicalId>] [--extract-alpha <auto|green|magenta|white>] [--allow-text]
//   diffusion-textfree   --image <path>

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { probeVideo } from './media-utils.mjs';
import { analyzeTemporalSignal } from './temporal-signal.mjs';
import { analyzeAudioMixFallback, analyzeAudioStems, loadStemsFromManifest } from './audio-signal.mjs';
import { scanProjectGeometryStl } from './geometry-stl.mjs';
import { scanVideoTextContrast } from './text-contrast.mjs';
import { normalizeEngine, runEngineSpecificChecks } from './engine-adapters.mjs';
import { proveMultiTurnLocality } from './locality-proof.mjs';
import { buildStage2BlindPack, evaluateLexicographicGate, selectHighRiskWindows } from './v2-blind-pack.mjs';
import { consumePersistentBudget, inspectBurst, inspectFrame } from './v2-inspect-tool.mjs';
import { checkImageTextLeak, closeOcrWorker, prepareDiffusionRequest, registerGeneratedAsset } from './diffusion-tool.mjs';

function parseArgs(argv) {
  const cmd = argv[2];
  const flags = {};
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    }
  }
  return { cmd, flags };
}

export async function runVerifyPipeline({
  mp4Path,
  projectDir = null,
  engine = 'auto',
  geometryIrPath = null,
  geometryIrPayload = null,
  lookdevReportPath = null,
  lookdevReportPayload = null,
  diffusionCachePath = null,
  floorY = null,
  strictEngineChecks = false,
  enforceSourceAnchor = undefined,
  stemsManifestPath = null,
  declaredCutSecs = [],
  clipSeams = [],
  briefText = '',
  outDir = null,
  stride = undefined,
  cacheDir = null,
  entryRel = undefined,
  compositionId = undefined,
  stage2Audit = null,
  buildBlindPack = true,
  expectedScript = null,
  asrTranscript = null,
  asrCmd = null,
}) {
  const options = { expectedScript, asrTranscript, asrCmd };
  const requestedEngine = normalizeEngine(engine);
  const t0 = Date.now();
  const meta = probeVideo(mp4Path);

  // 1. Universal Temporal signal scan (100% of frames, engine-agnostic)
  const temporal = analyzeTemporalSignal(mp4Path, { declaredCutSecs, clipSeams });

  // 2. Universal Audio signal scan (Exact STFT stems if manifest provided, else mix fallback)
  let audio;
  if (stemsManifestPath && existsSync(stemsManifestPath)) {
    const stems = loadStemsFromManifest(stemsManifestPath);
    audio = analyzeAudioStems(stems, {
      fps: meta.fps,
      expectedScript: options?.expectedScript,
      asrTranscript: options?.asrTranscript,
      asrCmd: options?.asrCmd,
    });
  } else if (meta.hasAudio) {
    audio = analyzeAudioMixFallback(mp4Path);
  } else {
    audio = { mode: 'silent', defects: [], transientImpulses: [], asr: { status: 'no_audio' } };
  }

  // 3. Optional zero-intrusion browser STL geometry scan (when source project directory provided)
  let geometry = null;
  if (projectDir && existsSync(projectDir)) {
    geometry = await scanProjectGeometryStl(projectDir, {
      stride,
      cacheDir,
      entryRel,
      compositionId,
      floorY,
      hookThree: requestedEngine === 'three' || requestedEngine === 'auto',
    });
  }

  // 3B. Deterministic text-vs-rendered-background WCAG 2.1 luminance contrast scan
  const textContrast = geometry?.textSamples?.length
    ? scanVideoTextContrast({ mp4Path, geometry })
    : { status: 'skipped_no_geometry_scan', framesChecked: 0, defects: [], summary: { defectCount: 0, majorCount: 0, minorCount: 0 } };

  // 4. Engine-specific adapter checks dispatched cleanly via `--engine`
  const engineChecks = runEngineSpecificChecks({
    engine: requestedEngine,
    geometry,
    geometryIrPath,
    geometryIrPayload,
    lookdevReportPath,
    lookdevReportPayload,
    diffusionCachePath,
    floorY,
    strictEngineChecks,
  });

  const highRiskWindows = selectHighRiskWindows({
    temporal,
    audio,
    geometry,
    textContrast,
    engineChecks,
    durationSec: meta.durationSec,
    topK: 3,
  });

  let blindPack = null;
  if (buildBlindPack && outDir) {
    blindPack = buildStage2BlindPack({
      mp4Path,
      briefText,
      outDir: join(resolve(outDir), 'v2_blind_pack'),
      highRiskWindows,
      topK: 3,
    });
  }

  const stage1 = {
    version: 'c2v-v5.2-stage1-v3',
    engine: engineChecks.detectedEngine,
    requestedEngine,
    elapsedMs: Date.now() - t0,
    media: meta,
    temporal,
    audio,
    geometry,
    textContrast,
    engineChecks,
    highRiskWindows,
    blindPackManifest: blindPack?.manifestPath || null,
  };

  const gate = evaluateLexicographicGate(stage1, stage2Audit, {
    briefText,
    enforceSourceAnchor,
  });
  const report = { ...stage1, gate };

  if (outDir) {
    mkdirSync(resolve(outDir), { recursive: true });
    writeFileSync(join(resolve(outDir), 'v5-stage1-report.json'), JSON.stringify(report, null, 2), 'utf8');
  }
  return report;
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(
      'Usage: node generation/v5/cli.mjs <verify-video|verify-project|verify-locality|inspect-frame|inspect-burst|diffusion-check|diffusion-register|diffusion-textfree> [flags]'
    );
    process.exit(0);
  }

  const requireFlag = (name) => {
    if (!flags[name] || flags[name] === true) {
      throw new Error(`Missing required flag --${name} for command "${cmd}"`);
    }
    return resolve(flags[name]);
  };

  const optionalExistingFile = (name) => {
    if (flags[name] === undefined) return null;
    if (flags[name] === true || !String(flags[name]).trim()) {
      throw new Error(`Flag --${name} requires a valid file path`);
    }
    const abs = resolve(flags[name]);
    if (!existsSync(abs)) {
      throw new Error(`--${name} file does not exist: ${abs}`);
    }
    return abs;
  };

  if (cmd === 'verify-video' || cmd === 'verify-project') {
    const mp4Path = requireFlag('mp4');
    if (!existsSync(mp4Path)) throw new Error(`--mp4 file does not exist: ${mp4Path}`);
    const projectDir = cmd === 'verify-project' ? requireFlag('project') : null;
    if (projectDir && !existsSync(projectDir)) throw new Error(`--project directory does not exist: ${projectDir}`);
    const stemsManifestPath = optionalExistingFile('stems');
    const declaredCutSecs = flags.cuts ? String(flags.cuts).split(',').map(Number).filter(Number.isFinite) : [];
    const clipSeamsPath = optionalExistingFile('clip-seams');
    const clipSeams = clipSeamsPath ? JSON.parse(readFileSync(clipSeamsPath, 'utf8')) : [];
    const briefPath = optionalExistingFile('brief');
    const briefText = briefPath ? readFileSync(briefPath, 'utf8') : '';
    const outDir = flags.out && flags.out !== true ? resolve(flags.out) : null;
    const stride = flags.stride ? Number(flags.stride) : undefined;
    const cacheDir = flags.cache && flags.cache !== true ? resolve(flags.cache) : null;
    const expectedScriptPath = optionalExistingFile('expected-script');
    const expectedScript = expectedScriptPath ? readFileSync(expectedScriptPath, 'utf8') : null;
    const asrTranscriptPath = optionalExistingFile('asr-transcript');
    const asrTranscript = asrTranscriptPath ? readFileSync(asrTranscriptPath, 'utf8') : null;
    const geometryIrPath = optionalExistingFile('geometry-ir');
    const lookdevReportPath = optionalExistingFile('lookdev-report');
    const diffusionCachePath = optionalExistingFile('diffusion-cache');

    let stage2Audit = null;
    const v2Path = optionalExistingFile('v2-audit');
    if (v2Path) {
      stage2Audit = JSON.parse(readFileSync(v2Path, 'utf8'));
    }

    const report = await runVerifyPipeline({
      mp4Path,
      projectDir,
      engine: flags.engine || 'auto',
      geometryIrPath,
      lookdevReportPath,
      diffusionCachePath,
      floorY: flags['floor-y'] !== undefined ? Number(flags['floor-y']) : null,
      strictEngineChecks: Boolean(flags['strict-engine']),
      enforceSourceAnchor: flags['enforce-anchor'] ? true : undefined,
      stemsManifestPath,
      declaredCutSecs,
      clipSeams,
      briefText,
      outDir,
      stride,
      cacheDir,
      entryRel: flags.entry,
      compositionId: flags.comp,
      stage2Audit,
      expectedScript,
      asrTranscript,
      buildBlindPack: flags['no-pack'] ? false : Boolean(outDir),
    });

    console.log(JSON.stringify({
      elapsedMs: report.elapsedMs,
      engine: report.engine,
      gate: report.gate,
      temporalDefects: report.temporal.defects,
      audioDefects: report.audio.defects,
      geometryDefects: report.geometry?.defects || [],
      textContrastDefects: report.textContrast?.defects || [],
      engineDefects: report.engineChecks?.defects || [],
      highRiskWindows: report.highRiskWindows,
      blindPackManifest: report.blindPackManifest,
    }, null, 2));
    // Enforce full lexicographic gate whenever --v2-audit or --require-v2 is specified!
    const ok = (flags['v2-audit'] || flags['require-v2']) ? report.gate.passed : report.gate.tier1.passed;
    process.exit(ok ? 0 : 1);
  }

  if (cmd === 'verify-locality') {
    const spec = JSON.parse(readFileSync(requireFlag('spec'), 'utf8'));
    const res = proveMultiTurnLocality({
      prevMp4Path: requireFlag('prev'),
      nextMp4Path: requireFlag('next'),
      untouchedSections: spec.untouchedSections || [],
      prevAssetCachePath: spec.prevAssetCachePath || null,
      nextAssetCachePath: spec.nextAssetCachePath || null,
      untouchedAssetIds: spec.untouchedAssetIds || [],
      prevStemsManifestPath: spec.prevStemsManifestPath || null,
      nextStemsManifestPath: spec.nextStemsManifestPath || null,
      maxMad: spec.maxMad ?? 0.005,
    });
    if (flags.out) writeFileSync(resolve(flags.out), JSON.stringify(res, null, 2), 'utf8');
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.passed ? 0 : 1);
  }

  if (cmd === 'inspect-frame') {
    const budget = flags['budget-file']
      ? consumePersistentBudget(resolve(flags['budget-file']), 'inspect_frame', {
          maxCalls: flags['max-calls'] ? Number(flags['max-calls']) : 3,
        })
      : null;
    const cropBox = flags.crop ? String(flags.crop).split(',').map(Number) : null;
    const res = inspectFrame({
      mp4Path: requireFlag('mp4'),
      timeSec: Number(flags.time ?? 0),
      cropBox,
      zoom: flags.zoom ? Number(flags.zoom) : 2,
      outPath: requireFlag('out'),
    });
    console.log(JSON.stringify(budget ? { ...res, budget } : res, null, 2));
    process.exit(0);
  }

  if (cmd === 'inspect-burst') {
    const budget = flags['budget-file']
      ? consumePersistentBudget(resolve(flags['budget-file']), 'inspect_burst', {
          maxCalls: flags['max-calls'] ? Number(flags['max-calls']) : 3,
        })
      : null;
    const res = inspectBurst({
      mp4Path: requireFlag('mp4'),
      startSec: Number(flags.start ?? 0),
      endSec: flags.end !== undefined ? Number(flags.end) : undefined,
      fps: flags.fps ? Number(flags.fps) : 6,
      outDir: requireFlag('out'),
    });
    console.log(JSON.stringify(budget ? { ...res, budget } : res, null, 2));
    process.exit(0);
  }

  if (cmd === 'diffusion-check') {
    const spec = JSON.parse(readFileSync(requireFlag('spec'), 'utf8'));
    const res = prepareDiffusionRequest({ ...spec, cacheDir: requireFlag('cache') });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.cacheHit ? 0 : 10);
  }

  if (cmd === 'diffusion-register') {
    try {
      const spec = JSON.parse(readFileSync(requireFlag('spec'), 'utf8'));
      const rec = await registerGeneratedAsset({
        cacheDir: requireFlag('cache'),
        logicalId: flags.id || spec.logicalId,
        spec,
        sourceImagePath: requireFlag('image'),
        verifyTextFree: true,
        strictTextFree: !flags['allow-text'],
        extractAlpha: flags['extract-alpha'] || spec.extractAlpha || null,
      });
      console.log(JSON.stringify(rec, null, 2));
      process.exit(0);
    } finally {
      await closeOcrWorker();
    }
  }

  if (cmd === 'diffusion-textfree') {
    try {
      const report = await checkImageTextLeak(requireFlag('image'));
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.clean ? 0 : 1);
    } finally {
      await closeOcrWorker();
    }
  }

  throw new Error(`Unknown command: ${cmd}`);
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
