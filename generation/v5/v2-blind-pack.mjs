// Code2Video v5.2 — Stage 2 High-SNR Blind Audit Pack + Lexicographic Acceptance Gate with `sourceAnchor` Grounding
// Upgrades Stage-2 without heavy multi-turn agent bloat:
//   - Crisp 720p full-video proxy + native full-res keyframe stills & 2x2 contact sheet (eliminates low-res misreads)
//   - High-res 960px micro-clips around Stage-1 Top-K high-risk windows
//   - Bounded 2-tool optional follow-up protocol (`inspect_frame`, `inspect_burst`, max 2 turns / 3 calls)
//   - Deterministic `sourceAnchor` verification in `evaluateLexicographicGate`: ungrounded aesthetic nitpicks
//     or hallucinated brief quotes are automatically downgraded to non-blocking `minor` warnings (zero extra LLM call!).

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { encodeReviewProxy, extractMicroClip, extractStillPng, probeVideo } from './media-utils.mjs';
import {
  buildContactSheetPng,
  inspectBurst,
  inspectFrame,
  normalizePngMaxBounds,
  renderTurnDiffHeatmapPng,
} from './v2-inspect-tool.mjs';

export const UNIVERSAL_BASELINES = Object.freeze([
  'subject_integrity',
  'motion_naturalness',
  'text_legibility',
  'av_sync',
]);

const UNIVERSAL_BASELINE_SET = new Set(UNIVERSAL_BASELINES);

function normalizeForQuoteMatch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[‘’“”"'`*_~]/g, '')
    .replace(/[\s\u00a0]+/g, ' ')
    .trim();
}

/**
 * Verify whether a Stage-2 defect's `sourceAnchor` legitimately grounds a blocking (`critical`/`major`) defect.
 * Fail-closed when `briefText` is missing: never downgrade an `explicit_brief` defect due to absent briefText!
 */
export function verifySourceAnchor(defect, briefText = '') {
  const anchor = defect?.sourceAnchor;
  if (!anchor || typeof anchor !== 'object') {
    return { grounded: false, reason: 'MISSING_SOURCE_ANCHOR' };
  }
  const type = String(anchor.type || '').toLowerCase().trim();
  if (type === 'universal_baseline') {
    const bid = String(anchor.baselineId || '').toLowerCase().trim();
    if (UNIVERSAL_BASELINE_SET.has(bid)) return { grounded: true, anchorType: 'universal_baseline', baselineId: bid };
    return { grounded: false, reason: `INVALID_BASELINE_ID:${bid || 'empty'}` };
  }
  if (type === 'explicit_brief') {
    const quote = normalizeForQuoteMatch(anchor.verbatimQuote);
    const brief = normalizeForQuoteMatch(briefText);
    if (!quote || quote.length < 3) {
      return { grounded: false, reason: 'EMPTY_OR_TOO_SHORT_BRIEF_QUOTE' };
    }
    if (!brief) {
      // Fail-closed: cannot verify against an absent briefText, so preserve blocking severity!
      return { grounded: true, unverifiedNoBrief: true, anchorType: 'explicit_brief', verbatimQuote: anchor.verbatimQuote };
    }
    if (!brief.includes(quote)) {
      return { grounded: false, reason: 'UNGROUNDED_BRIEF_QUOTE' };
    }
    return { grounded: true, anchorType: 'explicit_brief', verbatimQuote: anchor.verbatimQuote };
  }
  if (type === 'aesthetic_preference' || type === 'soft_advisory') {
    return { grounded: false, reason: 'SOFT_AESTHETIC_PREFERENCE' };
  }
  return { grounded: false, reason: `UNKNOWN_ANCHOR_TYPE:${type || 'empty'}` };
}

/**
 * Merge Stage-1 temporal, audio, geometry, text-contrast, and engine high-risk timestamps into Top-K windows.
 */
export function selectHighRiskWindows({ temporal, audio, geometry, textContrast, engineChecks, durationSec, topK = 3 }) {
  const candidates = [];
  for (const w of temporal?.highRiskWindows || []) {
    candidates.push({ peakSec: w.peakSec, score: w.score, reason: w.reason });
  }
  for (const d of [
    ...(geometry?.defects || []),
    ...(textContrast?.defects || []),
    ...(engineChecks?.defects || []),
  ]) {
    const t = typeof d.worstTimeSec === 'number' ? d.worstTimeSec : (typeof d.timeSec === 'number' ? d.timeSec : null);
    if (t !== null) {
      candidates.push({
        peakSec: t,
        score: d.severity === 'critical' ? 14 : d.severity === 'major' ? 11 : 6,
        reason: d.code,
      });
    }
  }
  for (const d of audio?.defects || []) {
    if (typeof d.timeSec === 'number' && d.timeSec > 0) {
      candidates.push({
        peakSec: d.timeSec,
        score: d.severity === 'major' ? 12 : 6,
        reason: d.code,
      });
    }
  }
  for (const imp of (audio?.transientImpulses || []).slice(0, 2)) {
    candidates.push({ peakSec: imp.timeSec, score: 2.2, reason: 'AUDIO_TRANSIENT_IMPULSE' });
  }

  candidates.sort((a, b) => b.score - a.score);
  const winDur = Math.min(3.0, Math.max(2.0, (durationSec || 10) * 0.2));
  const half = winDur / 2;
  const selected = [];

  for (const c of candidates) {
    if (selected.length >= topK) break;
    const peak = Math.max(0, Math.min(durationSec || c.peakSec, c.peakSec));
    if (selected.some((w) => Math.abs(w.peakSec - peak) < winDur * 0.72)) continue;
    const endSec = Number(Math.min(durationSec || peak + half, Math.max(winDur, peak + half)).toFixed(2));
    const startSec = Number(Math.max(0, endSec - winDur).toFixed(2));
    selected.push({
      windowId: `win_${selected.length + 1}`,
      startSec,
      endSec,
      peakSec: Number(peak.toFixed(2)),
      reason: c.reason,
      priorityScore: Number(c.score.toFixed(2)),
    });
  }
  selected.sort((a, b) => a.startSec - b.startSec);
  return selected;
}

/**
 * Create a high-SNR, strictly source-blind Stage-2 audit directory containing:
 *   - full_proxy.mp4 (720p H.264 + AAC full-length video)
 *   - key_stills/key_1..4.png (native full-resolution stills across timeline) + key_stills_sheet.png
 *   - micro_win_1.mp4 .. micro_win_K.mp4 (960px high-detail 2-3s clips centered on high-risk windows)
 *   - brief.txt (ONLY user requirements; zero source code or internal diagnostics!)
 *   - v2-blind-manifest.json
 */
export function buildStage2BlindPack({
  mp4Path,
  briefText = '',
  outDir,
  highRiskWindows = [],
  topK = 3,
  proxyWidth = 1280,
  proxyCrf = 24,
  keyStillCount = 4,
}) {
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  const meta = probeVideo(mp4Path);

  const fullProxyPath = join(absOut, 'full_proxy.mp4');
  const effectiveProxyW = meta.width > 0 ? Math.min(meta.width, proxyWidth) : proxyWidth;
  encodeReviewProxy(mp4Path, fullProxyPath, { width: effectiveProxyW, crf: proxyCrf });

  // Extract native full-resolution keyframe stills to eliminate low-res badge/text misreads
  const keyStillsDir = join(absOut, 'key_stills');
  mkdirSync(keyStillsDir, { recursive: true });
  const duration = Math.max(0.1, meta.durationSec || 1);
  const kCount = Math.max(1, Math.min(6, keyStillCount));
  const keyStills = [];
  const stillPngPaths = [];
  for (let i = 0; i < kCount; i++) {
    const frac = kCount === 1 ? 0.5 : 0.12 + (0.76 * i) / (kCount - 1);
    const tSec = Number((duration * frac).toFixed(2));
    const pngPath = join(keyStillsDir, `key_${i + 1}_${tSec.toFixed(2)}s.png`);
    extractStillPng(mp4Path, pngPath, tSec);
    keyStills.push({ stillId: `key_${i + 1}`, timeSec: tSec, pngPath });
    stillPngPaths.push(pngPath);
  }
  const keyStillsSheetPath = join(absOut, 'key_stills_sheet.png');
  const sheet = buildContactSheetPng(stillPngPaths, {
    cols: Math.min(2, stillPngPaths.length),
    thumbWidth: Math.min(640, meta.width || 640),
    outPath: keyStillsSheetPath,
  });

  const windows = [];
  for (const w of highRiskWindows.slice(0, topK)) {
    const clipPath = join(absOut, `micro_${w.windowId}.mp4`);
    extractMicroClip(mp4Path, clipPath, { startSec: w.startSec, endSec: w.endSec, width: 960, crf: 22 });
    windows.push({
      windowId: w.windowId,
      startSec: w.startSec,
      endSec: w.endSec,
      clipPath,
      note: `High-activity window [${w.startSec}s - ${w.endSec}s]`,
    });
  }

  const briefPath = join(absOut, 'brief.txt');
  writeFileSync(briefPath, String(briefText || ''), 'utf8');

  const manifest = {
    version: 'c2v-v5.2-blind-pack-v2',
    sourceBlind: true,
    briefPath,
    fullProxyPath,
    keyStills,
    keyStillsSheetPath: sheet?.outPath || null,
    microClips: windows,
    boundedInspectionTools: {
      maxTurns: 2,
      maxCalls: 3,
      tools: ['inspect_frame(timeSec, cropBox?, zoom?)', 'inspect_burst(startSec, endSec, fps?)'],
    },
    universalBaselines: UNIVERSAL_BASELINES,
    requiredOutputSchema: {
      defects: [
        {
          timestamp: 'MM:SS',
          severity: 'critical | major | minor',
          category: 'brief_adherence | visual_craft | motion_anatomy | audio_sync | diffusion_artifact',
          sourceAnchor: {
            type: 'explicit_brief | universal_baseline | aesthetic_preference',
            verbatimQuote: 'Exact substring from brief.txt when type=explicit_brief, else null',
            baselineId: 'subject_integrity | motion_naturalness | text_legibility | av_sync (when type=universal_baseline)',
          },
          description: 'Concrete observable defect on screen or in audio',
        },
      ],
      asrTranscriptCheck: 'Optional brief note on any mispronounced or masked spoken words',
      overallVerdict: 'pass | needs_fix',
    },
  };
  const manifestPath = join(absOut, 'v2-blind-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { outDir: absOut, manifestPath, manifest };
}

/**
 * Hierarchical Lexicographic Acceptance Gate (replaces noisy 0-100 scalar gate!):
 *   Tier 1: Stage-1 Deterministic Hard Invariants (geometry, text-contrast, engine, temporal, audio, locality)
 *   Tier 2: Stage-2 Real-Video Blind VLM Audit (critical == 0 && major <= maxStage2Major)
 *           Optional `enforceSourceAnchor`: deterministically auto-downgrades ungrounded `critical`/`major`
 *           defects to `minor` so personal aesthetic nitpicks or hallucinated brief quotes never falsely block.
 */
export function evaluateLexicographicGate(stage1Report, stage2Audit = null, options = {}) {
  const maxStage1Major = options.maxStage1Major ?? 0;
  const maxStage2Critical = options.maxStage2Critical ?? 0;
  const maxStage2Major = options.maxStage2Major ?? 0;
  const briefText = options.briefText ?? '';

  const s1Defects = [
    ...(stage1Report?.geometry?.defects || []),
    ...(stage1Report?.textContrast?.defects || []),
    ...(stage1Report?.engineChecks?.defects || []),
    ...(stage1Report?.temporal?.defects || []),
    ...(stage1Report?.audio?.defects || []),
    ...(stage1Report?.locality?.defects || []),
  ];
  const s1Crit = s1Defects.filter((d) => d.severity === 'critical');
  const s1Maj = s1Defects.filter((d) => d.severity === 'major');
  const s1Min = s1Defects.filter((d) => d.severity === 'minor');
  const tier1Passed = s1Crit.length === 0 && s1Maj.length <= maxStage1Major;

  if (!tier1Passed) {
    return {
      passed: false,
      blockingTier: 'TIER_1_DETERMINISTIC_COMPILER',
      tier1: { passed: false, critical: s1Crit.length, major: s1Maj.length, minor: s1Min.length },
      tier2: { status: 'blocked_by_tier1', passed: false },
      compilerErrors: [...s1Crit, ...s1Maj],
      warnings: s1Min,
      summary: `Blocked at Tier 1 (deterministic compiler): ${s1Crit.length} critical, ${s1Maj.length} major, ${s1Min.length} minor.`,
    };
  }

  if (!stage2Audit) {
    return {
      passed: false,
      blockingTier: 'TIER_2_PENDING_V2_AUDIT',
      tier1: { passed: true, critical: 0, major: 0, minor: s1Min.length },
      tier2: { status: 'not_run', passed: false },
      compilerErrors: [],
      warnings: s1Min,
      summary: `Tier 1 passed (${s1Min.length} minor warnings); awaiting mandatory Stage-2 real-video blind audit.`,
    };
  }

  // Strict schema & case-insensitive validation on Stage-2 VLM audit (fail closed on malformed/uppercase verdicts!)
  if (typeof stage2Audit !== 'object' || !Array.isArray(stage2Audit.defects)) {
    return {
      passed: false,
      blockingTier: 'TIER_2_MALFORMED_AUDIT',
      tier1: { passed: true, critical: 0, major: 0, minor: s1Min.length },
      tier2: { status: 'malformed', passed: false },
      compilerErrors: [{ code: 'MALFORMED_STAGE2_AUDIT', severity: 'critical', message: 'Stage-2 audit JSON must contain a valid `defects` array.' }],
      warnings: s1Min,
      summary: 'Blocked at Tier 2: malformed Stage-2 audit payload (missing defects array).',
    };
  }

  const validSevs = new Set(['critical', 'major', 'minor']);
  const rawNormalized = stage2Audit.defects.map((d) => ({
    ...d,
    severity: String(d?.severity || '').toLowerCase().trim(),
  }));

  // Enable sourceAnchor enforcement either explicitly via options.enforceSourceAnchor=true
  // OR automatically when the Stage-2 audit adopts v5.2 sourceAnchor objects (and enforceSourceAnchor !== false).
  const hasAnyAnchor = rawNormalized.some((d) => d && typeof d.sourceAnchor === 'object' && d.sourceAnchor !== null);
  const enforceAnchor = options.enforceSourceAnchor === true || (options.enforceSourceAnchor !== false && hasAnyAnchor);

  const downgradedDefects = [];
  let unverifiedNoBriefCount = 0;
  const normalizedS2 = rawNormalized.map((d) => {
    if (!enforceAnchor || (d.severity !== 'critical' && d.severity !== 'major')) return d;
    const chk = verifySourceAnchor(d, briefText);
    if (chk.grounded) {
      if (chk.unverifiedNoBrief) unverifiedNoBriefCount++;
      return { ...d, anchorVerified: !chk.unverifiedNoBrief, unverifiedNoBrief: Boolean(chk.unverifiedNoBrief) };
    }
    const downgraded = {
      ...d,
      originalSeverity: d.severity,
      severity: 'minor',
      anchorVerified: false,
      downgradeReason: chk.reason,
    };
    downgradedDefects.push(downgraded);
    return downgraded;
  });

  const unknownSev = normalizedS2.filter((d) => !validSevs.has(d.severity));
  const s2Crit = normalizedS2.filter((d) => d.severity === 'critical');
  const s2Maj = normalizedS2.filter((d) => d.severity === 'major');
  const s2Min = normalizedS2.filter((d) => d.severity === 'minor');
  const verdictStr = String(stage2Audit.overallVerdict || '').toLowerCase().trim();
  // If ALL originally blocking defects were ungrounded nitpicks auto-downgraded to minor under sourceAnchor,
  // allow the deterministic anchor gate to override a stale "needs_fix" verdict caused solely by those nitpicks.
  const allBlockingDowngraded =
    enforceAnchor &&
    downgradedDefects.length > 0 &&
    s2Crit.length === 0 &&
    s2Maj.length === 0 &&
    unknownSev.length === 0;
  const verdictForcesFail = verdictStr === 'needs_fix' && !allBlockingDowngraded;
  const tier2Passed =
    unknownSev.length === 0 &&
    s2Crit.length <= maxStage2Critical &&
    s2Maj.length <= maxStage2Major &&
    !verdictForcesFail;

  return {
    passed: tier1Passed && tier2Passed,
    blockingTier: tier2Passed ? null : 'TIER_2_BLIND_VIDEO_AUDIT',
    tier1: { passed: true, critical: 0, major: 0, minor: s1Min.length },
    tier2: {
      status: 'completed',
      passed: tier2Passed,
      critical: s2Crit.length,
      major: s2Maj.length,
      minor: s2Min.length,
      unknownSeverity: unknownSev.length,
      sourceAnchorEnforced: enforceAnchor,
      unverifiedNoBriefCount,
      downgradedCount: downgradedDefects.length,
      downgradedDefects,
      overallVerdict: verdictStr || null,
    },
    compilerErrors: [...s2Crit, ...s2Maj, ...unknownSev],
    warnings: [...s1Min, ...s2Min],
    summary: tier2Passed
      ? `PASSED lexicographic gate (Tier 1: 0 crit/maj; Tier 2: 0 crit, ${s2Maj.length} maj, ${s2Min.length} min${downgradedDefects.length ? `, ${downgradedDefects.length} ungrounded auto-downgraded` : ''}).`
      : `Blocked at Tier 2 (blind video audit): ${s2Crit.length} critical, ${s2Maj.length} major, ${unknownSev.length} unknown-severity, verdict=${verdictStr || 'unset'}.`,
  };
}

// ============================================================================
// Code2Video v5.3 — True-Invariant Tier-0 Property Gate + Silent Visual Witness Router
// ============================================================================

const WITNESS_GEOMETRY_CODES = new Set([
  'STL_TEXT_OCCLUDED',
  'STL_TEXT_GEOMETRY_COLLISION',
  'STL_TEXT_LINE_COLLISION',
  'STL_TEXT_TEXT_COLLISION',
  'STL_HUD_OCCLUDES_SUBJECT',
  'STL_HUD_OCCLUDES_CURVE',
  'STL_GROUND_PENETRATION',
  'STL_BONE_STRETCH',
]);

/**
 * Tier-0 True-Invariant Property Gate (zero-FP hard gate ONLY):
 *   1. Execution & runtime crash freedom (missing/unreadable MP4, build/render error, pageErrors, WebGL/React consoleErrors, SVG_NAN)
 *   2. Container & task contract match (width, height, fps, video-stream duration, three-state audioMode)
 *   3. Severe sustained digital clipping (AC windowed flat-top plateaus >=8 in 50ms OR DC flat-top >=10ms)
 *   4. Whole-video non-degeneracy (not >95% flat blank frames, not 100% static across entire video)
 *   5. Opt-in explicit piecewise locality lock (ONLY when contract.strictLocalityContract === true)
 *
 * Local flashes, local freezes, viewport clipping, geometry overlaps, text contrast, and speech masking
 * NEVER block Tier-0 — they route visual witnesses / neutral telemetry to the independent VLM main judge.
 */
export function evaluateTier0Invariants(report, options = {}) {
  const contract = options.contract || {};
  const renderDiag = options.renderDiagnostics || report?.renderDiagnostics || null;
  const media = report?.media || null;
  const temporal = report?.temporal || null;
  const audio = report?.audio || null;
  const geometry = report?.geometry || null;
  const locality = report?.locality || null;

  const failures = [];

  // 1. Execution / Build / Runtime crash checks
  if (renderDiag && (renderDiag.ok === false || renderDiag.buildError || renderDiag.renderError)) {
    failures.push({
      code: 'TIER0_BUILD_OR_RENDER_CRASH',
      severity: 'critical',
      message: `Build/render failure: ${renderDiag.buildError || renderDiag.renderError || 'renderDiagnostics.ok=false'}`,
    });
  }
  if (!media || !(media.width > 0 && media.height > 0 && media.frameCount > 0)) {
    failures.push({
      code: 'TIER0_INVALID_OR_MISSING_MP4',
      severity: 'critical',
      message: 'Output MP4 is missing, unreadable, or has zero decoded frames.',
    });
  }
  const allPageErrors = [
    ...(renderDiag?.pageErrors || []),
    ...(geometry?.pageErrors || []),
  ];
  const allConsoleErrors = [
    ...(renderDiag?.consoleErrors || []),
    ...(geometry?.consoleErrors || []),
  ];
  if (allPageErrors.length > 0 || allConsoleErrors.length > 0) {
    failures.push({
      code: 'TIER0_RUNTIME_PAGE_OR_WEBGL_ERROR',
      severity: 'critical',
      pageErrors: allPageErrors.slice(0, 5),
      consoleErrors: allConsoleErrors.slice(0, 5),
      message: `Browser runtime/WebGL errors detected (${allPageErrors.length} pageErrors, ${allConsoleErrors.length} WebGL/React console errors).`,
    });
  }
  const svgNans = (geometry?.defects || []).filter((d) => d.code === 'SVG_NAN_ATTRIBUTE');
  if (svgNans.length > 0) {
    failures.push({
      code: 'TIER0_SVG_NAN_ATTRIBUTE',
      severity: 'critical',
      count: svgNans.length,
      message: svgNans[0].message,
    });
  }

  // 2. Container & Task Contract invariants
  if (media && media.width > 0 && media.height > 0) {
    if (typeof contract.expectedWidth === 'number' && media.width !== contract.expectedWidth) {
      failures.push({
        code: 'TIER0_CONTAINER_CONTRACT_MISMATCH',
        severity: 'critical',
        message: `Video width ${media.width}px does not match contract ${contract.expectedWidth}px.`,
      });
    }
    if (typeof contract.expectedHeight === 'number' && media.height !== contract.expectedHeight) {
      failures.push({
        code: 'TIER0_CONTAINER_CONTRACT_MISMATCH',
        severity: 'critical',
        message: `Video height ${media.height}px does not match contract ${contract.expectedHeight}px.`,
      });
    }
    if (typeof contract.expectedFps === 'number' && Math.abs(media.fps - contract.expectedFps) > 0.25) {
      failures.push({
        code: 'TIER0_CONTAINER_CONTRACT_MISMATCH',
        severity: 'critical',
        message: `Video FPS ${media.fps.toFixed(2)} does not match contract ${contract.expectedFps}.`,
      });
    }
    if (typeof contract.expectedDurationSec === 'number' && media.fps > 0) {
      // Measure strictly on video stream frameCount/fps to ignore AAC container tail padding
      const videoDurSec = media.frameCount / media.fps;
      const tolSec = Math.max(0.15, 2 / media.fps);
      if (Math.abs(videoDurSec - contract.expectedDurationSec) > tolSec) {
        failures.push({
          code: 'TIER0_DURATION_CONTRACT_MISMATCH',
          severity: 'critical',
          actualDurationSec: Number(videoDurSec.toFixed(3)),
          expectedDurationSec: contract.expectedDurationSec,
          message: `Video duration ${videoDurSec.toFixed(2)}s differs from contract ${contract.expectedDurationSec}s beyond ±${tolSec.toFixed(2)}s.`,
        });
      }
    }

    // Three-state audioMode contract: 'silent' | 'non_speech_audio' | 'speech_required'
    // Checks BOTH stems (when provided) AND actual rendered MP4 audio stream (mp4AudioCheck) so
    // muted/unmounted <Audio> or doubled-up clipped MP4 mixes never pass Tier-0!
    const audioMode = contract.audioMode || null;
    const mp4Audio = report?.mp4AudioCheck || null;
    const effPeakDb = mp4Audio ? Math.min(audio?.peakDbfs ?? -120, mp4Audio.peakDbfs ?? -120) : (audio?.peakDbfs ?? -120);
    if (audioMode === 'silent' && media.hasAudio) {
      failures.push({
        code: 'TIER0_UNEXPECTED_AUDIO',
        severity: 'major',
        message: 'Silent task contract violated: rendered MP4 contains an unexpected audio stream.',
      });
    } else if (audioMode === 'non_speech_audio') {
      if (!media.hasAudio || effPeakDb <= -48) {
        failures.push({
          code: 'TIER0_MISSING_OR_SILENT_AUDIO',
          severity: 'critical',
          peakDbfs: effPeakDb,
          message: `Audio contract ("non_speech_audio") violated: ${!media.hasAudio ? 'missing audio stream' : `audio is effectively silent (peak=${effPeakDb} dBFS <= -48 dBFS)`}.`,
        });
      }
    } else if (audioMode === 'speech_required') {
      const noActiveSpeech = audio?.mode === 'exact_stems_stft' && (audio.activeSpeechWindows ?? 0) === 0;
      if (!media.hasAudio || effPeakDb <= -48 || noActiveSpeech) {
        failures.push({
          code: 'TIER0_MISSING_SPEECH',
          severity: 'critical',
          peakDbfs: effPeakDb,
          activeSpeechWindows: audio?.activeSpeechWindows ?? null,
          message: `Audio contract ("speech_required") violated: ${!media.hasAudio ? 'missing audio stream' : noActiveSpeech ? '0 active speech windows in voice stem' : `audio silent in rendered MP4 (peak=${effPeakDb} dBFS)`}.`,
        });
      }
    }
  }

  // 3. Severe sustained digital audio clipping (checks BOTH stems and actual delivered MP4 audio!)
  const clipSources = [audio?.severeClipping, report?.mp4AudioCheck?.severeClipping].filter((c) => c?.detected);
  if (clipSources.length > 0) {
    const worstClip = clipSources[0];
    failures.push({
      code: 'TIER0_AUDIO_SEVERE_CLIPPING',
      severity: 'major',
      timeSec: worstClip.worstTimeSec ?? 0,
      maxPlateausIn50ms: worstClip.maxPlateausIn50ms,
      maxPlateauSamplesIn50ms: worstClip.maxPlateauSamplesIn50ms ?? null,
      dcRuns: worstClip.dcRuns,
      message: `Severe sustained digital audio clipping detected (${worstClip.maxPlateausIn50ms} flat-top plateaus in 50ms, ${worstClip.dcRuns} DC runs >=10ms).`,
    });
  }

  // 4. Whole-video degeneracy (100% range only — never local fades or deliberate pauses!)
  const deg = temporal?.wholeVideoDegeneracy;
  if (deg?.wholeVideoBlank) {
    failures.push({
      code: 'TIER0_WHOLE_VIDEO_BLANK',
      severity: 'critical',
      blankFrameRatio: deg.blankFrameRatio,
      message: `Whole-video blank degeneracy: ${(deg.blankFrameRatio * 100).toFixed(1)}% of frames are uniform blank canvas.`,
    });
  }
  if (deg?.wholeVideoStatic && !contract.allowStaticStill) {
    failures.push({
      code: 'TIER0_WHOLE_VIDEO_STATIC',
      severity: 'critical',
      staticPairRatio: deg.staticPairRatio,
      maxDeltaL1: deg.maxDeltaL1,
      message: `Whole-video static degeneracy: ${(deg.staticPairRatio * 100).toFixed(1)}% of frame pairs have near-zero change (maxDeltaL1=${deg.maxDeltaL1}).`,
    });
  }

  // 5. Opt-in explicit piecewise locality contract (OFF by default; fail-closed when enabled but locality proof missing!)
  if (contract.strictLocalityContract === true) {
    if (!locality) {
      failures.push({
        code: 'TIER0_STRICT_LOCALITY_MISSING',
        severity: 'critical',
        message: 'Explicit strict-locality contract enabled but no multi-turn locality proof was executed (missing --prev-mp4 or untouchedSections).',
      });
    } else if (!locality.passed) {
      failures.push({
        code: 'TIER0_STRICT_LOCALITY_DRIFT',
        severity: 'major',
        defects: locality.defects || [],
        message: `Explicit strict-locality contract violated: ${(locality.defects || []).map((d) => d.message).join(' | ')}`,
      });
    }
  }

  const crit = failures.filter((f) => f.severity === 'critical').length;
  const maj = failures.filter((f) => f.severity === 'major').length;
  return {
    passed: failures.length === 0,
    critical: crit,
    major: maj,
    failures,
  };
}

/**
 * Silent-When-Healthy Anomaly Witness Router (Top-K <= 2 strictly high-confidence anomalies ONLY).
 * Never seeds witnesses from normal motion or cut peaks, and never emits judgmental verdict strings.
 */
export function selectWitnessCandidates({
  temporal = null,
  geometry = null,
  textContrast = null,
  engineChecks = null,
  locality = null,
  durationSec = 10,
  topK = 2,
  allowDiffWitness = false,
}) {
  const candidates = [];

  // 1. Strictly anomaly-seeded temporal windows ONLY (empty on healthy videos!)
  for (const w of temporal?.anomalyWindows || []) {
    candidates.push({
      kind: 'burst',
      timeSec: w.peakSec,
      startSec: w.startSec,
      endSec: w.endSec,
      score: w.score ?? 10,
      internalSource: w.reason,
    });
  }

  // 2. High-confidence geometry occlusions / HUD-curve collisions (strictly EXCLUDING viewport clip!)
  const geomCoordW = geometry?.width || engineChecks?.offlineGeometry?.width || null;
  const geomCoordH = geometry?.height || engineChecks?.offlineGeometry?.height || null;
  for (const d of [...(geometry?.defects || []), ...(engineChecks?.defects || [])]) {
    if (!WITNESS_GEOMETRY_CODES.has(d.code)) continue;
    if (d.severity !== 'critical' && d.severity !== 'major') continue;
    const t = typeof d.worstTimeSec === 'number' ? d.worstTimeSec : (typeof d.timeSec === 'number' ? d.timeSec : null);
    if (t === null) continue;
    let cropBox = null;
    if (Array.isArray(d.boxA) && d.boxA.length >= 4) {
      if (Array.isArray(d.boxB) && d.boxB.length >= 4) {
        const ux0 = Math.min(d.boxA[0], d.boxB[0]);
        const uy0 = Math.min(d.boxA[1], d.boxB[1]);
        const ux1 = Math.max(d.boxA[0] + d.boxA[2], d.boxB[0] + d.boxB[2]);
        const uy1 = Math.max(d.boxA[1] + d.boxA[3], d.boxB[1] + d.boxB[3]);
        cropBox = [ux0, uy0, ux1 - ux0, uy1 - uy0];
      } else {
        cropBox = d.boxA;
      }
    }
    candidates.push({
      kind: cropBox ? 'crop' : 'still',
      timeSec: t,
      box: cropBox,
      coordWidth: geomCoordW,
      coordHeight: geomCoordH,
      score: d.severity === 'critical' ? 14 : 11,
      internalSource: d.code,
    });
  }

  // 3. Major rendered-pixel text low contrast
  for (const d of textContrast?.defects || []) {
    if (d.severity !== 'major') continue;
    if (typeof d.timeSec !== 'number') continue;
    candidates.push({
      kind: Array.isArray(d.box) ? 'crop' : 'still',
      timeSec: d.timeSec,
      box: Array.isArray(d.box) ? d.box : null,
      coordWidth: geomCoordW,
      coordHeight: geomCoordH,
      score: 9.5,
      internalSource: d.code,
    });
  }

  // 4. Multi-turn sub-threshold or unblocked pixel drift diff witness (ONLY on Turn 2+; targets exact worstLocalFrame!)
  if (allowDiffWitness && locality?.sections?.length) {
    const worstSec = [...locality.sections]
      .filter((s) => Number(s.maxMad || 0) > 0.001)
      .sort((a, b) => Number(b.maxMad || 0) - Number(a.maxMad || 0))[0];
    if (worstSec) {
      const prevMid = Number.isFinite(worstSec.prevStartSec) && Number.isFinite(worstSec.prevEndSec)
        ? (worstSec.prevStartSec + worstSec.prevEndSec) * 0.5
        : 0;
      const nextMid = Number.isFinite(worstSec.nextStartSec) && Number.isFinite(worstSec.nextEndSec)
        ? (worstSec.nextStartSec + worstSec.nextEndSec) * 0.5
        : 0;
      const prevT = Number((Number.isFinite(worstSec.worstPrevTimeSec) ? worstSec.worstPrevTimeSec : prevMid).toFixed(3));
      const nextT = Number((Number.isFinite(worstSec.worstNextTimeSec) ? worstSec.worstNextTimeSec : nextMid).toFixed(3));
      candidates.push({
        kind: 'diff',
        timeSec: nextT,
        prevTimeSec: prevT,
        nextTimeSec: nextT,
        sectionId: worstSec.id,
        score: 12.5,
        internalSource: 'TURN2_PIXEL_DIFF',
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const minSepSec = Math.max(1.2, (durationSec || 10) * 0.12);
  const selected = [];
  for (const c of candidates) {
    if (selected.length >= topK) break;
    if (selected.some((s) => Math.abs(s.timeSec - c.timeSec) < minSepSec && s.kind === c.kind)) continue;
    selected.push({
      witnessId: `witness_${selected.length + 1}`,
      ...c,
      timeSec: Number(Math.max(0, Math.min(durationSec || c.timeSec, c.timeSec)).toFixed(2)),
    });
  }
  selected.sort((a, b) => a.timeSec - b.timeSec);
  return selected;
}

/**
 * Neutral Invisible-Physics Telemetry (<= 3 lines max, strictly ZERO "ERROR/MAJOR/VIOLATION" wording).
 * Reports ONLY physical measurements invisible in static frames:
 *   1. Sustained >=1.5s zero-motion static intervals
 *   2. Sustained >=250ms speech-band low-SNR intervals or measured ASR mismatches
 *   3. Multi-turn untouched-section MAD when >0.001
 */
export function buildNeutralTelemetryLines({ temporal = null, audio = null, locality = null, maxLines = 3 }) {
  const lines = [];

  for (const st of (temporal?.staticIntervals || []).slice(0, 2)) {
    lines.push(
      `Static interval [${st.startSec.toFixed(2)}s-${st.endSec.toFixed(2)}s]: 0% pixel motion for ${st.durationSec.toFixed(2)}s.`
    );
  }

  for (const m of (audio?.sustainedMaskedEvents || []).slice(0, 2)) {
    lines.push(
      `Audio speech-band balance [${m.timeRange[0]}s-${m.timeRange[1]}s]: non-voice stem near voice level for ${(m.maskedDurationSec * 1000).toFixed(0)}ms (min SNR ${m.minSnrDb.toFixed(1)} dB).`
    );
  }
  if (audio?.asr?.status === 'measured' && !audio.asr.passed) {
    lines.push(
      `Audio transcript check: word difference rate ${(audio.asr.wer * 100).toFixed(1)}% (${audio.asr.mismatches?.length || 0} words differed).`
    );
  }

  for (const sec of locality?.sections || []) {
    if (Number(sec.maxMad || 0) > 0.001) {
      const span = Number.isFinite(sec.nextStartSec) && Number.isFinite(sec.nextEndSec)
        ? ` [${sec.nextStartSec.toFixed(2)}s-${sec.nextEndSec.toFixed(2)}s]`
        : '';
      const worstAt = Number.isFinite(sec.worstNextTimeSec) ? ` (peak at ${sec.worstNextTimeSec.toFixed(2)}s)` : '';
      lines.push(
        `Multi-turn section "${sec.id}"${span}: pixel diff max MAD ${Number(sec.maxMad).toFixed(4)} (mean ${Number(sec.meanMad).toFixed(4)})${worstAt}.`
      );
    }
  }

  return lines.slice(0, maxLines);
}

/**
 * Build v5.3 Iso-Token Blind Witness Pack:
 *   - Strict total image budget `totalVisualBudget` (default 10):
 *       K_witness = min(2, witnesses.length)
 *       K_uniform = totalVisualBudget - K_witness  (10 when healthy/silent, 9+1, or 8+2)
 *   - Full-timeline uniform sampling: duration * (i + 0.5) / K_uniform (covers start and end cleanly!)
 *   - Every image (uniform still, 2x crop, 3x2 6fps burst strip, or Turn-2 diff heatmap) is normalized
 *     to <= 1280x720 so visual patch/token budgets match Arm 1+ strictly 1-to-1!
 *   - Witness captions are 100% neutral (zero "ERROR/MAJOR/COLLISION" labels).
 */
export function buildV53BlindPack({
  mp4Path,
  briefText = '',
  outDir,
  witnesses = [],
  neutralTelemetry = [],
  totalVisualBudget = 10,
  maxWitnesses = 2,
  maxImageWidth = 1280,
  maxImageHeight = 720,
  proxyWidth = 1280,
  proxyCrf = 24,
  prevMp4Path = null,
  encodeProxy = true,
}) {
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  const meta = probeVideo(mp4Path);
  const duration = Math.max(0.1, meta.durationSec || 1);
  const maxValidT = Math.max(0, duration - 0.5 / Math.max(1, meta.fps || 30));

  let fullProxyPath = null;
  if (encodeProxy) {
    fullProxyPath = join(absOut, 'full_proxy.mp4');
    const effW = meta.width > 0 ? Math.min(meta.width, proxyWidth) : proxyWidth;
    encodeReviewProxy(mp4Path, fullProxyPath, { width: effW, crf: proxyCrf });
  }

  // Generate up to maxWitnesses visual witness PNGs FIRST so we know exact K_witness for dynamic complement
  const witnessDir = join(absOut, 'witnesses');
  mkdirSync(witnessDir, { recursive: true });
  const witnessImages = [];
  for (const w of witnesses.slice(0, maxWitnesses)) {
    const wid = `witness_${witnessImages.length + 1}`;
    try {
      if (w.kind === 'diff' && prevMp4Path && existsSync(prevMp4Path)) {
        const outPng = join(witnessDir, `${wid}_diff_${w.timeSec.toFixed(2)}s.png`);
        const dRes = renderTurnDiffHeatmapPng({
          prevMp4Path,
          nextMp4Path: mp4Path,
          prevTimeSec: w.prevTimeSec ?? w.timeSec,
          nextTimeSec: w.nextTimeSec ?? w.timeSec,
          outPath: outPng,
          maxWidth: maxImageWidth,
          maxHeight: maxImageHeight,
        });
        witnessImages.push({
          imageId: wid,
          kind: 'turn_diff_heatmap',
          timeSec: w.timeSec,
          pngPath: dRes.outPath,
          width: dRes.width,
          height: dRes.height,
          caption: `Turn-1 vs Turn-2 side-by-side comparison and amplified diff at t=${w.timeSec.toFixed(2)}s`,
        });
      } else if (w.kind === 'burst') {
        const bDir = join(witnessDir, `${wid}_burst`);
        const start = w.startSec ?? Math.max(0, w.timeSec - 0.6);
        const end = w.endSec ?? Math.min(maxValidT, w.timeSec + 0.6);
        const bRes = inspectBurst({
          mp4Path,
          startSec: start,
          endSec: Math.max(start + 0.3, Math.min(start + 1.5, end)),
          fps: 6,
          maxDurationSec: 1.5,
          // 3 columns + 4 borders of 6px (24px total) fits cleanly <= maxImageWidth without secondary resize!
          stripThumbWidth: Math.floor((maxImageWidth - 24) / 3),
          outDir: bDir,
        });
        if (bRes.stripPath && existsSync(bRes.stripPath)) {
          const norm = normalizePngMaxBounds(bRes.stripPath, { maxWidth: maxImageWidth, maxHeight: maxImageHeight });
          witnessImages.push({
            imageId: wid,
            kind: 'burst_strip',
            timeSec: w.timeSec,
            startSec: bRes.startSec,
            endSec: bRes.endSec,
            pngPath: norm.outPath,
            width: norm.width,
            height: norm.height,
            caption: `High-FPS frame sequence [${bRes.startSec.toFixed(2)}s-${bRes.endSec.toFixed(2)}s]`,
          });
        }
      } else if (w.kind === 'crop' && Array.isArray(w.box) && w.box.length >= 4) {
        const mp4W = meta.width || 1280;
        const mp4H = meta.height || 720;
        const sx = w.coordWidth && w.coordWidth > 0 ? mp4W / w.coordWidth : 1;
        const sy = w.coordHeight && w.coordHeight > 0 ? mp4H / w.coordHeight : 1;
        const bx = w.box[0] * sx;
        const by = w.box[1] * sy;
        const bw = w.box[2] * sx;
        const bh = w.box[3] * sy;
        const padX = Math.max(48, bw * 0.8);
        const padY = Math.max(36, bh * 1.4);
        let x0 = Math.max(0, bx - padX);
        let y0 = Math.max(0, by - padY);
        let x1 = Math.min(mp4W, bx + bw + padX);
        let y1 = Math.min(mp4H, by + bh + padY);
        // Clamp strictly within [0, mp4W] x [0, mp4H] while preserving >=32px span without edge stretching
        if (x1 - x0 < 32) {
          x0 = Math.max(0, Math.min(mp4W - 32, x0));
          x1 = Math.min(mp4W, x0 + 32);
        }
        if (y1 - y0 < 32) {
          y0 = Math.max(0, Math.min(mp4H - 32, y0));
          y1 = Math.min(mp4H, y0 + 32);
        }
        const outPng = join(witnessDir, `${wid}_detail_${w.timeSec.toFixed(2)}s.png`);
        const fRes = inspectFrame({
          mp4Path,
          timeSec: w.timeSec,
          cropBox: [x0, y0, x1, y1],
          zoom: 2,
          outPath: outPng,
          maxOutWidth: maxImageWidth,
          maxOutHeight: maxImageHeight,
        });
        witnessImages.push({
          imageId: wid,
          kind: 'detail_crop',
          timeSec: fRes.timeSec,
          pngPath: fRes.outPath,
          width: fRes.width,
          height: fRes.height,
          cropPixels: fRes.cropPixels,
          caption: `Zoomed detail frame around t=${fRes.timeSec.toFixed(2)}s`,
        });
      } else {
        const outPng = join(witnessDir, `${wid}_still_${w.timeSec.toFixed(2)}s.png`);
        extractStillPng(mp4Path, outPng, Math.min(maxValidT, w.timeSec));
        const norm = normalizePngMaxBounds(outPng, { maxWidth: maxImageWidth, maxHeight: maxImageHeight });
        witnessImages.push({
          imageId: wid,
          kind: 'detail_still',
          timeSec: w.timeSec,
          pngPath: norm.outPath,
          width: norm.width,
          height: norm.height,
          caption: `Detail frame at t=${w.timeSec.toFixed(2)}s`,
        });
      }
    } catch {
      // Fail-open on witness extraction: never block VLM review if an optional crop fails
    }
  }

  // Dynamic Iso-Token uniform complement: K_uniform = totalVisualBudget - K_witness (10 when silent!)
  const kUniform = Math.max(1, totalVisualBudget - witnessImages.length);
  const uniformDir = join(absOut, 'uniform_stills');
  mkdirSync(uniformDir, { recursive: true });
  const uniformStills = [];
  for (let i = 0; i < kUniform; i++) {
    const tSec = Number(Math.min(maxValidT, (duration * (i + 0.5)) / kUniform).toFixed(2));
    const pngPath = join(uniformDir, `u_${String(i + 1).padStart(2, '0')}_${tSec.toFixed(2)}s.png`);
    extractStillPng(mp4Path, pngPath, tSec);
    const norm = normalizePngMaxBounds(pngPath, { maxWidth: maxImageWidth, maxHeight: maxImageHeight });
    uniformStills.push({
      imageId: `uniform_${i + 1}`,
      timeSec: tSec,
      pngPath: norm.outPath,
      width: norm.width,
      height: norm.height,
      caption: `Uniform frame ${i + 1}/${kUniform} at t=${tSec.toFixed(2)}s`,
    });
  }

  const briefPath = join(absOut, 'brief.txt');
  writeFileSync(briefPath, String(briefText || ''), 'utf8');

  const manifest = {
    version: 'c2v-v5.3-witness-pack-v1',
    sourceBlind: true,
    briefPath,
    fullProxyPath,
    totalVisualBudget,
    totalImages: uniformStills.length + witnessImages.length,
    silentRouter: witnessImages.length === 0,
    uniformStills,
    witnessImages,
    neutralTelemetry: neutralTelemetry.slice(0, 3),
    boundedInspectionTools: {
      maxTurns: 1,
      maxCalls: 2,
      tools: ['inspect_frame(timeSec, cropBox?, zoom?)', 'inspect_burst(startSec, endSec, fps?)'],
    },
    universalBaselines: UNIVERSAL_BASELINES,
    requiredOutputSchema: {
      defects: [
        {
          timestamp: 'MM:SS',
          severity: 'critical | major | minor',
          category: 'brief_adherence | visual_craft | motion_anatomy | audio_sync | diffusion_artifact',
          sourceAnchor: {
            type: 'explicit_brief | universal_baseline | aesthetic_preference',
            verbatimQuote: 'Exact substring from brief.txt when type=explicit_brief, else null',
            baselineId: 'subject_integrity | motion_naturalness | text_legibility | av_sync (when type=universal_baseline)',
          },
          description: 'Concrete observable defect on screen or in audio',
        },
      ],
      overallVerdict: 'pass | needs_fix',
    },
  };
  const manifestPath = join(absOut, 'v53-blind-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { outDir: absOut, manifestPath, manifest };
}

/**
 * v5.3 Two-Layer Gate:
 *   - Layer 1: ONLY Tier-0 zero-FP true invariants can short-circuit before VLM.
 *   - Layer 2: Independent source-blind VLM main judge holds sole semantic & aesthetic decision authority
 *              (with deterministic `sourceAnchor` anti-nitpick enforcement).
 */
export function evaluateV53Gate(pipelineReport, stage2Audit = null, options = {}) {
  const tier0 = evaluateTier0Invariants(pipelineReport, {
    contract: options.contract,
    renderDiagnostics: options.renderDiagnostics,
  });

  if (!tier0.passed) {
    return {
      version: 'c2v-v5.3-gate',
      passed: false,
      blockingTier: 'TIER_0_TRUE_INVARIANT',
      tier0,
      tier2: { status: 'blocked_by_tier0', passed: false },
      compilerErrors: tier0.failures,
      summary: `Blocked at Tier 0 (true invariant): ${tier0.critical} critical, ${tier0.major} major.`,
    };
  }

  if (!stage2Audit) {
    return {
      version: 'c2v-v5.3-gate',
      passed: false,
      blockingTier: 'TIER_2_PENDING_VLM_JUDGE',
      tier0,
      tier2: { status: 'not_run', passed: false },
      compilerErrors: [],
      summary: 'Tier 0 true invariants passed; awaiting mandatory independent source-blind VLM review.',
    };
  }

  // Reuse strict schema & sourceAnchor verification with empty Tier-1 list so soft probes never block.
  // v5.3 defaults enforceSourceAnchor to true so omitted sourceAnchors are always downgraded cleanly!
  const v2Res = evaluateLexicographicGate(
    { geometry: { defects: [] }, textContrast: { defects: [] }, engineChecks: { defects: [] }, temporal: { defects: [] }, audio: { defects: [] }, locality: { defects: [] } },
    stage2Audit,
    {
      briefText: options.briefText ?? '',
      enforceSourceAnchor: options.enforceSourceAnchor ?? true,
      maxStage2Critical: options.maxStage2Critical ?? 0,
      maxStage2Major: options.maxStage2Major ?? 0,
    }
  );

  return {
    version: 'c2v-v5.3-gate',
    passed: v2Res.passed,
    blockingTier: v2Res.passed ? null : v2Res.blockingTier,
    tier0,
    tier2: v2Res.tier2,
    compilerErrors: v2Res.compilerErrors,
    warnings: v2Res.warnings,
    summary: v2Res.passed
      ? `PASSED v5.3 gate (Tier 0: 0 failures; VLM main judge: 0 crit, ${v2Res.tier2.major} maj, ${v2Res.tier2.minor} min${v2Res.tier2.downgradedCount ? `, ${v2Res.tier2.downgradedCount} ungrounded auto-downgraded` : ''}).`
      : `Blocked by independent VLM main judge: ${v2Res.tier2.critical} critical, ${v2Res.tier2.major} major (verdict=${v2Res.tier2.overallVerdict || 'unset'}).`,
  };
}

/**
 * Monotonic Incumbent Best Selector (shared fairly by BOTH Arm 1+ and Arm 3):
 * Strict crash-safe lexicographic ranking:
 *   1. Has a rendered MP4 (`hasMp4`) — a build crash (mp4Path=null) NEVER overwrites a playable render!
 *   2. Tier-0 explicitly passed (`gate.tier0.passed === true`)
 *   3. Full gate passed (`gate.passed === true`)
 *   4. Fewest effective critical defects (includes unknownSeverity; penalized if !t0Pass by tier0.critical)
 *   5. Fewest effective major defects (penalized if !fullPass with 0 crit & 0 maj e.g. empty needs_fix / unrun audit)
 *   6. Fewest minor defects
 *   7. Latest round index (prefer newer refinement on exact ties)
 */
export function selectIncumbentBest(rounds = []) {
  if (!Array.isArray(rounds) || rounds.length === 0) {
    return { bestRound: null, bestIndex: -1, rolledBack: false };
  }
  const rank = (r, idx) => {
    const hasMp4 = Boolean(r?.mp4Path && typeof r.mp4Path === 'string') ? 1 : 0;
    const t0Pass = hasMp4 && r?.gate?.tier0?.passed === true ? 1 : 0;
    const fullPass = t0Pass && r?.gate?.passed === true ? 1 : 0;
    const t2 = r?.gate?.tier2;
    let effCrit;
    let effMaj;
    let effMin;
    if (t0Pass) {
      const t2Done = t2 && t2.status === 'completed';
      const rawCrit = t2Done ? Number(t2.critical ?? 0) + Number(t2.unknownSeverity ?? 0) : 99;
      const rawMaj = t2Done ? Number(t2.major ?? 0) : 99;
      effCrit = rawCrit;
      // Prevent empty-defect `needs_fix` or malformed VLM audit from beating a real grounded 1-major round!
      effMaj = !fullPass && rawCrit === 0 && rawMaj === 0 ? 99 : rawMaj;
      effMin = t2Done ? Number(t2.minor ?? 0) : 99;
    } else {
      effCrit = Number(r?.gate?.tier0?.critical ?? 999);
      effMaj = Number(r?.gate?.tier0?.major ?? 999);
      effMin = 999;
    }
    return { hasMp4, t0Pass, fullPass, effCrit, effMaj, effMin, idx };
  };
  let bestIdx = 0;
  let bestKey = rank(rounds[0], 0);
  for (let i = 1; i < rounds.length; i++) {
    const k = rank(rounds[i], i);
    const isBetter =
      k.hasMp4 !== bestKey.hasMp4 ? k.hasMp4 > bestKey.hasMp4
        : k.t0Pass !== bestKey.t0Pass ? k.t0Pass > bestKey.t0Pass
          : k.fullPass !== bestKey.fullPass ? k.fullPass > bestKey.fullPass
            : k.effCrit !== bestKey.effCrit ? k.effCrit < bestKey.effCrit
              : k.effMaj !== bestKey.effMaj ? k.effMaj < bestKey.effMaj
                : k.effMin !== bestKey.effMin ? k.effMin < bestKey.effMin
                  : k.idx > bestKey.idx;
    if (isBetter) {
      bestIdx = i;
      bestKey = k;
    }
  }
  return {
    bestRound: rounds[bestIdx],
    bestIndex: bestIdx,
    rolledBack: bestIdx !== rounds.length - 1,
  };
}
