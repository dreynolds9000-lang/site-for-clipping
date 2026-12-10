// yt-dlp lets people clip a YouTube link instead of uploading a file.
// Fetch the standalone binary once into bin/, and point yt-dlp at the ffmpeg
// that the app already uses, so it can merge picture and sound.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin');
const TARGET = path.join(BIN, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

function assetName() {
  if (process.env.YTDLP_ASSET) return process.env.YTDLP_ASSET;
  if (process.platform === 'darwin') return 'yt-dlp_macos';
  if (process.platform === 'win32') return 'yt-dlp.exe';
  return process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
}

async function download() {
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${assetName()}`;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GitHub said HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length < 1_000_000) throw new Error('the download looks too small');
  fs.mkdirSync(BIN, { recursive: true });
  fs.writeFileSync(TARGET, bytes);
  if (process.platform !== 'win32') fs.chmodSync(TARGET, 0o755);
}

function link(name, target) {
  const linkPath = path.join(BIN, name);
  try {
    if (fs.existsSync(linkPath) || !target || !fs.existsSync(target)) return;
    fs.symlinkSync(target, linkPath);
  } catch {
    // A read-only bin/ is fine: youtube.mjs then falls back to ffmpeg's own folder.
  }
}

function resolveBinary(pkg, pick) {
  try {
    const mod = require(pkg);
    return pick(mod);
  } catch {
    return null;
  }
}

try {
  if (fs.existsSync(TARGET) && !process.env.FORCE_YTDLP_DOWNLOAD) {
    console.log('[clipper] yt-dlp: ready');
  } else {
    console.log('[clipper] yt-dlp: downloading…');
    await download();
    console.log('[clipper] yt-dlp: ready');
  }
  const ffmpeg = resolveBinary('ffmpeg-static', (m) => (typeof m === 'string' ? m : m?.default ?? m?.path));
  const ffprobe = resolveBinary('ffprobe-static', (m) => m?.path);
  link(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg', ffmpeg);
  link(process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe', ffprobe);
} catch (err) {
  console.warn(`[clipper] yt-dlp: not installed (${err.message}). YouTube links will be off.`);
}
