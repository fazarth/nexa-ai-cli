/**
 * ANSI escape helpers, color palette, Unicode display width & ANSI-aware wrapping.
 */

const CSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_TOKEN_REGEX = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  underline: '\x1b[4m',
  inverse: '\x1b[7m',

  // Foreground (TrueColor)
  fg: '\x1b[38;2;226;232;240m',        // slate-200
  muted: '\x1b[38;2;148;163;184m',     // slate-400
  subtle: '\x1b[38;2;100;116;139m',    // slate-500
  border: '\x1b[38;2;51;65;85m',       // slate-700
  blue: '\x1b[38;2;59;130;246m',       // blue-500
  blueBright: '\x1b[38;2;96;165;250m', // blue-400
  cyan: '\x1b[38;2;34;211;238m',       // cyan-400
  green: '\x1b[38;2;52;211;153m',      // emerald-400
  yellow: '\x1b[38;2;251;191;36m',     // amber-400
  red: '\x1b[38;2;248;113;113m',       // red-400
  purple: '\x1b[38;2;167;139;250m',    // violet-400
  orange: '\x1b[38;2;251;146;60m',     // orange-400
  white: '\x1b[38;2;255;255;255m',

  // Backgrounds
  bgPanel: '\x1b[48;2;15;23;42m',      // slate-900
  bgSurface: '\x1b[48;2;30;41;59m',    // slate-800
  bgUser: '\x1b[48;2;23;37;84m',       // blue-950
  bgBlue: '\x1b[48;2;37;99;235m',      // blue-600
  bgGreen: '\x1b[48;2;6;78;59m',       // emerald-900
  bgRed: '\x1b[48;2;127;29;29m',       // red-900
  bgAmber: '\x1b[48;2;120;53;15m',     // amber-900
  bgPurple: '\x1b[48;2;76;29;149m',    // violet-900
  bgDefault: '\x1b[49m',
};

export function stripAnsi(str) {
  return String(str || '').replace(OSC_REGEX, '').replace(CSI_REGEX, '');
}

function isCombining(cp) {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    cp === 0x200d
  );
}

function isFullwidthCodePoint(cp) {
  if (cp < 0x1100) return false;
  return (
    cp <= 0x115f ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
    (cp >= 0x3250 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4c6) ||
    (cp >= 0xa960 && cp <= 0xa97c) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6b) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1b000 && cp <= 0x1b001) ||
    (cp >= 0x1f200 && cp <= 0x1f251) ||
    (cp >= 0x1f300 && cp <= 0x1faf8) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function charWidth(ch) {
  const cp = ch.codePointAt(0);
  if (cp == null) return 0;
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (isCombining(cp)) return 0;
  return isFullwidthCodePoint(cp) ? 2 : 1;
}

export function strWidth(str) {
  const clean = stripAnsi(str).replace(/\t/g, '    ');
  let w = 0;
  for (const ch of clean) {
    w += charWidth(ch);
  }
  return w;
}

/**
 * Truncate an ANSI string to fit within maxCols visual columns.
 */
export function sliceAnsi(str, maxCols, ellipsis = '…') {
  if (maxCols <= 0) return '';
  const total = strWidth(str);
  if (total <= maxCols) return str;

  const ellW = ellipsis ? strWidth(ellipsis) : 0;
  const limit = Math.max(0, maxCols - ellW);
  let width = 0;
  let out = '';
  let sawAnsi = false;

  const parts = String(str).split(ANSI_TOKEN_REGEX);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('\x1b')) {
      out += part;
      sawAnsi = true;
      continue;
    }
    for (const rawCh of part) {
      const ch = rawCh === '\t' ? '    ' : rawCh;
      const cw = rawCh === '\t' ? 4 : charWidth(ch);
      if (width + cw > limit) {
        return out + (sawAnsi ? C.reset : '') + ellipsis;
      }
      out += ch;
      width += cw;
    }
  }
  return out;
}

export function padAnsi(str, targetCols, fill = ' ') {
  const truncated = sliceAnsi(str, targetCols);
  const w = strWidth(truncated);
  if (w >= targetCols) return truncated;
  return truncated + fill.repeat(targetCols - w);
}

/**
 * Wrap a single line (no embedded \n) into visual lines of width <= maxCols,
 * preserving active ANSI SGR sequences across line breaks.
 */
export function wrapAnsiLine(line, maxCols) {
  const widthLimit = Math.max(4, maxCols);
  const cleanLine = String(line || '').replace(/\t/g, '    ');
  if (strWidth(cleanLine) <= widthLimit) return [cleanLine];

  const tokens = cleanLine.split(ANSI_TOKEN_REGEX);
  const out = [];
  let cur = '';
  let curW = 0;
  let activeCodes = [];

  function pushLine() {
    out.push(cur + (activeCodes.length ? C.reset : ''));
    cur = activeCodes.join('');
    curW = 0;
  }

  // Word-aware split within non-ANSI chunks
  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith('\x1b')) {
      cur += token;
      if (token === '\x1b[0m' || token === '\x1b[m') {
        activeCodes = [];
      } else {
        activeCodes.push(token);
      }
      continue;
    }

    // Split preserving spaces so words wrap cleanly
    const words = token.split(/( +)/);
    for (const word of words) {
      if (!word) continue;
      const ww = strWidth(word);
      if (curW > 0 && curW + ww > widthLimit) {
        // Trim leading spaces at start of wrapped line
        if (/^ +$/.test(word)) continue;
        pushLine();
      }
      if (ww <= widthLimit) {
        cur += word;
        curW += ww;
      } else {
        // Hard-break a word wider than widthLimit
        for (const ch of word) {
          const cw = charWidth(ch);
          if (curW > 0 && curW + cw > widthLimit) {
            pushLine();
          }
          cur += ch;
          curW += cw;
        }
      }
    }
  }

  if (cur || out.length === 0) {
    out.push(cur + (activeCodes.length ? C.reset : ''));
  }
  return out;
}

export function wrapAnsi(text, maxCols) {
  const lines = String(text || '').split(/\r?\n/);
  const result = [];
  for (const line of lines) {
    result.push(...wrapAnsiLine(line, maxCols));
  }
  return result;
}
