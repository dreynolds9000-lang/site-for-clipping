import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const require = createRequire(import.meta.url);

function resolveBinary(moduleName, pick, fallback) {
  try {
    const mod = require(moduleName);
    const bin = pick(mod);
    if (bin && existsSync(bin)) return bin;
  } catch {
    // module not installed; fall through to PATH
  }
  return fallback;
}

export const ffmpegPath =
  process.env.FFMPEG_PATH ||
  resolveBinary('ffmpeg-static', (m) => (typeof m === 'string' ? m : m?.default ?? m?.path), 'ffmpeg');

export const ffprobePath =
  process.env.FFPROBE_PATH || resolveBinary('ffprobe-static', (m) => m?.path, 'ffprobe');

/**
 * Run a binary with an argument array (never a shell string) and resolve when it exits 0.
 */
export function run(bin, args, { onStderr } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (onStderr) onStderr(String(d));
      // Keep memory bounded on very chatty runs.
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const err = new Error(`${bin.split('/').pop()} exited with code ${code}`);
        err.stderr = stderr;
        reject(err);
      }
    });
  });
}

export async function probeMedia(file) {
  const { stdout } = await run(ffprobePath, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    file,
  ]);
  const data = JSON.parse(stdout || '{}');
  const streams = data.streams || [];
  const video = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audio = streams.find((s) => s.codec_type === 'audio');
  const duration = Number(data.format?.duration) || Number(video?.duration) || 0;

  let fps = 30;
  const rate = video?.avg_frame_rate || video?.r_frame_rate;
  if (rate && rate !== '0/0') {
    const [num, den] = rate.split('/').map(Number);
    if (num && den) fps = Math.min(120, Math.max(1, num / den));
  }

  return {
    duration,
    width: Number(video?.width) || 0,
    height: Number(video?.height) || 0,
    fps,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
  };
}
