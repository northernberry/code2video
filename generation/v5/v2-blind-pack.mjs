// Code2Video v5 — Stage 2 Event-Driven Real-Video VLM Blind Audit Pack + Lexicographic Acceptance Gate
// Builds a strictly source-blind review bundle (compact full-video proxy + high-res 2-3s micro-clips around
// Stage-1 Top-K high-risk windows) and enforces tiered lexicographic gating (no 0-100 scalar gate collapse).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { encodeReviewProxy, extractMicroClip } from './media-utils.mjs';

/**
 * Merge Stage-1 temporal, audio, and geometry high-risk timestamps into non-overlapping Top-K 2.5s windows.
 */
export function selectHighRiskWindows({ temporal, audio, geometry, engineChecks, durationSec, topK = 3 }) {
  const candidates = [];
  for (const w of temporal?.highRiskWindows || []) {
    candidates.push({ peakSec: w.peakSec, score: w.score, reason: w.reason });
  }
  for (const d of [...(geometry?.defects || []), ...(engineChecks?.defects || [])]) {
    if (typeof d.worstTimeSec === 'number') {
      candidates.push({
        peakSec: d.worstTimeSec,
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
 * Create a strictly source-blind Stage-2 audit directory containing:
 *   - full_proxy.mp4 (640px H.264 + AAC full-length video)
 *   - micro_win_1.mp4 .. micro_win_K.mp4 (960px high-detail 2-3s clips centered on high-risk windows)
 *   - brief.txt (ONLY user requirements; zero source code or internal diagnostics!)
 *   - v2-blind-manifest.json
 */
export function buildStage2BlindPack({ mp4Path, briefText = '', outDir, highRiskWindows = [], topK = 3 }) {
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });

  const fullProxyPath = join(absOut, 'full_proxy.mp4');
  encodeReviewProxy(mp4Path, fullProxyPath, { width: 640, crf: 28 });

  const windows = [];
  for (const w of highRiskWindows.slice(0, topK)) {
    const clipPath = join(absOut, `micro_${w.windowId}.mp4`);
    extractMicroClip(mp4Path, clipPath, { startSec: w.startSec, endSec: w.endSec, width: 960, crf: 22 });
    windows.push({
      windowId: w.windowId,
      startSec: w.startSec,
      endSec: w.endSec,
      clipPath,
      // Keep manifest strictly source-blind: omit internal code/solver terms, only tell viewer time window!
      note: `High-activity window [${w.startSec}s - ${w.endSec}s]`,
    });
  }

  const briefPath = join(absOut, 'brief.txt');
  writeFileSync(briefPath, String(briefText || ''), 'utf8');

  const manifest = {
    version: 'c2v-v5-blind-pack-v1',
    sourceBlind: true,
    briefPath,
    fullProxyPath,
    microClips: windows,
    requiredOutputSchema: {
      defects: [
        {
          timestamp: 'MM:SS',
          severity: 'critical | major | minor',
          category: 'brief_adherence | visual_craft | motion_anatomy | audio_sync | diffusion_artifact',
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
 *   Tier 1: Stage-1 Deterministic Hard Invariants (critical == 0 && major == 0)
 *   Tier 2: Stage-2 Real-Video Blind VLM Audit (critical == 0 && major <= maxStage2Major)
 */
export function evaluateLexicographicGate(stage1Report, stage2Audit = null, options = {}) {
  const maxStage1Major = options.maxStage1Major ?? 0;
  const maxStage2Critical = options.maxStage2Critical ?? 0;
  const maxStage2Major = options.maxStage2Major ?? 0;

  const s1Defects = [
    ...(stage1Report?.geometry?.defects || []),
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
  const normalizedS2 = stage2Audit.defects.map((d) => ({
    ...d,
    severity: String(d?.severity || '').toLowerCase().trim(),
  }));
  const unknownSev = normalizedS2.filter((d) => !validSevs.has(d.severity));
  const s2Crit = normalizedS2.filter((d) => d.severity === 'critical');
  const s2Maj = normalizedS2.filter((d) => d.severity === 'major');
  const s2Min = normalizedS2.filter((d) => d.severity === 'minor');
  const verdictStr = String(stage2Audit.overallVerdict || '').toLowerCase().trim();
  const verdictForcesFail = verdictStr === 'needs_fix';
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
      overallVerdict: verdictStr || null,
    },
    compilerErrors: [...s2Crit, ...s2Maj, ...unknownSev],
    warnings: [...s1Min, ...s2Min],
    summary: tier2Passed
      ? `PASSED lexicographic gate (Tier 1: 0 crit/maj; Tier 2: 0 crit, ${s2Maj.length} maj, ${s2Min.length} min).`
      : `Blocked at Tier 2 (blind video audit): ${s2Crit.length} critical, ${s2Maj.length} major, ${unknownSev.length} unknown-severity, verdict=${verdictStr || 'unset'}.`,
  };
}
