/**
 * Build a burnable .ass subtitle file for one clip.
 * Times are relative to the clip start.
 */
function assTime(seconds) {
  const total = Math.max(0, seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const cs = Math.round((total - Math.floor(total)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(Math.min(99, cs)).padStart(2, '0')}`;
}

function wrapText(text, maxChars = 24) {
  const words = String(text)
    .replace(/[{}]/g, '')
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    if (!line) line = word;
    else if (`${line} ${word}`.length <= maxChars) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, 3).join('\\N');
}

/**
 * A one-line, top-right burn-in for watermarked (free) exports.
 * Uses libass because this ffmpeg build has no drawtext filter.
 */
export function buildWatermarkAss({ width, height, duration, label = 'Clipex AI' }) {
  const fontSize = Math.max(18, Math.round(height / 26));
  const margin = Math.max(12, Math.round(height / 36));
  const pad = Math.max(6, Math.round(fontSize / 4));
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: WM,Anton,${fontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H9A000000,0,0,0,0,100,100,1,0,3,${pad},0,9,${margin},${margin},${margin},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  return `${header}Dialogue: 0,0:00:00.00,${assTime(Math.max(1, duration))},WM,,0,0,0,,${label}\n`;
}

export function buildAssFile(cues, clipStart, clipEnd, { width = 1080, height = 1920 } = {}) {
  const fontSize = Math.max(20, Math.round(height * 0.042));
  const marginV = Math.max(24, Math.round(height * 0.1));
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Anton,${fontSize},&H00FFFFFF,&H000000FF,&H00101010,&HB0000000,0,0,0,0,100,100,0,0,1,5,3,2,80,80,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = [];
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  for (const cue of sorted) {
    const start = Math.max(clipStart, cue.start);
    const end = Math.min(clipEnd, cue.end);
    if (end - start < 0.2) continue;
    const text = wrapText(cue.text);
    if (!text) continue;
    events.push(
      `Dialogue: 0,${assTime(start - clipStart)},${assTime(end - clipStart)},Cap,,0,0,0,,${text}`,
    );
  }
  return `${header}${events.join('\n')}\n`;
}
