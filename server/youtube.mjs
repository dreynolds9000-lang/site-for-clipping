/**
 * YouTube links: fetch the video on the server so people can clip without
 * downloading the file first.
 *
 * This uses yt-dlp (bin/yt-dlp, installed by scripts/ensure-ytdlp.mjs). Set
 * YTDLP_PATH to use another copy, and YTDLP_COOKIES_FILE when YouTube asks the
 * server to prove it is not a robot (common on data-centre addresses).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ffmpegPath } from './ffmpeg.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BUNDLED = path.join(ROOT, 'bin', 'yt-dlp');
const HELPER_DIR = path.join(ROOT, 'bin');

const env = (name) => String(process.env[name] || '').trim();

export function ytDlpPath() {
  return env('YTDLP_PATH') || (fs.existsSync(BUNDLED) ? BUNDLED : 'yt-dlp');
}

export function ytDlpAvailable() {
  const bin = ytDlpPath();
  return bin.includes(path.sep) ? fs.existsSync(bin) : true;
}

const HOST_RE = /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Accept watch?v=, youtu.be/, /shorts/, /live/ and /embed/ links. */
export function parseYouTubeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (!HOST_RE.test(url.hostname)) return null;

  let id = '';
  if (/youtu\.be$/i.test(url.hostname)) {
    id = url.pathname.split('/')[1] || '';
  } else if (url.searchParams.get('v')) {
    id = url.searchParams.get('v');
  } else {
    const match = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
    if (match) id = match[1];
  }
  if (!ID_RE.test(id)) return null;
  return { id, url: `https://www.youtube.com/watch?v=${id}` };
}

function friendlyError(raw) {
  const text = String(raw || '');
  if (/not a bot|Sign in to confirm|cookies/i.test(text)) {
    // Detail goes to the server log; visitors get a plain sentence.
    return 'YouTube blocked this download from our server. Try again later, or upload the video file instead.';
  }
  if (/Private video|Video unavailable|no longer available|has been removed/i.test(text)) {
    return 'That video is private or no longer available.';
  }
  if (/members-only|age-restricted|confirm your age|Sign in/i.test(text)) {
    return 'That video needs a signed-in YouTube account.';
  }
  if (/Unsupported URL|is not a valid URL|Unable to extract/i.test(text)) {
    return 'That link is not a YouTube video link.';
  }
  const line = text.split('\n').find((row) => /ERROR/i.test(row)) || text.split('\n')[0] || '';
  return `YouTube download failed. ${line.replace(/^ERROR:\s*/i, '').slice(0, 200)}`.trim();
}

function ytDlpError(raw) {
  const err = new Error(friendlyError(raw));
  err.status = 400;
  err.raw = String(raw || '');
  return err;
}

function commonArgs() {
  const args = ['--no-playlist', '--no-warnings', '--newline', '--no-color'];
  // YouTube needs a JavaScript runtime to build the format list. Node is
  // already on the server, so use it instead of requiring Deno.
  if (!env('YTDLP_NO_JS_RUNTIME')) args.push('--js-runtimes', env('YTDLP_JS_RUNTIME') || 'node');
  const cookies = env('YTDLP_COOKIES_FILE');
  if (cookies) args.push('--cookies', cookies);
  return args;
}

function ffmpegLocation() {
  // bin/ holds symlinks made by ensure-ytdlp.mjs so yt-dlp finds ffmpeg + ffprobe.
  if (fs.existsSync(path.join(HELPER_DIR, 'ffmpeg'))) return HELPER_DIR;
  return path.dirname(ffmpegPath);
}

function runYtDlp(args, { timeoutMs = 120000, onLine } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ytDlpPath(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(ytDlpError(err.message));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, ytDlpError('The download took too long, so it was stopped.'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
      if (onLine) for (const line of String(chunk).split('\n')) onLine(line);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 40_000) stderr = stderr.slice(-20_000);
    });
    child.on('error', (err) => finish(reject, ytDlpError(err.message)));
    child.on('close', (code) => {
      if (code === 0) finish(resolve, { stdout, stderr });
      else finish(reject, ytDlpError(stderr || stdout));
    });
  });
}

/** Title and length, before any download starts. */
export async function probeYouTube(url) {
  const { stdout } = await runYtDlp([...commonArgs(), '--skip-download', '-J', url], { timeoutMs: 90000 });
  let info;
  try {
    info = JSON.parse(stdout.slice(stdout.indexOf('{')));
  } catch {
    throw ytDlpError('YouTube sent an answer the server could not read.');
  }
  return {
    title: String(info.title || 'YouTube video').slice(0, 160),
    duration: Number(info.duration) || 0,
    isLive: info.is_live === true || info.live_status === 'is_live',
  };
}

/** Download the best picture up to maxHeight, merged into one MP4. */
export async function downloadYouTube(url, { dir, maxHeight = 1080, maxBytes, onProgress }) {
  const height = Math.max(360, Math.min(2160, Number(maxHeight) || 1080));
  const format = [
    `bv*[height<=${height}][vcodec^=avc1]+ba[ext=m4a]`,
    `bv*[height<=${height}]+ba`,
    `b[height<=${height}]`,
    'b',
  ].join('/');

  const args = [
    ...commonArgs(),
    '-f', format,
    '--merge-output-format', 'mp4',
    '--ffmpeg-location', ffmpegLocation(),
    '--retries', '3',
    '--fragment-retries', '3',
    '--socket-timeout', '20',
    '-o', path.join(dir, 'source.%(ext)s'),
  ];
  if (maxBytes) args.push('--max-filesize', String(maxBytes));
  args.push(url);

  await runYtDlp(args, {
    timeoutMs: 30 * 60 * 1000,
    onLine: (line) => {
      const match = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line);
      if (match && onProgress) onProgress(Number(match[1]));
    },
  });

  const name = fs.readdirSync(dir).find((entry) => entry.startsWith('source.') && !entry.endsWith('.part'));
  if (!name) throw ytDlpError('YouTube sent no video file.');
  const file = path.join(dir, name);
  return { file, ext: path.extname(file).toLowerCase(), size: fs.statSync(file).size };
}
