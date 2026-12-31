// Code2Video v5 — Operator 2: Full-Frame Spatiotemporal Jump, Flash-Void & Seam Continuity Scanner
// Operates on 100% of frames (O(N)) to eliminate temporal aliasing of transient visual defects:
//   - Blank-white / blank-black transition flash frames (e.g. 1-6 frame void flashes)
//   - Transient luminance impulse spikes
//   - Sudden mid-scene localized UI pop-ins / unscheduled hard cuts
//   - Level-4 bounded video clip splice seam continuity checks
//   - Motion/anomaly-driven Top-K High-Risk Window selection for Stage-2 real-video VLM review

import { decodeFullFramesRgb } from './media-utils.mjs';

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function lumaAt(data, idx) {
  return 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
}

/**
 * Compute per-frame spatiotemporal telemetry over 100% of decoded RGB24 frames.
 */
export function computeFrameSeries(decoded) {
  const { width, height, fps, frameCount, frameBytes, data } = decoded;
  const numPixels = width * height;
  const blockCols = 16;
  const blockRows = 9;
  const bw = Math.max(1, Math.floor(width / blockCols));
  const bh = Math.max(1, Math.floor(height / blockRows));
  const numBlocks = blockCols * blockRows;

  const series = new Array(frameCount);
  const prevLuma = new Float32Array(numPixels);

  for (let f = 0; f < frameCount; f++) {
    const base = f * frameBytes;
    let sumY = 0;
    let brightCount = 0;
    let darkCount = 0;
    let gradSum = 0;
    let diffSum = 0;
    let changedBlocks = 0;

    // Color uniformity check via dominant pixel proximity to mean RGB
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let p = 0; p < numPixels; p++) {
      const o = base + p * 3;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      sumR += r;
      sumG += g;
      sumB += b;
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumY += y;
      if (y > 240) brightCount++;
      if (y < 15) darkCount++;

      if (f > 0) {
        const po = (f - 1) * frameBytes + p * 3;
        diffSum +=
          (Math.abs(r - data[po]) + Math.abs(g - data[po + 1]) + Math.abs(b - data[po + 2])) /
          (3 * 255);
      }

      const x = p % width;
      const row = (p - x) / width;
      if (x > 0) {
        gradSum += Math.abs(y - prevLuma[p - 1]);
      }
      if (row > 0) {
        // Horizontal+vertical gradient approximation using current row's cached luma
      }
      prevLuma[p] = y;
    }

    // Add vertical gradient accurately now that prevLuma holds current frame's luma
    for (let row = 1; row < height; row++) {
      const rowOff = row * width;
      for (let x = 0; x < width; x++) {
        gradSum += Math.abs(prevLuma[rowOff + x] - prevLuma[rowOff - width + x]);
      }
    }

    const meanR = sumR / numPixels;
    const meanG = sumG / numPixels;
    const meanB = sumB / numPixels;
    let uniformCount = 0;
    let maxRgbDev = 0;
    for (let p = 0; p < numPixels; p++) {
      const o = base + p * 3;
      const dr = Math.abs(data[o] - meanR);
      const dg = Math.abs(data[o + 1] - meanG);
      const db = Math.abs(data[o + 2] - meanB);
      const dev = Math.max(dr, dg, db);
      if (dev > maxRgbDev) maxRgbDev = dev;
      if (dr < 12 && dg < 12 && db < 12) {
        uniformCount++;
      }
    }

    if (f > 0) {
      for (let br = 0; br < blockRows; br++) {
        for (let bc = 0; bc < blockCols; bc++) {
          let bDiff = 0;
          let cnt = 0;
          const y0 = br * bh;
          const x0 = bc * bw;
          const y1 = Math.min(height, y0 + bh);
          const x1 = Math.min(width, x0 + bw);
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const p = y * width + x;
              const o = base + p * 3;
              const po = (f - 1) * frameBytes + p * 3;
              bDiff +=
                (Math.abs(data[o] - data[po]) +
                  Math.abs(data[o + 1] - data[po + 1]) +
                  Math.abs(data[o + 2] - data[po + 2])) /
                (3 * 255);
              cnt++;
            }
          }
          if (cnt > 0 && bDiff / cnt > 0.055) changedBlocks++;
        }
      }
    }

    const meanGradVal = gradSum / (2 * numPixels);
    const uniformFracVal = uniformCount / numPixels;
    series[f] = {
      frame: f,
      timeSec: Number((f / fps).toFixed(3)),
      meanLuma: sumY / numPixels,
      brightFrac: brightCount / numPixels,
      darkFrac: darkCount / numPixels,
      uniformFrac: uniformFracVal,
      maxRgbDev: Number(maxRgbDev.toFixed(1)),
      isDegenerateBlank: uniformFracVal >= 0.995 && maxRgbDev < 20 && meanGradVal < 0.2,
      meanGrad: meanGradVal,
      deltaL1: f > 0 ? diffSum / numPixels : 0,
      changedBlockFrac: f > 0 ? changedBlocks / numBlocks : 0,
    };
  }
  return series;
}

/**
 * Scan 100% of frames for transient blank/flash voids, sudden mid-scene pop-ins,
 * optional clip-seam discontinuities, and select Top-K high-risk review windows.
 */
export function analyzeTemporalSignal(mp4PathOrDecoded, options = {}) {
  const decoded =
    typeof mp4PathOrDecoded === 'string'
      ? decodeFullFramesRgb(mp4PathOrDecoded, { width: options.width || 160, height: options.height || 90 })
      : mp4PathOrDecoded;
  const { fps, frameCount } = decoded;
  const series = computeFrameSeries(decoded);
  const declaredCuts = (options.declaredCutSecs || []).map(Number);
  const clipSeams = options.clipSeams || []; // [{ id, inSec, outSec }]
  const maxFlashRunFrames = Math.max(4, Math.round(fps * 0.35)); // <= 0.35s transient flash

  const defects = [];

  // 1. Blank-void & luma-impulse flash detector (runs on 100% of frames; FPS-scaled guard band prevents 60fps self-blinding!)
  const marginFrames = Math.max(4, Math.round(fps * 0.25));
  const tailMarginFrames = Math.max(4, Math.round(fps * 0.45));
  const guardFrames = maxFlashRunFrames + 2;
  const outerFrames = guardFrames + Math.max(8, Math.round(fps * 0.4));
  const isNearDeclaredCut = (sec, tol = 0.4) => declaredCuts.some((c) => Math.abs(c - sec) <= tol);

  const blankMask = new Uint8Array(frameCount);
  for (let f = marginFrames; f < frameCount - tailMarginFrames; f++) {
    const cur = series[f];
    const preLuma = [];
    const postLuma = [];
    const preGrad = [];
    const postGrad = [];
    for (let k = Math.max(0, f - outerFrames); k <= Math.max(0, f - guardFrames); k++) {
      preLuma.push(series[k].meanLuma);
      preGrad.push(series[k].meanGrad);
    }
    for (let k = Math.min(frameCount - 1, f + guardFrames); k <= Math.min(frameCount - 1, f + outerFrames); k++) {
      postLuma.push(series[k].meanLuma);
      postGrad.push(series[k].meanGrad);
    }
    const medPreL = median(preLuma);
    const medPostL = median(postLuma);
    const medPreG = median(preGrad);
    const medPostG = median(postGrad);
    const neighborsHaveContent = medPreG > 1.25 && medPostG > 1.25;
    const neighborsAboveBlack = medPreL - cur.meanLuma >= 18 && medPostL - cur.meanLuma >= 18;
    const neighborsBelowWhite = cur.meanLuma - medPreL >= 28 && cur.meanLuma - medPostL >= 28;

    const isNearWhiteBlank =
      cur.uniformFrac >= 0.94 && cur.brightFrac >= 0.92 && cur.meanGrad < 1.35 && (neighborsHaveContent || neighborsBelowWhite);
    const isNearBlackBlank =
      cur.uniformFrac >= 0.96 && cur.darkFrac >= 0.95 && cur.meanGrad < 0.85 && (neighborsHaveContent || neighborsAboveBlack);

    const brightImpulse =
      cur.meanLuma - medPreL > 42 && cur.meanLuma - medPostL > 42 && cur.brightFrac > 0.7;
    const darkImpulse =
      medPreL - cur.meanLuma > 55 && medPostL - cur.meanLuma > 55 && cur.darkFrac > 0.75;

    if (isNearWhiteBlank || isNearBlackBlank || brightImpulse || darkImpulse) {
      blankMask[f] = isNearWhiteBlank || brightImpulse ? 1 : 2;
    }
  }

  for (let f = 0; f < frameCount; f++) {
    if (!blankMask[f]) continue;
    const kind = blankMask[f];
    let end = f;
    while (end + 1 < frameCount && blankMask[end + 1] === kind) end++;
    const runLen = end - f + 1;
    if (runLen <= maxFlashRunFrames) {
      const peakFrame = Math.floor((f + end) / 2);
      const peakSec = Number((peakFrame / fps).toFixed(2));
      const label = kind === 1 ? 'FLASH_WHITE_VOID' : 'FLASH_BLACK_VOID';
      // Honor declared stylistic cut dips by downgrading to minor rather than blocking Tier 1
      const sev = isNearDeclaredCut(peakSec, 0.35) ? 'minor' : 'major';
      defects.push({
        code: label,
        severity: sev,
        frame: peakFrame,
        frameRange: [f, end],
        timeSec: peakSec,
        durationMs: Math.round((runLen / fps) * 1000),
        metrics: {
          meanLuma: Number(series[peakFrame].meanLuma.toFixed(1)),
          uniformFrac: Number(series[peakFrame].uniformFrac.toFixed(3)),
          meanGrad: Number(series[peakFrame].meanGrad.toFixed(2)),
        },
        message: `Transient ${kind === 1 ? 'near-white' : 'near-black'} blank flash (${runLen} frames / ${Math.round((runLen / fps) * 1000)}ms) at ${peakSec}s (meanLuma=${series[peakFrame].meanLuma.toFixed(1)}, uniform=${(series[peakFrame].uniformFrac * 100).toFixed(1)}%, grad=${series[peakFrame].meanGrad.toFixed(2)}).`,
      });
    }
    f = end;
  }

  // 1B. High-frequency luminance flicker / strobing detector (>= 5 sharp sign-alternating luma reversals in 0.5s)
  const flickerWin = Math.max(8, Math.round(fps * 0.5));
  let lastFlickerSec = -10;
  for (let startF = marginFrames; startF + flickerWin < frameCount - tailMarginFrames; startF += Math.max(2, Math.floor(flickerWin / 2))) {
    let reversals = 0;
    let prevSign = 0;
    let maxSwing = 0;
    for (let f = startF + 1; f < startF + flickerWin; f++) {
      const dl = series[f].meanLuma - series[f - 1].meanLuma;
      if (Math.abs(dl) < 12) continue;
      const sign = dl > 0 ? 1 : -1;
      if (Math.abs(dl) > maxSwing) maxSwing = Math.abs(dl);
      if (prevSign !== 0 && sign !== prevSign) reversals++;
      prevSign = sign;
    }
    const midF = startF + Math.floor(flickerWin / 2);
    const midSec = Number((midF / fps).toFixed(2));
    if (reversals >= 5 && midSec - lastFlickerSec >= 1.0) {
      lastFlickerSec = midSec;
      defects.push({
        code: 'HIGH_FREQ_FLICKER',
        severity: 'major',
        frame: midF,
        timeSec: midSec,
        metrics: { reversals, maxLumaSwing: Number(maxSwing.toFixed(1)) },
        message: `High-frequency luminance flicker/strobing detected at ${midSec}s (${reversals} sign-alternating swings up to ${maxSwing.toFixed(1)} luma within 0.5s).`,
      });
    }
  }

  // 2. Sudden mid-scene localized pop-in / unscheduled cut detector
  const deltaMedian = median(series.slice(1).map((s) => s.deltaL1));
  const spikes = [];
  for (let f = marginFrames; f < frameCount - tailMarginFrames; f++) {
    const cur = series[f];
    const prev = series[f - 1];
    const next = series[Math.min(frameCount - 1, f + 1)];
    const localBase = median(
      series.slice(Math.max(1, f - 10), Math.min(frameCount, f + 10)).map((s) => s.deltaL1)
    );
    // Localized abrupt pop-in: single-frame step jump affecting 7%..45% of blocks while surrounding frames are calm
    const isLocalizedPopIn =
      cur.deltaL1 > Math.max(0.022, localBase * 6.5) &&
      cur.changedBlockFrac >= 0.07 &&
      cur.changedBlockFrac <= 0.45 &&
      prev.deltaL1 < 0.012 &&
      next.deltaL1 < 0.012 &&
      !isNearDeclaredCut(cur.timeSec, 0.45);
    if (isLocalizedPopIn) {
      spikes.push(cur);
    }

    // Unscheduled full-frame hard cut when caller explicitly declared legal cut timestamps
    if (
      declaredCuts.length > 0 &&
      cur.deltaL1 > Math.max(0.18, deltaMedian * 12) &&
      cur.changedBlockFrac > 0.65 &&
      !isNearDeclaredCut(cur.timeSec, 0.5)
    ) {
      defects.push({
        code: 'UNSCHEDULED_HARD_CUT',
        severity: 'minor',
        frame: f,
        timeSec: cur.timeSec,
        metrics: {
          deltaL1: Number(cur.deltaL1.toFixed(4)),
          changedBlockFrac: Number(cur.changedBlockFrac.toFixed(3)),
        },
        message: `Unscheduled full-frame hard cut at ${cur.timeSec}s (deltaL1=${cur.deltaL1.toFixed(3)}, changedBlocks=${(cur.changedBlockFrac * 100).toFixed(0)}%).`,
      });
    }
  }

  // Cluster localized pop-ins (min 1.0s apart) as minor warnings + Stage-2 triggers
  let lastPopSec = -10;
  for (const sp of spikes) {
    if (sp.timeSec - lastPopSec < 1.0) continue;
    lastPopSec = sp.timeSec;
    defects.push({
      code: 'SUDDEN_MIDSCENE_POPIN',
      severity: 'minor',
      frame: sp.frame,
      timeSec: sp.timeSec,
      metrics: {
        deltaL1: Number(sp.deltaL1.toFixed(4)),
        changedBlockFrac: Number(sp.changedBlockFrac.toFixed(3)),
      },
      message: `Abrupt single-frame localized UI/object pop-in at ${sp.timeSec}s (${(sp.changedBlockFrac * 100).toFixed(0)}% of screen blocks jumped abruptly).`,
    });
  }

  // 3. Level-4 clip seam continuity audit (if splice boundaries are declared)
  for (const seam of clipSeams) {
    for (const edge of ['inSec', 'outSec']) {
      if (typeof seam[edge] !== 'number') continue;
      const f = Math.max(1, Math.min(frameCount - 1, Math.round(seam[edge] * fps)));
      const cur = series[f];
      const lumaJump = Math.abs(series[f].meanLuma - series[f - 1].meanLuma);
      const maxDelta = options.maxSeamDeltaL1 ?? 0.14;
      const maxLuma = options.maxSeamLumaJump ?? 28;
      if (cur.deltaL1 > maxDelta || lumaJump > maxLuma) {
        defects.push({
          code: 'CLIP_SEAM_DISCONTINUITY',
          severity: 'major',
          frame: f,
          timeSec: cur.timeSec,
          clipId: seam.id,
          edge,
          metrics: { deltaL1: Number(cur.deltaL1.toFixed(4)), lumaJump: Number(lumaJump.toFixed(1)) },
          message: `Bounded video clip "${seam.id}" ${edge} discontinuity at ${cur.timeSec}s (deltaL1=${cur.deltaL1.toFixed(3)}, lumaJump=${lumaJump.toFixed(1)}).`,
        });
      }
    }
  }

  // 4. Event-driven Top-K High-Risk Window selection (for Stage-2 high-FPS VLM audit)
  // Combines: (a) Stage-1 temporal anomalies, (b) top motion/derivative energy peaks, (c) cut boundaries
  const totalSec = frameCount / fps;
  const winDur = Math.min(3.0, Math.max(2.0, totalSec * 0.22));
  const halfWin = winDur / 2;
  const candidates = [];

  // Anomaly-seeded windows get top priority
  for (const d of defects) {
    candidates.push({
      peakSec: d.timeSec,
      score: d.severity === 'major' ? 10.0 : 5.0,
      reason: d.code,
    });
  }

  // Motion-energy windows computed over 0.5s bins, tracking BOTH cut peaks and sustained localized motion
  const binFrames = Math.max(1, Math.round(fps * 0.5));
  const localMotionCandidates = [];
  for (let startF = 0; startF < frameCount; startF += binFrames) {
    const endF = Math.min(frameCount, startF + binFrames);
    let maxD = 0;
    let sumD = 0;
    let maxBlk = 0;
    let sumLocalD = 0;
    let localFrames = 0;
    let peakF = startF;
    for (let f = startF; f < endF; f++) {
      sumD += series[f].deltaL1;
      if (series[f].deltaL1 > maxD) {
        maxD = series[f].deltaL1;
        peakF = f;
      }
      if (series[f].changedBlockFrac > maxBlk) maxBlk = series[f].changedBlockFrac;
      if (series[f].changedBlockFrac >= 0.03 && series[f].changedBlockFrac <= 0.45 && series[f].deltaL1 < 0.14) {
        sumLocalD += series[f].deltaL1;
        localFrames++;
      }
    }
    const meanD = sumD / Math.max(1, endF - startF);
    const energy = meanD * 20 + maxD * 6 + maxBlk * 1.5;
    candidates.push({
      peakSec: Number((peakF / fps).toFixed(2)),
      score: Number(energy.toFixed(3)),
      reason: maxD > 0.12 ? 'TRANSITION_OR_CUT_PEAK' : 'HIGH_MOTION_ACTIVITY',
    });
    if (localFrames >= Math.max(2, Math.floor((endF - startF) * 0.25))) {
      localMotionCandidates.push({
        peakSec: Number(((startF + endF) / (2 * fps)).toFixed(2)),
        score: Number((sumLocalD * 30 + localFrames * 0.1).toFixed(3)),
        reason: 'LOCALIZED_INTERACTION_MOTION',
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  localMotionCandidates.sort((a, b) => b.score - a.score);
  const topK = options.topK ?? 3;
  const highRiskWindows = [];
  const pushWindow = (c) => {
    const endSec = Number(Math.min(totalSec, Math.max(winDur, c.peakSec + halfWin)).toFixed(2));
    const startSec = Number(Math.max(0, endSec - winDur).toFixed(2));
    if (highRiskWindows.some((w) => Math.abs(w.peakSec - c.peakSec) < winDur * 0.72)) return false;
    highRiskWindows.push({
      windowId: `win_${highRiskWindows.length + 1}`,
      startSec,
      endSec,
      peakSec: c.peakSec,
      reason: c.reason,
      score: c.score,
    });
    return true;
  };

  // Reserve 1 slot for top localized interaction window so multi-cut videos never starve character interactions!
  const generalCap = localMotionCandidates.length > 0 && topK >= 2 ? topK - 1 : topK;
  for (const c of candidates) {
    if (highRiskWindows.length >= generalCap) break;
    pushWindow(c);
  }
  for (const lc of localMotionCandidates) {
    if (highRiskWindows.length >= topK) break;
    pushWindow(lc);
  }
  for (const c of candidates) {
    if (highRiskWindows.length >= topK) break;
    pushWindow(c);
  }
  highRiskWindows.sort((a, b) => a.startSec - b.startSec);

  const maxDeltaL1 = series.reduce((m, s) => (s.deltaL1 > m ? s.deltaL1 : m), 0);

  // 5. Whole-video Tier-0 degeneracy checks (zero-FP) + factual local static intervals (>= 1.5s, non-blocking)
  let degenerateBlankFrames = 0;
  let nearStaticPairs = 0;
  for (let f = 0; f < frameCount; f++) {
    if (series[f].isDegenerateBlank) degenerateBlankFrames++;
    if (f >= 1 && series[f].deltaL1 < 0.0004) nearStaticPairs++;
  }
  const blankFrameRatio = frameCount > 0 ? degenerateBlankFrames / frameCount : 1;
  const staticPairRatio = frameCount >= 2 ? nearStaticPairs / (frameCount - 1) : 1;
  const wholeVideoDegeneracy = {
    blankFrameRatio: Number(blankFrameRatio.toFixed(4)),
    wholeVideoBlank: frameCount === 0 || blankFrameRatio > 0.95,
    staticPairRatio: Number(staticPairRatio.toFixed(4)),
    maxDeltaL1: Number(maxDeltaL1.toFixed(5)),
    wholeVideoStatic: frameCount >= 2 && staticPairRatio >= 0.99 && maxDeltaL1 < 0.001,
  };

  const minStaticSec = options.minStaticIntervalSec ?? 1.5;
  const staticIntervals = [];
  let stStart = -1;
  for (let f = 1; f < frameCount; f++) {
    const isQuiet = series[f].deltaL1 < 0.0005;
    if (isQuiet && stStart < 0) stStart = f - 1;
    if ((!isQuiet || f === frameCount - 1) && stStart >= 0) {
      const stEnd = isQuiet ? f : f - 1;
      const durSec = (stEnd - stStart) / fps;
      if (durSec >= minStaticSec) {
        staticIntervals.push({
          startSec: Number((stStart / fps).toFixed(2)),
          endSec: Number((stEnd / fps).toFixed(2)),
          durationSec: Number(durSec.toFixed(2)),
        });
      }
      stStart = -1;
    }
  }

  // Strictly anomaly-seeded windows ONLY (empty when video is healthy so v5.3 witness router stays silent!)
  const anomalyWindows = [];
  for (const d of defects) {
    if (d.severity !== 'major' && d.code !== 'SUDDEN_MIDSCENE_POPIN') continue;
    const endSec = Number(Math.min(totalSec, Math.max(winDur, d.timeSec + halfWin)).toFixed(2));
    const startSec = Number(Math.max(0, endSec - winDur).toFixed(2));
    if (anomalyWindows.some((w) => Math.abs(w.peakSec - d.timeSec) < winDur * 0.72)) continue;
    anomalyWindows.push({
      windowId: `anom_${anomalyWindows.length + 1}`,
      startSec,
      endSec,
      peakSec: d.timeSec,
      reason: d.code,
      score: d.severity === 'major' ? 12.0 : 6.0,
    });
  }

  return {
    fps,
    frameCount,
    durationSec: Number(totalSec.toFixed(3)),
    wholeVideoDegeneracy,
    staticIntervals,
    anomalyWindows,
    summary: {
      medianDeltaL1: Number(deltaMedian.toFixed(5)),
      maxDeltaL1: Number(maxDeltaL1.toFixed(4)),
      defectCount: defects.length,
      majorCount: defects.filter((d) => d.severity === 'major' || d.severity === 'critical').length,
    },
    defects,
    highRiskWindows,
  };
}
