import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { ffmpegPath, probeMedia, run } from './ffmpeg.mjs';
import { CLIP_COUNT, analyzeHeuristic, overlapRatio, sanitizeClip, scoreVerdict, uniformClips } from './analyze.mjs';
import { aiEnabled, aiInfo, captionCues, pickClipsWithAI, transcribeAudio } from './ai.mjs';
import { buildAssFile, buildWatermarkAss } from './captions.mjs';
import { TOOL_IDS, buildSrt, cappedSize, captionFilter, scriptCues, watermarkFilter } from './tools.mjs';
import { PLANS, getPlan, planPrice } from './plans.mjs';
import { createQuotaStore } from './quota.mjs';
import { createAccounts, isOwnerEmail, ownerEmails, publicUser } from './accounts.mjs';
import { PROVIDERS, authUrlFor, identityFromCode, nameFromAppleUser, oauthInfo } from './oauth.mjs';
import { downloadYouTube, parseYouTubeUrl, probeYouTube, ytDlpAvailable } from './youtube.mjs';
import { mailInfo, sendContactEmail, sendOrderEmail } from './mailer.mjs';
import { createCheckoutSession, stripeInfo, verifyWebhookSignature } from './stripe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_ROOT = process.env.CLIPPER_DATA_DIR || path.join(os.tmpdir(), 'ai-clipper');
const FONTS_DIR = path.join(ROOT, 'assets', 'fonts');
const PORT = Number(process.env.PORT) || 3000;
const MAX_UPLOAD_BYTES = Math.max(1, Number(process.env.MAX_UPLOAD_MB) || 1024) * 1024 * 1024;
const MAX_CONCURRENT = 2;
const ALLOWED_EXT = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi']);

// Minimal .env support so the app works without extra dependencies.
function loadEnvFile() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvFile();

fs.mkdirSync(DATA_ROOT, { recursive: true });

const quota = createQuotaStore({ dataDir: DATA_ROOT });
const accounts = createAccounts({ dataDir: DATA_ROOT });

const jobs = new Map();
const queue = [];
let active = 0;

// Standalone tool runs (captions, watermark, subtitles) live in their own
// queue so a long clip render never blocks a quick clean-up pass.
const toolJobs = new Map();
const toolQueue = [];
let toolActive = 0;
const MAX_TOOL_ACTIVE = 2;

const app = express();
app.disable('x-powered-by');
app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key) cookies[key] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return cookies;
}

function sessionCookieOptions(req, days = 30) {
  const length = Number(days) > 0 ? Number(days) : 30;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: req.secure || proto === 'https',
    maxAge: length * 24 * 60 * 60 * 1000,
  };
}

// Identity: a signed-in account, otherwise an anonymous cookie. Either way
// req.visitorId is the id that owns the plan and this month's usage.
app.use((req, res, next) => {
  const cookies = parseCookies(req.headers.cookie);
  const user = accounts.userForToken(cookies.clipper_sid);

  if (user) {
    req.user = user;
    req.visitorId = user.id;
    // Owner accounts always hold Studio, no matter what changed on disk.
    if (isOwnerEmail(user.email)) quota.pinPlan(user.id, 'studio');
    next();
    return;
  }

  let id = cookies.clipper_uid;
  if (!/^[a-f0-9-]{36}$/.test(String(id || ''))) {
    id = crypto.randomUUID();
    res.cookie('clipper_uid', id, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 365 * 24 * 60 * 60 * 1000,
    });
  }
  req.visitorId = id;
  next();
});

const slug = (text) =>
  String(text || 'clip')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'clip';

function setStatus(job, status, progress, message) {
  job.status = status;
  job.progress = Math.max(0, Math.min(100, Math.round(progress)));
  job.message = message;
}

function publicJob(job) {
  return {
    id: job.id,
    filename: job.filename,
    status: job.status,
    progress: job.progress,
    message: job.message,
    error: job.error,
    warnings: job.warnings,
    duration: job.duration,
    width: job.width,
    height: job.height,
    mode: job.mode,
    plan: job.planId,
    expiresAt: job.expiresAt,
    retentionHours: job.retentionHours,
    clips: job.clips.map(({ cues, ...clip }) => ({ ...clip, hasCaptions: Boolean(cues?.length) })),
  };
}

function findJob(id) {
  if (!/^[a-f0-9-]{36}$/.test(String(id))) return null;
  const job = jobs.get(id);
  if (!job) return null;
  if (job.expiresAt && job.expiresAt <= Date.now()) {
    jobs.delete(id);
    fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  return job;
}

/** Delete clip jobs (and their files) once the plan's retention window ends. */
function sweepExpired() {
  const now = Date.now();
  const stores = [jobs, toolJobs];
  for (const store of stores) {
    for (const [id, job] of store) {
      if (job.expiresAt && job.expiresAt <= now) {
        store.delete(id);
        fsp.rm(job.dir, { recursive: true, force: true }).catch((err) => {
          console.warn(`[clipper] could not remove expired job ${id}:`, err.message);
        });
      }
    }
  }
}

setInterval(sweepExpired, 10 * 60 * 1000).unref();

function enqueue(job) {
  queue.push(job);
  pump();
}

function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    active += 1;
    processJob(job)
      .catch((err) => {
        console.error(`[clipper] job ${job.id} failed:`, err);
        job.error = err.message || 'Something went wrong while processing this video.';
        job.status = 'error';
        job.progress = 100;
        job.message = 'Processing failed';
        if (job.visitorId && !job.quotaRefunded) {
          job.quotaRefunded = true;
          quota.refund(job.visitorId);
        }
      })
      .finally(() => {
        active -= 1;
        pump();
      });
  }
}

async function processJob(job) {
  const workDir = job.dir;
  const source = job.sourcePath;
  const plan = getPlan(job.planId);
  const limits = plan.limits;

  setStatus(job, 'probing', 4, 'Reading video…');
  const info = await probeMedia(source);
  if (!info.hasVideo) throw new Error('That file has no video track.');
  if (!info.duration || info.duration < 5) throw new Error('That video is too short to clip (under 5 seconds).');
  if (limits.maxDurationSec && info.duration > limits.maxDurationSec + 0.5) {
    if (!job.quotaRefunded) {
      job.quotaRefunded = true;
      quota.refund(job.visitorId);
    }
    throw new Error(
      `That video is ${Math.ceil(info.duration / 60)} minutes long. The ${plan.name} plan accepts videos up to ${Math.round(limits.maxDurationSec / 60)} minutes, so this upload was not counted against your monthly limit.`,
    );
  }
  job.duration = info.duration;
  job.width = info.width;
  job.height = info.height;

  let audioPath = null;
  if (info.hasAudio) {
    setStatus(job, 'extracting', 12, 'Extracting audio…');
    audioPath = path.join(workDir, 'audio.mp3');
    await run(ffmpegPath, [
      '-hide_banner', '-y',
      '-i', source,
      '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k',
      audioPath,
    ]);
  }

  const clipLimit = Math.max(1, Math.min(20, limits.clipsPerVideo ?? CLIP_COUNT));
  let clips = [];
  let transcript = null;

  if (audioPath && aiEnabled()) {
    job.mode = 'ai';
    try {
      setStatus(job, 'transcribing', 22, 'Transcribing speech…');
      transcript = await transcribeAudio(audioPath, info.duration, (ratio) => {
        setStatus(job, 'transcribing', 22 + Math.round(ratio * 42), 'Transcribing speech…');
      });

      if (transcript.segments.length) {
        setStatus(job, 'analyzing', 68, 'Scoring the best moments…');
        clips = await pickClipsWithAI(transcript, info.duration, clipLimit);
      }
    } catch (err) {
      console.warn(`[clipper] AI analysis failed for ${job.id}:`, err.message);
      job.warnings.push(`AI analysis unavailable (${err.message.slice(0, 160)}). Used audio analysis instead.`);
      clips = [];
      transcript = null;
    }
  }

  if (!clips.length) {
    job.mode = 'heuristic';
    setStatus(job, 'analyzing', 72, 'Detecting highlights…');
    clips = audioPath
      ? await analyzeHeuristic({ audioPath, duration: info.duration, clips: clipLimit })
      : uniformClips(info.duration, clipLimit);
  }

  // Caption cues for the heuristic path as well, when we have a transcript.
  if (transcript?.segments?.length) {
    clips = clips.map((clip) => ({ ...clip, cues: clip.cues ?? captionCues(transcript.segments, clip.start, clip.end) }));
  }

  const cleaned = clips
    .map((clip) => sanitizeClip(clip, info.duration))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, clipLimit)
    .sort((a, b) => a.start - b.start);

  job.clips = cleaned
    .map((clip, index) => {
      const original = clips.find((c) => Math.abs(c.start - clip.start) < 0.2) || {};
      return {
        ...clip,
        id: `clip-${index + 1}`,
        duration: Math.round((clip.end - clip.start) * 10) / 10,
        cues: original.cues || [],
      };
    });

  if (!job.clips.length) throw new Error('No usable clips were found in this video.');

  // Rank by score so the results can point at the strongest clip(s).
  // Clips that score the same share a rank and are all labelled best.
  const topScore = Math.max(...job.clips.map((clip) => clip.score));
  job.clips.forEach((clip) => {
    clip.rank = job.clips.filter((entry) => entry.score > clip.score).length + 1;
    clip.best = clip.score === topScore;
    clip.verdict = scoreVerdict(clip.score);
  });

  setStatus(job, 'done', 100, `${job.clips.length} clips ready`);
}

/** The export size a plan is allowed to produce. */
function outputDimensions({ vertical, plan, sourceWidth, sourceHeight }) {
  if (vertical) {
    const height = plan.limits.verticalHeight || 1920;
    return { width: Math.round(((height * 9) / 16) / 2) * 2, height };
  }
  if (plan.limits.maxVideoHeight && sourceHeight > plan.limits.maxVideoHeight) {
    const height = plan.limits.maxVideoHeight;
    return {
      width: Math.round((sourceWidth * height) / sourceHeight / 2) * 2,
      height,
    };
  }
  return { width: sourceWidth || 1280, height: sourceHeight || 720 };
}

/** Scale/crop, plan resolution cap, watermark and captions. */
function videoFilter({ vertical, plan, dimensions, captionsPath, watermarkPath }) {
  const chain = [];

  if (vertical) {
    chain.push(`scale=${dimensions.width}:${dimensions.height}:force_original_aspect_ratio=increase`);
    chain.push(`crop=${dimensions.width}:${dimensions.height}`);
  } else if (plan.limits.maxVideoHeight) {
    chain.push(`scale=${dimensions.width}:${dimensions.height}`);
  }

  if (watermarkPath) chain.push(`subtitles=filename=${watermarkPath}:fontsdir=${FONTS_DIR}`);
  if (captionsPath) chain.push(`subtitles=filename=${captionsPath}:fontsdir=${FONTS_DIR}`);
  return chain.join(',');
}

async function ensureExport(job, clip, format, withCaptions) {
  const plan = getPlan(job.planId);
  const vertical = format === 'vertical';
  if (vertical && plan.limits.vertical === false) {
    const err = new Error(`Vertical 9:16 exports are not included in the ${plan.name} plan.`);
    err.status = 403;
    throw err;
  }

  const exportDir = path.join(job.dir, 'exports');
  await fsp.mkdir(exportDir, { recursive: true });

  const captionsPath = vertical && withCaptions && plan.limits.captions !== false && clip.cues.length
    ? path.join(job.dir, `captions-${clip.id}.ass`)
    : null;

  const dimensions = outputDimensions({
    vertical,
    plan,
    sourceWidth: job.width,
    sourceHeight: job.height,
  });
  const watermarkPath = plan.limits.watermark
    ? path.join(job.dir, `watermark-${vertical ? 'vertical' : 'original'}.ass`)
    : null;

  const outPath = path.join(
    exportDir,
    `${clip.id}-${vertical ? 'vertical' : 'original'}-${plan.id}${captionsPath ? '-captions' : ''}.mp4`,
  );
  if (fs.existsSync(outPath) && (await fsp.stat(outPath)).size > 1024) return outPath;

  if (watermarkPath) {
    await fsp.writeFile(
      watermarkPath,
      buildWatermarkAss({ width: dimensions.width, height: dimensions.height, duration: clip.end - clip.start }),
      'utf8',
    );
  }
  if (captionsPath) {
    await fsp.writeFile(captionsPath, buildAssFile(clip.cues, clip.start, clip.end), 'utf8');
  }

  const args = [
    '-hide_banner', '-y',
    '-ss', String(clip.start),
    '-to', String(clip.end),
    '-i', job.sourcePath,
  ];
  const filter = videoFilter({ vertical, plan, dimensions, captionsPath, watermarkPath });
  if (filter) args.push('-vf', filter);
  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', vertical ? '21' : '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    outPath,
  );

  try {
    await run(ffmpegPath, args);
  } catch (err) {
    if (captionsPath) {
      // Some ffmpeg builds lack libass; export clean rather than fail.
      console.warn('[clipper] caption burn failed, retrying without captions:', err.stderr?.slice(-300));
      return ensureExport(job, clip, format, false);
    }
    throw err;
  }
  return outPath;
}

/* ----------------------------------------------------------------
 * Standalone tools: caption remover, watermark remover, subtitle maker
 * ---------------------------------------------------------------- */

function setToolStatus(job, status, progress, message) {
  job.status = status;
  job.progress = Math.max(0, Math.min(100, Math.round(progress)));
  job.message = message;
}

function publicToolJob(job) {
  return {
    id: job.id,
    tool: job.tool,
    filename: job.filename,
    status: job.status,
    progress: job.progress,
    message: job.message,
    error: job.error,
    duration: job.duration,
    width: job.width,
    height: job.height,
    options: job.options,
    cues: job.cues,
    hasSubtitles: Boolean(job.srtPath),
    expiresAt: job.expiresAt,
    retentionHours: job.retentionHours,
  };
}

function findToolJob(id) {
  if (!/^[a-f0-9-]{36}$/.test(String(id))) return null;
  const job = toolJobs.get(id);
  if (!job) return null;
  if (job.expiresAt && job.expiresAt <= Date.now()) {
    toolJobs.delete(id);
    fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  return job;
}

function enqueueTool(job) {
  toolQueue.push(job);
  pumpTools();
}

function pumpTools() {
  while (toolActive < MAX_TOOL_ACTIVE && toolQueue.length) {
    const job = toolQueue.shift();
    toolActive += 1;
    processToolJob(job)
      .catch((err) => {
        console.error(`[clipper] tool ${job.id} (${job.tool}) failed:`, err.message);
        job.error = err.message || 'Something went wrong while processing this video.';
        job.status = 'error';
        job.progress = 100;
        job.message = 'Processing failed';
        if (job.visitorId && !job.quotaRefunded) {
          job.quotaRefunded = true;
          quota.refund(job.visitorId);
        }
      })
      .finally(() => {
        toolActive -= 1;
        pumpTools();
      });
  }
}

async function processToolJob(job) {
  const plan = getPlan(job.planId);
  const limits = plan.limits;
  const tool = job.tool;

  setToolStatus(job, 'probing', 8, 'Reading video…');
  const info = await probeMedia(job.sourcePath);
  if (!info.hasVideo) throw new Error('That file has no video track.');
  if (!info.width || !info.height) throw new Error('That video has no readable picture size.');
  if (!info.duration || info.duration < 1) throw new Error('That video is too short to work on.');
  if (limits.maxDurationSec && info.duration > limits.maxDurationSec + 0.5) {
    if (!job.quotaRefunded) {
      job.quotaRefunded = true;
      quota.refund(job.visitorId);
    }
    throw new Error(
      `That video is ${Math.ceil(info.duration / 60)} minutes long. The ${plan.name} plan accepts videos up to ${Math.round(limits.maxDurationSec / 60)} minutes, so this upload was not counted against your monthly limit.`,
    );
  }
  job.duration = info.duration;

  const chain = [];
  let size = cappedSize(info.width, info.height, limits.maxVideoHeight);

  if (tool === 'caption-remover') {
    setToolStatus(job, 'processing', 35, job.options.mode === 'blur' ? 'Blurring the caption area…' : 'Cutting the caption area away…');
    const result = captionFilter({
      mode: job.options.mode,
      bandPercent: job.options.band,
      width: info.width,
      height: info.height,
    });
    chain.push(result.filters);
    size = cappedSize(result.outputWidth, result.outputHeight, limits.maxVideoHeight);
    if (size.height !== result.outputHeight || size.width !== result.outputWidth) {
      chain.push(`scale=${size.width}:${size.height}`);
    }
  } else if (tool === 'watermark-remover') {
    setToolStatus(job, 'processing', 35, 'Covering the watermark…');
    const result = watermarkFilter({
      corner: job.options.corner,
      sizePercent: job.options.size,
      width: info.width,
      height: info.height,
    });
    chain.push(result.filters);
    if (size.height !== result.outputHeight || size.width !== result.outputWidth) {
      chain.push(`scale=${size.width}:${size.height}`);
    }
  } else {
    // Subtitle maker: real transcript when an AI key is connected, otherwise
    // the pasted script, spread over the video by character count.
    let cues = [];
    if (aiEnabled() && !job.script) {
      setToolStatus(job, 'transcribing', 25, 'Listening for speech…');
      const audioPath = path.join(job.dir, 'audio.mp3');
      await run(ffmpegPath, [
        '-hide_banner', '-y',
        '-i', job.sourcePath,
        '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k',
        audioPath,
      ]);
      const transcript = await transcribeAudio(audioPath, info.duration, (ratio) => {
        setToolStatus(job, 'transcribing', 25 + Math.round(ratio * 35), 'Listening for speech…');
      });
      cues = captionCues(transcript.segments, 0, info.duration);
      if (!cues.length) throw new Error('No speech was found in this video. Paste your script into the tool and try again.');
    } else {
      if (!job.script) {
        throw new Error('Auto transcription is not connected yet. Paste your script into the tool to make subtitles.');
      }
      cues = scriptCues(job.script, info.duration);
      if (!cues.length) throw new Error('That script had no words to show. Write a line or two and try again.');
    }

    setToolStatus(job, 'processing', 65, 'Writing the subtitle track…');
    if (size.width !== Math.round(info.width / 2) * 2 || size.height !== Math.round(info.height / 2) * 2) {
      chain.push(`scale=${size.width}:${size.height}`);
    }
    const assPath = path.join(job.dir, 'subtitles.ass');
    await fsp.writeFile(assPath, buildAssFile(cues, 0, info.duration, { width: size.width, height: size.height }), 'utf8');
    chain.push(`subtitles=filename=${assPath}:fontsdir=${FONTS_DIR}`);

    job.srtPath = path.join(job.dir, 'subtitles.srt');
    await fsp.writeFile(job.srtPath, buildSrt(cues), 'utf8');
    job.cues = cues.length;
  }

  // Free exports carry the Clipex AI mark, same as the clipper.
  if (plan.limits.watermark) {
    const watermarkPath = path.join(job.dir, 'watermark.ass');
    await fsp.writeFile(
      watermarkPath,
      buildWatermarkAss({ width: size.width, height: size.height, duration: info.duration }),
      'utf8',
    );
    chain.push(`subtitles=filename=${watermarkPath}:fontsdir=${FONTS_DIR}`);
  }

  job.width = size.width;
  job.height = size.height;
  setToolStatus(job, 'rendering', 75, 'Rendering the result…');

  const outPath = path.join(job.dir, `${slug(path.basename(job.filename, path.extname(job.filename)))}-${tool}.mp4`);
  const args = ['-hide_banner', '-y', '-i', job.sourcePath];
  if (chain.length) args.push('-vf', chain.join(','));
  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    outPath,
  );

  try {
    await run(ffmpegPath, args);
  } catch (err) {
    const detail = String(err.stderr || err.message)
      .split('\n')
      .filter((line) => /error|invalid|failed|no such/i.test(line))
      .slice(0, 2)
      .join(' ')
      .slice(0, 240);
    throw new Error(`The render failed.${detail ? ` ${detail}` : ''}`);
  }

  job.outputPath = outPath;
  setToolStatus(job, 'done', 100, 'Your file is ready');
}

app.post('/api/tools/jobs', (req, res) => {
  const tool = String(req.query.tool || '');
  if (!TOOL_IDS.has(tool)) {
    req.resume();
    res.status(400).json({ error: 'Unknown tool. Pick caption, watermark or subtitles.' });
    return;
  }

  const script = String(req.query.script || '');
  if (script.length > 5000) {
    req.resume();
    res.status(400).json({ error: 'Keep the pasted script under 5000 characters.' });
    return;
  }

  const options = {
    mode: String(req.query.mode || '').toLowerCase() === 'blur' ? 'blur' : 'trim',
    band: Math.min(40, Math.max(10, Number(req.query.band) || 20)),
    corner: ['tl', 'tr', 'bl', 'br'].includes(String(req.query.corner)) ? String(req.query.corner) : 'tr',
    size: Math.min(30, Math.max(8, Number(req.query.size) || 16)),
  };

  let filename = String(req.query.name || '');
  if (!filename) {
    const header = String(req.headers['x-filename'] || 'upload.mp4');
    try {
      filename = decodeURIComponent(header);
    } catch {
      filename = header;
    }
  }
  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    req.resume();
    res.status(400).json({ error: `Unsupported file type "${ext || 'unknown'}". Use MP4, MOV, M4V, MKV, WebM or AVI.` });
    return;
  }

  const startAccount = quota.account(req.visitorId);
  const startPlan = getPlan(startAccount.plan);
  const monthLimit = startPlan.limits.videosPerMonth;
  if (monthLimit !== null && startAccount.videos >= monthLimit) {
    req.resume();
    res.status(429).json({
      error: `You've used all ${monthLimit} ${startPlan.name} videos for this month. Your allowance resets on the 1st, or you can preview a bigger plan in Pricing.`,
      upgrade: true,
    });
    return;
  }

  const id = crypto.randomUUID();
  const dir = path.join(DATA_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const sourcePath = path.join(dir, `source${ext}`);

  let bytes = 0;
  let aborted = false;
  const out = fs.createWriteStream(sourcePath);

  const fail = (status, message) => {
    if (aborted) return;
    aborted = true;
    out.destroy();
    fs.rm(dir, { recursive: true, force: true }, () => {});
    res.status(status).json({ error: message });
  };

  req.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_UPLOAD_BYTES) {
      fail(413, `File is larger than ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`);
      req.destroy();
    }
  });

  req.on('aborted', () => {
    aborted = true;
    out.destroy();
    fs.rm(dir, { recursive: true, force: true }, () => {});
  });

  out.on('error', (err) => fail(500, err.message));

  out.on('finish', () => {
    if (aborted) return;
    if (bytes < 1024) {
      fs.rm(dir, { recursive: true, force: true }, () => {});
      res.status(400).json({ error: 'That upload was empty. Try again.' });
      return;
    }
    const account = quota.account(req.visitorId);
    const plan = getPlan(account.plan);
    if (!quota.reserve(req.visitorId)) {
      fs.rm(dir, { recursive: true, force: true }, () => {});
      res.status(429).json({
        error: `You've used all ${plan.limits.videosPerMonth} ${plan.name} videos for this month. Preview a bigger plan in Pricing to keep going.`,
        upgrade: true,
      });
      return;
    }

    const job = {
      id,
      tool,
      filename: path.basename(filename).slice(0, 160),
      dir,
      sourcePath,
      size: bytes,
      script,
      options,
      status: 'queued',
      progress: 0,
      message: 'Waiting to start…',
      error: null,
      duration: 0,
      width: 0,
      height: 0,
      cues: 0,
      outputPath: null,
      srtPath: null,
      visitorId: req.visitorId,
      planId: plan.id,
      retentionHours: plan.limits.retentionHours,
      expiresAt: Date.now() + plan.limits.retentionHours * 60 * 60 * 1000,
      quotaRefunded: false,
      createdAt: Date.now(),
    };
    toolJobs.set(id, job);
    res.status(201).json({ job: publicToolJob(job) });
    enqueueTool(job);
  });

  req.pipe(out);
});

app.get('/api/tools/jobs/:id', (req, res) => {
  const job = findToolJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Tool job not found. It may have expired.' });
    return;
  }
  res.set('Cache-Control', 'no-store');
  res.json({ job: publicToolJob(job) });
});

app.get('/api/tools/jobs/:id/download', (req, res) => {
  const job = findToolJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Tool job not found.' });
    return;
  }
  if (job.status !== 'done' || !job.outputPath) {
    res.status(409).json({ error: 'This file is still rendering.' });
    return;
  }
  const base = slug(path.basename(job.filename, path.extname(job.filename)));
  const suffix = job.tool === 'subtitle-maker' ? 'subtitled' : job.tool === 'caption-remover' ? 'no-captions' : 'no-watermark';
  if (req.query.inline === '1') {
    res.type('video/mp4');
    res.sendFile(job.outputPath, { headers: { 'Cache-Control': 'private, max-age=600' } }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
    return;
  }
  res.download(job.outputPath, `${base}-${suffix}.mp4`, (err) => {
    if (err && !res.headersSent) res.status(500).json({ error: 'Download failed.' });
  });
});

app.get('/api/tools/jobs/:id/subtitles', (req, res) => {
  const job = findToolJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Tool job not found.' });
    return;
  }
  if (job.tool !== 'subtitle-maker' || !job.srtPath || job.status !== 'done') {
    res.status(404).json({ error: 'This job has no subtitle file.' });
    return;
  }
  const base = slug(path.basename(job.filename, path.extname(job.filename)));
  res.download(job.srtPath, `${base}.srt`, (err) => {
    if (err && !res.headersSent) res.status(500).json({ error: 'Download failed.' });
  });
});

app.get('/api/plans', (req, res) => {
  res.json({ plans: PLANS });
});

app.get('/api/account', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ account: quota.view(req.visitorId), user: publicUser(req.user) });
});

const authHits = new Map();

/** Coarse throttle on credential endpoints, keyed per visitor (not the shared proxy IP). */
function authLimited(req, kind, max = 15) {
  const key = `${kind}:${req.visitorId || req.ip}`;
  const now = Date.now();
  const recent = (authHits.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
  if (recent.length >= max) return true;
  recent.push(now);
  authHits.set(key, recent);
  return false;
}

app.post('/api/auth/signup', express.json({ limit: '8kb' }), (req, res) => {
  if (authLimited(req, 'signup', 10)) {
    res.status(429).json({ error: 'Too many sign-up attempts. Try again in a few minutes.' });
    return;
  }
  if (req.body?.terms !== true) {
    res.status(400).json({ error: 'Please agree to the Terms of Service and Privacy Policy.' });
    return;
  }
  let user;
  try {
    user = accounts.signup({
      email: req.body?.email,
      password: req.body?.password,
      name: req.body?.name,
    });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
    return;
  }

  // Keep whatever the browser already used this month (and any paid plan) so an
  // account never hands out a fresh free allowance by accident.
  quota.adopt(req.visitorId, user.id);
  if (isOwnerEmail(user.email)) quota.pinPlan(user.id, 'studio');

  res.cookie('clipper_sid', accounts.startSession(user.id), sessionCookieOptions(req, 30));
  res.status(201).json({ user: publicUser(user), account: quota.view(user.id) });
});

app.post('/api/auth/login', express.json({ limit: '8kb' }), (req, res) => {
  if (authLimited(req, 'login', 20)) {
    res.status(429).json({ error: 'Too many sign-in attempts. Try again in a few minutes.' });
    return;
  }
  let user;
  try {
    user = accounts.login({ email: req.body?.email, password: req.body?.password });
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
    return;
  }

  if (isOwnerEmail(user.email)) quota.pinPlan(user.id, 'studio');
  const days = req.body?.remember ? 90 : 30;
  res.cookie('clipper_sid', accounts.startSession(user.id, days), sessionCookieOptions(req, days));
  res.json({ user: publicUser(user), account: quota.view(user.id) });
});

app.post('/api/auth/logout', (req, res) => {
  accounts.endSession(parseCookies(req.headers.cookie).clipper_sid);
  res.clearCookie('clipper_sid', { path: '/' });
  // Start a fresh anonymous identity. Without this the browser falls back to
  // the old anonymous id, which could still hold a plan or unused allowance.
  res.cookie('clipper_uid', crypto.randomUUID(), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
  res.json({ ok: true });
});

/* ---------- Google and Apple sign-in ---------- */

// One-time states live in memory, so a stranger cannot forge a callback.
const oauthStates = new Map();
const OAUTH_STATE_MS = 15 * 60 * 1000;

function newOAuthState(provider, nonce) {
  const now = Date.now();
  for (const [key, entry] of oauthStates) {
    if (now - entry.at > OAUTH_STATE_MS) oauthStates.delete(key);
  }
  const state = crypto.randomBytes(24).toString('base64url');
  oauthStates.set(state, { provider, nonce, at: now });
  return state;
}

function takeOAuthState(state, provider) {
  const key = String(state || '');
  const entry = oauthStates.get(key);
  if (!entry) return null;
  oauthStates.delete(key);
  if (entry.provider !== provider) return null;
  if (Date.now() - entry.at > OAUTH_STATE_MS) return null;
  return entry;
}

function signInFailed(res, message) {
  res.redirect(`/login?error=${encodeURIComponent(message || 'Sign-in failed. Please try again.')}`);
}

/** Start the session for a verified Google/Apple identity. */
function finishOAuth(req, res, identity, extraName) {
  let user;
  try {
    ({ user } = accounts.upsertOAuthUser({ ...identity, name: identity.name || extraName || '' }));
  } catch (err) {
    signInFailed(res, err.message);
    return;
  }

  // Keep this browser's free allowance and any paid plan. Skip it when someone
  // is already signed in, so their old account keeps what it owns.
  if (!req.user && req.visitorId !== user.id) quota.adopt(req.visitorId, user.id);
  if (isOwnerEmail(user.email)) quota.pinPlan(user.id, 'studio');

  res.cookie('clipper_sid', accounts.startSession(user.id), sessionCookieOptions(req, 30));
  res.redirect('/login?signedin=1');
}

app.get('/api/auth/providers', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(oauthInfo());
});

app.get('/api/auth/:provider/start', (req, res) => {
  const provider = String(req.params.provider || '');
  if (!PROVIDERS.includes(provider) || !oauthInfo()[provider]) {
    signInFailed(res, 'That sign-in method is not set up on this site yet.');
    return;
  }
  const nonce = crypto.randomBytes(16).toString('base64url');
  const state = newOAuthState(provider, nonce);
  res.set('Cache-Control', 'no-store');
  res.redirect(authUrlFor(provider, { baseUrl: publicBaseUrl(req), state, nonce }));
});

app.get('/api/auth/google/callback', async (req, res) => {
  if (req.query.error) {
    signInFailed(res, 'Google sign-in was cancelled.');
    return;
  }
  const entry = takeOAuthState(req.query.state, 'google');
  if (!entry) {
    signInFailed(res, 'That sign-in link expired. Please try again.');
    return;
  }
  try {
    const identity = await identityFromCode('google', String(req.query.code || ''), {
      baseUrl: publicBaseUrl(req),
      nonce: entry.nonce,
    });
    finishOAuth(req, res, identity);
  } catch (err) {
    console.warn('[clipper] google sign-in failed:', err.message);
    signInFailed(res, err.message);
  }
});

// Apple posts the answer back as a form, not as query parameters.
app.post('/api/auth/apple/callback', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
  if (req.body?.error) {
    signInFailed(res, 'Apple sign-in was cancelled.');
    return;
  }
  const entry = takeOAuthState(req.body?.state, 'apple');
  if (!entry) {
    signInFailed(res, 'That sign-in link expired. Please try again.');
    return;
  }
  try {
    const identity = await identityFromCode('apple', String(req.body?.code || ''), {
      baseUrl: publicBaseUrl(req),
    });
    finishOAuth(req, res, identity, nameFromAppleUser(req.body?.user));
  } catch (err) {
    console.warn('[clipper] apple sign-in failed:', err.message);
    signInFailed(res, err.message);
  }
});

const CONTACT_LOG = path.join(DATA_ROOT, 'contact-messages.jsonl');
const ORDER_LOG = path.join(DATA_ROOT, 'plan-requests.jsonl');
const EVENT_LOG = path.join(DATA_ROOT, 'stripe-events.jsonl');
const contactHits = new Map();
const checkoutHits = new Map();

// Stripe retries webhooks, so remember which events were already handled.
const seenEvents = new Set();
try {
  for (const line of fs.readFileSync(EVENT_LOG, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row.id) seenEvents.add(row.id);
    } catch {
      // Skip a partially written line.
    }
  }
} catch {
  // No event log yet.
}

// Remember an event only after it was applied and written to disk. If the
// write fails the caller returns an error, so Stripe sends the event again.
async function markEvent(id, type) {
  if (!id) return;
  await fsp.appendFile(EVENT_LOG, `${JSON.stringify({ id, type, at: new Date().toISOString() })}\n`, 'utf8');
  seenEvents.add(id);
}

/** Public origin Stripe should send the visitor back to. */
function publicBaseUrl(req) {
  const configured = String(process.env.PUBLIC_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (configured) return /^https?:\/\//i.test(configured) ? configured : `https://${configured}`;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return `${proto}://${host}`;
}

async function saveOrder(order) {
  try {
    await fsp.appendFile(ORDER_LOG, `${JSON.stringify(order)}\n`, 'utf8');
    return true;
  } catch (err) {
    console.error('[clipper] could not save plan request:', err.message);
    return false;
  }
}

async function emailOrder(order) {
  if (!mailInfo().configured) return false;
  try {
    await sendOrderEmail(order);
    return true;
  } catch (err) {
    console.warn('[clipper] could not email plan request:', err.message);
    return false;
  }
}

app.post('/api/contact', express.json({ limit: '64kb' }), async (req, res) => {
  const now = Date.now();
  const recent = (contactHits.get(req.visitorId) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (recent.length >= 5) {
    res.status(429).json({ error: 'Too many messages from this browser. Try again in an hour.' });
    return;
  }

  const name = String(req.body?.name || '').trim().slice(0, 80);
  const email = String(req.body?.email || '').trim().slice(0, 160);
  const topic = String(req.body?.topic || 'General').trim().slice(0, 40);
  const message = String(req.body?.message || '').trim().slice(0, 4000);

  if (name.length < 2) {
    res.status(400).json({ error: 'Please add your name.' });
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'Please add a valid email address.' });
    return;
  }
  if (message.length < 10) {
    res.status(400).json({ error: 'Please write a message of at least 10 characters.' });
    return;
  }

  const entry = {
    id: crypto.randomUUID(),
    name,
    email,
    topic: topic || 'General',
    message,
    visitor: req.visitorId,
    at: new Date().toISOString(),
  };

  // Keep a local archive, but email is the delivery path.
  try {
    await fsp.appendFile(CONTACT_LOG, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (err) {
    console.error('[clipper] could not save contact message:', err.message);
    res.status(500).json({ error: 'Your message could not be saved. Please try again.' });
    return;
  }

  recent.push(now);
  contactHits.set(req.visitorId, recent);

  try {
    await sendContactEmail(entry);
  } catch (err) {
    console.error('[clipper] contact email delivery failed:', err.message);
    if (err.code === 'not_configured') {
      res.status(503).json({
        error: 'Our contact inbox is not connected yet, so your message was saved but not emailed. Please try again later.',
      });
    } else {
      res.status(502).json({
        error: 'Your message was saved but could not be emailed. Please try again in a few minutes.',
      });
    }
    return;
  }

  res.status(201).json({ ok: true, id: entry.id, delivered: true });
});

// Plans are activated by payment, not by the browser. Only cancelling back to
// Free is self-serve; CLIPPER_ALLOW_PLAN_SWITCH=1 is a local testing escape hatch.
app.post('/api/account/plan', express.json(), (req, res) => {
  const plan = PLANS.find((entry) => entry.id === String(req.body?.plan || ''));
  if (!plan) {
    res.status(400).json({ error: 'Unknown plan.' });
    return;
  }
  if (plan.price > 0 && process.env.CLIPPER_ALLOW_PLAN_SWITCH !== '1') {
    res.status(403).json({
      error: `The ${plan.name} plan is activated by payment, not by switching plans in the browser.`,
      checkout: `/payment?plan=${plan.id}`,
    });
    return;
  }
  res.json({ account: quota.setPlan(req.visitorId, plan.id) });
});

// Checkout: real Stripe Checkout when STRIPE_SECRET_KEY is set, otherwise a
// demo request that only records + emails the order. Neither path grants a plan
// here — activation happens in the webhook once the payment is confirmed.
app.post('/api/checkout', express.json({ limit: '16kb' }), async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: 'Please sign in to buy a subscription.' });
    return;
  }
  const now = Date.now();
  const recent = (checkoutHits.get(req.visitorId) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (recent.length >= 5) {
    res.status(429).json({ error: 'Too many checkout requests from this browser. Try again in an hour.' });
    return;
  }

  const plan = PLANS.find((entry) => entry.id === String(req.body?.plan || ''));
  if (!plan || plan.price <= 0) {
    res.status(400).json({ error: 'Pick a paid plan to check out.' });
    return;
  }
  let email = String(req.body?.email || '').trim().slice(0, 160);
  if (!email && req.user?.email) email = String(req.user.email).trim().slice(0, 160);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'Please add a valid email for the receipt.' });
    return;
  }
  const interval = req.body?.interval === 'year' ? 'year' : 'month';
  const billing = stripeInfo();
  const amount = planPrice(plan, interval);

  const order = {
    id: crypto.randomBytes(4).toString('hex').toUpperCase(),
    plan: plan.id,
    planName: plan.name,
    price: plan.price,
    amount,
    interval,
    cadence: interval === 'year' ? 'per year' : 'per month',
    email,
    visitor: req.visitorId,
    mode: billing.configured ? 'stripe' : 'demo',
    status: billing.configured ? 'pending' : 'requested',
    demo: !billing.configured,
    at: new Date().toISOString(),
  };

  if (billing.configured) {
    let session;
    try {
      session = await createCheckoutSession({
        plan,
        interval,
        email,
        visitorId: req.visitorId,
        baseUrl: publicBaseUrl(req),
      });
    } catch (err) {
      console.error('[clipper] could not start stripe checkout:', err.message);
      res.status(502).json({ error: 'Checkout could not be started with the payment provider. Please try again in a minute.' });
      return;
    }

    order.stripeSessionId = session.id;
    order.amount = session.amount / 100;
    order.currency = session.currency;

    if (!(await saveOrder(order))) {
      res.status(500).json({ error: 'That request could not be saved. Please try again.' });
      return;
    }

    recent.push(now);
    checkoutHits.set(req.visitorId, recent);

    if (!billing.webhookConfigured) {
      console.warn('[clipper] STRIPE_WEBHOOK_SECRET is not set: paid checkouts will not activate plans');
    }

    await emailOrder(order);
    res.status(201).json({ ok: true, mode: 'stripe', order, url: session.url });
    return;
  }

  if (!(await saveOrder(order))) {
    res.status(500).json({ error: 'That request could not be saved. Please try again.' });
    return;
  }

  recent.push(now);
  checkoutHits.set(req.visitorId, recent);

  const delivered = await emailOrder(order);
  res.status(201).json({ order, demo: true, delivered });
});

// Signed Stripe webhook: the only place a paid plan is granted.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const info = stripeInfo();
  if (!info.configured || !info.webhookConfigured) {
    res.status(503).json({ error: 'Stripe webhooks are not configured.' });
    return;
  }

  let event;
  try {
    event = verifyWebhookSignature(req.body, req.headers['stripe-signature']);
  } catch (err) {
    console.warn('[clipper] stripe webhook rejected:', err.message);
    res.status(400).json({ error: 'Invalid Stripe signature.' });
    return;
  }

  if (seenEvents.has(event.id)) {
    res.json({ received: true, duplicate: true });
    return;
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object || {};
      const visitor = session.client_reference_id || session.metadata?.visitor;
      const plan = PLANS.find((entry) => entry.id === session.metadata?.plan);

      // A paid session we cannot apply must fail loudly: a 200 here would tell
      // Stripe to stop retrying while the customer got nothing.
      if (!plan || plan.price <= 0) {
        throw new Error(`stripe session has an unknown plan: ${session.metadata?.plan}`);
      }
      if (!/^[a-f0-9-]{36}$/.test(String(visitor))) {
        throw new Error('stripe session is missing a visitor id; plan not granted');
      }
      const interval = session.metadata?.interval === 'year' ? 'year' : 'month';
      quota.setPlan(visitor, plan.id);
      const order = {
        id: String(event.id || session.id || '').slice(-12).toUpperCase(),
        plan: plan.id,
        planName: plan.name,
        price: plan.price,
        amount: (Number(session.amount_total) || 0) / 100,
        currency: session.currency || info.currency,
        interval,
        cadence: interval === 'year' ? 'per year' : 'per month',
        email: session.customer_details?.email || '',
        visitor,
        mode: 'stripe',
        status: 'paid',
        stripeSessionId: session.id || null,
        subscriptionId: session.subscription || null,
        customerId: session.customer || null,
        at: new Date().toISOString(),
      };
      if (!(await saveOrder(order))) throw new Error('paid order could not be saved');
      await emailOrder(order);
      console.log(`[clipper] paid: ${plan.name} (${interval}) granted to ${visitor}`);
    } else if (event.type === 'customer.subscription.deleted') {
      const subscription = event.data.object || {};
      const visitor = subscription.metadata?.visitor;
      if (/^[a-f0-9-]{36}$/.test(String(visitor))) {
        quota.setPlan(visitor, 'free');
        await saveOrder({
          id: String(event.id || subscription.id || '').slice(-12).toUpperCase(),
          plan: 'free',
          planName: 'Free',
          amount: 0,
          interval: null,
          cadence: 'forever',
          email: '',
          visitor,
          mode: 'stripe',
          status: 'canceled',
          subscriptionId: subscription.id || null,
          at: new Date().toISOString(),
        });
        console.log(`[clipper] subscription ended: ${visitor} moved back to Free`);
      }
    }
    await markEvent(event.id, event.type);
  } catch (err) {
    console.error('[clipper] stripe webhook handling failed:', err.message);
    res.status(500).json({ error: 'Webhook could not be processed.' });
    return;
  }

  res.json({ received: true });
});

app.get('/api/config', (req, res) => {
  const mail = mailInfo();
  const billing = stripeInfo();
  res.json({
    ...aiInfo(),
    maxUploadMb: Math.round(MAX_UPLOAD_BYTES / (1024 * 1024)),
    clipCount: CLIP_COUNT,
    ffmpeg: path.basename(ffmpegPath),
    contact: { configured: mail.configured, inbox: mail.inbox, billing: mail.billing },
    youtube: ytDlpAvailable(),
    checkout: {
      mode: billing.configured ? 'stripe' : 'demo',
      provider: 'stripe',
      currency: billing.currency,
      intervals: ['month', 'year'],
      webhookConfigured: billing.webhookConfigured,
    },
  });
});

app.post('/api/jobs', (req, res) => {
  let filename = String(req.query.name || '');
  if (!filename) {
    const header = String(req.headers['x-filename'] || 'upload.mp4');
    try {
      filename = decodeURIComponent(header);
    } catch {
      filename = header;
    }
  }
  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    res.status(400).json({ error: `Unsupported file type "${ext || 'unknown'}". Use MP4, MOV, M4V, MKV, WebM or AVI.` });
    return;
  }

  const startAccount = quota.account(req.visitorId);
  const startPlan = getPlan(startAccount.plan);
  const monthLimit = startPlan.limits.videosPerMonth;
  if (monthLimit !== null && startAccount.videos >= monthLimit) {
    res.status(429).json({
      error: `You've used all ${monthLimit} ${startPlan.name} videos for this month. Your allowance resets on the 1st, or you can preview a bigger plan in Pricing.`,
      upgrade: true,
    });
    return;
  }

  const id = crypto.randomUUID();
  const dir = path.join(DATA_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const sourcePath = path.join(dir, `source${ext}`);

  let bytes = 0;
  let aborted = false;
  const out = fs.createWriteStream(sourcePath);

  const fail = (status, message) => {
    if (aborted) return;
    aborted = true;
    out.destroy();
    fs.rm(dir, { recursive: true, force: true }, () => {});
    res.status(status).json({ error: message });
  };

  req.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_UPLOAD_BYTES) {
      fail(413, `File is larger than ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`);
      req.destroy();
    }
  });

  req.on('aborted', () => {
    aborted = true;
    out.destroy();
    fs.rm(dir, { recursive: true, force: true }, () => {});
  });

  out.on('error', (err) => fail(500, err.message));

  out.on('finish', () => {
    if (aborted) return;
    if (bytes < 1024) {
      fs.rm(dir, { recursive: true, force: true }, () => {});
      res.status(400).json({ error: 'That upload was empty. Try again.' });
      return;
    }
    const account = quota.account(req.visitorId);
    const plan = getPlan(account.plan);
    if (!quota.reserve(req.visitorId)) {
      fs.rm(dir, { recursive: true, force: true }, () => {});
      res.status(429).json({
        error: `You've used all ${plan.limits.videosPerMonth} ${plan.name} videos for this month. Preview a bigger plan in Pricing to keep clipping.`,
        upgrade: true,
      });
      return;
    }
    const job = {
      id,
      filename: path.basename(filename).slice(0, 160),
      dir,
      sourcePath,
      sourceExt: ext,
      size: bytes,
      status: 'queued',
      progress: 0,
      message: 'Waiting to start…',
      error: null,
      warnings: [],
      duration: 0,
      width: 0,
      height: 0,
      mode: aiEnabled() ? 'ai' : 'heuristic',
      clips: [],
      visitorId: req.visitorId,
      planId: plan.id,
      retentionHours: plan.limits.retentionHours,
      expiresAt: Date.now() + plan.limits.retentionHours * 60 * 60 * 1000,
      quotaRefunded: false,
      createdAt: Date.now(),
    };
    jobs.set(id, job);
    res.status(201).json({ job: publicJob(job) });
    enqueue(job);
  });

  req.pipe(out);
});

/* ---------- clip a YouTube link ---------- */

const MAX_DOWNLOADS = 2;
let downloadsActive = 0;

app.post('/api/jobs/url', express.json({ limit: '4kb' }), async (req, res) => {
  if (!ytDlpAvailable()) {
    res.status(503).json({ error: 'YouTube links are not available on this server yet.' });
    return;
  }

  const parsed = parseYouTubeUrl(req.body?.url);
  if (!parsed) {
    res.status(400).json({ error: 'Paste a YouTube link, like https://www.youtube.com/watch?v=...' });
    return;
  }

  const account = quota.account(req.visitorId);
  const plan = getPlan(account.plan);
  const limits = plan.limits;
  if (limits.videosPerMonth !== null && account.videos >= limits.videosPerMonth) {
    res.status(429).json({
      error: `You've used all ${limits.videosPerMonth} ${plan.name} videos for this month. Your allowance resets on the 1st, or you can preview a bigger plan in Pricing.`,
      upgrade: true,
    });
    return;
  }
  if (downloadsActive >= MAX_DOWNLOADS) {
    res.status(429).json({ error: 'Two YouTube downloads are already running. Try again in a minute.' });
    return;
  }

  downloadsActive += 1;
  let info;
  try {
    info = await probeYouTube(parsed.url);
  } catch (err) {
    downloadsActive -= 1;
    res.status(err.status || 400).json({ error: err.message });
    return;
  }

  if (info.isLive) {
    downloadsActive -= 1;
    res.status(400).json({ error: 'That link is a live stream. Wait until the video has ended.' });
    return;
  }
  if (!info.duration || info.duration < 5) {
    downloadsActive -= 1;
    res.status(400).json({ error: 'That video is too short to clip (under 5 seconds).' });
    return;
  }
  if (limits.maxDurationSec && info.duration > limits.maxDurationSec + 0.5) {
    downloadsActive -= 1;
    res.status(400).json({
      error: `That video is ${Math.ceil(info.duration / 60)} minutes long. The ${plan.name} plan accepts videos up to ${Math.round(limits.maxDurationSec / 60)} minutes.`,
    });
    return;
  }
  if (!quota.reserve(req.visitorId)) {
    downloadsActive -= 1;
    res.status(429).json({
      error: `You've used all ${limits.videosPerMonth ?? 0} ${plan.name} videos for this month. Preview a bigger plan in Pricing to keep clipping.`,
      upgrade: true,
    });
    return;
  }

  const id = crypto.randomUUID();
  const dir = path.join(DATA_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });

  const job = {
    id,
    filename: info.title,
    dir,
    sourcePath: null,
    sourceExt: '.mp4',
    size: 0,
    status: 'downloading',
    progress: 1,
    message: 'Fetching the video from YouTube…',
    error: null,
    warnings: [],
    duration: info.duration,
    width: 0,
    height: 0,
    mode: aiEnabled() ? 'ai' : 'heuristic',
    clips: [],
    visitorId: req.visitorId,
    planId: plan.id,
    retentionHours: limits.retentionHours,
    expiresAt: Date.now() + limits.retentionHours * 60 * 60 * 1000,
    quotaRefunded: false,
    createdAt: Date.now(),
    sourceUrl: parsed.url,
  };
  jobs.set(id, job);
  res.status(201).json({ job: publicJob(job) });

  downloadYouTube(parsed.url, {
    dir,
    maxHeight: limits.maxVideoHeight || 1080,
    maxBytes: MAX_UPLOAD_BYTES,
    onProgress: (pct) => {
      setStatus(job, 'downloading', Math.max(1, Math.round(pct * 0.06)), `Fetching the video from YouTube… ${Math.round(pct)}%`);
    },
  })
    .then((file) => {
      job.sourcePath = file.file;
      job.sourceExt = file.ext;
      job.size = file.size;
      setStatus(job, 'queued', 6, 'Waiting to start…');
      enqueue(job);
    })
    .catch((err) => {
      console.warn(`[clipper] youtube download failed for ${id}:`, err.raw?.slice(-400) || err.message);
      job.status = 'error';
      job.error = err.message;
      job.progress = 100;
      job.message = 'Download failed';
      if (!job.quotaRefunded) {
        job.quotaRefunded = true;
        quota.refund(job.visitorId);
      }
      fs.rm(dir, { recursive: true, force: true }, () => {});
    })
    .finally(() => {
      downloadsActive -= 1;
    });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = findJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Clip job not found. It may have expired.' });
    return;
  }
  res.json({ job: publicJob(job) });
});

app.get('/api/jobs/:id/source', (req, res) => {
  const job = findJob(req.params.id);
  if (!job || !job.sourcePath) {
    res.status(404).json({ error: 'The original video is no longer available.' });
    return;
  }
  res.sendFile(job.sourcePath, { headers: { 'Cache-Control': 'private, max-age=3600' } }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

app.get('/api/jobs/:id/clips/:clipId/download', async (req, res) => {
  const job = findJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Clip job not found.' });
    return;
  }
  const clip = job.clips.find((c) => c.id === req.params.clipId);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }

  const format = req.query.format === 'vertical' ? 'vertical' : 'original';
  const withCaptions = format === 'vertical' && req.query.captions !== '0';

  try {
    const file = await ensureExport(job, clip, format, withCaptions);
    const base = slug(path.basename(job.filename, path.extname(job.filename)));
    const name = `${base}-${clip.id}${format === 'vertical' ? '-vertical' : ''}.mp4`;
    res.download(file, name, (err) => {
      if (err && !res.headersSent) res.status(500).json({ error: 'Export failed.' });
    });
  } catch (err) {
    if (err.status === 403) {
      if (!res.headersSent) res.status(403).json({ error: err.message });
      return;
    }
    console.error('[clipper] export failed:', err.stderr?.slice(-800) || err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Could not render this clip.' });
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`[clipper] listening on http://0.0.0.0:${PORT}`);
  console.log(`[clipper] data dir: ${DATA_ROOT}`);
  console.log(`[clipper] AI mode: ${aiEnabled() ? `on (${process.env.AI_MODEL || 'gpt-4o-mini'})` : 'off — audio analysis only'}`);
  console.log('[clipper] plans enforced: free/3 videos, 2 clips, 10 min, 720p, watermark, 24h retention');
  console.log(`[clipper] email: ${mailInfo().configured ? `on (${mailInfo().inbox})` : 'off — set RESEND_API_KEY and CONTACT_TO_EMAIL'}`);
  const social = oauthInfo();
  console.log(
    `[clipper] social sign-in: google ${social.google ? 'on' : 'off'}, apple ${social.apple ? 'on' : 'off'}`,
  );
  console.log(
    `[clipper] accounts: ${accounts.count()} registered${
      ownerEmails().length
        ? ` — owner Studio lifetime: ${ownerEmails().join(', ')}`
        : ' — set OWNER_EMAIL to pin your account to Studio forever'
    }`,
  );
  const billing = stripeInfo();
  console.log(
    `[clipper] checkout: ${
      billing.configured
        ? `stripe (${billing.mode} mode, ${billing.currency.toUpperCase()})${billing.webhookConfigured ? '' : ' — set STRIPE_WEBHOOK_SECRET or payments will not activate plans'}`
        : 'demo mode — set STRIPE_SECRET_KEY to take payments'
    }`,
  );
  sweepExpired();
  try {
    const probe = await run(ffmpegPath, ['-hide_banner', '-version']);
    console.log(`[clipper] ffmpeg: ${probe.stdout.split('\n')[0]}`);
  } catch (err) {
    console.error('[clipper] ffmpeg is not runnable:', err.message);
  }
});
