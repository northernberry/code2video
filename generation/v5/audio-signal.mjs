// Code2Video v5 — Operator 3: Broadcast STFT Speech-Band Masking, Stem SNR & ASR Readback Verifier
// Pure-JS Radix-2 FFT + Hann STFT (300-3400 Hz speech intelligibility band) + BS.1770 LUFS + ASR WER checker.
// Catches local L-infinity speech-masking SFX bursts that global LUFS completely hides!

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { decodeWavPcm16 } from '../rig/audio-assets.mjs';
import { measureLoudnessLufs } from '../rig/audio.mjs';
import { decodeAudioPcm } from './media-utils.mjs';

/**
 * In-place Radix-2 Cooley-Tukey FFT. `re` and `im` must have length 2^k.
 */
export function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenR = Math.cos(ang);
    const wlenI = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wR = 1;
      let wI = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uR = re[i + j];
        const uI = im[i + j];
        const vR = re[i + j + half] * wR - im[i + j + half] * wI;
        const vI = re[i + j + half] * wI + im[i + j + half] * wR;
        re[i + j] = uR + vR;
        im[i + j] = uI + vI;
        re[i + j + half] = uR - vR;
        im[i + j + half] = uI - vI;
        const nextR = wR * wlenR - wI * wlenI;
        wI = wR * wlenI + wI * wlenR;
        wR = nextR;
      }
    }
  }
}

function makeHannWindow(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
  }
  return w;
}

function monoFromStereo(left, right) {
  const n = Math.min(left.length, right.length);
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = 0.5 * (left[i] + right[i]);
  return mono;
}

/**
 * Compute per-window speech-band (300-3400 Hz), full-band, and high-band (>4000 Hz) power via STFT.
 */
export function computeStftBandSeries(mono, sampleRate = 48000, { fftSize = 1024, hopSize = 512 } = {}) {
  const hann = makeHannWindow(fftSize);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const binHz = sampleRate / fftSize;
  const speechLo = Math.max(1, Math.floor(300 / binHz));
  const speechHi = Math.min(fftSize / 2 - 1, Math.ceil(3400 / binHz));
  const highLo = Math.min(fftSize / 2 - 1, Math.ceil(4000 / binHz));

  const frames = [];
  for (let pos = 0; pos + fftSize <= mono.length; pos += hopSize) {
    let timeEnergy = 0;
    for (let i = 0; i < fftSize; i++) {
      const s = mono[pos + i];
      timeEnergy += s * s;
      re[i] = s * hann[i];
      im[i] = 0;
    }
    fftRadix2(re, im);
    let speechPower = 0;
    let highPower = 0;
    let totalPower = 0;
    for (let k = 1; k < fftSize / 2; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      totalPower += p;
      if (k >= speechLo && k <= speechHi) speechPower += p;
      if (k >= highLo) highPower += p;
    }
    const rms = Math.sqrt(timeEnergy / fftSize);
    frames.push({
      timeSec: (pos + fftSize / 2) / sampleRate,
      rmsDbfs: rms > 1e-9 ? 20 * Math.log10(rms) : -120,
      speechPower,
      highPower,
      totalPower,
    });
  }
  return { frames, fftSize, hopSize, sampleRate, stepSec: hopSize / sampleRate };
}

function loadWavOrMedia(filePath, sampleRate = 48000) {
  if (filePath.toLowerCase().endsWith('.wav')) {
    try {
      const decoded = decodeWavPcm16(readFileSync(filePath));
      if (decoded.sampleRate === sampleRate) return decoded;
    } catch {
      // Fallback to ffmpeg decode for non-PCM16 WAVs (e.g. float32/24-bit WAV)
    }
  }
  return decodeAudioPcm(filePath, { sampleRate });
}

function mixClipOntoBuffer(dstL, dstR, clipPcm, startSample, gainLinear = 1.0) {
  const n = Math.min(clipPcm.left.length, dstL.length - startSample);
  for (let i = 0; i < n; i++) {
    const idx = startSample + i;
    if (idx < 0 || idx >= dstL.length) continue;
    dstL[idx] += clipPcm.left[i] * gainLinear;
    dstR[idx] += clipPcm.right[i] * gainLinear;
  }
}

/**
 * Reconstruct exact Voice and Non-Voice (SFX+BGM) stems from either:
 *   (a) v5 stems-manifest.json (`{ voiceStemPath, sfxStemPath, bgmStemPath, narrations }`)
 *   (b) v4 audio-manifest.json (`{ version: 'c2v-audio-v4', narrations, sfx, bgm }`)
 *   (c) Plain clip list (`{ durationSec, voiceClips: [{path, startSec, gainDb}], sfxClips: [...] }`)
 */
export function loadStemsFromManifest(manifestPathOrObj, baseDirOverride = null) {
  const isPath = typeof manifestPathOrObj === 'string';
  const manifest = isPath ? JSON.parse(readFileSync(manifestPathOrObj, 'utf8')) : manifestPathOrObj;
  const baseDir = baseDirOverride || (isPath ? dirname(manifestPathOrObj) : process.cwd());
  const sampleRate = manifest.sampleRate || manifest.mixMetrics?.sampleRate || 48000;

  // Format A: Direct pre-rendered stems (v5 standard)
  if (manifest.voiceStemPath || manifest.sfxStemPath || manifest.bgmStemPath) {
    const voicePcm = manifest.voiceStemPath ? loadWavOrMedia(resolve(baseDir, manifest.voiceStemPath), sampleRate) : null;
    const sfxPcm = manifest.sfxStemPath ? loadWavOrMedia(resolve(baseDir, manifest.sfxStemPath), sampleRate) : null;
    const bgmPcm = manifest.bgmStemPath ? loadWavOrMedia(resolve(baseDir, manifest.bgmStemPath), sampleRate) : null;
    const maxLen = Math.max(voicePcm?.left.length || 0, sfxPcm?.left.length || 0, bgmPcm?.left.length || 0);
    const vL = new Float32Array(maxLen);
    const vR = new Float32Array(maxLen);
    const nL = new Float32Array(maxLen);
    const nR = new Float32Array(maxLen);
    if (voicePcm) mixClipOntoBuffer(vL, vR, voicePcm, 0, 1);
    if (sfxPcm) mixClipOntoBuffer(nL, nR, sfxPcm, 0, 1);
    if (bgmPcm) mixClipOntoBuffer(nL, nR, bgmPcm, 0, 1);
    return {
      sampleRate,
      durationSec: maxLen / sampleRate,
      voice: { left: vL, right: vR, sampleRate },
      nonVoice: { left: nL, right: nR, sampleRate },
      narrations: manifest.narrations || [],
    };
  }

  // Format B: v4 audio-manifest.json with individual rendered WAV files in public/audio/
  const fps = manifest.fps || 30;
  const totalSamples =
    manifest.mixMetrics?.ticks ||
    Math.ceil((manifest.durationSec || (manifest.mixMetrics?.durationFrames || 900) / fps) * sampleRate);
  const vL = new Float32Array(totalSamples);
  const vR = new Float32Array(totalSamples);
  const nL = new Float32Array(totalSamples);
  const nR = new Float32Array(totalSamples);

  const narrations = manifest.narrations || manifest.voiceClips || [];
  for (const n of narrations) {
    const relPath = n.path || n.assetPath || `public/audio/nar_${n.id}.wav`;
    const fullPath = resolve(baseDir, relPath);
    if (!existsSync(fullPath)) continue;
    const pcm = loadWavOrMedia(fullPath, sampleRate);
    const startSample =
      typeof n.startSample === 'number'
        ? n.startSample
        : typeof n.startSec === 'number'
          ? Math.round(n.startSec * sampleRate)
          : Math.round(((n.startFrame || 0) / fps) * sampleRate);
    const gain = typeof n.gainDb === 'number' ? Math.pow(10, n.gainDb / 20) : 1.0;
    mixClipOntoBuffer(vL, vR, pcm, startSample, gain);
  }

  const sfxList = manifest.sfx || manifest.sfxClips || [];
  // For v4 manifests, load sibling plan.json (if present) to recover exact per-cue gainDb!
  const v4CueGainMap = new Map();
  if (manifest.version === 'c2v-audio-v4') {
    const siblingPlanPath = resolve(baseDir, 'plan.json');
    if (existsSync(siblingPlanPath)) {
      try {
        const siblingPlan = JSON.parse(readFileSync(siblingPlanPath, 'utf8'));
        for (const b of siblingPlan.beats || []) {
          for (const c of b.sfxCues || []) {
            if (c?.id && typeof c.gainDb === 'number') v4CueGainMap.set(c.id, c.gainDb);
          }
        }
      } catch {}
    }
  }
  for (const s of sfxList) {
    const relPath = s.path || s.assetPath || `public/audio/sfx_${s.id}.wav`;
    const fullPath = resolve(baseDir, relPath);
    if (!existsSync(fullPath)) continue;
    const pcm = loadWavOrMedia(fullPath, sampleRate);
    const startSample =
      typeof s.sample === 'number'
        ? s.sample
        : typeof s.startSec === 'number'
          ? Math.round(s.startSec * sampleRate)
          : Math.round(((s.frame || 0) / fps) * sampleRate);
    const gainDb =
      typeof s.gainDb === 'number'
        ? s.gainDb
        : v4CueGainMap.has(s.id)
          ? v4CueGainMap.get(s.id)
          : manifest.version === 'c2v-audio-v4'
            ? -6
            : 0;
    mixClipOntoBuffer(nL, nR, pcm, startSample, Math.pow(10, gainDb / 20));
  }

  const bgmList = manifest.bgm ? (Array.isArray(manifest.bgm) ? manifest.bgm : [manifest.bgm]) : (manifest.bgmClips || []);
  for (const b of bgmList) {
    const relPath = b.path || b.assetPath;
    if (!relPath) continue;
    const fullPath = resolve(baseDir, relPath);
    if (!existsSync(fullPath)) continue;
    const pcm = loadWavOrMedia(fullPath, sampleRate);
    const startSample = Math.round(((b.startSec || 0)) * sampleRate);
    const gainDb = typeof b.gainDb === 'number' ? b.gainDb : -14;
    mixClipOntoBuffer(nL, nR, pcm, startSample, Math.pow(10, gainDb / 20));
  }

  const masterMixPath = manifest.masterMixPath ? resolve(baseDir, manifest.masterMixPath) : null;
  const voiceStemPath = manifest.voiceStemPath ? resolve(baseDir, manifest.voiceStemPath) : null;

  return {
    sampleRate,
    durationSec: totalSamples / sampleRate,
    voice: { left: vL, right: vR, sampleRate },
    nonVoice: { left: nL, right: nR, sampleRate },
    narrations,
    voiceStemPath: voiceStemPath && existsSync(voiceStemPath) ? voiceStemPath : null,
    masterMixPath: masterMixPath && existsSync(masterMixPath) ? masterMixPath : null,
  };
}

/**
 * AC-aware severe digital clipping detector (Tier-0 true invariant):
 *   - AC waveforms (f > 50 Hz) cross zero every half-cycle (2.27ms @ 220 Hz), so severe clipping
 *     manifests as repeated short flat-top plateaus (>= minPlateauSamples consecutive samples >= threshold),
 *     NOT a single 10ms DC hold.
 *   - Triggers `detected = true` ONLY on:
 *       (a) >= minPlateausInWindow (default 8) distinct flat-top plateaus within any 50ms window, OR
 *       (b) >= 1 continuous DC flat-top run >= 10ms (dcRunSamples = round(sampleRate * 0.01)).
 */
export function detectSustainedClipping(left, right, sampleRate = 48000, options = {}) {
  const threshold = options.threshold ?? 0.998;
  const minPlateauSamples = options.minPlateauSamples ?? 6;
  const minPlateausInWindow = options.minPlateausInWindow ?? 8;
  const windowSamples = Math.max(1, Math.round(sampleRate * (options.windowSec ?? 0.05)));
  const dcRunSamples = Math.max(minPlateauSamples, Math.round(sampleRate * (options.dcHoldSec ?? 0.01)));
  const n = Math.min(left.length, right.length);

  let peakLin = 0;
  let clippedSamples = 0;
  const plateaus = []; // { start, len }
  let dcRuns = 0;
  let dcWorstSec = null;

  let runLen = 0;
  let runStart = 0;
  const flushRun = () => {
    if (runLen >= minPlateauSamples) {
      plateaus.push({ start: runStart, len: runLen });
    }
    if (runLen >= dcRunSamples) {
      dcRuns++;
      if (dcWorstSec === null) dcWorstSec = Number((runStart / sampleRate).toFixed(3));
    }
    runLen = 0;
  };

  for (let i = 0; i < n; i++) {
    const p = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (p > peakLin) peakLin = p;
    if (p >= 0.999) clippedSamples++;
    if (p >= threshold) {
      if (runLen === 0) runStart = i;
      runLen++;
    } else if (runLen > 0) {
      flushRun();
    }
  }
  if (runLen > 0) flushRun();

  // Sliding 50ms window count of BOTH plateau count (>=8 for mid/high AC) AND total flat-top samples
  // (>=35% of window = 17.5ms to close the 45-75 Hz low-bass square-wave dead zone!)
  const minPlateauSamplesInWindow = Math.round(windowSamples * (options.windowClipDutyRatio ?? 0.35));
  let maxPlateausIn50ms = 0;
  let maxPlateauSamplesIn50ms = 0;
  let worstWindowSec = null;
  let leftIdx = 0;
  let curSamples = 0;
  for (let r = 0; r < plateaus.length; r++) {
    curSamples += plateaus[r].len;
    while (plateaus[r].start - plateaus[leftIdx].start > windowSamples) {
      curSamples -= plateaus[leftIdx].len;
      leftIdx++;
    }
    const count = r - leftIdx + 1;
    if (count > maxPlateausIn50ms) {
      maxPlateausIn50ms = count;
      if (count >= minPlateausInWindow && worstWindowSec === null) {
        worstWindowSec = Number((plateaus[leftIdx].start / sampleRate).toFixed(3));
      }
    }
    if (curSamples > maxPlateauSamplesIn50ms) {
      maxPlateauSamplesIn50ms = curSamples;
      if (curSamples >= minPlateauSamplesInWindow && worstWindowSec === null) {
        worstWindowSec = Number((plateaus[leftIdx].start / sampleRate).toFixed(3));
      }
    }
  }

  const detected =
    maxPlateausIn50ms >= minPlateausInWindow ||
    maxPlateauSamplesIn50ms >= minPlateauSamplesInWindow ||
    dcRuns > 0;
  return {
    detected,
    peakLin,
    peakDbfs: Number((peakLin > 1e-9 ? 20 * Math.log10(peakLin) : -120).toFixed(2)),
    clippedSamples,
    totalPlateaus: plateaus.length,
    maxPlateausIn50ms,
    maxPlateauSamplesIn50ms,
    dcRuns,
    worstTimeSec: dcWorstSec ?? worstWindowSec,
  };
}

/**
 * Exact Stem-Based Broadcast Speech-Band Masking Audit (300-3400 Hz STFT SNR over active speech windows).
 * v5.3: distinguishes sustained syllable-scale masking (>= 250ms cumulative masked hops with <= 35ms gap)
 * from brief <100ms percussive transients (e.g. Newton's Cradle clicks), eliminating psychoacoustic false positives.
 */
export function analyzeAudioStems(stems, options = {}) {
  const { sampleRate, voice, nonVoice, narrations = [] } = stems;
  const n = Math.max(voice.left.length, nonVoice.left.length);
  const vPadL = new Float32Array(n);
  const vPadR = new Float32Array(n);
  const nvPadL = new Float32Array(n);
  const nvPadR = new Float32Array(n);
  vPadL.set(voice.left.subarray(0, Math.min(n, voice.left.length)));
  vPadR.set(voice.right.subarray(0, Math.min(n, voice.right.length)));
  nvPadL.set(nonVoice.left.subarray(0, Math.min(n, nonVoice.left.length)));
  nvPadR.set(nonVoice.right.subarray(0, Math.min(n, nonVoice.right.length)));

  const mixL = new Float32Array(n);
  const mixR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mixL[i] = vPadL[i] + nvPadL[i];
    mixR[i] = vPadR[i] + nvPadR[i];
  }
  const severeClipping = detectSustainedClipping(mixL, mixR, sampleRate, { threshold: 0.998 });
  const peakLin = severeClipping.peakLin;
  const clippedSamples = severeClipping.clippedSamples;

  const rawLufs = measureLoudnessLufs(mixL, mixR, sampleRate);
  const integratedLufs = typeof rawLufs === 'number' ? rawLufs : Number(rawLufs?.integratedLufs ?? -120);
  const vMono = monoFromStereo(vPadL, vPadR);
  const nvMono = monoFromStereo(nvPadL, nvPadR);
  const vStft = computeStftBandSeries(vMono, sampleRate);
  const nvStft = computeStftBandSeries(nvMono, sampleRate);
  const stftLen = Math.min(vStft.frames.length, nvStft.frames.length);
  const hopSec = vStft.hopSize / sampleRate;

  const majorSnrDb = options.majorSnrThresholdDb ?? 6.0;
  const minorSnrDb = options.minorSnrThresholdDb ?? 10.0;
  const vadDbfs = options.vadDbfs ?? -36;
  const minSustainedMaskingSec = options.minSustainedMaskingSec ?? 0.25;
  const maxBridgeGapSec = options.maxBridgeGapSec ?? 0.035; // <= 3 STFT hops (~32ms), prevents bridging separate clicks!
  const windowFrames = 5; // ~53 ms smoothing window

  const defects = [];
  const majorMaskedFrames = [];
  const minorMaskedFrames = [];
  let activeSpeechWindows = 0;
  let minSpeechSnrDb = Infinity;
  let worstTimeSec = 0;

  for (let i = 0; i <= stftLen - windowFrames; i++) {
    let vSpeech = 0;
    let nvSpeech = 0;
    let nvTotal = 0;
    let vTotal = 0;
    let activeHops = 0;
    let vRmsSum = 0;
    let nvRmsSum = 0;
    for (let k = 0; k < windowFrames; k++) {
      const vf = vStft.frames[i + k];
      const nvf = nvStft.frames[i + k];
      vSpeech += vf.speechPower;
      vTotal += vf.totalPower;
      nvSpeech += nvf.speechPower;
      nvTotal += nvf.totalPower;
      const vLin = Math.pow(10, vf.rmsDbfs / 20);
      const nvLin = Math.pow(10, nvf.rmsDbfs / 20);
      vRmsSum += vLin * vLin;
      nvRmsSum += nvLin * nvLin;
      if (vf.rmsDbfs >= vadDbfs) activeHops++;
    }
    const winVRmsDb = 10 * Math.log10(vRmsSum / windowFrames + 1e-12);
    const winNvRmsDb = 10 * Math.log10(nvRmsSum / windowFrames + 1e-12);
    if (activeHops < Math.ceil(windowFrames * 0.6) || winVRmsDb < vadDbfs) continue;

    activeSpeechWindows++;
    const snrSpeechDb = Math.min(60, 10 * Math.log10((vSpeech + 1e-12) / (nvSpeech + 1e-12)));
    const snrFullDb = Math.min(60, 10 * Math.log10((vTotal + 1e-12) / (nvTotal + 1e-12)));
    const tSec = vStft.frames[i + Math.floor(windowFrames / 2)].timeSec;

    if (snrSpeechDb < minSpeechSnrDb) {
      minSpeechSnrDb = snrSpeechDb;
      worstTimeSec = tSec;
    }

    if (winNvRmsDb < -42) continue;

    if (snrSpeechDb < majorSnrDb) {
      majorMaskedFrames.push({
        timeSec: tSec,
        snrSpeechDb: Number(snrSpeechDb.toFixed(2)),
        snrFullDb: Number(snrFullDb.toFixed(2)),
      });
    } else if (snrSpeechDb < minorSnrDb) {
      minorMaskedFrames.push({
        timeSec: tSec,
        snrSpeechDb: Number(snrSpeechDb.toFixed(2)),
        snrFullDb: Number(snrFullDb.toFixed(2)),
      });
    }
  }

  // Group tightly contiguous major-masked hops (bridge gap <= 35ms) and require cumulative duration >= 250ms
  const sustainedMaskedEvents = [];
  const transientMaskedEvents = [];
  const fps = options.fps || 30;
  let group = [];
  const flushGroup = () => {
    if (!group.length) return;
    const worst = group.reduce((a, b) => (b.snrSpeechDb < a.snrSpeechDb ? b : a));
    const startSec = Number(group[0].timeSec.toFixed(2));
    const endSec = Number(group[group.length - 1].timeSec.toFixed(2));
    const maskedDurationSec = Number((group.length * hopSec).toFixed(3));
    const hitNar = narrations.find((nar) => {
      const s = typeof nar.startSec === 'number' ? nar.startSec : (nar.startFrame || 0) / fps;
      const e = typeof nar.endSec === 'number' ? nar.endSec : (nar.endFrame || 0) / fps;
      return worst.timeSec >= s - 0.1 && worst.timeSec <= e + 0.1;
    });
    const ev = {
      code: 'AUDIO_SPEECH_MASKING',
      severity: 'major',
      timeSec: Number(worst.timeSec.toFixed(2)),
      timeRange: [startSec, endSec],
      maskedDurationSec,
      minSnrDb: worst.snrSpeechDb,
      narrationId: hitNar?.id || null,
      narrationText: hitNar?.text || null,
      message: `Sustained non-voice SFX/BGM masks active speech for ${(maskedDurationSec * 1000).toFixed(0)}ms at [${startSec}s-${endSec}s] (300-3400 Hz min SNR=${worst.snrSpeechDb.toFixed(1)} dB < ${majorSnrDb} dB${hitNar ? `; during "${hitNar.id}"` : ''}).`,
    };
    if (maskedDurationSec >= minSustainedMaskingSec) {
      sustainedMaskedEvents.push(ev);
      defects.push(ev);
    } else {
      transientMaskedEvents.push({ ...ev, severity: 'info' });
    }
    group = [];
  };

  const effBridgeGapSec = Math.max(hopSec * 1.5, maxBridgeGapSec);
  for (const mf of majorMaskedFrames) {
    if (group.length && mf.timeSec - group[group.length - 1].timeSec > effBridgeGapSec) {
      flushGroup();
    }
    group.push(mf);
  }
  flushGroup();

  // Catch completely silent / corrupted voice stems when narrations are declared!
  if (narrations.length > 0 && activeSpeechWindows === 0) {
    defects.push({
      code: 'AUDIO_MISSING_SPEECH',
      severity: 'major',
      timeSec: 0,
      message: `Declared ${narrations.length} narration clip(s) but detected 0 active speech windows above ${vadDbfs} dBFS in voice stem.`,
    });
  }

  if (severeClipping.detected) {
    defects.push({
      code: 'AUDIO_CLIPPING',
      severity: 'major',
      timeSec: severeClipping.worstTimeSec ?? 0,
      clippedSamples,
      maxPlateausIn50ms: severeClipping.maxPlateausIn50ms,
      dcRuns: severeClipping.dcRuns,
      message: `Sustained digital audio clipping detected (${severeClipping.maxPlateausIn50ms} flat-top plateaus in 50ms, ${severeClipping.dcRuns} DC runs >=10ms, ${clippedSamples} samples >= 0 dBFS).`,
    });
  }

  // Optional ASR readback check (uses masterMixPath or voiceStemPath when available)
  let asr = { status: 'deferred_to_v2_audio', passed: null };
  const expectedScript = options.expectedScript || narrations.map((nar) => nar.text || '').join(' ').trim();
  const asrAudioPath = options.voiceAudioPath || stems.masterMixPath || stems.voiceStemPath || '';
  if (expectedScript && (typeof options.asrTranscript === 'string' || options.asrCmd)) {
    asr = runOptionalAsrHook(asrAudioPath, expectedScript, {
      asrCmd: options.asrCmd || null,
      precomputedTranscript: options.asrTranscript ?? null,
      maxWer: options.maxWer ?? 0.12,
    });
    if (asr.status === 'measured' && !asr.passed) {
      defects.push({
        code: 'AUDIO_ASR_WER_EXCEEDED',
        severity: 'major',
        timeSec: 0,
        wer: asr.wer,
        mismatches: asr.mismatches.slice(0, 8),
        message: `ASR readback WER=${(asr.wer * 100).toFixed(1)}% exceeds threshold (${asr.mismatches.length} word mismatches).`,
      });
    }
  }

  return {
    mode: 'exact_stems_stft',
    durationSec: Number((n / sampleRate).toFixed(3)),
    activeSpeechWindows,
    integratedLufs: Number(integratedLufs.toFixed(2)),
    peakDbfs: severeClipping.peakDbfs,
    clippedSamples,
    severeClipping,
    worstSpeechBandSnrDb: Number.isFinite(minSpeechSnrDb) ? Number(minSpeechSnrDb.toFixed(2)) : null,
    worstSnrTimeSec: Number.isFinite(minSpeechSnrDb) ? Number(worstTimeSec.toFixed(2)) : null,
    sustainedMaskedEvents,
    transientMaskedEvents,
    minorMaskedFrameCount: minorMaskedFrames.length,
    defects,
    asr,
  };
}

/**
 * Fallback audio analysis for mixed MP4s without stems:
 * measures LUFS, clipping, harsh high-frequency ratio (>4kHz), and sharp transient impulses.
 */
export function analyzeAudioMixFallback(mp4OrPcm, options = {}) {
  const pcm = typeof mp4OrPcm === 'string' ? decodeAudioPcm(mp4OrPcm) : mp4OrPcm;
  const { left, right, sampleRate } = pcm;
  const n = left.length;
  // Slightly relaxed threshold (0.995) for lossy AAC-decoded fallback mixes to account for Gibbs ringing
  const severeClipping = detectSustainedClipping(left, right, sampleRate, { threshold: options.clipThreshold ?? 0.995 });
  const peakLin = severeClipping.peakLin;
  const clippedSamples = severeClipping.clippedSamples;
  const rawLufs = measureLoudnessLufs(left, right, sampleRate);
  const integratedLufs = typeof rawLufs === 'number' ? rawLufs : Number(rawLufs?.integratedLufs ?? -120);
  const mono = monoFromStereo(left, right);
  const stft = computeStftBandSeries(mono, sampleRate);

  const defects = [];
  const transientCandidates = [];

  // Detect sharp broadband / percussive transients (> +12 dB above 0.8s local median)
  const rad = 37; // ~0.4s each side
  const highRatios = [];
  for (let i = 0; i < stft.frames.length; i++) {
    const cur = stft.frames[i];
    if (cur.rmsDbfs > -38 && cur.totalPower > 0) {
      highRatios.push(cur.highPower / cur.totalPower);
    }
    if (i < rad || i >= stft.frames.length - rad) continue;
    const localRms = [];
    for (let k = i - rad; k <= i + rad; k++) {
      if (Math.abs(k - i) >= 4) localRms.push(stft.frames[k].rmsDbfs);
    }
    localRms.sort((a, b) => a - b);
    const med = localRms[Math.floor(localRms.length / 2)];
    if (cur.rmsDbfs > -16 && cur.rmsDbfs - med > 13.5) {
      transientCandidates.push({
        timeSec: Number(cur.timeSec.toFixed(2)),
        spikeDb: Number((cur.rmsDbfs - med).toFixed(1)),
        rmsDbfs: Number(cur.rmsDbfs.toFixed(1)),
      });
    }
  }

  // Merge transient bursts within 0.5s
  const transientImpulses = [];
  for (const tc of transientCandidates) {
    const prev = transientImpulses[transientImpulses.length - 1];
    if (prev && tc.timeSec - prev.timeSec < 0.5) {
      if (tc.spikeDb > prev.spikeDb) transientImpulses[transientImpulses.length - 1] = tc;
    } else {
      transientImpulses.push(tc);
    }
  }

  const meanHighRatio = highRatios.length
    ? highRatios.reduce((a, b) => a + b, 0) / highRatios.length
    : 0;
  if (meanHighRatio > 0.38) {
    defects.push({
      code: 'AUDIO_HARSH_HIGH_FREQ',
      severity: 'minor',
      timeSec: 0,
      highFreqRatio: Number(meanHighRatio.toFixed(3)),
      message: `High-frequency (>4 kHz) energy ratio is elevated (${(meanHighRatio * 100).toFixed(1)}%), indicating potentially sharp/harsh percussion or noise transients.`,
    });
  }
  if (severeClipping.detected) {
    defects.push({
      code: 'AUDIO_CLIPPING',
      severity: 'major',
      timeSec: severeClipping.worstTimeSec ?? 0,
      clippedSamples,
      maxPlateausIn50ms: severeClipping.maxPlateausIn50ms,
      dcRuns: severeClipping.dcRuns,
      message: `Sustained digital audio clipping detected (${severeClipping.maxPlateausIn50ms} flat-top plateaus in 50ms, ${severeClipping.dcRuns} DC runs >=10ms).`,
    });
  }
  if (integratedLufs < -28 || integratedLufs > -10) {
    defects.push({
      code: 'AUDIO_LOUDNESS_OUT_OF_RANGE',
      severity: 'minor',
      timeSec: 0,
      integratedLufs: Number(integratedLufs.toFixed(2)),
      message: `Integrated loudness ${integratedLufs.toFixed(1)} LUFS outside broadcast range [-28, -10] LUFS.`,
    });
  }

  return {
    mode: 'mix_fallback_stft',
    durationSec: Number((n / sampleRate).toFixed(3)),
    integratedLufs: Number(integratedLufs.toFixed(2)),
    peakDbfs: severeClipping.peakDbfs,
    clippedSamples,
    severeClipping,
    meanHighFreqRatio: Number(meanHighRatio.toFixed(3)),
    transientImpulses,
    defects,
    asr: { status: 'not_run' },
  };
}

/**
 * Normalize and compare expected narration script vs observed ASR transcript (Levenshtein WER).
 */
export function compareAsrTranscript(expectedText, observedText, { maxWer = 0.12 } = {}) {
  const tokenize = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s']/gu, ' ')
      .split(/\s+/)
      .filter(Boolean);
  const ref = tokenize(expectedText);
  const hyp = tokenize(observedText);
  if (ref.length === 0) return { status: 'skipped_empty_ref', wer: 0, passed: true, mismatches: [] };

  const dp = Array.from({ length: ref.length + 1 }, () => new Int32Array(hyp.length + 1));
  for (let i = 0; i <= ref.length; i++) dp[i][0] = i;
  for (let j = 0; j <= hyp.length; j++) dp[0][j] = j;
  for (let i = 1; i <= ref.length; i++) {
    for (let j = 1; j <= hyp.length; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  const edits = dp[ref.length][hyp.length];
  const wer = edits / ref.length;

  // Backtrack concise mismatch list
  const mismatches = [];
  let i = ref.length;
  let j = hyp.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && ref[i - 1] === hyp[j - 1]) {
      i--; j--;
    } else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      mismatches.push({ type: 'sub', expected: ref[i - 1], observed: hyp[j - 1] });
      i--; j--;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      mismatches.push({ type: 'del', expected: ref[i - 1], observed: null });
      i--;
    } else {
      mismatches.push({ type: 'ins', expected: null, observed: hyp[j - 1] });
      j--;
    }
  }
  mismatches.reverse();
  return {
    status: 'measured',
    refWords: ref.length,
    hypWords: hyp.length,
    edits,
    wer: Number(wer.toFixed(4)),
    passed: wer <= maxWer,
    mismatches,
  };
}

/**
 * Optional external ASR runner hook (e.g. local whisper CLI if configured). Fails honestly when unavailable.
 */
export function runOptionalAsrHook(audioPath, expectedText, { asrCmd = null, precomputedTranscript = null, maxWer = 0.12 } = {}) {
  if (typeof precomputedTranscript === 'string') {
    return compareAsrTranscript(expectedText, precomputedTranscript, { maxWer });
  }
  if (!asrCmd) {
    return {
      status: 'deferred_to_v2_audio',
      reason: 'No local headless ASR engine configured; transcript verification deferred to Stage-2 audio audit.',
      passed: null,
    };
  }
  const observed = execFileSync(asrCmd[0], [...asrCmd.slice(1), audioPath], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  return compareAsrTranscript(expectedText, observed, { maxWer });
}
