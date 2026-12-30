// Code2Video v5.2 — Stage 2 High-SNR Blind Audit Pack + Lexicographic Acceptance Gate with `sourceAnchor` Grounding
// Upgrades Stage-2 without heavy multi-turn agent bloat:
//   - Crisp 720p full-video proxy + native full-res keyframe stills & 2x2 contact sheet (eliminates low-res misreads)
//   - High-res 960px micro-clips around Stage-1 Top-K high-risk windows
//   - Bounded 2-tool optional follow-up protocol (`inspect_frame`, `inspect_burst`, max 2 turns / 3 calls)
//   - Deterministic `sourceAnchor` verification in `evaluateLexicographicGate`: ungrounded aesthetic nitpicks
//     or hallucinated brief quotes are automatically downgraded to non-blocking `minor` warnings (zero extra LLM call!).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { encodeReviewProxy, extractMicroClip, extractStillPng, probeVideo } from './media-utils.mjs';
import { buildContactSheetPng } from './v2-inspect-tool.mjs';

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
