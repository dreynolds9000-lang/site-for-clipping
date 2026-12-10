import fsp from 'node:fs/promises';
import path from 'node:path';
import { ffmpegPath, run } from './ffmpeg.mjs';
import { CLIP_COUNT, overlapRatio, sanitizeClip, timestamp } from './analyze.mjs';

const BASE_URL = (process.env.OPENAI_BASE_URL || 'https://freebuff.com/api/v1/paid').replace(/\/+$/, '');
const AI_MODEL = process.env.AI_MODEL || 'gpt-4o-mini';
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'whisper-1';
const CHUNK_SECONDS = 540; // keep each audio chunk comfortably under the 25 MB upload limit

export function aiEnabled() {
  return Boolean(process.env.OPENAI_API_KEY);
}

export function aiInfo() {
  return { enabled: aiEnabled(), model: AI_MODEL, transcribeModel: WHISPER_MODEL };
}

function authHeaders() {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not set');
  return { Authorization: `Bearer ${key}` };
}

async function apiError(res) {
  let detail = '';
  try {
    const body = await res.text();
    try {
      const parsed = JSON.parse(body);
      detail = parsed?.error?.message || parsed?.message || body;
    } catch {
      detail = body;
    }
  } catch {
    detail = res.statusText;
  }
  return new Error(`AI request failed (${res.status}): ${String(detail).slice(0, 300)}`);
}

async function transcribeChunk(file) {
  const buffer = await fsp.readFile(file);
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'audio/mpeg' }), path.basename(file));
  form.append('model', WHISPER_MODEL);
  form.append('response_format', 'verbose_json');

  const res = await fetch(`${BASE_URL}/audio/transcriptions`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
  });
  if (!res.ok) throw await apiError(res);
  const data = await res.json();
  const segments = Array.isArray(data.segments) ? data.segments : [];
  if (segments.length) return segments.map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || '').trim() }));
  // Some providers only return plain text.
  return data.text ? [{ start: 0, end: 0, text: String(data.text).trim() }] : [];
}

/**
 * Transcribe an audio file, chunking long files so each request stays small.
 * Timestamps are offset back to absolute video time.
 */
export async function transcribeAudio(audioPath, duration, onProgress = () => {}) {
  const workDir = path.dirname(audioPath);
  const chunks = [];
  if (duration <= CHUNK_SECONDS + 1) {
    chunks.push({ file: audioPath, offset: 0 });
  } else {
    for (let offset = 0; offset < duration; offset += CHUNK_SECONDS) {
      const file = path.join(workDir, `chunk-${Math.round(offset)}.mp3`);
      const length = Math.min(CHUNK_SECONDS, duration - offset);
      await run(ffmpegPath, [
        '-hide_banner', '-y',
        '-ss', String(offset),
        '-t', String(length),
        '-i', audioPath,
        '-c', 'copy',
        file,
      ]);
      chunks.push({ file, offset });
    }
  }

  const segments = [];
  for (let i = 0; i < chunks.length; i += 1) {
    onProgress(i / chunks.length);
    const chunk = chunks[i];
    const result = await transcribeChunk(chunk.file);
    for (const segment of result) {
      const text = segment.text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      segments.push({
        start: segment.start + chunk.offset,
        end: (segment.end || segment.start + 4) + chunk.offset,
        text,
      });
    }
  }
  onProgress(1);

  segments.sort((a, b) => a.start - b.start);
  const transcript = segments.map((s) => `[${timestamp(s.start)}] ${s.text}`).join('\n');
  return { segments, text: transcript, chunks: chunks.length };
}

const SYSTEM_PROMPT = `You are a short-form video editor who cuts podcasts, interviews and long videos into clips that perform on TikTok, Reels and Shorts.

You get timestamped transcript lines. Choose the moments that stand on their own: a strong hook in the first seconds, one clear idea, and a payoff. Skip intros, ads, housekeeping, rambling and anything needing missing context.

Rules:
- Each clip must be 18 to 60 seconds long.
- Start on the first word of a sentence and end after the last word of a thought.
- Clips must not overlap.
- Only use timestamps that exist in the transcript.
- Return JSON only, no prose.

JSON shape:
{"clips":[{"start":12.4,"end":41.0,"title":"Short punchy title","hook":"One sentence on why this clip works","reason":"One sentence on what the viewer gets out of it","score":87,"scores":{"hook":90,"pacing":82,"substance":88}}]}
score is 0-100 for how likely this clip is to hold attention.
scores breaks that down, each 0-100:
- hook: does the opening grab attention within the first 3 seconds?
- pacing: is it tight, with little dead air and a length that fits short-form?
- substance: does it deliver one clear idea with a payoff?
Be honest and varied: most clips are 50-80, only genuinely great ones score above 85.`;

function buildWindows(segments, budget = 12000) {
  const windows = [];
  let current = { lines: [], start: 0, end: 0, chars: 0 };
  for (const segment of segments) {
    const line = `[${timestamp(segment.start)}] ${segment.text}`;
    if (current.chars + line.length > budget && current.lines.length) {
      windows.push(current);
      current = { lines: [], start: 0, end: 0, chars: 0 };
    }
    if (!current.lines.length) current.start = segment.start;
    current.lines.push(line);
    current.chars += line.length + 1;
    current.end = segment.end;
  }
  if (current.lines.length) windows.push(current);
  return windows;
}

function parseClips(text) {
  if (!text) return [];
  let raw = String(text).trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) raw = fenced[1];
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return [];
  try {
    const data = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(data.clips) ? data.clips : [];
  } catch {
    return [];
  }
}

async function requestClips(lines, { duration, want, from, to }) {
  const body = {
    model: AI_MODEL,
    temperature: 0.4,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Video length: ${timestamp(duration)}.
Pick the best ${want} clip(s) that fall between ${timestamp(from)} and ${timestamp(to)}.

Transcript:
${lines.join('\n')}`,
      },
    ],
    response_format: { type: 'json_object' },
  };

  let res = await fetch(`${BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  // Not every compatible endpoint accepts response_format.
  if (res.status === 400) {
    delete body.response_format;
    res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  if (!res.ok) throw await apiError(res);

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  return parseClips(Array.isArray(text) ? text.map((part) => part.text || '').join('') : text);
}

/**
 * Ask the model for clips, window by window for long transcripts, then merge.
 */
export async function pickClipsWithAI(transcript, duration, limit = CLIP_COUNT) {
  const segments = transcript.segments || [];
  if (!segments.length) return [];

  const windows = buildWindows(segments).slice(0, 8);
  const collected = [];
  for (const window of windows) {
    try {
      const rows = await requestClips(window.lines, {
        duration,
        want: Math.max(2, Math.min(4, Math.ceil(limit / windows.length) + 1)),
        from: window.start,
        to: window.end,
      });
      collected.push(...rows);
    } catch (err) {
      // One bad window should not lose the rest of the video.
      if (!collected.length) throw err;
      console.warn('[clipper] transcript window failed:', err.message);
    }
  }

  const cleaned = collected
    .map((clip) => sanitizeClip(clip, duration))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  const chosen = [];
  for (const clip of cleaned) {
    if (chosen.length >= limit) break;
    if (chosen.some((kept) => overlapRatio(kept, clip) > 0.35)) continue;
    chosen.push(clip);
  }

  chosen.sort((a, b) => a.start - b.start);
  return chosen.map((clip) => ({
    ...clip,
    cues: captionCues(segments, clip.start, clip.end),
  }));
}

/** Word-timed-ish caption lines for a clip, from transcript segments. */
export function captionCues(segments, start, end, maxChars = 62) {
  const cues = [];
  for (const segment of segments) {
    const s = Math.max(start, segment.start);
    const e = Math.min(end, segment.end);
    if (e - s < 0.25) continue;
    const words = segment.text.split(/\s+/);
    const perLine = Math.max(2, Math.ceil(words.length / Math.max(1, Math.ceil((e - s) / 2.2))));
    const lines = [];
    for (let i = 0; i < words.length; i += perLine) lines.push(words.slice(i, i + perLine).join(' '));
    const span = (e - s) / lines.length;
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i];
      if (!text || text.length > maxChars * 2) continue;
      cues.push({
        start: Math.round((s + i * span) * 100) / 100,
        end: Math.round((s + (i + 1) * span) * 100) / 100,
        text,
      });
    }
  }
  return cues;
}
