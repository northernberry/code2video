// Code2Video v5 — Media utilities built on Remotion's bundled ffmpeg/ffprobe
// Zero external system binary assumptions; fast full-frame raw decoding for O(N) L-infinity verification.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '../..');

export function resolveMediaTools() {
  const remotionDir = join(REPO_ROOT, 'node_modules', '@remotion');
  if (existsSync(remotionDir)) {
    const prefix = `compositor-${process.platform}-${process.arch}`;
    const candidates = readdirSync(remotionDir).filter((d) => d.startsWith(prefix) || d.startsWith('compositor-'));
    // Prefer exact platform-arch match first
    candidates.sort((a, b) => (a.startsWith(prefix) ? 0 : 1) - (b.startsWith(prefix) ? 0 : 1));
    for (const dirName of candidates) {
      const compositorDir = join(remotionDir, dirName);
      const bundledFfmpeg = join(compositorDir, 'ffmpeg');
      const bundledFfprobe = join(compositorDir, 'ffprobe');
      if (existsSync(bundledFfmpeg) && existsSync(bundledFfprobe)) {
        const existingDyld = process.env.DYLD_LIBRARY_PATH || '';
        const existingLd = process.env.LD_LIBRARY_PATH || '';
        const env = {
          ...process.env,
          DYLD_LIBRARY_PATH: existingDyld ? `${compositorDir}:${existingDyld}` : compositorDir,
          LD_LIBRARY_PATH: existingLd ? `${compositorDir}:${existingLd}` : compositorDir,
        };
        return { ffmpeg: bundledFfmpeg, ffprobe: bundledFfprobe, env };
      }
    }
  }
  return {
    ffmpeg: process.env.C2V_FFMPEG || 'ffmpeg',
    ffprobe: process.env.C2V_FFPROBE || 'ffprobe',
    env: process.env,
  };
}

export function probeVideo(mediaPath) {
  const { ffprobe, env } = resolveMediaTools();
  const raw = execFileSync(
    ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', mediaPath],
    { env, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }
  );
  const parsed = JSON.parse(raw);
  const vStream = (parsed.streams || []).find((s) => s.codec_type === 'video');
  const aStream = (parsed.streams || []).find((s) => s.codec_type === 'audio');
  let fps = 30;
  if (vStream?.avg_frame_rate && vStream.avg_frame_rate.includes('/')) {
    const [num, den] = vStream.avg_frame_rate.split('/').map(Number);
    if (den > 0 && num > 0) fps = num / den;
  }
  const durationSec = Number(vStream?.duration || parsed.format?.duration || 0);
  const nbFrames = Number(vStream?.nb_frames || 0) || Math.round(durationSec * fps);
  return {
    path: mediaPath,
    width: Number(vStream?.width || 0),
    height: Number(vStream?.height || 0),
    fps,
    durationSec,
    frameCount: nbFrames,
    hasAudio: Boolean(aStream),
    sampleRate: aStream ? Number(aStream.sample_rate || 48000) : 0,
    channels: aStream ? Number(aStream.channels || 0) : 0,
  };
}

/**
 * Decode 100% of frames from an MP4 into a compact raw RGB24 buffer in a single ffmpeg pass.
 * At 160x90, 900 frames is ~38 MB and decodes in <0.4s — zero frames skipped.
 */
export function decodeFullFramesRgb(mp4Path, { width = 160, height = 90 } = {}) {
  const meta = probeVideo(mp4Path);
  const { ffmpeg, env } = resolveMediaTools();
  const res = spawnSync(
    ffmpeg,
    [
      '-v', 'error',
      '-i', mp4Path,
      '-vf', `scale=${width}:${height}:flags=area`,
      '-c:v', 'rawvideo',
      '-pix_fmt', 'rgb24',
      '-f', 'image2pipe',
      '-vsync', '0',
      'pipe:1',
    ],
    { env, maxBuffer: 256 * 1024 * 1024 }
  );
  if (res.status !== 0) {
    const detail = res.error?.message || res.stderr?.toString('utf8') || 'unknown error';
    throw new Error(`ffmpeg decodeFullFramesRgb failed (${res.status}): ${detail}`);
  }
  const frameBytes = width * height * 3;
  const buf = res.stdout;
  const decodedFrames = Math.floor(buf.length / frameBytes);
  return {
    meta,
    width,
    height,
    fps: meta.fps,
    frameCount: decodedFrames,
    frameBytes,
    data: buf,
  };
}

/**
 * Decode audio stream from any MP4/WAV/MP3 into Float32 stereo PCM at target sample rate.
 */
export function decodeAudioPcm(mediaPath, { sampleRate = 48000 } = {}) {
  const { ffmpeg, env } = resolveMediaTools();
  const res = spawnSync(
    ffmpeg,
    [
      '-v', 'error',
      '-i', mediaPath,
      '-vn',
      '-ac', '2',
      '-ar', String(sampleRate),
      '-c:a', 'pcm_s16le',
      '-f', 'wav',
      'pipe:1',
    ],
    { env, maxBuffer: 256 * 1024 * 1024 }
  );
  if (res.status !== 0) {
    const detail = res.error?.message || res.stderr?.toString('utf8') || 'unknown error';
    throw new Error(`ffmpeg decodeAudioPcm failed (${res.status}): ${detail}`);
  }
  const buf = res.stdout;
  let dataStart = 44;
  for (let off = 12; off + 8 <= Math.min(buf.length, 4096); ) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      dataStart = off + 8;
      break;
    }
    off += 8 + sz + (sz % 2);
  }
  if (buf.length <= dataStart) {
    return { left: new Float32Array(0), right: new Float32Array(0), sampleRate, durationSec: 0, numSamples: 0 };
  }
  const pcmBytes = buf.length - dataStart;
  const numSamples = Math.floor(pcmBytes / 4); // 2 channels * 2 bytes (s16le)
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    const o = dataStart + i * 4;
    left[i] = buf.readInt16LE(o) / 32768;
    right[i] = buf.readInt16LE(o + 2) / 32768;
  }
  return {
    left,
    right,
    sampleRate,
    durationSec: numSamples / sampleRate,
    numSamples,
  };
}

/**
 * Encode compact proxy MP4 (with full audio) for Stage-2 full-video review.
 */
export function encodeReviewProxy(mp4Path, outMp4Path, { width = 640, crf = 23 } = {}) {
  mkdirSync(dirname(outMp4Path), { recursive: true });
  const { ffmpeg, env } = resolveMediaTools();
  const res = spawnSync(
    ffmpeg,
    [
      '-y', '-v', 'error',
      '-i', mp4Path,
      '-vf', `scale=${width}:-2`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
      '-movflags', '+faststart',
      outMp4Path,
    ],
    { env, encoding: 'utf8' }
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg encodeReviewProxy failed: ${res.stderr}`);
  }
  return outMp4Path;
}

/**
 * Extract a targeted high-resolution 2-3s micro-clip around a Stage-1 high-risk time window.
 */
export function extractMicroClip(mp4Path, outMp4Path, { startSec, endSec, width = 960, crf = 22 } = {}) {
  mkdirSync(dirname(outMp4Path), { recursive: true });
  const { ffmpeg, env } = resolveMediaTools();
  const s = Math.max(0, Number(startSec || 0));
  const dur = Math.max(0.5, Number(endSec || s + 2.5) - s);
  const res = spawnSync(
    ffmpeg,
    [
      '-y', '-v', 'error',
      '-ss', s.toFixed(3),
      '-i', mp4Path,
      '-t', dur.toFixed(3),
      '-vf', `scale=${width}:-2`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '1',
      '-movflags', '+faststart',
      outMp4Path,
    ],
    { env, encoding: 'utf8' }
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg extractMicroClip failed: ${res.stderr}`);
  }
  return outMp4Path;
}

/**
 * Extract a single PNG frame at exact timestamp for visual witness or diffusion control.
 * Automatically clamps/backs off if seeking past EOF PTS would emit 0 frames.
 */
export function extractStillPng(mp4Path, outPngPath, timeSec) {
  mkdirSync(dirname(outPngPath), { recursive: true });
  const { ffmpeg, env } = resolveMediaTools();
  const tryExtract = (t) => {
    const res = spawnSync(
      ffmpeg,
      [
        '-y', '-v', 'error',
        '-ss', Math.max(0, t).toFixed(3),
        '-i', mp4Path,
        '-frames:v', '1',
        outPngPath,
      ],
      { env, encoding: 'utf8' }
    );
    if (res.status !== 0) {
      throw new Error(`ffmpeg extractStillPng failed: ${res.stderr}`);
    }
    return existsSync(outPngPath);
  };
  const requested = Math.max(0, Number(timeSec || 0));
  if (tryExtract(requested)) return outPngPath;
  if (requested > 0 && tryExtract(Math.max(0, requested - 0.12))) return outPngPath;
  const meta = probeVideo(mp4Path);
  const safeEnd = Math.max(0, (meta.durationSec || 0) - 1.0 / Math.max(1, meta.fps || 30));
  if (tryExtract(safeEnd)) return outPngPath;
  throw new Error(`ffmpeg extractStillPng produced no output file for t=${requested}s (duration=${meta.durationSec}s): ${outPngPath}`);
}
