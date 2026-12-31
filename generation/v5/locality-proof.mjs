// Code2Video v5 — Operator 4: Multi-Turn Locality, Audio-Offset & Frozen Asset Cache Proof
// Works on ANY pair of MP4s (pure AI-Native or tool-assisted) without requiring v4 manifests.
// Fails closed on FPS mismatches, empty/out-of-bounds sections, or missing cache/stems manifests!

import { existsSync, readFileSync } from 'node:fs';
import { decodeFullFramesRgb } from './media-utils.mjs';

/**
 * Prove that untouched sections across Turn k-1 -> Turn k preserve:
 *   1. Exact FPS match & valid non-empty section bounds
 *   2. Exact duration (deltaFrames <= maxDurationDeltaFrames)
 *   3. Near-zero aligned pixel MAD (default threshold <= 0.005 on 0..1 RGB scale)
 *   4. Optional untouched narration speech lead-offset & duration preservation (via stems manifests)
 *   5. Frozen content-addressed diffusion asset hashes (if assetCache manifests provided)
 */
export function proveMultiTurnLocality({
  prevMp4Path,
  nextMp4Path,
  untouchedSections = [], // [{ id, prevStartSec, prevEndSec, nextStartSec, nextEndSec }]
  prevAssetCachePath = null,
  nextAssetCachePath = null,
  untouchedAssetIds = [],
  prevStemsManifestPath = null,
  nextStemsManifestPath = null,
  maxMad = 0.005,
  maxDurationDeltaFrames = 0,
  maxSpeechOffsetDeltaSec = 0.05,
  width = 160,
  height = 90,
}) {
  const prev = decodeFullFramesRgb(prevMp4Path, { width, height });
  const next = decodeFullFramesRgb(nextMp4Path, { width, height });
  const fps = prev.fps || 30;
  const defects = [];
  const sectionResults = [];

  if (Math.abs((prev.fps || 30) - (next.fps || 30)) > 0.01) {
    defects.push({
      code: 'LOCALITY_FPS_MISMATCH',
      severity: 'major',
      timeSec: 0,
      message: `Frame rate mismatch across turns: prev=${prev.fps} fps vs next=${next.fps} fps.`,
    });
  }

  if (!Array.isArray(untouchedSections) || untouchedSections.length === 0) {
    defects.push({
      code: 'LOCALITY_EMPTY_SECTIONS',
      severity: 'major',
      timeSec: 0,
      message: 'No untouchedSections provided; refusing vacuous locality pass.',
    });
  }

  for (const sec of untouchedSections) {
    const prevStartF = Math.round(sec.prevStartSec * fps);
    const prevEndF = Math.min(prev.frameCount, Math.round(sec.prevEndSec * fps));
    const nextStartF = Math.round(sec.nextStartSec * next.fps);
    const nextEndF = Math.min(next.frameCount, Math.round(sec.nextEndSec * next.fps));

    const prevDurF = Math.max(0, prevEndF - prevStartF);
    const nextDurF = Math.max(0, nextEndF - nextStartF);

    if (prevDurF <= 0 || nextDurF <= 0 || prevStartF >= prev.frameCount || nextStartF >= next.frameCount) {
      defects.push({
        code: 'LOCALITY_SECTION_OUT_OF_BOUNDS',
        severity: 'major',
        sectionId: sec.id,
        timeSec: Number(sec.nextStartSec || 0),
        message: `Untouched section "${sec.id}" is empty or out of bounds (prev=${prevDurF}f, next=${nextDurF}f).`,
      });
      sectionResults.push({
        id: sec.id,
        prevStartSec: Number(sec.prevStartSec ?? 0),
        prevEndSec: Number(sec.prevEndSec ?? 0),
        nextStartSec: Number(sec.nextStartSec ?? 0),
        nextEndSec: Number(sec.nextEndSec ?? 0),
        prevDurFrames: prevDurF,
        nextDurFrames: nextDurF,
        durationDeltaFrames: Math.abs(nextDurF - prevDurF),
        meanMad: 1,
        maxMad: 1,
        worstLocalFrame: 0,
        worstPrevTimeSec: Number(sec.prevStartSec ?? 0),
        worstNextTimeSec: Number(sec.nextStartSec ?? 0),
        passed: false,
      });
      continue;
    }

    const durDeltaF = Math.abs(nextDurF - prevDurF);
    const cmpFrames = Math.min(prevDurF, nextDurF);
    let maxFrameMad = 0;
    let sumMad = 0;
    let worstOffsetF = 0;

    for (let k = 0; k < cmpFrames; k++) {
      const pBase = (prevStartF + k) * prev.frameBytes;
      const nBase = (nextStartF + k) * next.frameBytes;
      let diff = 0;
      for (let b = 0; b < prev.frameBytes; b++) {
        diff += Math.abs(prev.data[pBase + b] - next.data[nBase + b]);
      }
      const mad = diff / (prev.frameBytes * 255);
      sumMad += mad;
      if (mad > maxFrameMad) {
        maxFrameMad = mad;
        worstOffsetF = k;
      }
    }
    const meanMad = cmpFrames > 0 ? sumMad / cmpFrames : 0;
    const passed = durDeltaF <= maxDurationDeltaFrames && maxFrameMad <= maxMad;

    const worstPrevTimeSec = Number((Number(sec.prevStartSec || 0) + worstOffsetF / Math.max(1, fps)).toFixed(3));
    const worstNextTimeSec = Number((Number(sec.nextStartSec || 0) + worstOffsetF / Math.max(1, next.fps)).toFixed(3));

    sectionResults.push({
      id: sec.id,
      prevStartSec: Number(Number(sec.prevStartSec || 0).toFixed(3)),
      prevEndSec: Number(Number(sec.prevEndSec || 0).toFixed(3)),
      nextStartSec: Number(Number(sec.nextStartSec || 0).toFixed(3)),
      nextEndSec: Number(Number(sec.nextEndSec || 0).toFixed(3)),
      prevDurFrames: prevDurF,
      nextDurFrames: nextDurF,
      durationDeltaFrames: durDeltaF,
      meanMad: Number(meanMad.toFixed(6)),
      maxMad: Number(maxFrameMad.toFixed(6)),
      worstLocalFrame: worstOffsetF,
      worstPrevTimeSec,
      worstNextTimeSec,
      passed,
    });

    if (durDeltaF > maxDurationDeltaFrames) {
      defects.push({
        code: 'LOCALITY_DURATION_DRIFT',
        severity: 'major',
        sectionId: sec.id,
        timeSec: Number(sec.nextStartSec.toFixed(2)),
        message: `Untouched section "${sec.id}" changed duration by ${durDeltaF} frames (${prevDurF}f -> ${nextDurF}f).`,
      });
    }
    if (maxFrameMad > maxMad) {
      defects.push({
        code: 'LOCALITY_PIXEL_DRIFT',
        severity: 'major',
        sectionId: sec.id,
        timeSec: Number((sec.nextStartSec + worstOffsetF / fps).toFixed(2)),
        maxMad: Number(maxFrameMad.toFixed(5)),
        message: `Untouched section "${sec.id}" pixel drift MAD=${maxFrameMad.toFixed(4)} exceeds threshold ${maxMad} at offset +${worstOffsetF}f.`,
      });
    }
  }

  // Optional speech lead-offset locality verification (via stems manifests)
  const audioLocalityChecks = [];
  if (prevStemsManifestPath || nextStemsManifestPath) {
    if (!prevStemsManifestPath || !nextStemsManifestPath || !existsSync(prevStemsManifestPath) || !existsSync(nextStemsManifestPath)) {
      defects.push({
        code: 'LOCALITY_STEMS_MANIFEST_MISSING',
        severity: 'major',
        timeSec: 0,
        message: `Stems manifest missing for audio locality check (prev=${prevStemsManifestPath}, next=${nextStemsManifestPath}).`,
      });
    } else {
      const prevStems = JSON.parse(readFileSync(prevStemsManifestPath, 'utf8'));
      const nextStems = JSON.parse(readFileSync(nextStemsManifestPath, 'utf8'));
      const prevNars = prevStems.narrations || [];
      const nextNars = nextStems.narrations || [];
      for (const sec of untouchedSections) {
        const pn = prevNars.find((n) => (n.startSec ?? (n.startFrame || 0) / fps) >= sec.prevStartSec - 0.1 && (n.startSec ?? (n.startFrame || 0) / fps) < sec.prevEndSec);
        const nn = nextNars.find((n) => (n.startSec ?? (n.startFrame || 0) / next.fps) >= sec.nextStartSec - 0.1 && (n.startSec ?? (n.startFrame || 0) / next.fps) < sec.nextEndSec);
        if (!pn && !nn) continue;
        const pLead = pn ? (pn.startSec ?? (pn.startFrame || 0) / fps) - sec.prevStartSec : null;
        const nLead = nn ? (nn.startSec ?? (nn.startFrame || 0) / next.fps) - sec.nextStartSec : null;
        const leadDelta = pLead !== null && nLead !== null ? Math.abs(nLead - pLead) : Infinity;
        const ok = Boolean(pn && nn && leadDelta <= maxSpeechOffsetDeltaSec);
        audioLocalityChecks.push({ sectionId: sec.id, prevLeadSec: pLead, nextLeadSec: nLead, leadDeltaSec: Number(leadDelta.toFixed(4)), passed: ok });
        if (!ok) {
          defects.push({
            code: 'LOCALITY_SPEECH_OFFSET_DRIFT',
            severity: 'major',
            sectionId: sec.id,
            timeSec: Number(sec.nextStartSec.toFixed(2)),
            message: `Untouched section "${sec.id}" speech relative lead offset drifted by ${Number.isFinite(leadDelta) ? leadDelta.toFixed(3) + 's' : 'missing clip'}.`,
          });
        }
      }
    }
  }

  // Asset cache hash freeze check (fails closed if paths were specified but missing on disk!)
  const assetChecks = [];
  if (prevAssetCachePath || nextAssetCachePath) {
    if (!prevAssetCachePath || !nextAssetCachePath || !existsSync(prevAssetCachePath) || !existsSync(nextAssetCachePath)) {
      defects.push({
        code: 'LOCALITY_ASSET_CACHE_MISSING',
        severity: 'major',
        timeSec: 0,
        message: `Asset cache manifest missing (prev=${prevAssetCachePath}, next=${nextAssetCachePath}); refusing silent skip.`,
      });
    } else {
      const prevCache = JSON.parse(readFileSync(prevAssetCachePath, 'utf8'));
      const nextCache = JSON.parse(readFileSync(nextAssetCachePath, 'utf8'));
      const prevMap = prevCache.byLogicalId || {};
      const nextMap = nextCache.byLogicalId || {};
      const idsToCheck = untouchedAssetIds.length ? untouchedAssetIds : Object.keys(prevMap);
      for (const id of idsToCheck) {
        const a = prevMap[id];
        const b = nextMap[id];
        const match = Boolean(a && b && a.assetKey === b.assetKey && a.fileSha256 === b.fileSha256);
        assetChecks.push({ id, prevKey: a?.assetKey || null, nextKey: b?.assetKey || null, frozen: match });
        if (!match) {
          defects.push({
            code: 'LOCALITY_ASSET_UNFROZEN',
            severity: 'major',
            assetId: id,
            timeSec: 0,
            message: `Untouched diffusion asset "${id}" changed hash across turns (${a?.assetKey?.slice(0, 8)} -> ${b?.assetKey?.slice(0, 8)}).`,
          });
        }
      }
    }
  }

  return {
    passed: defects.length === 0,
    fps,
    prevDurationSec: prev.meta.durationSec,
    nextDurationSec: next.meta.durationSec,
    sections: sectionResults,
    audioLocalityChecks,
    assetChecks,
    defects,
  };
}
