// Pluggable offline-first audio asset resolver & canonical 48kHz stereo PCM WAV normalizer.
// Resolves file / synth / tts sources ONCE, transcodes every source to canonical
// 48kHz 2-channel 16-bit PCM WAV, measures exact ffprobe rational ticks + PCM onset/RMS,
// and freezes bytes + SHA-256 into audioManifest (V1 verifies hashes only, never re-runs providers).

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, safeAssetPath } from '../../src/contracts.mjs';
import { execFf } from '../../src/ffbin.mjs';

export const CANONICAL_SAMPLE_RATE = 48000;
export const CANONICAL_CHANNELS = 2;
export const MAX_AUDIO_DURATION_S = 300;
export const AUDIO_ASSET_VERSION = 'c2v-audio-assets-v1';

export const FOLEY_FAMILIES = Object.freeze({
  friction: Object.freeze(['chalk_stroke', 'pencil_stroke', 'paper_rustle', 'slide']),
  mechanical: Object.freeze(['click', 'tick', 'servo', 'detent', 'spring', 'launch', 'studio_servo', 'studio_detent', 'studio_spring', 'studio_launch', 'studio_slide']),
  impact: Object.freeze(['impact', 'bite', 'pop', 'studio_impact']),
  tonal: Object.freeze(['chime', 'whoosh', 'studio_riser']),
  ambient: Object.freeze(['ambient_room', 'warm_pad', 'minimal_pulse']),
});

export function getPresetFamily(preset) {
  const p = String(preset || '').toLowerCase().trim();
  for (const [family, presets] of Object.entries(FOLEY_FAMILIES)) {
    if (presets.includes(p)) return family;
  }
  return 'unknown';
}

const SFX_KIND_TO_PRESET = {
  friction: 'chalk_stroke',
  mechanical: 'studio_detent',
  tonal: 'chime',
  ambient: 'ambient_room',
  chalk: 'chalk_stroke',
  chalk_stroke: 'chalk_stroke',
  write: 'chalk_stroke',
  writing: 'chalk_stroke',
  board: 'chalk_stroke',
  pencil: 'pencil_stroke',
  pencil_stroke: 'pencil_stroke',
  sketch: 'pencil_stroke',
  draw: 'pencil_stroke',
  drawing: 'pencil_stroke',
  crayon: 'pencil_stroke',
  stroke: 'pencil_stroke',
  scrape: 'chalk_stroke',
  paper: 'paper_rustle',
  paper_rustle: 'paper_rustle',
  page: 'paper_rustle',
  rustle: 'paper_rustle',
  room: 'ambient_room',
  ambient_room: 'ambient_room',
  click: 'click',
  tap: 'click',
  button: 'click',
  pop: 'pop',
  catch: 'pop',
  pickup: 'pop',
  impact: 'impact',
  hit: 'impact',
  collision: 'impact',
  thud: 'impact',
  land: 'impact',
  spring: 'spring',
  rebound: 'spring',
  stretch: 'spring',
  squash: 'spring',
  whoosh: 'whoosh',
  transition: 'whoosh',
  swipe: 'whoosh',
  chime: 'chime',
  bell: 'chime',
  complete: 'chime',
  success: 'chime',
  tick: 'tick',
  clock: 'tick',
  type: 'click',
  typing: 'click',
  bite: 'bite',
  crunch: 'bite',
  servo: 'servo',
  motor: 'servo',
  glide: 'servo',
  track: 'servo',
  hum: 'servo',
  slide: 'slide',
  rail: 'slide',
  disassemble: 'slide',
  retract: 'slide',
  launch: 'launch',
  fire: 'launch',
  release: 'launch',
  detent: 'detent',
  lock: 'detent',
  commit: 'detent',
  check: 'detent',
  verify: 'detent',
  pending: 'detent',
  settle: 'detent',
  step: 'detent',
};

const BGM_STYLE_TO_PRESET = {
  ambient_room: 'ambient_room',
  room: 'ambient_room',
  ambient: 'ambient_room',
  warm: 'warm_pad',
  warm_pad: 'warm_pad',
  gentle: 'warm_pad',
  storybook: 'warm_pad',
  pulse: 'minimal_pulse',
  minimal_pulse: 'minimal_pulse',
  ui: 'minimal_pulse',
  tech: 'minimal_pulse',
};

function audioAssetError(code, message, detail = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.detail = detail;
  return err;
}

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// Pure-Node Canonical 48kHz Stereo 16-bit PCM WAV Encoder / Decoder
// ============================================================================
export function encodeStereoWav16(left, right, sampleRate = CANONICAL_SAMPLE_RATE) {
  const n = left.length;
  if (right.length !== n) {
    throw audioAssetError('C2V_AUDIO_ENCODE', 'Stereo channel length mismatch');
  }
  const dataLen = n * 4;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < n; i++) {
    const l = Math.max(-32767, Math.min(32767, Math.round(left[i] * 32767)));
    const r = Math.max(-32767, Math.min(32767, Math.round(right[i] * 32767)));
    buf.writeInt16LE(l, 44 + i * 4);
    buf.writeInt16LE(r, 44 + i * 4 + 2);
  }
  return buf;
}

export function decodeWavPcm16(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw audioAssetError('C2V_AUDIO_DECODE', 'Not a valid RIFF/WAVE file');
  }
  let off = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    const s = off + 8;
    if (id === 'fmt ') {
      audioFormat = buf.readUInt16LE(s);
      channels = buf.readUInt16LE(s + 2);
      sampleRate = buf.readUInt32LE(s + 4);
      bitsPerSample = buf.readUInt16LE(s + 14);
    } else if (id === 'data') {
      dataStart = s;
      dataLen = Math.min(sz, buf.length - s);
      break;
    }
    off = s + sz + (sz & 1);
  }
  if (audioFormat !== 1 || bitsPerSample !== 16 || (channels !== 1 && channels !== 2) || dataStart < 0) {
    throw audioAssetError('C2V_AUDIO_DECODE', `Unsupported WAV PCM format (fmt=${audioFormat}, ch=${channels}, bits=${bitsPerSample})`);
  }
  const frames = Math.floor(dataLen / (channels * 2));
  const left = new Float64Array(frames);
  const right = new Float64Array(frames);
  if (channels === 2) {
    for (let i = 0; i < frames; i++) {
      left[i] = buf.readInt16LE(dataStart + i * 4) / 32768;
      right[i] = buf.readInt16LE(dataStart + i * 4 + 2) / 32768;
    }
  } else {
    for (let i = 0; i < frames; i++) {
      const v = buf.readInt16LE(dataStart + i * 2) / 32768;
      left[i] = v;
      right[i] = v;
    }
  }
  return { sampleRate, channels, frames, left, right };
}

function removeDcAndNormalize(left, right, targetPeakLinear = 0.7079, fadeMs = 15) {
  const n = left.length;
  if (!n) return;
  let sumL = 0, sumR = 0;
  for (let i = 0; i < n; i++) { sumL += left[i]; sumR += right[i]; }
  const meanL = sumL / n, meanR = sumR / n;
  const fadeSamples = Math.min(Math.floor((fadeMs / 1000) * CANONICAL_SAMPLE_RATE), Math.floor(n / 2));
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let env = 1;
    if (fadeSamples > 0 && i < fadeSamples) {
      env = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
    } else if (fadeSamples > 0 && i >= n - fadeSamples) {
      env = 0.5 * (1 - Math.cos((Math.PI * (n - 1 - i)) / fadeSamples));
    }
    left[i] = (left[i] - meanL) * env;
    right[i] = (right[i] - meanR) * env;
    const m = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (m > peak) peak = m;
  }
  if (peak > 1e-9) {
    const g = targetPeakLinear / peak;
    for (let i = 0; i < n; i++) {
      left[i] *= g;
      right[i] *= g;
    }
  }
}

// ============================================================================
// Pure-Node Deterministic SFX & BGM Synthesizer (zero external dependencies)
// ============================================================================
export function synthesizePreset(preset, options = {}) {
  const sr = CANONICAL_SAMPLE_RATE;
  const seed = hashSeed(`${preset}:${options.seed ?? 'default'}`);
  const rand = mulberry32(seed);
  const p = String(preset || 'pop').toLowerCase();

  let durationSec = options.durationSec;
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    const defaultDurs = {
      chalk_stroke: 0.32,
      pencil_stroke: 0.28,
      paper_rustle: 0.36,
      ambient_room: 4.0,
      click: 0.08,
      tick: 0.06,
      pop: 0.18,
      bite: 0.14,
      impact: 0.28,
      spring: 0.42,
      whoosh: 0.36,
      chime: 0.65,
      servo: 0.48,
      slide: 0.38,
      launch: 0.26,
      detent: 0.09,
      studio_impact: 0.30,
      studio_slide: 0.42,
      studio_servo: 0.50,
      studio_launch: 0.28,
      studio_spring: 0.40,
      studio_detent: 0.075,
      studio_riser: 0.65,
      warm_pad: 6.0,
      minimal_pulse: 4.0,
    };
    durationSec = defaultDurs[p] ?? 0.22;
  }
  const n = Math.max(1920, Math.round(durationSec * sr));
  const left = new Float64Array(n);
  const right = new Float64Array(n);

  if (p === 'click' || p === 'tick') {
    const f0 = p === 'tick' ? 1950 : 1450;
    const decay = p === 'tick' ? 85 : 65;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const noise = (rand() * 2 - 1) * Math.exp(-t * 140) * 0.35;
      const body = Math.sin(2 * Math.PI * f0 * t) * Math.exp(-t * decay) +
        0.4 * Math.sin(2 * Math.PI * f0 * 2.1 * t) * Math.exp(-t * (decay * 1.4));
      left[i] = body + noise;
      right[i] = body * 0.98 + noise * 0.95;
    }
    removeDcAndNormalize(left, right, 0.70, 4);
  } else if (p === 'pop') {
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const freq = 260 + 460 * Math.exp(-t * 32);
      phase += (2 * Math.PI * freq) / sr;
      const env = Math.sin(Math.min(1, t / 0.008) * (Math.PI / 2)) * Math.exp(-t * 22);
      const s = Math.sin(phase) * env + 0.2 * Math.sin(2 * phase) * env;
      left[i] = s;
      right[i] = s * 0.97;
    }
    removeDcAndNormalize(left, right, 0.70, 6);
  } else if (p === 'impact') {
    let phase = 0;
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const freq = 58 + 150 * Math.exp(-t * 26);
      phase += (2 * Math.PI * freq) / sr;
      const rawNoise = rand() * 2 - 1;
      lp = lp * 0.86 + rawNoise * 0.14;
      const sub = Math.sin(phase) * Math.exp(-t * 11);
      const thump = lp * Math.exp(-t * 30) * 0.9;
      left[i] = sub + thump;
      right[i] = sub + thump * 0.95;
    }
    removeDcAndNormalize(left, right, 0.72, 6);
  } else if (p === 'spring') {
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const wobble = 1 + 0.22 * Math.sin(2 * Math.PI * 14 * t) * Math.exp(-t * 4.5);
      const freq = (190 + 240 * (1 - Math.exp(-t * 9))) * wobble;
      phase += (2 * Math.PI * freq) / sr;
      const env = Math.exp(-t * 6.5);
      const s = (Math.sin(phase) + 0.35 * Math.sin(2 * phase) + 0.15 * Math.sin(3 * phase)) * env;
      left[i] = s;
      right[i] = s * (0.96 + 0.04 * Math.sin(2 * Math.PI * 5 * t));
    }
    removeDcAndNormalize(left, right, 0.70, 10);
  } else if (p === 'whoosh') {
    // Smooth 2-pole lowpass + gentle DC blocker sweeping ~200Hz..3.2kHz (warm audible air, no Nyquist resonance)
    let lp1L = 0, lp2L = 0, dcL = 0;
    let lp1R = 0, lp2R = 0, dcR = 0;
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const arch = Math.sin(Math.PI * u);
      const cutoff = 0.025 + 0.16 * Math.sin(Math.PI * Math.pow(u, 0.85));
      const nL = rand() * 2 - 1;
      const nR = rand() * 2 - 1;
      lp1L += cutoff * (nL - lp1L);
      lp2L += cutoff * (lp1L - lp2L);
      dcL += 0.012 * (lp2L - dcL);
      lp1R += cutoff * (nR - lp1R);
      lp2R += cutoff * (lp1R - lp2R);
      dcR += 0.012 * (lp2R - dcR);
      left[i] = (lp2L - dcL) * arch;
      right[i] = (lp2R - dcR) * arch;
    }
    removeDcAndNormalize(left, right, 0.65, 18);
  } else if (p === 'chime') {
    const freqs = [523.25, 659.25, 783.99, 1046.5]; // C5 major chord arpeggio
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      let sL = 0, sR = 0;
      freqs.forEach((f, idx) => {
        const dt = t - idx * 0.045;
        if (dt < 0) return;
        const env = Math.min(1, dt / 0.008) * Math.exp(-dt * (5.2 + idx * 0.5));
        const tone = Math.sin(2 * Math.PI * f * dt) + 0.25 * Math.sin(2 * Math.PI * f * 2 * dt);
        const pan = idx % 2 === 0 ? 0.55 : 0.45;
        sL += tone * env * pan;
        sR += tone * env * (1 - pan);
      });
      left[i] = sL;
      right[i] = sR;
    }
    removeDcAndNormalize(left, right, 0.70, 15);
  } else if (p === 'bite') {
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const env = Math.exp(-t * 36) + 0.55 * Math.exp(-Math.pow((t - 0.045) / 0.015, 2));
      const n0 = rand() * 2 - 1;
      lp = lp * 0.55 + n0 * 0.45;
      const crack = (n0 - lp) * 1.2 + Math.sin(2 * Math.PI * 620 * t) * 0.35;
      left[i] = crack * env;
      right[i] = crack * env * 0.96;
    }
    removeDcAndNormalize(left, right, 0.70, 5);
  } else if (p === 'servo') {
    // Smooth precision electromechanical servo glide (subtle harmonic whine + damped air bearing)
    let phase1 = 0, phase2 = 0, lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const u = i / (n - 1);
      const env = Math.sin(Math.PI * Math.pow(u, 0.85));
      const f = 145 + 115 * Math.sin(Math.PI * u);
      phase1 += (2 * Math.PI * f) / sr;
      phase2 += (2 * Math.PI * f * 2.5) / sr;
      const raw = rand() * 2 - 1;
      lp = lp * 0.91 + raw * 0.09;
      const motor = 0.55 * Math.sin(phase1) + 0.18 * Math.sin(phase2) + 0.32 * lp;
      left[i] = motor * env;
      right[i] = (motor * 0.96 + 0.04 * lp) * env;
    }
    removeDcAndNormalize(left, right, 0.56, 22);
  } else if (p === 'slide') {
    // Damped brushed-metal rail glide (band-limited friction texture + gentle low resonance)
    let lp1 = 0, lp2 = 0, dc = 0, phase = 0;
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const env = Math.sin(Math.PI * Math.pow(u, 0.78));
      const raw = rand() * 2 - 1;
      const cut = 0.045 + 0.08 * Math.sin(Math.PI * u);
      lp1 += cut * (raw - lp1);
      lp2 += cut * (lp1 - lp2);
      dc += 0.015 * (lp2 - dc);
      phase += (2 * Math.PI * (120 + 60 * u)) / sr;
      const body = (lp2 - dc) * 1.15 + 0.18 * Math.sin(phase);
      left[i] = body * env;
      right[i] = body * 0.97 * env;
    }
    removeDcAndNormalize(left, right, 0.60, 18);
  } else if (p === 'launch') {
    // Crisp electromagnetic impulse + short damped air-rail release (no bubbly pitch-drop)
    let phase = 0, lp = 0, dc = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const f = 92 + 190 * Math.exp(-t * 42);
      phase += (2 * Math.PI * f) / sr;
      const raw = rand() * 2 - 1;
      lp = lp * 0.80 + raw * 0.20;
      dc += 0.02 * (lp - dc);
      const pulse = Math.sin(phase) * Math.exp(-t * 22) * 0.85;
      const release = (lp - dc) * Math.min(1, t / 0.01) * Math.exp(-t * 16) * 0.75;
      left[i] = pulse + release;
      right[i] = (pulse + release * 0.94) * 0.98;
    }
    removeDcAndNormalize(left, right, 0.70, 6);
  } else if (p === 'detent') {
    // Restrained crisp tactile mechanical/editorial detent click (dry, short, zero droplet pitch-drop)
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const raw = rand() * 2 - 1;
      lp = lp * 0.62 + raw * 0.38;
      const transient = (raw - lp) * Math.exp(-t * 170) * 0.75;
      const body = (0.55 * Math.sin(2 * Math.PI * 880 * t) + 0.30 * Math.sin(2 * Math.PI * 1760 * t)) * Math.exp(-t * 78);
      left[i] = transient + body;
      right[i] = (transient * 0.95 + body) * 0.98;
    }
    removeDcAndNormalize(left, right, 0.62, 4);
  } else if (p === 'studio_impact') {
    // Physical-modeling damped mechanical + elastomer impact: sub punch + modal elastomer modes + crisp dry contact burst
    let subPh = 0, lp1 = 0, lp2 = 0, hp = 0;
    const modes = [
      { f: 142, a: 0.46, d: 24 },
      { f: 268, a: 0.26, d: 38 },
      { f: 495, a: 0.14, d: 62 },
      { f: 910, a: 0.08, d: 110 },
    ];
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const fSub = 44 + 58 * Math.exp(-t * 36);
      subPh += (2 * Math.PI * fSub) / sr;
      const sub = Math.sin(subPh) * Math.exp(-t * 15) * 0.78;
      let modal = 0;
      for (const m of modes) modal += m.a * Math.sin(2 * Math.PI * m.f * t) * Math.exp(-t * m.d);
      const raw = rand() * 2 - 1;
      lp1 += 0.22 * (raw - lp1);
      lp2 += 0.22 * (lp1 - lp2);
      hp += 0.03 * (lp2 - hp);
      const contact = (lp2 - hp) * Math.exp(-t * 115) * 0.85;
      left[i] = sub + modal + contact;
      right[i] = sub + modal * 0.96 + contact * 0.93;
    }
    removeDcAndNormalize(left, right, 0.76, 3);
  } else if (p === 'studio_slide') {
    // Dual-band machined brushed-aluminum linear rail slide with subtle bearing resonance
    let lpA = 0, hpA = 0, lpB = 0, hpB = 0, ph1 = 0, ph2 = 0;
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const env = Math.sin(Math.PI * Math.pow(u, 0.72));
      const raw = rand() * 2 - 1;
      const cA = 0.06 + 0.09 * Math.sin(Math.PI * u);
      const cB = 0.16 + 0.12 * Math.sin(Math.PI * u);
      lpA += cA * (raw - lpA);
      hpA += 0.018 * (lpA - hpA);
      lpB += cB * (raw - lpB);
      hpB += 0.055 * (lpB - hpB);
      ph1 += (2 * Math.PI * (165 + 48 * u)) / sr;
      ph2 += (2 * Math.PI * (412 + 95 * u)) / sr;
      const grain = (lpA - hpA) * 0.95 + (lpB - hpB) * 0.45;
      const rail = 0.14 * Math.sin(ph1) + 0.06 * Math.sin(ph2);
      left[i] = (grain + rail) * env;
      right[i] = (grain * 0.94 + rail) * env;
    }
    removeDcAndNormalize(left, right, 0.60, 14);
  } else if (p === 'studio_servo') {
    // Precision brushless DC micro-stepper glide (smooth harmonic sweep + quiet air whir)
    let ph1 = 0, ph2 = 0, ph3 = 0, lp = 0, dc = 0;
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const env = Math.pow(Math.sin(Math.PI * u), 0.75);
      const f = 148 + 68 * (0.5 - 0.5 * Math.cos(Math.PI * u));
      ph1 += (2 * Math.PI * f) / sr;
      ph2 += (2 * Math.PI * f * 2.003) / sr;
      ph3 += (2 * Math.PI * f * 3.0) / sr;
      const raw = rand() * 2 - 1;
      lp += 0.07 * (raw - lp);
      dc += 0.012 * (lp - dc);
      const motor = 0.52 * Math.sin(ph1) + 0.18 * Math.sin(ph2) + 0.07 * Math.sin(ph3) + 0.36 * (lp - dc);
      left[i] = motor * env;
      right[i] = (motor * 0.97 + 0.04 * (lp - dc)) * env;
    }
    removeDcAndNormalize(left, right, 0.54, 18);
  } else if (p === 'studio_launch') {
    // Tight magnetic solenoid release + crisp linear rail air acceleration
    let ph = 0, lp = 0, dc = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const f = 82 + 165 * Math.exp(-t * 48);
      ph += (2 * Math.PI * f) / sr;
      const raw = rand() * 2 - 1;
      lp += 0.24 * (raw - lp);
      dc += 0.022 * (lp - dc);
      const click = (raw - lp) * Math.exp(-t * 280) * 0.55;
      const coil = Math.sin(ph) * Math.exp(-t * 24) * 0.80;
      const rush = (lp - dc) * Math.min(1, t / 0.012) * Math.exp(-t * 15) * 0.72;
      left[i] = click + coil + rush;
      right[i] = (click * 0.92 + coil + rush * 0.95) * 0.98;
    }
    removeDcAndNormalize(left, right, 0.72, 4);
  } else if (p === 'studio_spring') {
    // Damped mechanical spring release (inharmonic steel coil modes + elastomer un-stick snap)
    let lp = 0;
    const modes = [
      { f: 132, a: 0.55, d: 10 },
      { f: 314, a: 0.28, d: 16 },
      { f: 516, a: 0.14, d: 24 },
      { f: 840, a: 0.07, d: 42 },
    ];
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const pitchGlide = 1 + 0.08 * Math.exp(-t * 20);
      let body = 0;
      for (const m of modes) body += m.a * Math.sin(2 * Math.PI * m.f * pitchGlide * t) * Math.exp(-t * m.d);
      const raw = rand() * 2 - 1;
      lp += 0.28 * (raw - lp);
      const snap = (raw - lp) * Math.exp(-t * 140) * 0.55;
      left[i] = body + snap;
      right[i] = body * 0.97 + snap * 0.92;
    }
    removeDcAndNormalize(left, right, 0.66, 5);
  } else if (p === 'studio_detent') {
    // Precision machined optical/camera-lens dial click (ultra-dry, crisp, 0 pitch drop)
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const raw = rand() * 2 - 1;
      lp += 0.35 * (raw - lp);
      const tick = (raw - lp) * Math.exp(-t * 320) * 0.80;
      const res = (0.50 * Math.sin(2 * Math.PI * 1180 * t) + 0.24 * Math.sin(2 * Math.PI * 2420 * t)) * Math.exp(-t * 105);
      left[i] = tick + res;
      right[i] = tick * 0.96 + res;
    }
    removeDcAndNormalize(left, right, 0.60, 2);
  } else if (p === 'studio_riser') {
    // Restrained cinematic air swell peaking cleanly near end for smooth J-cut scene reveals
    let lp = 0, dc = 0, ph1 = 0, ph2 = 0;
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const env = Math.pow(u, 2.2) * (u > 0.92 ? (1 - u) / 0.08 : 1);
      const raw = rand() * 2 - 1;
      const cut = 0.02 + 0.16 * u * u;
      lp += cut * (raw - lp);
      dc += 0.01 * (lp - dc);
      ph1 += (2 * Math.PI * (110 + 55 * u)) / sr;
      ph2 += (2 * Math.PI * (165 + 82.5 * u)) / sr;
      const s = (lp - dc) * 0.95 + (0.20 * Math.sin(ph1) + 0.12 * Math.sin(ph2));
      left[i] = s * env;
      right[i] = s * 0.96 * env;
    }
    removeDcAndNormalize(left, right, 0.56, 12);
  } else if (p === 'chalk_stroke') {
    // Dry porous slate chalk friction burst (strictly non-tonal, subtle high-mid bandpassed grain)
    let lp1 = 0, lp2 = 0, dc = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const u = i / Math.max(1, n - 1);
      // Organic hand-pressure envelope with slight chalk skip modulation
      const pressure = Math.sin(Math.PI * u) * (0.72 + 0.28 * Math.sin(2 * Math.PI * (7.5 + 3.2 * u) * t));
      const raw = rand() * 2 - 1;
      // Bandpass ~1.2kHz - 5.2kHz via cascaded one-pole filters + micro grit impulses
      lp1 += 0.34 * (raw - lp1);
      lp2 += 0.10 * (lp1 - lp2);
      const band = lp1 - lp2;
      const grit = Math.abs(raw) > 0.94 ? (raw * 0.45) : 0;
      const s = (band * 1.65 + grit * 0.35) * pressure;
      dc += 0.004 * (s - dc);
      left[i] = s - dc;
      right[i] = (s - dc) * 0.96 + (rand() * 2 - 1) * 0.015 * pressure;
    }
    removeDcAndNormalize(left, right, 0.34, 14);
  } else if (p === 'pencil_stroke') {
    // Light paper-graphite fine-grain stroke (strictly non-tonal, softer & finer than chalk)
    let lp1 = 0, lp2 = 0, dc = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const u = i / Math.max(1, n - 1);
      const pressure = Math.pow(Math.sin(Math.PI * u), 0.85) * (0.78 + 0.22 * Math.cos(2 * Math.PI * 11.0 * t));
      const raw = rand() * 2 - 1;
      lp1 += 0.48 * (raw - lp1);
      lp2 += 0.18 * (lp1 - lp2);
      const fine = (lp1 - lp2) * 1.9;
      const s = fine * pressure;
      dc += 0.005 * (s - dc);
      left[i] = s - dc;
      right[i] = (s - dc) * 0.95;
    }
    removeDcAndNormalize(left, right, 0.28, 12);
  } else if (p === 'paper_rustle') {
    // Soft broadband paper/sheet slide (non-tonal)
    let lp1 = 0, lp2 = 0;
    for (let i = 0; i < n; i++) {
      const u = i / Math.max(1, n - 1);
      const env = Math.sin(Math.PI * u) * (0.65 + 0.35 * Math.sin(Math.PI * 3 * u));
      const raw = rand() * 2 - 1;
      lp1 += 0.24 * (raw - lp1);
      lp2 += 0.05 * (lp1 - lp2);
      const s = (lp1 - lp2) * env;
      left[i] = s;
      right[i] = s * 0.92;
    }
    removeDcAndNormalize(left, right, 0.30, 18);
  } else if (p === 'ambient_room') {
    // Subtle pink-tinted quiet acoustic air/room bed (non-tonal)
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < n; i++) {
      const white = rand() * 2 - 1;
      b0 = 0.997 * b0 + white * 0.029;
      b1 = 0.985 * b1 + white * 0.032;
      b2 = 0.950 * b2 + white * 0.048;
      const pink = b0 + b1 + b2 + white * 0.015;
      left[i] = pink;
      right[i] = pink * 0.96 + (rand() * 2 - 1) * 0.005;
    }
    removeDcAndNormalize(left, right, 0.12, 40);
  } else if (p === 'warm_pad') {
    // Gentle evolving Cmaj7 -> Am7 -> Fmaj7 -> G6 pad
    const chords = [
      [130.81, 196.0, 246.94, 329.63],
      [110.0, 164.81, 220.0, 261.63],
      [174.61, 220.0, 261.63, 329.63],
      [196.0, 246.94, 293.66, 329.63],
    ];
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const u = (t / durationSec) * chords.length;
      const idx = Math.min(chords.length - 1, Math.floor(u));
      const next = (idx + 1) % chords.length;
      const frac = u - idx;
      const blend = frac > 0.8 ? 0.5 * (1 - Math.cos(Math.PI * ((frac - 0.8) / 0.2))) : 0;
      const cA = chords[idx], cB = chords[next];
      const breathe = 0.82 + 0.18 * Math.sin(2 * Math.PI * 0.35 * t);
      let sL = 0, sR = 0;
      for (let k = 0; k < 4; k++) {
        const wA = 1 - blend, wB = blend;
        const detune = (k - 1.5) * 0.35;
        const aL = Math.sin(2 * Math.PI * (cA[k] + detune) * t);
        const aR = Math.sin(2 * Math.PI * (cA[k] - detune) * t);
        const bL = Math.sin(2 * Math.PI * (cB[k] + detune) * t);
        const bR = Math.sin(2 * Math.PI * (cB[k] - detune) * t);
        const weight = k === 0 ? 0.42 : 0.24;
        sL += weight * (wA * aL + wB * bL);
        sR += weight * (wA * aR + wB * bR);
      }
      left[i] = sL * breathe;
      right[i] = sR * breathe;
    }
    removeDcAndNormalize(left, right, 0.50, 40);
  } else if (p === 'minimal_pulse') {
    const notes = [261.63, 329.63, 392.0, 329.63, 293.66, 349.23, 440.0, 392.0];
    const stepSec = 0.5;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const step = Math.floor(t / stepSec);
      const localT = t - step * stepSec;
      const f = notes[step % notes.length];
      const pluck = Math.min(1, localT / 0.01) * Math.exp(-localT * 6.5);
      const pad = 0.28 * Math.sin(2 * Math.PI * 130.81 * t);
      const sL = pad + pluck * (0.65 * Math.sin(2 * Math.PI * f * localT) + 0.18 * Math.sin(2 * Math.PI * f * 2 * localT));
      const sR = pad + pluck * (0.62 * Math.sin(2 * Math.PI * (f * 1.002) * localT) + 0.16 * Math.sin(2 * Math.PI * f * 2 * localT));
      left[i] = sL;
      right[i] = sR;
    }
    removeDcAndNormalize(left, right, 0.50, 30);
  } else {
    throw audioAssetError('C2V_AUDIO_UNKNOWN_PRESET', `Unknown synth preset: ${preset}`);
  }

  return encodeStereoWav16(left, right, sr);
}

// Deterministic speech-like formant synthesizer for CI / non-macOS automated tests (opt-in)
export function synthesizeMockSpeech(text, { rateFactor = 1.0 } = {}) {
  const sr = CANONICAL_SAMPLE_RATE;
  const clean = String(text ?? '').trim();
  if (!clean) throw audioAssetError('C2V_AUDIO_EMPTY_TEXT', 'Narration text cannot be empty');
  const cjkCount = (clean.match(/[\u4e00-\u9fff]/g) || []).length;
  const wordCount = (clean.replace(/[\u4e00-\u9fff]/g, ' ').trim().split(/\s+/).filter(Boolean)).length;
  const baseSec = Math.max(0.45, cjkCount * 0.24 + wordCount * 0.34);
  const durSec = Math.max(0.35, baseSec / Math.max(0.5, Math.min(2.0, rateFactor)));
  const n = Math.round(durSec * sr);
  const left = new Float64Array(n);
  const right = new Float64Array(n);
  const syllables = Math.max(2, Math.round(durSec * 4.2));
  const seed = hashSeed(clean);
  const rand = mulberry32(seed);
  const sylPitches = Array.from({ length: syllables }, () => 145 + rand() * 55);
  const sylFormants = Array.from({ length: syllables }, () => 520 + rand() * 780);
  const leadPad = Math.round(0.04 * sr);
  const tailPad = Math.round(0.05 * sr);
  const activeLen = Math.max(sr * 0.2, n - leadPad - tailPad);
  let p0 = 0, p1 = 0;
  for (let i = 0; i < n; i++) {
    if (i < leadPad || i >= leadPad + activeLen) continue;
    const u = (i - leadPad) / activeLen;
    const sIdx = Math.min(syllables - 1, Math.floor(u * syllables));
    const sFrac = u * syllables - sIdx;
    const env = Math.sin(Math.PI * Math.min(1, sFrac / 0.86)) * (sFrac < 0.86 ? 1 : 0.08);
    const f0 = sylPitches[sIdx] * (1 - 0.08 * sFrac);
    const f1 = sylFormants[sIdx];
    p0 += (2 * Math.PI * f0) / sr;
    p1 += (2 * Math.PI * f1) / sr;
    const v = env * (0.55 * Math.sin(p0) + 0.32 * Math.sin(2 * p0) + 0.24 * Math.sin(p1) * Math.sin(p0));
    left[i] = v;
    right[i] = v;
  }
  removeDcAndNormalize(left, right, 0.65, 15);
  return encodeStereoWav16(left, right, sr);
}

// ============================================================================
// macOS Offline `say` TTS Helper (Language-Matched Voice Selection)
// ============================================================================
let cachedSayVoices = null;

export function listMacOsSayVoices() {
  if (cachedSayVoices) return cachedSayVoices;
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/say')) return [];
  const raw = execFileSync('/usr/bin/say', ['-v', '?'], { encoding: 'utf8', timeout: 10000 });
  const voices = [];
  for (const line of raw.split('\n')) {
    const m = line.match(/^(.+?)\s{2,}([a-z]{2}[_-][A-Za-z0-9_-]+)\s+#/);
    if (m) {
      voices.push({ name: m[1].trim(), locale: m[2].trim() });
    }
  }
  cachedSayVoices = voices;
  return voices;
}

export function detectTextLanguage(text) {
  const cjk = (String(text).match(/[\u4e00-\u9fff]/g) || []).length;
  return cjk >= 2 ? 'zh' : 'en';
}

export function selectMacOsSayVoice(language, preferredVoice = null) {
  const voices = listMacOsSayVoices();
  if (!voices.length) {
    throw audioAssetError('C2V_AUDIO_TTS_UNAVAILABLE', 'macOS /usr/bin/say is unavailable on this host');
  }
  if (preferredVoice) {
    const found = voices.find(v => v.name.toLowerCase() === preferredVoice.toLowerCase());
    if (!found) {
      throw audioAssetError('C2V_AUDIO_TTS_VOICE_MISSING', `Requested macOS say voice "${preferredVoice}" is not installed`);
    }
    return found;
  }
  const lang = String(language || 'en').toLowerCase().slice(0, 2);
  const prefs = lang === 'zh'
    ? ['Tingting', 'Ting-Ting', 'Meijia', 'Sinji', 'Eddy (Chinese (China mainland))', 'Flo (Chinese (China mainland))']
    : ['Samantha', 'Daniel', 'Alex', 'Karen', 'Moira', 'Eddy (English (US))'];
  for (const name of prefs) {
    const found = voices.find(v => v.name.toLowerCase() === name.toLowerCase());
    if (found) return found;
  }
  const byLocale = voices.find(v => v.locale.toLowerCase().startsWith(`${lang}_`) || v.locale.toLowerCase().startsWith(`${lang}-`));
  if (!byLocale) {
    throw audioAssetError('C2V_AUDIO_TTS_VOICE_MISSING', `No macOS say voice installed for language "${lang}"`);
  }
  return byLocale;
}

export function transcodeToCanonicalWav(srcPath, dstPath) {
  execFf('ffmpeg', [
    '-y', '-nostdin', '-v', 'error',
    '-i', srcPath,
    '-map', '0:a:0',
    '-ac', String(CANONICAL_CHANNELS),
    '-ar', String(CANONICAL_SAMPLE_RATE),
    '-c:a', 'pcm_s16le',
    '-f', 'wav',
    dstPath,
  ], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
}

export function synthesizeMacOsSayWav(text, { language, voice, rateFactor = 1.0 } = {}) {
  const lang = language || detectTextLanguage(text);
  const chosen = selectMacOsSayVoice(lang, voice);
  const baseWpm = lang.startsWith('zh') ? 185 : 175;
  const wpm = Math.round(baseWpm * Math.max(0.7, Math.min(1.5, rateFactor)));
  const tmp = mkdtempSync(join(tmpdir(), 'c2v-say-'));
  try {
    const rawWavPath = join(tmp, 'raw.wav');
    const wavPath = join(tmp, 'speech.wav');
    execFileSync(
      '/usr/bin/say',
      ['-v', chosen.name, '-r', String(wpm), '--file-format=WAVE', '--data-format=LEI16@48000', '-o', rawWavPath, '--', text],
      { timeout: 30000 }
    );
    transcodeToCanonicalWav(rawWavPath, wavPath);
    return {
      wav: readFileSync(wavPath),
      provenance: { provider: 'macos_say', version: AUDIO_ASSET_VERSION, voice: chosen.name, locale: chosen.locale, wpm, rateFactor },
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ============================================================================
// Cross-Platform Offline Neural TTS: sherpa-onnx + Kokoro v1.1-zh (CPU ONNX)
// Works identically on macOS (arm64/x86_64) and Linux (x86_64/arm64 ECS).
// ============================================================================
const KOKORO_HELPER_PATH = fileURLToPath(new URL('./tts-kokoro.py', import.meta.url));

function isKokoroModelDirValid(dir) {
  if (!dir || !existsSync(dir)) return false;
  const hasModel = existsSync(join(dir, 'model.onnx')) || existsSync(join(dir, 'model.int8.onnx'));
  return hasModel && existsSync(join(dir, 'voices.bin')) && existsSync(join(dir, 'tokens.txt'));
}

export function resolveKokoroConfig(options = {}) {
  const cacheBase = process.env.C2V_TTS_CACHE_DIR || join(homedir(), '.cache', 'code2video');
  const pythonCandidates = options.kokoroPython
    ? [options.kokoroPython]
    : [
        process.env.C2V_TTS_PYTHON,
        join(cacheBase, 'tts-venv', 'bin', 'python'),
        join(cacheBase, 'tts-venv', 'bin', 'python3'),
      ].filter(Boolean);

  const modelCandidates = options.kokoroModelDir
    ? [options.kokoroModelDir]
    : [
        process.env.C2V_TTS_KOKORO_DIR,
        join(cacheBase, 'tts', 'kokoro-multi-lang-v1_1'),
        join(cacheBase, 'tts', 'kokoro-int8-multi-lang-v1_1'),
      ].filter(Boolean);

  const pythonBin = pythonCandidates.find(p => existsSync(p)) ?? null;
  const modelDir = modelCandidates.find(d => isKokoroModelDirValid(d)) ?? null;
  const helperExists = existsSync(KOKORO_HELPER_PATH);
  const available = Boolean(pythonBin && modelDir && helperExists);

  return {
    available,
    pythonBin,
    modelDir,
    helperPath: KOKORO_HELPER_PATH,
  };
}

export function synthesizeKokoroOnnxWav(text, { language, voice, rateFactor = 1.0, kokoroPython, kokoroModelDir } = {}) {
  const cfg = resolveKokoroConfig({ kokoroPython, kokoroModelDir });
  if (!cfg.available) {
    throw audioAssetError(
      'C2V_AUDIO_TTS_UNAVAILABLE',
      'Offline Kokoro ONNX TTS is not installed (run scripts/setup-kokoro-tts.sh or set C2V_TTS_PYTHON & C2V_TTS_KOKORO_DIR)',
      { pythonBin: cfg.pythonBin, modelDir: cfg.modelDir }
    );
  }
  const lang = language || detectTextLanguage(text);
  const speed = Math.max(0.7, Math.min(1.5, Number(rateFactor) || 1.0));
  const tmp = mkdtempSync(join(tmpdir(), 'c2v-kokoro-'));
  try {
    const rawWavPath = join(tmp, 'kokoro_raw.wav');
    const wavPath = join(tmp, 'kokoro_48k_stereo.wav');
    const args = [
      cfg.helperPath,
      '--model-dir', cfg.modelDir,
      '--text', text,
      '--out', rawWavPath,
      '--language', lang,
      '--speed', String(speed),
    ];
    if (voice !== undefined && voice !== null && String(voice).trim() !== '') {
      args.push('--voice', String(voice));
    }
    const stdout = execFileSync(cfg.pythonBin, args, {
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 2 * 1024 * 1024,
    });
    let meta = {};
    try {
      const lastLine = stdout.trim().split('\n').filter(Boolean).at(-1) || '{}';
      meta = JSON.parse(lastLine);
    } catch {
      meta = {};
    }
    transcodeToCanonicalWav(rawWavPath, wavPath);
    return {
      wav: readFileSync(wavPath),
      provenance: {
        provider: 'kokoro_onnx',
        version: AUDIO_ASSET_VERSION,
        sherpaVersion: meta.sherpaVersion ?? null,
        modelFile: meta.modelFile ?? null,
        modelDir: meta.modelDir ?? null,
        voice: meta.voice ?? voice ?? null,
        sid: meta.sid ?? null,
        lexiconMode: meta.lexiconMode ?? null,
        ruleFstsUsed: Array.isArray(meta.ruleFstsUsed) ? meta.ruleFstsUsed : [],
        language: lang,
        rateFactor: speed,
      },
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ============================================================================
// Canonical WAV Measurement (ffprobe exact ticks + PCM RMS & onset/offset)
// ============================================================================
export function measureCanonicalWav(wavPathOrBuf, fps) {
  let tmp = null;
  let wavPath = null;
  let buf = null;
  try {
    if (Buffer.isBuffer(wavPathOrBuf)) {
      buf = wavPathOrBuf;
      tmp = mkdtempSync(join(tmpdir(), 'c2v-wav-measure-'));
      wavPath = join(tmp, 'sample.wav');
      writeFileSync(wavPath, buf);
    } else {
      wavPath = wavPathOrBuf;
      buf = readFileSync(wavPath);
    }
    const sha256 = digest(buf);
    const probe = JSON.parse(execFf('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file,pipe',
      '-select_streams', 'a',
      '-show_entries', 'stream=duration_ts,time_base,sample_rate,channels,codec_name',
      '-of', 'json', wavPath,
    ], { encoding: 'utf8', timeout: 15000, maxBuffer: 256 * 1024 }));
    const s = probe?.streams?.[0];
    if (!s || probe.streams.length !== 1 || !Number.isSafeInteger(s.duration_ts) || s.duration_ts <= 0 ||
        !/^([1-9]\d*)\/([1-9]\d*)$/.test(s.time_base) ||
        Number(s.sample_rate) !== CANONICAL_SAMPLE_RATE || Number(s.channels) !== CANONICAL_CHANNELS || s.codec_name !== 'pcm_s16le') {
      throw audioAssetError('C2V_AUDIO_PROBE_FAILED', 'Canonical WAV failed ffprobe verification', { stream: s ?? null });
    }
    const pcm = decodeWavPcm16(buf);
    const blk = Math.round(0.005 * pcm.sampleRate); // 5ms = 240 samples
    const blockCount = Math.floor(pcm.frames / blk);
    const blockRms = new Float64Array(blockCount);
    let peakLin = 0;
    for (let i = 0; i < pcm.frames; i++) {
      const m = Math.max(Math.abs(pcm.left[i]), Math.abs(pcm.right[i]));
      if (m > peakLin) peakLin = m;
    }
    let maxBlockRms = 0;
    for (let b = 0; b < blockCount; b++) {
      let sq = 0;
      const off = b * blk;
      for (let j = 0; j < blk; j++) {
        const m = 0.5 * (pcm.left[off + j] + pcm.right[off + j]);
        sq += m * m;
      }
      const r = Math.sqrt(sq / blk);
      blockRms[b] = r;
      if (r > maxBlockRms) maxBlockRms = r;
    }
    const toDbfs = (lin) => lin <= 1e-9 ? -120 : +(20 * Math.log10(lin)).toFixed(2);
    const peakDbfs = toDbfs(peakLin);
    const activeGateLin = Math.pow(10, -45 / 20); // -45 dBFS
    let activeSqSum = 0, activeCount = 0;
    for (let b = 0; b < blockCount; b++) {
      if (blockRms[b] >= activeGateLin) {
        activeSqSum += blockRms[b] * blockRms[b];
        activeCount++;
      }
    }
    const activeRmsLin = activeCount > 0 ? Math.sqrt(activeSqSum / activeCount) : 0;
    const activeRmsDbfs = toDbfs(activeRmsLin);

    // Onset/offset: >= max(-45 dBFS, peakBlock - 28 dB) sustained for >= 2 consecutive 5ms blocks
    const peakBlockDbfs = toDbfs(maxBlockRms);
    const threshLin = Math.pow(10, Math.max(-45, peakBlockDbfs - 28) / 20);
    let onsetBlock = 0;
    let offsetBlock = Math.max(0, blockCount - 1);
    for (let b = 0; b + 1 < blockCount; b++) {
      if (blockRms[b] >= threshLin && blockRms[b + 1] >= threshLin) { onsetBlock = b; break; }
    }
    for (let b = blockCount - 1; b >= 1; b--) {
      if (blockRms[b] >= threshLin && blockRms[b - 1] >= threshLin) { offsetBlock = b; break; }
    }
    const [num, den] = s.time_base.split('/').map(Number);
    const durationSec = (s.duration_ts * num) / den;
    const durationFrames = Math.max(1, Math.ceil(durationSec * fps));
    const onsetFrame = Math.min(durationFrames - 1, Math.floor((onsetBlock * 0.005) * fps));
    const offsetFrame = Math.min(durationFrames - 1, Math.floor((offsetBlock * 0.005) * fps));

    return {
      sha256,
      bytes: buf.length,
      ticks: s.duration_ts,
      time_base: s.time_base,
      sampleRate: CANONICAL_SAMPLE_RATE,
      channels: CANONICAL_CHANNELS,
      durationSec: +durationSec.toFixed(6),
      durationFrames,
      peakDbfs,
      activeRmsDbfs,
      onsetFrame,
      offsetFrame,
    };
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

export function resolvePresetForCue(cue) {
  const kind = String(cue?.kind ?? 'pop').toLowerCase().trim();
  if (SFX_KIND_TO_PRESET[kind]) return SFX_KIND_TO_PRESET[kind];
  for (const [k, v] of Object.entries(SFX_KIND_TO_PRESET)) {
    if (kind.includes(k)) return v;
  }
  return 'pop';
}

export function resolvePresetForBgm(bgm) {
  const style = String(bgm?.style ?? 'warm_pad').toLowerCase().trim();
  for (const [k, v] of Object.entries(BGM_STYLE_TO_PRESET)) {
    if (style.includes(k)) return v;
  }
  return 'warm_pad';
}

// ============================================================================
// Phase 1 Entry Point: resolveAudioManifest
// ============================================================================
// ============================================================================
// Pure-Node Deterministic Acoustic Word Aligner (Phase-1 Frozen Word Timestamps)
// Never pollutes rigPlan.events (avoids V1-Temporal flicker-exemption blindspot).
// ============================================================================
function tokenizeNarrationWords(text) {
  const clean = String(text ?? '').trim();
  if (!clean) return [];
  const rawTokens = clean.match(/[\u4e00-\u9fff]+|[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*|[.,;:!?—–]/g) ?? [];
  const tokens = [];
  for (const tok of rawTokens) {
    if (/^[.,;:!?—–]$/.test(tok)) {
      if (tokens.length > 0) {
        tokens[tokens.length - 1].text += tok;
        tokens[tokens.length - 1].pauseWeight += /[.!?]/.test(tok) ? 2.4 : 1.3;
      }
      continue;
    }
    if (/^[\u4e00-\u9fff]+$/.test(tok)) {
      for (const ch of tok) {
        tokens.push({ text: ch, weight: 1.4, pauseWeight: 0 });
      }
    } else {
      const sylEst = Math.max(1, (tok.toLowerCase().match(/[aeiouy]+/g) || []).length);
      const lenBoost = Math.max(0.7, Math.min(3.2, tok.length * 0.24 + sylEst * 0.45));
      tokens.push({ text: tok, weight: lenBoost, pauseWeight: 0 });
    }
  }
  return tokens;
}

export function alignNarrationWords(wavBuf, text, fps, masterIn = 0) {
  const tokens = tokenizeNarrationWords(text);
  if (tokens.length === 0) return [];
  const pcm = decodeWavPcm16(wavBuf);
  const sr = pcm.sampleRate;
  const totalSamples = pcm.frames;
  if (totalSamples <= 0) return [];

  // 10ms RMS energy profile to isolate real speech span [sStart, sEnd]
  const hop = Math.max(1, Math.round(sr * 0.010));
  const bins = Math.max(1, Math.ceil(totalSamples / hop));
  const rms = new Float64Array(bins);
  let maxRms = 0;
  for (let b = 0; b < bins; b++) {
    const a = b * hop;
    const z = Math.min(totalSamples, a + hop);
    let sq = 0;
    for (let i = a; i < z; i++) {
      const m = 0.5 * (pcm.left[i] + pcm.right[i]);
      sq += m * m;
    }
    const r = Math.sqrt(sq / Math.max(1, z - a));
    rms[b] = r;
    if (r > maxRms) maxRms = r;
  }
  const thresh = Math.max(1e-4, maxRms * 0.055);
  let bStart = 0;
  while (bStart < bins - 1 && rms[bStart] < thresh) bStart++;
  let bEnd = bins - 1;
  while (bEnd > bStart && rms[bEnd] < thresh) bEnd--;

  // Cumulative acoustic energy curve over active speech window for natural cadence alignment
  const cumEnergy = new Float64Array(bEnd - bStart + 2);
  for (let b = bStart; b <= bEnd; b++) {
    cumEnergy[b - bStart + 1] = cumEnergy[b - bStart] + Math.max(thresh * 0.25, rms[b]);
  }
  const totalEnergy = cumEnergy[cumEnergy.length - 1] || 1;
  const totalWeight = tokens.reduce((acc, t) => acc + t.weight + t.pauseWeight, 0) || 1;

  const energyFractionToSample = (frac) => {
    const target = Math.max(0, Math.min(1, frac)) * totalEnergy;
    let lo = 0;
    let hi = cumEnergy.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumEnergy[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return Math.min(totalSamples, (bStart + lo) * hop);
  };

  const words = [];
  let accW = 0;
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const f0 = accW / totalWeight;
    const f1 = (accW + tok.weight) / totalWeight;
    accW += tok.weight + tok.pauseWeight;
    const s0 = energyFractionToSample(f0);
    const s1 = Math.max(s0 + Math.round(sr / fps), energyFractionToSample(f1));
    const startSec = +(s0 / sr).toFixed(4);
    const endSec = +(Math.min(totalSamples, s1) / sr).toFixed(4);
    const startFrame = masterIn + Math.floor((s0 / sr) * fps);
    const endFrame = Math.max(startFrame + 1, masterIn + Math.ceil((Math.min(totalSamples, s1) / sr) * fps));
    words.push({
      index: idx,
      text: tok.text,
      startFrame,
      endFrame,
      startSec,
      endSec,
    });
  }
  return words;
}

export function resolveAudioManifest(brief, storyboard, options = {}) {
    const {
      assetsRootDir = null,
      providers = {},
      ttsMode = null, // null = auto (kokoro_onnx if installed -> macos_say on darwin -> mock_speech_tone), or explicit 'kokoro_onnx' | 'macos_say' | 'mock_speech_tone'
      kokoroPython = null,
      kokoroModelDir = null,
      foleyDir = process.env.C2V_FOLEY_DIR || null,
    } = options;

  const { fps, frame_count: frames } = brief.delivery;
  if (!Number.isInteger(frames) || frames <= 0 || !Number.isInteger(fps) || fps <= 0) {
    throw audioAssetError('C2V_AUDIO_INPUT', 'Fixed integer frame_count and fps are required for audio resolution');
  }
  const totalSec = frames / fps;
  if (totalSec > MAX_AUDIO_DURATION_S) {
    throw audioAssetError('C2V_AUDIO_DURATION_LIMIT', `Audio pipeline v0.1 supports up to ${MAX_AUDIO_DURATION_S}s (got ${totalSec.toFixed(2)}s)`);
  }

  const frozenBriefAssetPaths = new Set((brief.assets ?? []).map(a => a.path));
  const assets = {};
  const assetBuffers = {};
  const narrationSchedule = [];

  function registerCanonicalAsset(assetId, wavBuf, provenance) {
    const measured = measureCanonicalWav(wavBuf, fps);
    const shortSha = measured.sha256.slice(0, 8);
    const relPath = `audio/src-${assetId}-${shortSha}.wav`;
    const publicRelPath = `public/${relPath}`;
    if (frozenBriefAssetPaths.has(relPath) || frozenBriefAssetPaths.has(publicRelPath)) {
      throw audioAssetError('C2V_AUDIO_ASSET_COLLISION', `Generated audio path collides with frozen brief asset: ${relPath}`);
    }
    assetBuffers[publicRelPath] = wavBuf;
    assets[assetId] = {
      id: assetId,
      source: relPath,
      publicPath: publicRelPath,
      ...measured,
      provenance,
    };
    return assets[assetId];
  }

  function loadAndTranscodeFileAsset(assetRelPath) {
    if (!safeAssetPath(assetRelPath)) {
      throw audioAssetError('C2V_AUDIO_ASSET_PATH', `Unsafe audio asset path: ${assetRelPath}`);
    }
    if (!assetsRootDir) {
      throw audioAssetError('C2V_AUDIO_ASSET_MISSING', `assetsRootDir required to load file asset: ${assetRelPath}`);
    }
    const full = resolve(assetsRootDir, assetRelPath);
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw audioAssetError('C2V_AUDIO_ASSET_MISSING', `Audio asset not found: ${full}`);
    }
    const rawSha = digest(readFileSync(full));
    const tmp = mkdtempSync(join(tmpdir(), 'c2v-transcode-'));
    try {
      const dst = join(tmp, 'canonical.wav');
      transcodeToCanonicalWav(full, dst);
      return {
        wav: readFileSync(dst),
        provenance: { provider: 'file', version: AUDIO_ASSET_VERSION, originalPath: assetRelPath, originalSha256: rawSha },
      };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  function synthesizeNarration(narration, rateFactor = 1.0) {
    if (narration.asset) {
      return loadAndTranscodeFileAsset(narration.asset);
    }
    if (typeof providers.tts === 'function') {
      const tmp = mkdtempSync(join(tmpdir(), 'c2v-tts-custom-'));
      try {
        const rawOut = join(tmp, 'custom_tts.wav');
        const meta = providers.tts({ ...narration, rateFactor }, rawOut) || {};
        const canonicalOut = join(tmp, 'canonical.wav');
        transcodeToCanonicalWav(rawOut, canonicalOut);
        return {
          wav: readFileSync(canonicalOut),
          provenance: { provider: meta.provider || 'custom_tts', version: meta.version || 'custom', voice: meta.voice ?? narration.speaker ?? null, rateFactor, textHash: digest(narration.text) },
        };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    const kokoroCfg = resolveKokoroConfig({ kokoroPython, kokoroModelDir });
    const mode =
      ttsMode ??
      (kokoroCfg.available
        ? 'kokoro_onnx'
        : process.platform === 'darwin' && existsSync('/usr/bin/say')
          ? 'macos_say'
          : 'mock_speech_tone');
    if (mode === 'kokoro_onnx') {
      const res = synthesizeKokoroOnnxWav(narration.text, {
        language: narration.language,
        voice: narration.voice,
        rateFactor,
        kokoroPython,
        kokoroModelDir,
      });
      res.provenance.textHash = digest(narration.text);
      return res;
    }
    if (mode === 'macos_say') {
      const res = synthesizeMacOsSayWav(narration.text, {
        language: narration.language,
        voice: narration.voice,
        rateFactor,
      });
      res.provenance.textHash = digest(narration.text);
      return res;
    }
    if (mode === 'mock_speech_tone') {
      const wav = synthesizeMockSpeech(narration.text, { rateFactor });
      return {
        wav,
        provenance: { provider: 'mock_speech_tone', version: AUDIO_ASSET_VERSION, rateFactor, textHash: digest(narration.text) },
      };
    }
    throw audioAssetError('C2V_AUDIO_TTS_UNAVAILABLE', `Unsupported TTS mode: ${mode}`);
  }

  // 1. Resolve per-beat narrations and enforce fixed_frame_count timing
  let prevNarrationEnd = 0;
  for (const beat of storyboard.beats ?? []) {
    const nar = beat.narration;
    if (!nar) continue;
    if (nar.id.length > 54) {
      throw audioAssetError('C2V_AUDIO_ID_TOO_LONG', `Narration id "${nar.id}" exceeds 54-char limit for aud_<id>_onset`);
    }
    const padBefore = nar.padBeforeFrames ?? 0;
    const padAfter = Math.max(1, nar.padAfterFrames ?? 1);
    const masterIn = beat.start + padBefore;
    const maxEnd = Math.min(frames - 1, beat.end - padAfter);
    const availFrames = maxEnd - masterIn + 1;
    if (availFrames <= 0) {
      throw audioAssetError('C2V_AUDIO_OVERFLOW', `Beat "${beat.id}" has no room for narration "${nar.id}"`, { beat: beat.id, masterIn, maxEnd });
    }
    if (masterIn < prevNarrationEnd) {
      throw audioAssetError('C2V_AUDIO_OVERLAP', `Narration "${nar.id}" starts at frame ${masterIn} before previous narration ends at ${prevNarrationEnd}`, { id: nar.id, masterIn, prevNarrationEnd });
    }

    let synthRes = synthesizeNarration(nar, 1.0);
    let measured = measureCanonicalWav(synthRes.wav, fps);

    // Bounded deterministic TTS speed retry (only for generated TTS, never external file assets)
    if (measured.durationFrames > availFrames && !nar.asset) {
      const neededRate = Math.min(1.25, Math.max(1.05, +(measured.durationFrames / availFrames * 1.04).toFixed(3)));
      if (neededRate <= 1.25) {
        synthRes = synthesizeNarration(nar, neededRate);
        measured = measureCanonicalWav(synthRes.wav, fps);
      }
    }

    if (measured.durationFrames > availFrames) {
      throw audioAssetError(
        'C2V_AUDIO_OVERFLOW',
        `Narration "${nar.id}" (${measured.durationFrames}f / ${measured.durationSec.toFixed(2)}s) exceeds beat "${beat.id}" window (${availFrames}f available)`,
        { id: nar.id, beat: beat.id, durationFrames: measured.durationFrames, availableFrames: availFrames }
      );
    }

    const assetId = `nar_${nar.id}`;
    const entry = registerCanonicalAsset(assetId, synthRes.wav, synthRes.provenance);
    const masterOut = masterIn + entry.durationFrames; // exclusive
    const lastSoundingFrame = Math.min(frames - 1, masterOut - 1);
    const onsetMasterFrame = Math.min(lastSoundingFrame, masterIn + entry.onsetFrame);
    prevNarrationEnd = masterOut;

    const words =
      typeof providers.wordAligner === 'function'
        ? providers.wordAligner(synthRes.wav, nar.text, fps, masterIn)
        : alignNarrationWords(synthRes.wav, nar.text, fps, masterIn);

    narrationSchedule.push({
      id: nar.id,
      beatId: beat.id,
      assetId,
      speaker: nar.speaker ?? 'narrator',
      text: nar.text,
      masterIn,
      masterOut,
      onsetFrame: onsetMasterFrame,
      endFrame: lastSoundingFrame, // strictly < frames so bindAudioEvents satisfies compileRig at < frames
      words,
    });
  }

  // 2. Resolve optional BGM asset
  const bgmSpec = storyboard.audio?.bgm;
  let bgmAssetId = null;
  if (bgmSpec) {
    bgmAssetId = 'bgm_main';
    let bgmRes;
    if (bgmSpec.asset) {
      bgmRes = loadAndTranscodeFileAsset(bgmSpec.asset);
    } else if (typeof providers.bgm === 'function') {
      const tmp = mkdtempSync(join(tmpdir(), 'c2v-bgm-custom-'));
      try {
        const rawOut = join(tmp, 'bgm.wav');
        const meta = providers.bgm(bgmSpec, rawOut) || {};
        const canonicalOut = join(tmp, 'canonical.wav');
        transcodeToCanonicalWav(rawOut, canonicalOut);
        bgmRes = { wav: readFileSync(canonicalOut), provenance: { provider: meta.provider || 'custom_bgm', version: meta.version || 'custom', style: bgmSpec.style } };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    } else {
      const preset = resolvePresetForBgm(bgmSpec);
      const loopDur = Math.min(totalSec, preset === 'minimal_pulse' ? 4.0 : 6.0);
      bgmRes = {
        wav: synthesizePreset(preset, { durationSec: loopDur, seed: `${brief.task_id || 'clip'}:bgm:${preset}` }),
        provenance: { provider: 'synth', version: AUDIO_ASSET_VERSION, preset, durationSec: loopDur },
      };
    }
    registerCanonicalAsset(bgmAssetId, bgmRes.wav, bgmRes.provenance);
  }

  // 3. Resolve SFX cues
  for (const cue of storyboard.audio?.cues ?? []) {
    const assetId = `sfx_${cue.id}`;
    let sfxRes;
    if (cue.asset) {
      sfxRes = loadAndTranscodeFileAsset(cue.asset);
    } else if (typeof providers.sfx === 'function') {
      const tmp = mkdtempSync(join(tmpdir(), 'c2v-sfx-custom-'));
      try {
        const rawOut = join(tmp, 'sfx.wav');
        const meta = providers.sfx(cue, rawOut) || {};
        const canonicalOut = join(tmp, 'canonical.wav');
        transcodeToCanonicalWav(rawOut, canonicalOut);
        sfxRes = { wav: readFileSync(canonicalOut), provenance: { provider: meta.provider || 'custom_sfx', version: meta.version || 'custom', kind: cue.kind } };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    } else {
      const preset = resolvePresetForCue(cue);
      const localPackFile = foleyDir
        ? [`${preset}.wav`, `${preset.replace(/^studio_/, '')}.wav`]
            .map(name => join(foleyDir, name))
            .find(p => existsSync(p))
        : null;
      if (localPackFile) {
        const tmp = mkdtempSync(join(tmpdir(), 'c2v-foley-pack-'));
        try {
          const canonicalOut = join(tmp, 'canonical.wav');
          transcodeToCanonicalWav(localPackFile, canonicalOut);
          sfxRes = {
            wav: readFileSync(canonicalOut),
            provenance: { provider: 'foley_pack', version: AUDIO_ASSET_VERSION, preset, file: localPackFile, kind: cue.kind },
          };
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      } else {
        sfxRes = {
          wav: synthesizePreset(preset, { seed: `${brief.task_id || 'clip'}:${cue.id}:${preset}` }),
          provenance: { provider: 'synth', version: AUDIO_ASSET_VERSION, preset, kind: cue.kind },
        };
      }
    }
    registerCanonicalAsset(assetId, sfxRes.wav, sfxRes.provenance);
  }

  const manifest = {
    version: 'rig-audio-manifest-v1',
    fps,
    frames,
    sampleRate: CANONICAL_SAMPLE_RATE,
    channels: CANONICAL_CHANNELS,
    runtime: { node: process.versions.node, v8: process.versions.v8 },
    bgmAssetId,
    assets,
    narrationSchedule,
  };

  return { manifest, assetBuffers };
}
