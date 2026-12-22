import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { IGNORED_DIRS } from './config.mjs';

export const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file in the workspace with line numbers. Use offset and limit for large files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative or absolute file path' },
          offset: { type: 'integer', description: '1-based start line number (default 1)' },
          limit: { type: 'integer', description: 'Maximum lines to return (default 250)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file in the workspace (automatically backed up for /undo).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative or absolute file path' },
          content: { type: 'string', description: 'Full file content' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace exact text in a file (automatically backed up for /undo). old_string must match uniquely unless replace_all is true.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative or absolute file path' },
          old_string: { type: 'string', description: 'Exact existing text to replace' },
          new_string: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace all occurrences (default false)' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories inside a folder (ignores node_modules and .git).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (default .)' },
          depth: { type: 'integer', description: 'Max recursion depth (default 2, max 4)' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_files',
      description: 'Find file paths matching a glob or substring pattern in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob or substring pattern, e.g. "*.ts" or "gateway"' },
          path: { type: 'string', description: 'Root directory to search (default .)' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: 'Search text or regex pattern across workspace files and return matching file:line:text entries.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Text or regex pattern to search for' },
          path: { type: 'string', description: 'Subdirectory or file to restrict search (default .)' },
          case_sensitive: { type: 'boolean', description: 'Case-sensitive match (default false)' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command in the workspace and return exit code, stdout, and stderr.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
          cwd: { type: 'string', description: 'Optional working directory relative to workspace' },
          timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default 60000)' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'todo_write',
      description: 'Update the structured task checklist displayed in the TUI for multi-step coding work.',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] },
              },
              required: ['id', 'content', 'status'],
            },
          },
        },
        required: ['todos'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'use_skill',
      description: 'Load full instructions for a discovered skill (e.g. antislop, ponytail, debugging, code-review, frontend-ui) from the available skills catalog.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact skill name from available_skills' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch readable text/JSON from an HTTP/HTTPS URL (useful for docs, APIs, or package references).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'HTTP or HTTPS URL to fetch' },
          max_chars: { type: 'integer', description: 'Max characters to return (default 12000)' },
        },
        required: ['url'],
      },
    },
  },
];

export function isReadOnlyTool(name) {
  return (
    name === 'read_file' ||
    name === 'list_files' ||
    name === 'find_files' ||
    name === 'grep_search' ||
    name === 'todo_write' ||
    name === 'use_skill' ||
    name === 'web_fetch'
  );
}

export function isMutatingTool(name) {
  return name === 'write_file' || name === 'edit_file' || name === 'run_command';
}

export function isDangerousCommand(command) {
  const s = String(command || '').toLowerCase();
  return (
    /\brm\s+-rf\b/.test(s) ||
    /\bdel\s+\/[sq]/.test(s) ||
    /\brmdir\s+\/s/.test(s) ||
    /\bgit\s+push\b.*--force/.test(s) ||
    /\bgit\s+reset\s+--hard\b/.test(s) ||
    /\bdrop\s+(table|database)\b/.test(s) ||
    /\bformat\s+[a-z]:/i.test(s)
  );
}

/**
 * Compute compact line diff lines between oldText and newText.
 */
export function computeSimpleDiff(oldText, newText) {
  const oldLines = String(oldText || '').split(/\r?\n/);
  const newLines = String(newText || '').split(/\r?\n/);

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const delSlice = oldLines.slice(prefix, oldLines.length - suffix);
  const addSlice = newLines.slice(prefix, newLines.length - suffix);
  const diffLines = [];

  const ctxBeforeStart = Math.max(0, prefix - 2);
  if (delSlice.length || addSlice.length) {
    diffLines.push({
      type: 'hunk',
      text: `@@ -${prefix + 1},${delSlice.length} +${prefix + 1},${addSlice.length} @@`,
    });
    for (let i = ctxBeforeStart; i < prefix; i++) {
      diffLines.push({ type: 'ctx', text: oldLines[i] });
    }
    for (const l of delSlice.slice(0, 20)) {
      diffLines.push({ type: 'del', text: l });
    }
    if (delSlice.length > 20) {
      diffLines.push({ type: 'hunk', text: `... (${delSlice.length - 20} baris dihapus lainnya)` });
    }
    for (const l of addSlice.slice(0, 20)) {
      diffLines.push({ type: 'add', text: l });
    }
    if (addSlice.length > 20) {
      diffLines.push({ type: 'hunk', text: `... (${addSlice.length - 20} baris ditambah lainnya)` });
    }
    const ctxAfterStart = oldLines.length - suffix;
    const ctxAfterEnd = Math.min(oldLines.length, ctxAfterStart + 2);
    for (let i = ctxAfterStart; i < ctxAfterEnd; i++) {
      diffLines.push({ type: 'ctx', text: oldLines[i] });
    }
  }

  return {
    added: addSlice.length,
    removed: delSlice.length,
    diffLines,
  };
}

function globToRegex(pattern) {
  const escaped = String(pattern || '*')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.');
  return new RegExp(escaped, 'i');
}

function hasRipgrep() {
  try {
    const res = spawnSync('rg', ['--version'], { stdio: 'ignore', timeout: 1000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

let cachedRgAvailable = null;

export function formatToolSummary(name, rawArgs) {
  let args = {};
  try {
    args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {});
  } catch {
    return String(rawArgs || '').slice(0, 60);
  }
  if (name === 'read_file') {
    const range = args.offset || args.limit ? ` (L${args.offset || 1}+${args.limit || 250})` : '';
    return `${args.path || ''}${range}`;
  }
  if (name === 'write_file' || name === 'edit_file') return args.path || '';
  if (name === 'list_files') return args.path || args.dir || '.';
  if (name === 'find_files') return `"${args.pattern || ''}"${args.path ? ` in ${args.path}` : ''}`;
  if (name === 'grep_search') return `"${args.pattern || ''}"${args.path ? ` in ${args.path}` : ''}`;
  if (name === 'run_command') return String(args.command || '').replace(/\s+/g, ' ').slice(0, 72);
  if (name === 'todo_write') {
    const count = Array.isArray(args.todos) ? args.todos.length : 0;
    return `${count} task`;
  }
  if (name === 'use_skill') return args.name || '';
  if (name === 'web_fetch') return String(args.url || '').slice(0, 72);
  return JSON.stringify(args).slice(0, 60);
}

/**
 * Execute an agent tool and return structured { output, summary, diff?, todos?, isError? }.
 */
export async function executeAgentTool({
  name,
  rawArgs,
  cwd,
  mode,
  undoStack,
  skills = [],
  onTodos,
  signal,
}) {
  let parsed = {};
  try {
    parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {});
  } catch (err) {
    return { output: `Error parsing tool arguments: ${err.message}`, isError: true };
  }

  const root = path.resolve(cwd);

  if (mode === 'plan' && isMutatingTool(name)) {
    return {
      output: 'Mode PLAN (read-only) aktif. Perubahan file dan eksekusi command diblokir. Tekan Tab atau ketik /build untuk mengizinkan edit.',
      isError: true,
    };
  }

  if (name === 'read_file') {
    const abs = path.resolve(root, parsed.path || '');
    if (!fs.existsSync(abs)) return { output: `Error: File not found: ${parsed.path}`, isError: true };
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) return { output: `Error: ${parsed.path} is a directory. Use list_files instead.`, isError: true };

    const buf = fs.readFileSync(abs);
    // Basic binary guard
    const sample = buf.subarray(0, 1024);
    if (sample.includes(0)) {
      return { output: `Binary file (${buf.length} bytes): ${parsed.path}`, summary: `binary (${buf.length}B)` };
    }

    const lines = buf.toString('utf8').split(/\r?\n/);
    const offset = Math.max(1, Number(parsed.offset || 1));
    const limit = Math.min(500, Math.max(1, Number(parsed.limit || 250)));
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const padW = String(offset + slice.length).length;
    const numbered = slice.map((l, idx) => `${String(offset + idx).padStart(padW)} | ${l}`).join('\n');
    const truncatedNote = (offset - 1 + slice.length) < lines.length
      ? `\n... (${lines.length - (offset - 1 + slice.length)} more lines; total ${lines.length} lines. Pass offset=${offset + slice.length} to read more)`
      : '';
    return {
      output: `File: ${parsed.path} (lines ${offset}-${offset + slice.length - 1} of ${lines.length})\n${numbered}${truncatedNote}`.slice(0, 28_000),
      summary: `${slice.length}/${lines.length} baris`,
    };
  }

  if (name === 'list_files') {
    const rel = parsed.path || parsed.dir || '.';
    const abs = path.resolve(root, rel);
    if (!fs.existsSync(abs)) return { output: `Error: Directory not found: ${rel}`, isError: true };
    const maxDepth = Math.min(4, Math.max(1, Number(parsed.depth || 2)));
    const lines = [];

    function walk(dir, indent, depth) {
      if (lines.length >= 250 || depth > maxDepth) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const ent of entries) {
        if (lines.length >= 250) break;
        if (ent.isDirectory()) {
          if (IGNORED_DIRS.has(ent.name)) continue;
          lines.push(`${indent}${ent.name}/`);
          if (depth < maxDepth) walk(path.join(dir, ent.name), indent + '  ', depth + 1);
        } else {
          lines.push(`${indent}${ent.name}`);
        }
      }
    }

    walk(abs, '', 1);
    return {
      output: lines.length ? lines.join('\n') : '(empty directory)',
      summary: `${lines.length} item`,
    };
  }

  if (name === 'find_files') {
    const startDir = path.resolve(root, parsed.path || '.');
    if (!fs.existsSync(startDir)) return { output: `Error: Directory not found: ${parsed.path}`, isError: true };
    const pat = String(parsed.pattern || '').trim();
    const isGlob = /[*?[\]]/.test(pat);
    const regex = isGlob ? globToRegex(pat) : new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const matches = [];

    function walk(dir, depth) {
      if (matches.length >= 150 || depth > 10) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (matches.length >= 150) break;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (IGNORED_DIRS.has(ent.name)) continue;
          walk(full, depth + 1);
        } else {
          const rel = path.relative(root, full).replace(/\\/g, '/');
          if (regex.test(rel) || regex.test(ent.name)) {
            matches.push(rel);
          }
        }
      }
    }

    walk(startDir, 0);
    return {
      output: matches.length ? matches.join('\n') : `No files matched "${pat}".`,
      summary: `${matches.length} file`,
    };
  }

  if (name === 'grep_search') {
    const targetDir = path.resolve(root, parsed.path || '.');
    if (!fs.existsSync(targetDir)) return { output: `Error: Path not found: ${parsed.path}`, isError: true };
    const pattern = String(parsed.pattern || '');
    if (!pattern) return { output: 'Error: pattern is required', isError: true };

    if (cachedRgAvailable === null) cachedRgAvailable = hasRipgrep();

    if (cachedRgAvailable) {
      const rgArgs = ['--line-number', '--no-heading', '--color=never', '--max-count=50', '--max-columns=240'];
      if (!parsed.case_sensitive) rgArgs.push('-i');
      for (const ign of IGNORED_DIRS) {
        rgArgs.push('--glob', `!${ign}/**`);
      }
      rgArgs.push(pattern, targetDir);
      const res = spawnSync('rg', rgArgs, { encoding: 'utf8', timeout: 8000, maxBuffer: 512 * 1024 });
      if (res.status === 0 && res.stdout) {
        const lines = res.stdout.trim().split(/\r?\n/).slice(0, 80).map((l) => {
          return l.startsWith(root) ? path.relative(root, l).replace(/\\/g, '/') : l.replace(/\\/g, '/');
        });
        return { output: lines.join('\n'), summary: `${lines.length} cocok` };
      }
      if (res.status === 1) {
        return { output: `No matches found for "${pattern}".`, summary: '0 cocok' };
      }
    }

    // Pure Node fallback
    let re;
    try {
      re = new RegExp(pattern, parsed.case_sensitive ? '' : 'i');
    } catch {
      re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), parsed.case_sensitive ? '' : 'i');
    }

    const hits = [];
    function scanFile(filePath) {
      if (hits.length >= 80) return;
      try {
        const stat = fs.statSync(filePath);
        if (stat.size > 512_000) return;
        const buf = fs.readFileSync(filePath);
        if (buf.subarray(0, 512).includes(0)) return;
        const textLines = buf.toString('utf8').split(/\r?\n/);
        const rel = path.relative(root, filePath).replace(/\\/g, '/');
        for (let i = 0; i < textLines.length; i++) {
          if (re.test(textLines[i])) {
            hits.push(`${rel}:${i + 1}:${textLines[i].slice(0, 200)}`);
            if (hits.length >= 80) break;
          }
        }
      } catch {}
    }

    function walk(dir, depth) {
      if (hits.length >= 80 || depth > 8) return;
      const st = fs.statSync(dir);
      if (st.isFile()) { scanFile(dir); return; }
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (hits.length >= 80) break;
        if (ent.isDirectory()) {
          if (IGNORED_DIRS.has(ent.name)) continue;
          walk(path.join(dir, ent.name), depth + 1);
        } else if (ent.isFile()) {
          scanFile(path.join(dir, ent.name));
        }
      }
    }

    walk(targetDir, 0);
    return {
      output: hits.length ? hits.join('\n') : `No matches found for "${pattern}".`,
      summary: `${hits.length} cocok`,
    };
  }

  if (name === 'write_file') {
    const abs = path.resolve(root, parsed.path || '');
    const existed = fs.existsSync(abs);
    const prevContent = existed ? fs.readFileSync(abs, 'utf8') : '';
    undoStack.push({ abs, existed, prevContent: existed ? prevContent : null });
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const nextContent = String(parsed.content ?? '');
    fs.writeFileSync(abs, nextContent, 'utf8');
    const diff = computeSimpleDiff(prevContent, nextContent);
    return {
      output: `${existed ? 'Updated' : 'Created'} ${parsed.path} (${nextContent.length} bytes, +${diff.added} -${diff.removed})`,
      summary: `${existed ? 'update' : 'new'} +${diff.added} -${diff.removed}`,
      diff,
    };
  }

  if (name === 'edit_file') {
    const abs = path.resolve(root, parsed.path || '');
    if (!fs.existsSync(abs)) return { output: `Error: File not found: ${parsed.path}`, isError: true };
    const src = fs.readFileSync(abs, 'utf8');
    const oldStr = parsed.old_string ?? parsed.target ?? '';
    const newStr = parsed.new_string ?? parsed.replacement ?? '';
    if (!oldStr) return { output: 'Error: old_string cannot be empty', isError: true };

    const count = src.split(oldStr).length - 1;
    if (count === 0) {
      return { output: `Error: old_string not found in ${parsed.path}. Read the file again to verify exact whitespace.`, isError: true };
    }
    if (count > 1 && !parsed.replace_all) {
      return { output: `Error: old_string matched ${count} times in ${parsed.path}. Provide more surrounding context or pass replace_all: true.`, isError: true };
    }

    undoStack.push({ abs, existed: true, prevContent: src });
    const updated = parsed.replace_all ? src.split(oldStr).join(newStr) : src.replace(oldStr, newStr);
    fs.writeFileSync(abs, updated, 'utf8');
    const diff = computeSimpleDiff(src, updated);
    return {
      output: `Edited ${parsed.path} (+${diff.added} -${diff.removed})`,
      summary: `+${diff.added} -${diff.removed}`,
      diff,
    };
  }

  if (name === 'run_command') {
    const command = String(parsed.command || '').trim();
    if (!command) return { output: 'Error: empty command', isError: true };
    const execCwd = parsed.cwd ? path.resolve(root, parsed.cwd) : root;
    const timeoutMs = Math.min(180_000, Math.max(2000, Number(parsed.timeout_ms || 60_000)));

    return await new Promise((resolve) => {
      const child = spawn(command, {
        cwd: execCwd,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let out = '';
      let killedByTimeout = false;
      let killedByAbort = false;

      const append = (chunk) => {
        if (out.length < 24_000) out += chunk.toString('utf8');
      };
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      const timer = setTimeout(() => {
        killedByTimeout = true;
        try { child.kill('SIGTERM'); } catch {}
      }, timeoutMs);

      const onAbort = () => {
        killedByAbort = true;
        try { child.kill('SIGTERM'); } catch {}
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (err) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ output: `Error running command: ${err.message}`, isError: true, summary: 'error' });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const trimmed = out.trim().slice(0, 16_000);
        if (killedByAbort) {
          resolve({ output: `Command cancelled.\n${trimmed}`.trim(), isError: true, summary: 'cancelled' });
          return;
        }
        if (killedByTimeout) {
          resolve({ output: `Command timed out after ${timeoutMs}ms.\n${trimmed}`.trim(), isError: true, summary: 'timeout' });
          return;
        }
        const ok = code === 0;
        resolve({
          output: `Exit ${code ?? 0}${trimmed ? `\n${trimmed}` : ''}`,
          isError: !ok,
          summary: `exit ${code ?? 0}`,
        });
      });
    });
  }

  if (name === 'todo_write') {
    const todos = Array.isArray(parsed.todos) ? parsed.todos : [];
    if (onTodos) onTodos(todos);
    return {
      output: `Updated ${todos.length} todo item(s).`,
      summary: `${todos.filter((t) => t.status === 'completed').length}/${todos.length} selesai`,
      todos,
    };
  }

  if (name === 'use_skill') {
    const reqName = String(parsed.name || '').trim().toLowerCase();
    const match = skills.find((s) => s.name === reqName) || skills.find((s) => s.name.includes(reqName));
    if (!match) {
      const avail = skills.map((s) => s.name).join(', ');
      return { output: `Skill "${parsed.name}" tidak ditemukan. Tersedia: ${avail}`, isError: true };
    }
    return {
      output: `<skill name="${match.name}" source="${match.source}">\n${match.content.slice(0, 18_000)}\n</skill>`,
      summary: `loaded ${match.name}`,
    };
  }

  if (name === 'web_fetch') {
    const url = String(parsed.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return { output: 'Error: URL harus diawali http:// atau https://', isError: true };
    }
    const maxChars = Math.min(24_000, Math.max(500, Number(parsed.max_chars || 12_000)));
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'nexa-cli/2.0', Accept: 'text/html,application/json,text/plain,*/*' },
        signal,
      });
      const raw = await res.text();
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      let clean = raw;
      if (ctype.includes('html')) {
        clean = raw
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      }
      return {
        output: `HTTP ${res.status} (${url})\n${clean.slice(0, maxChars)}`,
        isError: !res.ok,
        summary: `HTTP ${res.status}`,
      };
    } catch (err) {
      return { output: `web_fetch error: ${err.message}`, isError: true, summary: 'fetch error' };
    }
  }

  return { output: `Unknown tool: ${name}`, isError: true };
}
