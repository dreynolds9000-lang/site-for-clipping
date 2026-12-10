import { ffmpegPath, run } from './ffmpeg.mjs';

const SILENCE_DB = Number(process.env.SILENCE_DB || -32);
const SILENCE_MIN = 0.45;
const MERGE_GAP = 0.7;
const TARGET = 28;
const MAX = 55;
const MIN = 10;

export const CLIP_COUNT = Math.max(1, Math.min(12, Number(process.env.CLIP_COUNT) || 6));

function toIntervals(stderr) {
  const starts = [...stderr.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...stderr.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
  const out = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = Math.max(0, starts[i]);
    const end = ends[i] ?? start + 1;
    if (end > start) out.push({ start, end });
  }
  return out;
}

/**
 * Detect the stretches where someone is actually talking, so we never cut
 * mid-silence or in the middle of dead air.
 */
async function detectSpeechRuns(audioPath, duration) {
  const { stderr } = await run(ffmpegPath, [
    '-hide_banner', '-nostats',
    '-i', audioPath,
    '-af', `silencedetect=noise=${SILENCE_DB}dB:d=${SILENCE_MIN}`,
    '-f', 'null', '-',
  ]);

  const silences = toIntervals(stderr).sort((a, b) => a.start - b.start);
  const runs = [];
  let cursor = 0;
  for (const silence of silences) {
    if (silence.start - cursor > 0.15) runs.push({ start: cursor, end: Math.min(silence.start, duration) });
    cursor = Math.max(cursor, silence.end);
  }
  if (duration - cursor > 0.15) runs.push({ start: cursor, end: duration });

  // Bridge short pauses so a clip does not break on every breath.
  const merged = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && run.start - last.end <= MERGE_GAP) last.end = run.end;
    else merged.push({ ...run });
  }
  return merged.filter((run) => run.end - run.start > 0.4);
}

function speechIn(runs, start, end) {
  let total = 0;
  for (const run of runs) {
    total += Math.max(0, Math.min(end, run.end) - Math.max(start, run.start));
  }
  return total;
}

/**
 * Score a candidate window on three things a short clip needs:
 *   hook      – does speech grab you in the first few seconds?
 *   pacing    – is it tight, with little dead air and a sensible length?
 *   substance – is there enough talking to land one clear idea?
 * The overall score is their weighted average, so the breakdown always adds up.
 */
function scoreBreakdown(runs, start, end) {
  const length = end - start;
  if (length <= 0) return { score: 0, scores: { hook: 0, pacing: 0, substance: 0 } };

  const speech = speechIn(runs, start, end);
  const density = Math.min(1, speech / length);
  const fit = Math.max(0, 1 - Math.abs(length - 28) / 34);

  const hookWindow = Math.min(4, length);
  const hookSpeech = hookWindow > 0 ? speechIn(runs, start, start + hookWindow) / hookWindow : 0;

  const scores = {
    hook: Math.round(100 * Math.min(1, hookSpeech)),
    pacing: Math.round(100 * (0.6 * fit + 0.4 * density)),
    substance: Math.round(100 * Math.min(1, 0.55 * density + 0.45 * Math.min(1, speech / 18))),
  };
  const score = Math.round(0.3 * scores.hook + 0.3 * scores.pacing + 0.4 * scores.substance);
  return { score, scores };
}

/** Plain-language label for an overall score. */
export function scoreVerdict(score) {
  if (score >= 85) return 'Must post';
  if (score >= 70) return 'Strong';
  if (score >= 55) return 'Solid';
  if (score >= 40) return 'Rough';
  return 'Weak';
}

export function timestamp(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Even slices, used when a video has no audio track to analyse. */
export function uniformClips(duration, limit = CLIP_COUNT) {
  const length = 25;
  const count = Math.max(1, Math.min(limit, Math.floor(duration / 12) || 1));
  const step = Math.max(length, Math.floor(duration / count));
  const clips = [];
  for (let i = 0; i < count; i += 1) {
    const start = Math.min(duration - 1, Math.round(i * step));
    const end = Math.min(duration, start + Math.min(MAX, length));
    if (end - start < 5) break;
    clips.push({
      start,
      end,
      score: 55,
      scores: { hook: 50, pacing: 55, substance: 55 },
      title: `Moment at ${timestamp(start)}`,
      hook: 'Evenly spaced cut — this file has no audio to analyse.',
      reason: 'No audio track available, so these are evenly spaced cuts with neutral scores.',
    });
  }
  return clips;
}

export async function analyzeHeuristic({ audioPath, duration, clips = CLIP_COUNT }) {
  const runs = await detectSpeechRuns(audioPath, duration);
  if (!runs.length) return uniformClips(duration, clips);

  // Break very long speech runs into cuttable pieces.
  const pieces = [];
  for (const run of runs) {
    let start = run.start;
    while (run.end - start > MAX) {
      pieces.push({ start, end: start + MAX });
      start += MAX;
    }
    if (run.end - start > 1) pieces.push({ start, end: run.end });
  }

  const windows = [];
  let current = null;
  for (const piece of pieces) {
    if (!current) {
      current = { ...piece };
      continue;
    }
    const gap = piece.start - current.end;
    const length = piece.end - current.start;
    if (gap <= 2 && length <= MAX && current.end - current.start < TARGET) {
      current.end = piece.end;
    } else {
      if (current.end - current.start >= MIN) windows.push(current);
      current = { ...piece };
    }
  }
  if (current && current.end - current.start >= MIN) windows.push(current);
  if (!windows.length) return uniformClips(duration, clips);

  const scored = windows.map((w) => {
    const start = Math.max(0, Math.floor(w.start * 10) / 10);
    const end = Math.min(duration, Math.ceil(w.end * 10) / 10);
    const { score, scores } = scoreBreakdown(runs, start, end);
    return {
      start,
      end,
      score,
      scores,
      title: `Strong stretch at ${timestamp(start)}`,
      hook: 'Dense speech with no dead air.',
      reason: 'Scored on how fast the talking starts, how tight the pacing is and how much substance fits in.',
    };
  });

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, clips)
    .sort((a, b) => a.start - b.start);
}

export function sanitizeClip(clip, duration) {
  let start = Number(clip.start);
  let end = Number(clip.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  start = Math.max(0, Math.min(duration - 3, start));
  end = Math.min(duration, Math.max(start + 3, end));
  if (end - start < 3) return null;
  const score = Math.max(0, Math.min(100, Math.round(Number(clip.score) || 60)));
  const rawScores = clip.scores && typeof clip.scores === 'object' ? clip.scores : {};
  const part = (key) => {
    const value = Number(rawScores[key]);
    return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : score;
  };
  return {
    start: Math.round(start * 10) / 10,
    end: Math.round(end * 10) / 10,
    score,
    scores: { hook: part('hook'), pacing: part('pacing'), substance: part('substance') },
    title: String(clip.title || 'Untitled clip').slice(0, 90).trim() || 'Untitled clip',
    hook: String(clip.hook || '').slice(0, 220).trim(),
    reason: String(clip.reason || '').slice(0, 220).trim(),
  };
}

export function overlapRatio(a, b) {
  const overlap = Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
  const shortest = Math.min(a.end - a.start, b.end - b.start) || 1;
  return overlap / shortest;
}
