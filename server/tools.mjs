/**
 * Helpers for the three standalone tools: caption remover, watermark remover
 * and subtitle maker. Pure functions only; the queue and ffmpeg runs live in
 * index.mjs so every tool follows the same quota and retention rules.
 */

export const TOOL_IDS = new Set(['caption-remover', 'watermark-remover', 'subtitle-maker']);

export const TOOL_LABELS = {
  'caption-remover': 'Caption remover',
  'watermark-remover': 'Watermark remover',
  'subtitle-maker': 'Subtitle maker',
};

const even = (value) => Math.max(2, Math.round(Number(value) / 2) * 2);

function clock(seconds, separator = '.', millis = false) {
  const total = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const tail = millis
    ? String(Math.round((total - Math.floor(total)) * 1000)).padStart(3, '0').slice(0, 3)
    : String(Math.round((total - Math.floor(total)) * 100)).padStart(2, '0').slice(0, 2);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${separator}${tail}`;
}

/** SRT text for a cue list (downloadable subtitles). */
export function buildSrt(cues) {
  return `${cues
    .map((cue, index) => {
      const text = String(cue.text || '').replace(/\s+/g, ' ').trim();
      return `${index + 1}\n${clock(cue.start, ',', true)} --> ${clock(cue.end, ',', true)}\n${text}`;
    })
    .join('\n\n')}\n`;
}

/**
 * Split a pasted script into readable caption lines and spread them over the
 * video by character count. Crude but honest: no fake word timings.
 */
export function scriptCues(text, duration) {
  const clean = String(text || '')
    .replace(/\r/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
  if (!clean || !duration) return [];

  const sentences = clean
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const chunks = [];
  const maxChars = 52;
  for (const sentence of sentences) {
    const words = sentence.split(' ');
    let line = '';
    for (const word of words) {
      if (!line) line = word;
      else if (`${line} ${word}`.length <= maxChars) line += ` ${word}`;
      else {
        chunks.push(line);
        line = word;
      }
    }
    if (line) chunks.push(line);
  }
  if (!chunks.length) return [];

  const totalChars = chunks.reduce((sum, chunk) => sum + chunk.length + 1, 0);
  let at = 0;
  return chunks.map((chunk, index) => {
    const share = ((chunk.length + 1) / totalChars) * duration;
    const start = at;
    const end = index === chunks.length - 1 ? duration : Math.min(duration, at + share);
    at = end;
    return { start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100, text: chunk };
  });
}

/**
 * Crop the caption band away (the band is gone, the frame gets shorter), or
 * blur it. Blur needs the whole frame split so the untouched part stays sharp.
 */
export function captionFilter({ mode, bandPercent, width, height }) {
  const band = Math.min(0.6, Math.max(0.05, Number(bandPercent) / 100 || 0.2));
  const bandH = even(height * band);
  if (mode === 'blur') {
    return {
      filters: `split=2[base][band];[band]crop=iw:${bandH}:0:ih-${bandH},boxblur=18:2[soft];[base][soft]overlay=0:${height - bandH}`,
      outputWidth: even(width),
      outputHeight: even(height),
    };
  }
  return {
    filters: `crop=${even(width)}:${even(height - bandH)}:0:0`,
    outputWidth: even(width),
    outputHeight: even(height - bandH),
  };
}

/** Cover the watermark area with ffmpeg's delogo filter. */
export function watermarkFilter({ corner, sizePercent, width, height }) {
  const pct = Math.min(0.5, Math.max(0.05, Number(sizePercent) / 100 || 0.16));
  const w = even(width * pct);
  const h = even(height * pct);
  const inset = 4;
  const x = corner === 'tl' || corner === 'bl' ? inset : even(width - w - inset);
  const y = corner === 'tl' || corner === 'tr' ? inset : even(height - h - inset);
  return {
    filters: `delogo=x=${x}:y=${y}:w=${w}:h=${h}:show=0`,
    outputWidth: even(width),
    outputHeight: even(height),
  };
}

/** Plan-capped output size for tools that keep the whole frame. */
export function cappedSize(width, height, maxHeight) {
  const cap = maxHeight || height;
  if (!height || height <= cap) return { width: even(width), height: even(height) };
  const scale = cap / height;
  return { width: even(width * scale), height: even(cap) };
}
