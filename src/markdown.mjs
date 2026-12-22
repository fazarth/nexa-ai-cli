import { C, padAnsi, sliceAnsi, strWidth, wrapAnsiLine } from './ansi.mjs';

const CODE_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
  'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from',
  'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of',
  'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'undefined', 'var', 'void', 'while', 'with', 'yield', 'def', 'elif', 'except',
  'lambda', 'pass', 'raise', 'None', 'True', 'False', 'pub', 'fn', 'mut', 'impl',
  'struct', 'enum', 'match', 'use', 'mod', 'type', 'interface', 'implements',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'JOIN',
]);

function highlightCodeLine(line, lang = '') {
  const l = (lang || '').toLowerCase();
  if (l === 'diff') {
    if (line.startsWith('+') && !line.startsWith('+++')) return `${C.green}${line}${C.reset}`;
    if (line.startsWith('-') && !line.startsWith('---')) return `${C.red}${line}${C.reset}`;
    if (line.startsWith('@@')) return `${C.cyan}${line}${C.reset}`;
    return `${C.muted}${line}${C.reset}`;
  }

  let out = '';
  let i = 0;
  const n = line.length;

  while (i < n) {
    // Line comments // or #
    if ((line[i] === '/' && line[i + 1] === '/') || (line[i] === '#' && (l === 'py' || l === 'python' || l === 'bash' || l === 'sh' || l === 'yaml' || l === 'yml' || l === 'toml'))) {
      out += `${C.subtle}${C.italic}${line.slice(i)}${C.reset}`;
      break;
    }
    // Strings
    if (line[i] === '"' || line[i] === "'" || line[i] === '`') {
      const q = line[i];
      let j = i + 1;
      while (j < n) {
        if (line[j] === '\\') { j += 2; continue; }
        if (line[j] === q) { j++; break; }
        j++;
      }
      out += `${C.green}${line.slice(i, j)}${C.reset}`;
      i = j;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(line[i]) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i;
      while (j < n && /[0-9a-fA-Fx._]/.test(line[j])) j++;
      out += `${C.orange}${line.slice(i, j)}${C.reset}`;
      i = j;
      continue;
    }
    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(line[i])) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(line[j])) j++;
      const word = line.slice(i, j);
      if (CODE_KEYWORDS.has(word)) {
        out += `${C.purple}${word}${C.reset}`;
      } else if (line[j] === '(') {
        out += `${C.blueBright}${word}${C.reset}`;
      } else {
        out += `${C.fg}${word}${C.reset}`;
      }
      i = j;
      continue;
    }
    // Punctuation
    if ('{}[]()+-*/=<>!&|?:;,.'.includes(line[i])) {
      out += `${C.cyan}${line[i]}${C.reset}`;
      i++;
      continue;
    }
    out += line[i];
    i++;
  }
  return out;
}

export function renderInlineMarkdown(text) {
  let s = String(text || '');
  // Protect inline code spans first
  const codeSpans = [];
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`${C.bgSurface}${C.cyan} ${code} ${C.reset}`);
    return `\x00CODE${idx}\x00`;
  });

  // Links [label](url)
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => {
    return `${C.blueBright}${C.underline}${label}${C.reset} ${C.subtle}(${url})${C.reset}`;
  });

  // Bold **...** or __...__
  s = s.replace(/\*\*([^*]+)\*\*/g, `${C.bold}${C.white}$1${C.reset}${C.fg}`);
  s = s.replace(/__([^_]+)__/g, `${C.bold}${C.white}$1${C.reset}${C.fg}`);

  // Italic *...*
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, `$1${C.italic}$2${C.reset}${C.fg}`);

  // Restore code spans
  s = s.replace(/\x00CODE(\d+)\x00/g, (_, idx) => codeSpans[Number(idx)] || '');
  return `${C.fg}${s}${C.reset}`;
}

function renderTableBlock(rows, maxWidth) {
  const parsed = rows
    .filter((r) => !/^\s*\|?[\s:-]+\|[\s|:-]*$/.test(r))
    .map((r) =>
      r
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim()),
    );
  if (parsed.length === 0) return [];

  const colCount = Math.max(...parsed.map((r) => r.length));
  const widths = new Array(colCount).fill(3);
  for (const row of parsed) {
    for (let c = 0; c < colCount; c++) {
      widths[c] = Math.max(widths[c], strWidth(row[c] || ''));
    }
  }

  // Shrink columns proportionally if wider than maxWidth
  const overhead = colCount * 3 + 1;
  const avail = Math.max(12, maxWidth - overhead);
  const sumW = widths.reduce((a, b) => a + b, 0);
  if (sumW > avail) {
    for (let c = 0; c < colCount; c++) {
      widths[c] = Math.max(4, Math.floor((widths[c] / sumW) * avail));
    }
  }

  const out = [];
  const sep = `${C.border}├${widths.map((w) => '─'.repeat(w + 2)).join('┼')}┤${C.reset}`;
  const top = `${C.border}┌${widths.map((w) => '─'.repeat(w + 2)).join('┬')}┐${C.reset}`;
  const bot = `${C.border}└${widths.map((w) => '─'.repeat(w + 2)).join('┴')}┘${C.reset}`;

  out.push(top);
  parsed.forEach((row, rIdx) => {
    const cells = widths.map((w, c) => {
      const val = row[c] || '';
      const rendered = rIdx === 0 ? `${C.bold}${C.cyan}${sliceAnsi(val, w)}${C.reset}` : renderInlineMarkdown(sliceAnsi(val, w));
      return ` ${padAnsi(rendered, w)} `;
    });
    out.push(`${C.border}│${C.reset}${cells.join(`${C.border}│${C.reset}`)}${C.border}│${C.reset}`);
    if (rIdx === 0 && parsed.length > 1) out.push(sep);
  });
  out.push(bot);
  return out;
}

/**
 * Render Markdown text into wrapped ANSI lines fitting maxWidth.
 */
export function renderMarkdown(md, maxWidth = 80) {
  const width = Math.max(20, maxWidth);
  const rawLines = String(md || '').split(/\r?\n/);
  const out = [];

  let inCode = false;
  let codeLang = '';
  let tableBuffer = [];

  function flushTable() {
    if (tableBuffer.length > 0) {
      out.push(...renderTableBlock(tableBuffer, width));
      tableBuffer = [];
    }
  }

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const fenceMatch = line.match(/^```([^\s`]*)\s*$/);
    if (fenceMatch) {
      flushTable();
      if (!inCode) {
        inCode = true;
        codeLang = fenceMatch[1] || 'code';
        const label = ` ${codeLang} `;
        const barLen = Math.max(4, width - strWidth(label) - 4);
        out.push(`${C.border}┌─${C.cyan}${C.bold}${label}${C.reset}${C.border}${'─'.repeat(barLen)}┐${C.reset}`);
      } else {
        inCode = false;
        codeLang = '';
        out.push(`${C.border}└${'─'.repeat(Math.max(4, width - 2))}┘${C.reset}`);
      }
      continue;
    }

    if (inCode) {
      const innerWidth = Math.max(10, width - 4);
      const highlighted = highlightCodeLine(line, codeLang);
      const wrapped = wrapAnsiLine(highlighted, innerWidth);
      for (const wl of wrapped) {
        out.push(`${C.border}│${C.reset} ${padAnsi(wl, innerWidth)} ${C.border}│${C.reset}`);
      }
      continue;
    }

    // Detect markdown table rows
    if (/^\s*\|.+\|\s*$/.test(line)) {
      tableBuffer.push(line);
      continue;
    } else {
      flushTable();
    }

    // Blank line
    if (!line.trim()) {
      out.push('');
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|===+|\*\*\*+)\s*$/.test(line)) {
      out.push(`${C.border}${'─'.repeat(Math.min(width, 60))}${C.reset}`);
      continue;
    }

    // Headings
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      const color = lvl === 1 ? C.blueBright : lvl === 2 ? C.cyan : C.fg;
      const prefix = lvl === 1 ? '▌ ' : lvl === 2 ? '▎ ' : '';
      const wrapped = wrapAnsiLine(`${C.bold}${color}${prefix}${hMatch[2]}${C.reset}`, width);
      out.push(...wrapped);
      continue;
    }

    // Blockquote
    const bqMatch = line.match(/^>\s?(.*)$/);
    if (bqMatch) {
      const wrapped = wrapAnsiLine(`${C.muted}${C.italic}${bqMatch[1]}${C.reset}`, width - 3);
      for (const wl of wrapped) {
        out.push(`${C.blue}┃${C.reset} ${wl}`);
      }
      continue;
    }

    // Unordered list
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (ulMatch) {
      const indent = ' '.repeat(Math.min(8, ulMatch[1].length));
      const bullet = `${C.cyan}•${C.reset} `;
      const prefixW = indent.length + 2;
      const wrapped = wrapAnsiLine(renderInlineMarkdown(ulMatch[2]), Math.max(12, width - prefixW));
      wrapped.forEach((wl, idx) => {
        out.push((idx === 0 ? indent + bullet : ' '.repeat(prefixW)) + wl);
      });
      continue;
    }

    // Ordered list
    const olMatch = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
    if (olMatch) {
      const indent = ' '.repeat(Math.min(8, olMatch[1].length));
      const num = `${C.cyan}${olMatch[2]}${C.reset} `;
      const prefixW = indent.length + olMatch[2].length + 1;
      const wrapped = wrapAnsiLine(renderInlineMarkdown(olMatch[3]), Math.max(12, width - prefixW));
      wrapped.forEach((wl, idx) => {
        out.push((idx === 0 ? indent + num : ' '.repeat(prefixW)) + wl);
      });
      continue;
    }

    // Normal paragraph
    const wrapped = wrapAnsiLine(renderInlineMarkdown(line), width);
    out.push(...wrapped);
  }

  flushTable();
  if (inCode) {
    out.push(`${C.border}└${'─'.repeat(Math.max(4, width - 2))}┘${C.reset}`);
  }
  return out;
}

export function renderDiffLines(diffLines, maxWidth = 80, maxLines = 18) {
  const out = [];
  const inner = Math.max(16, maxWidth - 2);
  const shown = diffLines.slice(0, maxLines);
  for (const dl of shown) {
    if (dl.type === 'hunk') {
      out.push(`${C.cyan}${sliceAnsi(dl.text, inner)}${C.reset}`);
    } else if (dl.type === 'add') {
      out.push(`${C.green}+ ${sliceAnsi(dl.text, inner - 2)}${C.reset}`);
    } else if (dl.type === 'del') {
      out.push(`${C.red}- ${sliceAnsi(dl.text, inner - 2)}${C.reset}`);
    } else {
      out.push(`${C.subtle}  ${sliceAnsi(dl.text, inner - 2)}${C.reset}`);
    }
  }
  if (diffLines.length > maxLines) {
    out.push(`${C.subtle}  … +${diffLines.length - maxLines} baris diff lainnya${C.reset}`);
  }
  return out;
}
