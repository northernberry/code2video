// Code2Video v5 Step 2 — Opt-in Thin Primitive 1: Stem-Separated Audio Mixer with Broadcast Sidechain Ducking
// Solves local SFX-masking-speech defects at the physical source:
//   - Normalizes voice clips to broadcast -18 dBFS active RMS
//   - Computes smooth lookahead voice activity envelope (25ms lookahead, fast 20ms attack, smooth 180ms release)
//   - Ducks BOTH SFX and BGM stems automatically during speech (-14 dB default)
//   - Exports voice_stem.wav, sfx_stem.wav, bgm_stem.wav, master_mix.wav, and stems-manifest.json
//     directly consumable by generation/v5/audio-signal.mjs!

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CANONICAL_SAMPLE_RATE,
  alignNarrationWords,
  decodeWavPcm16,
  encodeStereoWav16,
  measureCanonicalWav,
  synthesizeKokoroOnnxWav,
  synthesizeMacOsSayWav,
  synthesizeMockSpeech,
  synthesizePreset,
} from '../../rig/audio-assets.mjs';
import { normalizeMixClosedLoop, prepareSpokenText } from '../../v4/timeline-ledger.mjs';
import { decodeAudioPcm } from '../media-utils.mjs';

function dbToLin(db) {
  return Math.pow(10, db / 20);
}

function activeRmsLinear(left, right, floorLin = 0.004) {
  let sumSq = 0;
  let cnt = 0;
  const n = Math.min(left.length, right.length);
  for (let i = 0; i < n; i++) {
    const m = 0.5 * (left[i] + right[i]);
    if (Math.abs(m) >= floorLin) {
      sumSq += m * m;
      cnt++;
    }
  }
  return cnt > 0 ? Math.sqrt(sumSq / cnt) : 0;
}

function loadClipPcm(clip, sampleRate) {
  const assertSr = (pcm) => {
    if (pcm.sampleRate && pcm.sampleRate !== sampleRate) {
      throw new Error(`Audio clip "${clip.id || 'unknown'}" sampleRate=${pcm.sampleRate} does not match target sampleRate=${sampleRate}`);
    }
    return pcm;
  };
  if (clip.pcm) return assertSr(clip.pcm);
  if (clip.wavBuf) return assertSr(decodeWavPcm16(clip.wavBuf));
  if (clip.path) {
    if (clip.path.toLowerCase().endsWith('.wav')) {
      try {
        const d = decodeWavPcm16(readFileSync(clip.path));
        if (d.sampleRate === sampleRate) return d;
      } catch {}
    }
    return decodeAudioPcm(clip.path, { sampleRate });
  }
  if (clip.preset) {
    const wav = synthesizePreset(clip.preset, { durationSec: clip.durationSec, seed: clip.seed || clip.id });
    return assertSr(decodeWavPcm16(wav));
  }
  throw new Error(`Audio clip "${clip.id || 'unknown'}" needs pcm, wavBuf, path, or preset`);
}

/**
 * Synthesize a narration clip using Kokoro ONNX (default), macOS say, or deterministic mock TTS,
 * applying phonetic hints (prepareSpokenText) and returning measured duration + word timestamps.
 */
export function synthesizeVoiceClip({
  id,
  text,
  spokenText = null,
  language = 'en',
  voice = undefined,
  rateFactor = 1.0,
  ttsMode = 'kokoro_onnx',
  fps = 30,
}) {
  const effectiveSpoken = spokenText || prepareSpokenText({ text });
  let wavBuf;
  let provider = ttsMode;
  if (ttsMode === 'mock') {
    wavBuf = synthesizeMockSpeech(effectiveSpoken, { rateFactor });
  } else if (ttsMode === 'macos_say') {
    const r = synthesizeMacOsSayWav(effectiveSpoken, { language, voice, rateFactor });
    wavBuf = r.wav;
  } else {
    try {
      const r = synthesizeKokoroOnnxWav(effectiveSpoken, { language, voice, rateFactor });
      wavBuf = r.wav;
    } catch {
      const r = synthesizeMacOsSayWav(effectiveSpoken, { language, voice, rateFactor });
      wavBuf = r.wav;
      provider = 'macos_say_fallback';
    }
  }
  const metrics = measureCanonicalWav(wavBuf, fps);
  const words = alignNarrationWords(wavBuf, text, fps, 0);
  return {
    id,
    text,
    spokenText: effectiveSpoken,
    provider,
    wavBuf,
    durationSec: metrics.durationSec,
    durationFrames: metrics.durationFrames,
    onsetFrame: metrics.onsetFrame,
    offsetFrame: metrics.offsetFrame,
    words,
  };
}

/**
 * Compute smooth lookahead sidechain gain curve g(t) in [duckLin, 1.0] driven by voice stem energy.
 * Guarantees SFX and BGM automatically duck below active speech without clicks or pumping.
 */
export function computeSidechainEnvelope(
  voiceL,
  voiceR,
  sampleRate = CANONICAL_SAMPLE_RATE,
  {
    duckDb = -14,
    thresholdDbfs = -36,
    lookaheadMs = 25,
    attackMs = 20,
    releaseMs = 180,
    holdMs = 60,
  } = {}
) {
  const n = Math.min(voiceL.length, voiceR.length);
  const env = new Float32Array(n);
  const duckLin = dbToLin(duckDb);
  const threshLin = dbToLin(thresholdDbfs);
  const lookahead = Math.max(0, Math.round((lookaheadMs / 1000) * sampleRate));
  const holdSamples = Math.max(0, Math.round((holdMs / 1000) * sampleRate));
  const attackCoeff = Math.exp(-1 / Math.max(1, (attackMs / 1000) * sampleRate));
  const releaseCoeff = Math.exp(-1 / Math.max(1, (releaseMs / 1000) * sampleRate));

  // Fast peak-follower over 15ms sliding block with lookahead + hold
  const block = Math.max(1, Math.round(0.015 * sampleRate));
  const rawActive = new Uint8Array(n);
  let rmsSq = 0;
  for (let i = 0; i < n; i++) {
    const m = 0.5 * (voiceL[i] + voiceR[i]);
    rmsSq += m * m;
    if (i >= block) {
      const old = 0.5 * (voiceL[i - block] + voiceR[i - block]);
      rmsSq -= old * old;
    }
    const rms = Math.sqrt(Math.max(0, rmsSq) / Math.min(i + 1, block));
    if (rms >= threshLin) rawActive[i] = 1;
  }

  // Dilate forward by holdSamples and backward by lookahead
  const active = new Uint8Array(n);
  let holdCounter = 0;
  for (let i = 0; i < n; i++) {
    const la = Math.min(n - 1, i + lookahead);
    if (rawActive[i] || rawActive[la]) {
      active[i] = 1;
      holdCounter = holdSamples;
    } else if (holdCounter > 0) {
      active[i] = 1;
      holdCounter--;
    }
  }

  let gain = 1.0;
  for (let i = 0; i < n; i++) {
    const target = active[i] ? duckLin : 1.0;
    const coeff = target < gain ? attackCoeff : releaseCoeff;
    gain = coeff * gain + (1 - coeff) * target;
    env[i] = gain;
  }
  return env;
}

/**
 * Mix voice, SFX, and BGM into separate stems + master WAV with automatic broadcast sidechain ducking
 * and closed-loop BS.1770 loudness normalization.
 */
export function mixStemsWithSidechain({
  voiceClips = [],
  sfxClips = [],
  bgmClips = [],
  durationSec,
  fps = 30,
  sampleRate = CANONICAL_SAMPLE_RATE,
  normalizeVoiceRmsDbfs = -18,
  defaultSfxGainDb = -10,
  defaultBgmGainDb = -18,
  sidechain = true,
  sfxDuckDb = -15,
  bgmDuckDb = -12,
  targetLufs = -16,
  outDir = null,
}) {
  const totalSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const vL = new Float64Array(totalSamples);
  const vR = new Float64Array(totalSamples);
  const sL = new Float64Array(totalSamples);
  const sR = new Float64Array(totalSamples);
  const bL = new Float64Array(totalSamples);
  const bR = new Float64Array(totalSamples);

  const narrationsMeta = [];
  const targetVoiceLin = dbToLin(normalizeVoiceRmsDbfs);

  for (const vc of voiceClips) {
    const pcm = loadClipPcm(vc, sampleRate);
    const curRms = activeRmsLinear(pcm.left, pcm.right);
    // Normalize voice clip to consistent -18 dBFS active RMS (clamped to +18 dB max boost)
    const normGain =
      normalizeVoiceRmsDbfs !== null && curRms > 1e-5
        ? Math.min(dbToLin(18), targetVoiceLin / curRms)
        : 1.0;
    const extraGain = typeof vc.gainDb === 'number' ? dbToLin(vc.gainDb) : 1.0;
    const g = normGain * extraGain;
    const startSec = typeof vc.startSec === 'number' ? vc.startSec : (vc.startFrame || 0) / fps;
    const startSample = Math.max(0, Math.round(startSec * sampleRate));
    const n = Math.max(0, Math.min(pcm.left.length, totalSamples - startSample));
    for (let i = 0; i < n; i++) {
      vL[startSample + i] += pcm.left[i] * g;
      vR[startSample + i] += pcm.right[i] * g;
    }
    narrationsMeta.push({
      id: vc.id || `voice_${narrationsMeta.length + 1}`,
      startSec: Number(startSec.toFixed(3)),
      endSec: Number((startSec + n / sampleRate).toFixed(3)),
      startFrame: Math.round(startSec * fps),
      endFrame: Math.round((startSec + n / sampleRate) * fps),
      text: vc.text || '',
      words: vc.words || [],
    });
  }

  for (const sc of sfxClips) {
    const pcm = loadClipPcm(sc, sampleRate);
    const g = dbToLin(typeof sc.gainDb === 'number' ? sc.gainDb : defaultSfxGainDb);
    const startSec = typeof sc.startSec === 'number' ? sc.startSec : (sc.startFrame || 0) / fps;
    const startSample = Math.max(0, Math.round(startSec * sampleRate));
    const n = Math.max(0, Math.min(pcm.left.length, totalSamples - startSample));
    for (let i = 0; i < n; i++) {
      sL[startSample + i] += pcm.left[i] * g;
      sR[startSample + i] += pcm.right[i] * g;
    }
  }

  for (const bc of bgmClips) {
    const pcm = loadClipPcm(bc, sampleRate);
    if (!pcm.left.length) continue;
    const g = dbToLin(typeof bc.gainDb === 'number' ? bc.gainDb : defaultBgmGainDb);
    const startSec = typeof bc.startSec === 'number' ? bc.startSec : 0;
    const startSample = Math.max(0, Math.round(startSec * sampleRate));
    const loop = Boolean(bc.loop);
    const len = Math.max(0, loop ? totalSamples - startSample : Math.min(pcm.left.length, totalSamples - startSample));
    for (let i = 0; i < len; i++) {
      const si = i % pcm.left.length;
      bL[startSample + i] += pcm.left[si] * g;
      bR[startSample + i] += pcm.right[si] * g;
    }
  }

  // Apply smooth lookahead sidechain ducking to BOTH SFX and BGM whenever voice is active!
  if (sidechain && voiceClips.length > 0) {
    const sfxEnv = computeSidechainEnvelope(vL, vR, sampleRate, { duckDb: sfxDuckDb });
    const bgmEnv = computeSidechainEnvelope(vL, vR, sampleRate, { duckDb: bgmDuckDb });
    for (let i = 0; i < totalSamples; i++) {
      sL[i] *= sfxEnv[i];
      sR[i] *= sfxEnv[i];
      bL[i] *= bgmEnv[i];
      bR[i] *= bgmEnv[i];
    }
  }

  const rawMixL = new Float64Array(totalSamples);
  const rawMixR = new Float64Array(totalSamples);
  const mL = new Float64Array(totalSamples);
  const mR = new Float64Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    rawMixL[i] = vL[i] + sL[i] + bL[i];
    rawMixR[i] = vR[i] + sR[i] + bR[i];
    mL[i] = rawMixL[i];
    mR[i] = rawMixR[i];
  }

  const norm = normalizeMixClosedLoop(mL, mR, sampleRate, { targetLufs, targetPeakDb: -1.2 });
  // Preserve exact stem-sum == master invariant EVEN when soft-knee limiting engages:
  // scale each stem sample by the exact stereo-linked post-limiter / pre-limiter gain ratio!
  const masterGainLin = dbToLin(norm?.appliedGainDb || 0);
  const vLf = new Float32Array(totalSamples);
  const vRf = new Float32Array(totalSamples);
  const sLf = new Float32Array(totalSamples);
  const sRf = new Float32Array(totalSamples);
  const bLf = new Float32Array(totalSamples);
  const bRf = new Float32Array(totalSamples);
  const mLf = new Float32Array(totalSamples);
  const mRf = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const absRawL = Math.abs(rawMixL[i]);
    const absRawR = Math.abs(rawMixR[i]);
    const gL = absRawL > 1e-9 ? mL[i] / rawMixL[i] : masterGainLin;
    const gR = absRawR > 1e-9 ? mR[i] / rawMixR[i] : masterGainLin;
    vLf[i] = vL[i] * gL; vRf[i] = vR[i] * gR;
    sLf[i] = sL[i] * gL; sRf[i] = sR[i] * gR;
    bLf[i] = bL[i] * gL; bRf[i] = bR[i] * gR;
    mLf[i] = mL[i];      mRf[i] = mR[i];
  }

  const files = {};
  if (outDir) {
    const absOut = resolve(outDir);
    mkdirSync(absOut, { recursive: true });
    files.voiceStemPath = join(absOut, 'voice_stem.wav');
    files.sfxStemPath = join(absOut, 'sfx_stem.wav');
    files.bgmStemPath = join(absOut, 'bgm_stem.wav');
    files.masterMixPath = join(absOut, 'master_mix.wav');
    files.manifestPath = join(absOut, 'stems-manifest.json');

    writeFileSync(files.voiceStemPath, encodeStereoWav16(vLf, vRf, sampleRate));
    writeFileSync(files.sfxStemPath, encodeStereoWav16(sLf, sRf, sampleRate));
    writeFileSync(files.bgmStemPath, encodeStereoWav16(bLf, bRf, sampleRate));
    writeFileSync(files.masterMixPath, encodeStereoWav16(mLf, mRf, sampleRate));
    writeFileSync(
      files.manifestPath,
      JSON.stringify(
        {
          version: 'c2v-stems-v5',
          sampleRate,
          fps,
          durationSec: Number((totalSamples / sampleRate).toFixed(4)),
          sidechainApplied: Boolean(sidechain && voiceClips.length > 0),
          loudnessNorm: norm,
          voiceStemPath: 'voice_stem.wav',
          sfxStemPath: 'sfx_stem.wav',
          bgmStemPath: 'bgm_stem.wav',
          masterMixPath: 'master_mix.wav',
          narrations: narrationsMeta,
        },
        null,
        2
      ),
      'utf8'
    );
  }

  return {
    sampleRate,
    durationSec: totalSamples / sampleRate,
    loudnessNorm: norm,
    voice: { left: vLf, right: vRf, sampleRate },
    sfx: { left: sLf, right: sRf, sampleRate },
    bgm: { left: bLf, right: bRf, sampleRate },
    master: { left: mLf, right: mRf, sampleRate },
    narrations: narrationsMeta,
    files,
  };
}
