// Unified FFmpeg / FFprobe binary resolver.
// Locates C2V_FFMPEG / C2V_FFPROBE, Remotion's bundled compositor binaries (injecting
// platform-specific shared library path strictly into child env, never global process.env),
// or falls back to system PATH.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const COMPOSITOR_CANDIDATES = [
  `${process.platform}-${process.arch}`,
  `${process.platform}-${process.arch}-gnu`,
  `${process.platform}-${process.arch}-musl`,
  `${process.platform}-${process.arch}-msvc`,
];

function libPathEnvForDir(dir) {
  const hasSharedLibs =
    existsSync(join(dir, 'libavdevice.dylib')) ||
    existsSync(join(dir, 'libavformat.dylib')) ||
    existsSync(join(dir, 'libavcodec.dylib')) ||
    existsSync(join(dir, 'libavdevice.so')) ||
    existsSync(join(dir, 'libavformat.so'));
  if (!hasSharedLibs) return null;
  if (process.platform === 'darwin') {
    const prev = process.env.DYLD_LIBRARY_PATH;
    return { DYLD_LIBRARY_PATH: prev ? `${dir}:${prev}` : dir };
  }
  if (process.platform === 'linux') {
    const prev = process.env.LD_LIBRARY_PATH;
    return { LD_LIBRARY_PATH: prev ? `${dir}:${prev}` : dir };
  }
  return null;
}

export function resolveFfBinary(tool) {
  if (tool !== 'ffmpeg' && tool !== 'ffprobe') {
    throw new Error(`Unsupported FF binary: ${tool}`);
  }
  const envKey = tool === 'ffmpeg' ? 'C2V_FFMPEG' : 'C2V_FFPROBE';
  const override = process.env[envKey];
  if (override && override.trim()) {
    const bin = override.trim();
    const dir = dirname(bin);
    const libEnv = existsSync(bin) ? libPathEnvForDir(dir) : null;
    return {
      bin,
      dir: libEnv ? dir : null,
      env: libEnv ? { ...process.env, ...libEnv } : { ...process.env },
      source: 'env',
    };
  }

  const exe = process.platform === 'win32' ? `${tool}.exe` : tool;
  for (const suffix of COMPOSITOR_CANDIDATES) {
    const dir = join(REPO_ROOT, 'node_modules', '@remotion', `compositor-${suffix}`);
    const bin = join(dir, exe);
    if (existsSync(bin)) {
      const libEnv = libPathEnvForDir(dir);
      return {
        bin,
        dir,
        env: libEnv ? { ...process.env, ...libEnv } : { ...process.env },
        source: 'remotion-bundled',
      };
    }
  }

  return {
    bin: exe,
    dir: null,
    env: { ...process.env },
    source: 'path',
  };
}

export function execFf(tool, args, options = {}) {
  const resolved = resolveFfBinary(tool);
  const env = options.env ? { ...resolved.env, ...options.env } : resolved.env;
  return execFileSync(resolved.bin, args, { ...options, env });
}
