import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { C, padAnsi, sliceAnsi, strWidth, wrapAnsiLine } from './ansi.mjs';
import { renderDiffLines, renderMarkdown } from './markdown.mjs';
import {
  createSessionId,
  deleteSession,
  fmtRp,
  gatherWorkspaceContext,
  getLastWorkspaceSession,
  listAllSessions,
  listRecentWorkspaces,
  listSubdirectories,
  listWorkspaceFiles,
  listWorkspaceSessions,
  loadConfig,
  loadSession,
  renameSession,
  saveConfig,
  saveSession,
} from './config.mjs';
import {
  CLI_VERSION,
  checkTopupOrderStatus,
  createTopupOrder,
  fetchBalance,
  fetchModels,
  fetchPackages,
} from './api.mjs';
import { renderQrTerminalLines } from './qr.mjs';
import {
  detectDroppedFilePath,
  isImagePath,
  loadAttachmentFromPath,
  readClipboardImage,
} from './attachments.mjs';
import { discoverSkills } from './skills.mjs';
import { McpManager } from './mcp.mjs';
import {
  buildSystemPrompt,
  buildUserMessagePayload,
  compactConversation,
  estimateContextTokens,
  runAgentTurn,
} from './agent.mjs';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const SLASH_COMMANDS = [
  { cmd: '/model', args: '[id]', desc: 'Switch AI model (open picker or set directly)' },
  { cmd: '/models', args: '', desc: 'Open live model picker with rates' },
  { cmd: '/attach', args: '<path>', desc: 'Attach image (.png/.jpg) or file to prompt' },
  { cmd: '/paste', args: '', desc: 'Paste image from clipboard (or press Alt+V)' },
  { cmd: '/clear-attach', args: '', desc: 'Clear all queued image/file attachments' },
  { cmd: '/mcp', args: '', desc: 'Inspect & manage MCP servers and tools' },
  { cmd: '/skills', args: '', desc: 'Manage skills (antislop, ponytail, debugging, etc.)' },
  { cmd: '/skill', args: '<name>', desc: 'Pin a specific skill for this session' },
  { cmd: '/plan', args: '', desc: 'PLAN mode (read-only analysis & design)' },
  { cmd: '/build', args: '', desc: 'BUILD mode (auto-edit, confirm shell commands)' },
  { cmd: '/auto', args: '', desc: 'AUTO mode (auto-execute edits & commands)' },
  { cmd: '/budget', args: '<rp>', desc: 'Set session spending cap in IDR' },
  { cmd: '/undo', args: '', desc: 'Revert the last file edit made by the agent' },
  { cmd: '/compact', args: '[auto]', desc: 'Compact chat history or toggle auto-compact' },
  { cmd: '/sessions', args: '', desc: 'Manage sessions (workspace / all, rename, delete)' },
  { cmd: '/project', args: '[path]', desc: 'Select or switch active project folder (Ctrl+O)' },
  { cmd: '/cd', args: '<path>', desc: 'Change active workspace directory' },
  { cmd: '/files', args: '', desc: 'Search & attach @file or @folder/ (Ctrl+P)' },
  { cmd: '/new', args: '', desc: 'Start a new conversation session' },
  { cmd: '/copy', args: '', desc: 'Copy the last response to clipboard' },
  { cmd: '/balance', args: '', desc: 'Check & refresh live account balance' },
  { cmd: '/topup', args: '[rp]', desc: 'Top up balance (QRIS / USDT)' },
  { cmd: '/thinking', args: '', desc: 'Show / hide model reasoning blocks' },
  { cmd: '/mouse', args: '', desc: 'Toggle mouse scroll (off for native text select)' },
  { cmd: '/help', args: '', desc: 'Show keyboard shortcuts & slash commands' },
  { cmd: '/exit', args: '', desc: 'Exit NEXA Code & print session cost summary' },
];

const MODES = ['build', 'auto', 'plan'];

function modeBadge(mode) {
  if (mode === 'plan') return { label: 'PLAN', color: C.yellow, bg: C.bgAmber };
  if (mode === 'auto') return { label: 'AUTO', color: C.green, bg: C.bgGreen };
  return { label: 'BUILD', color: C.blueBright, bg: C.bgBlue };
}

function openUrlInBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', String(url).replace(/&/g, '^&')], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch {
    return false;
  }
}

function copyToClipboard(text) {
  try {
    if (process.platform === 'win32') {
      spawnSync('powershell', ['-NoProfile', '-Command', '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $input | Out-String | Set-Clipboard'], {
        input: text,
        encoding: 'utf8',
        timeout: 3000,
      });
      return true;
    }
    if (process.platform === 'darwin') {
      spawnSync('pbcopy', { input: text, encoding: 'utf8', timeout: 3000 });
      return true;
    }
    const r = spawnSync('xclip', ['-selection', 'clipboard'], { input: text, encoding: 'utf8', timeout: 3000 });
    if (r.status === 0) return true;
    const w = spawnSync('xsel', ['--clipboard', '--input'], { input: text, encoding: 'utf8', timeout: 3000 });
    return w.status === 0;
  } catch {
    return false;
  }
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCtx(tokens) {
  if (!tokens) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return String(tokens);
}

/**
 * Parse raw stdin input stream into structured key/mouse/paste events.
 */
function emitModifiedKey(cp, mod, onEvent) {
  const bits = Math.max(0, mod - 1);
  const shift = (bits & 1) !== 0;
  const alt = (bits & 2) !== 0;
  const ctrl = (bits & 4) !== 0;

  if (cp === 13) {
    onEvent({ type: 'key', name: (shift || alt || ctrl) ? 'newline' : 'enter' });
    return;
  }
  if (cp === 27) {
    onEvent({ type: 'key', name: 'esc' });
    return;
  }
  if (cp === 9) {
    onEvent({ type: 'key', name: shift ? 'shift-tab' : 'tab' });
    return;
  }
  if (cp === 127 || cp === 8) {
    onEvent({ type: 'key', name: (ctrl || alt) ? 'ctrl-w' : 'backspace' });
    return;
  }
  if (ctrl && !alt) {
    const ch = String.fromCodePoint(cp).toLowerCase();
    if (ch === 'j') {
      onEvent({ type: 'key', name: 'newline' });
      return;
    }
    if ('acdeklmnoprstuvwx'.includes(ch)) {
      onEvent({ type: 'key', name: `ctrl-${ch}` });
      return;
    }
  }
  if (alt && !ctrl) {
    const ch = String.fromCodePoint(cp).toLowerCase();
    if (ch === 'v') { onEvent({ type: 'key', name: 'alt-v' }); return; }
    if (ch === 'b') { onEvent({ type: 'key', name: 'alt-left' }); return; }
    if (ch === 'f') { onEvent({ type: 'key', name: 'alt-right' }); return; }
  }
  if (cp >= 32 && !ctrl && !alt) {
    let ch = String.fromCodePoint(cp);
    if (shift && cp >= 97 && cp <= 122) ch = ch.toUpperCase();
    onEvent({ type: 'char', ch });
  }
}

export function createKeyParser(onEvent) {
  let buf = '';
  let inPaste = false;
  let pasteBuf = '';
  let escTimer = null;

  function flushEsc() {
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    if (buf === '\x1b') {
      buf = '';
      onEvent({ type: 'key', name: 'esc' });
    }
  }

  function feed(chunk) {
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    buf += chunk.toString('utf8');

    while (buf.length > 0) {
      if (inPaste) {
        const endIdx = buf.indexOf('\x1b[201~');
        if (endIdx === -1) {
          pasteBuf += buf;
          buf = '';
          break;
        }
        pasteBuf += buf.slice(0, endIdx);
        buf = buf.slice(endIdx + 6);
        inPaste = false;
        const text = pasteBuf;
        pasteBuf = '';
        onEvent({ type: 'paste', text });
        continue;
      }

      if (buf.startsWith('\x1b[200~')) {
        inPaste = true;
        pasteBuf = '';
        buf = buf.slice(6);
        continue;
      }

      // SGR mouse: \x1b[<btn;x;yM or m
      if (buf.startsWith('\x1b[<')) {
        const m = buf.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
        if (m) {
          buf = buf.slice(m[0].length);
          onEvent({
            type: 'mouse',
            btn: Number(m[1]),
            col: Number(m[2]),
            row: Number(m[3]),
            release: m[4] === 'm',
          });
          continue;
        }
        if (buf.length < 24) break;
      }

      // CSI sequences (including Kitty CSI-u, xterm modifyOtherKeys, modified arrows, and Win32 input)
      if (buf.startsWith('\x1b[')) {
        const m = buf.match(/^\x1b\[([0-9;:?]*[A-Za-z~_])/);
        if (!m) {
          if (buf.length < 32) break;
          buf = buf.slice(2);
          continue;
        }
        const seq = m[1];
        buf = buf.slice(m[0].length);

        const ku = seq.match(/^(\d+)(?::\d+)*(?:;(\d+)(?::(\d+))?)?u$/);
        if (ku) {
          const eventType = Number(ku[3] || 1);
          if (eventType !== 3) {
            emitModifiedKey(Number(ku[1]), Number(ku[2] || 1), onEvent);
          }
          continue;
        }

        const mok = seq.match(/^27;(\d+);(\d+)~$/);
        if (mok) {
          emitModifiedKey(Number(mok[2]), Number(mok[1]), onEvent);
          continue;
        }

        const win32 = seq.match(/^(\d+);(\d+);(\d+);(\d+);(\d+);(\d+)_$/);
        if (win32) {
          const vk = Number(win32[1]);
          const uc = Number(win32[3]);
          const kd = Number(win32[4]);
          const cs = Number(win32[5]);
          const rc = Math.max(1, Math.min(Number(win32[6]) || 1, 16));
          if (kd === 0) continue;
          const shift = (cs & 0x10) !== 0;
          const ctrl = (cs & 0x0C) !== 0;
          const alt = (cs & 0x03) !== 0;
          if (vk === 13) onEvent({ type: 'key', name: (shift || ctrl || alt) ? 'newline' : 'enter' });
          else if (vk === 27) onEvent({ type: 'key', name: 'esc' });
          else if (vk === 9) onEvent({ type: 'key', name: shift ? 'shift-tab' : 'tab' });
          else if (vk === 8) onEvent({ type: 'key', name: (ctrl || alt) ? 'ctrl-w' : 'backspace' });
          else if (vk === 46) onEvent({ type: 'key', name: 'delete' });
          else if (vk === 37) onEvent({ type: 'key', name: (ctrl || alt) ? 'alt-left' : 'left' });
          else if (vk === 38) onEvent({ type: 'key', name: 'up' });
          else if (vk === 39) onEvent({ type: 'key', name: (ctrl || alt) ? 'alt-right' : 'right' });
          else if (vk === 40) onEvent({ type: 'key', name: 'down' });
          else if (vk === 36) onEvent({ type: 'key', name: 'home' });
          else if (vk === 35) onEvent({ type: 'key', name: 'end' });
          else if (vk === 33) onEvent({ type: 'key', name: 'pgup' });
          else if (vk === 34) onEvent({ type: 'key', name: 'pgdn' });
          else if (vk === 112) onEvent({ type: 'key', name: 'f1' });
          else if (vk === 113) onEvent({ type: 'key', name: 'f2' });
          else if (vk === 114) onEvent({ type: 'key', name: 'f3' });
          else if (ctrl && !alt && vk >= 65 && vk <= 90) {
            const letter = String.fromCharCode(vk).toLowerCase();
            if (letter === 'j') onEvent({ type: 'key', name: 'newline' });
            else if ('acdeklmnoprstuvwx'.includes(letter)) onEvent({ type: 'key', name: `ctrl-${letter}` });
          } else if (alt && !ctrl && vk === 86) {
            onEvent({ type: 'key', name: 'alt-v' });
          } else if (alt && !ctrl && vk === 66) {
            onEvent({ type: 'key', name: 'alt-left' });
          } else if (alt && !ctrl && vk === 70) {
            onEvent({ type: 'key', name: 'alt-right' });
          } else if (uc >= 32 && !ctrl && !alt) {
            const ch = String.fromCodePoint(uc);
            for (let i = 0; i < rc; i++) onEvent({ type: 'char', ch });
          }
          continue;
        }

        const modNav = seq.match(/^1;(\d+)(?::(\d+))?([ABCDHFPQR])$/);
        if (modNav) {
          const eventType = Number(modNav[2] || 1);
          if (eventType !== 3) {
            const mod = Number(modNav[1]);
            const bits = Math.max(0, mod - 1);
            const hasCtrlOrAlt = (bits & 6) !== 0;
            const code = modNav[3];
            if (code === 'A') onEvent({ type: 'key', name: 'up' });
            else if (code === 'B') onEvent({ type: 'key', name: 'down' });
            else if (code === 'C') onEvent({ type: 'key', name: hasCtrlOrAlt ? 'alt-right' : 'right' });
            else if (code === 'D') onEvent({ type: 'key', name: hasCtrlOrAlt ? 'alt-left' : 'left' });
            else if (code === 'H') onEvent({ type: 'key', name: 'home' });
            else if (code === 'F') onEvent({ type: 'key', name: 'end' });
            else if (code === 'P') onEvent({ type: 'key', name: 'f1' });
            else if (code === 'Q') onEvent({ type: 'key', name: 'f2' });
            else if (code === 'R') onEvent({ type: 'key', name: 'f3' });
          }
          continue;
        }

        const modTilde = seq.match(/^(\d+);(\d+)(?::(\d+))?~$/);
        if (modTilde) {
          const eventType = Number(modTilde[3] || 1);
          if (eventType !== 3) {
            const k = Number(modTilde[1]);
            if (k === 1) onEvent({ type: 'key', name: 'home' });
            else if (k === 3) onEvent({ type: 'key', name: 'delete' });
            else if (k === 4) onEvent({ type: 'key', name: 'end' });
            else if (k === 5) onEvent({ type: 'key', name: 'pgup' });
            else if (k === 6) onEvent({ type: 'key', name: 'pgdn' });
            else if (k === 11) onEvent({ type: 'key', name: 'f1' });
            else if (k === 12) onEvent({ type: 'key', name: 'f2' });
            else if (k === 13) onEvent({ type: 'key', name: 'f3' });
          }
          continue;
        }

        if (seq === 'A') onEvent({ type: 'key', name: 'up' });
        else if (seq === 'B') onEvent({ type: 'key', name: 'down' });
        else if (seq === 'C') onEvent({ type: 'key', name: 'right' });
        else if (seq === 'D') onEvent({ type: 'key', name: 'left' });
        else if (seq === 'H' || seq === '1~') onEvent({ type: 'key', name: 'home' });
        else if (seq === 'F' || seq === '4~') onEvent({ type: 'key', name: 'end' });
        else if (seq === '5~') onEvent({ type: 'key', name: 'pgup' });
        else if (seq === '6~') onEvent({ type: 'key', name: 'pgdn' });
        else if (seq === '3~') onEvent({ type: 'key', name: 'delete' });
        else if (seq === 'Z') onEvent({ type: 'key', name: 'shift-tab' });
        else if (seq === '11~' || seq === 'P') onEvent({ type: 'key', name: 'f1' });
        else if (seq === '12~' || seq === 'Q') onEvent({ type: 'key', name: 'f2' });
        else if (seq === '13~' || seq === 'R') onEvent({ type: 'key', name: 'f3' });
        continue;
      }

      // SS3 sequences (\x1bO...)
      if (buf.startsWith('\x1bO')) {
        if (buf.length < 3) break;
        const code = buf[2];
        buf = buf.slice(3);
        if (code === 'A') onEvent({ type: 'key', name: 'up' });
        else if (code === 'B') onEvent({ type: 'key', name: 'down' });
        else if (code === 'C') onEvent({ type: 'key', name: 'right' });
        else if (code === 'D') onEvent({ type: 'key', name: 'left' });
        else if (code === 'H') onEvent({ type: 'key', name: 'home' });
        else if (code === 'F') onEvent({ type: 'key', name: 'end' });
        else if (code === 'P') onEvent({ type: 'key', name: 'f1' });
        else if (code === 'Q') onEvent({ type: 'key', name: 'f2' });
        else if (code === 'R') onEvent({ type: 'key', name: 'f3' });
        continue;
      }

      // Bare ESC or Alt+<key>
      if (buf[0] === '\x1b') {
        if (buf.length === 1) {
          escTimer = setTimeout(flushEsc, 28);
          break;
        }
        const next = buf[1];
        buf = buf.slice(2);
        if (next === '\r' || next === '\n') onEvent({ type: 'key', name: 'newline' });
        else if (next === '\x7f' || next === '\b') onEvent({ type: 'key', name: 'ctrl-w' });
        else if (next === 'b' || next === 'B') onEvent({ type: 'key', name: 'alt-left' });
        else if (next === 'f' || next === 'F') onEvent({ type: 'key', name: 'alt-right' });
        else if (next === 'v' || next === 'V') onEvent({ type: 'key', name: 'alt-v' });
        continue;
      }

      const ch = buf[0];
      const code = ch.charCodeAt(0);
      buf = buf.slice(1);

      if (code === 0x03) onEvent({ type: 'key', name: 'ctrl-c' });
      else if (code === 0x04) onEvent({ type: 'key', name: 'ctrl-d' });
      else if (code === 0x01) onEvent({ type: 'key', name: 'ctrl-a' });
      else if (code === 0x05) onEvent({ type: 'key', name: 'ctrl-e' });
      else if (code === 0x0b) onEvent({ type: 'key', name: 'ctrl-k' });
      else if (code === 0x0c) onEvent({ type: 'key', name: 'ctrl-l' });
      else if (code === 0x0e) onEvent({ type: 'key', name: 'ctrl-n' });
      else if (code === 0x0f) onEvent({ type: 'key', name: 'ctrl-o' });
      else if (code === 0x10) onEvent({ type: 'key', name: 'ctrl-p' });
      else if (code === 0x12) onEvent({ type: 'key', name: 'ctrl-r' });
      else if (code === 0x13) onEvent({ type: 'key', name: 'ctrl-s' });
      else if (code === 0x14) onEvent({ type: 'key', name: 'ctrl-t' });
      else if (code === 0x15) onEvent({ type: 'key', name: 'ctrl-u' });
      else if (code === 0x16) onEvent({ type: 'key', name: 'ctrl-v' });
      else if (code === 0x17) onEvent({ type: 'key', name: 'ctrl-w' });
      else if (code === 0x18) onEvent({ type: 'key', name: 'ctrl-x' });
      else if (code === 0x0a) onEvent({ type: 'key', name: 'newline' });
      else if (code === 0x0d) onEvent({ type: 'key', name: 'enter' });
      else if (code === 0x09) onEvent({ type: 'key', name: 'tab' });
      else if (code === 0x7f || code === 0x08) onEvent({ type: 'key', name: 'backspace' });
      else if (code >= 0x20) onEvent({ type: 'char', ch });
    }
  }

  return { feed, dispose: () => { if (escTimer) clearTimeout(escTimer); } };
}

/**
 * Launch the full-screen OpenCode-style TUI for `nexa code`.
 */
export async function launchCodeTui({
  apiKey,
  initialModel,
  initialBudgetIdr = null,
  initialMode = 'build',
  continueSession = false,
  sessionIdToLoad = null,
  cwd = process.cwd(),
}) {
  const savedCfg = loadConfig();
  let wsContext = gatherWorkspaceContext(cwd);
  let skills = discoverSkills(cwd);
  let pinnedSkills = Array.isArray(savedCfg.pinnedSkills) ? savedCfg.pinnedSkills : ['antislop', 'ponytail'];
  let autoCompact = savedCfg.autoCompact !== false;
  let mcpManager = new McpManager(cwd);
  let queuedAttachments = [];

  let workspaceFiles = [];
  setImmediate(() => {
    try { workspaceFiles = listWorkspaceFiles(cwd, 2000); } catch {}
  });

  // Load models & balance asynchronously (fast initial paint, live hydration)
  let catalogModels = [];
  let priceMap = new Map();
  let balanceInfo = null;
  let balanceFailed = false;

  let currentModel = initialModel || 'claude-sonnet-4.6';
  let mode = MODES.includes(initialMode) ? initialMode : 'build';
  let sessionBudgetIdr = initialBudgetIdr;
  let sessionSpendIdr = 0;
  let lastPromptCostIdr = 0;
  let lastTokPerSec = 0;
  let lastPromptTokens = 0;
  let totalCacheHitPct = 0;
  let showThinking = false;
  let mouseEnabled = true;

  let sessionId = createSessionId();
  let sessionCreatedAt = new Date().toISOString();
  let customSessionTitle = null;
  const undoStack = [];
  const alwaysAllowCommands = { value: mode === 'auto' };

  function makeSystemPrompt() {
    return buildSystemPrompt(cwd, mode, wsContext, { skills, pinnedSkills, mcpManager });
  }

  let messages = [{ role: 'system', content: makeSystemPrompt() }];
  let timeline = [];
  let todos = [];

  // Resume session if requested
  if (sessionIdToLoad || continueSession) {
    const loaded = sessionIdToLoad
      ? loadSession(cwd, sessionIdToLoad)
      : getLastWorkspaceSession(cwd);
    if (loaded) {
      sessionId = loaded.id;
      sessionCreatedAt = loaded.createdAt || sessionCreatedAt;
      if (loaded.title && loaded.title !== 'Sesi baru') customSessionTitle = loaded.title;
      if (!initialModel && loaded.model) currentModel = loaded.model;
      sessionSpendIdr = Number(loaded.spendIdr || 0);
      if (Array.isArray(loaded.messages) && loaded.messages.length) {
        messages = loaded.messages;
        messages[0] = { role: 'system', content: makeSystemPrompt() };
      }
      if (Array.isArray(loaded.uiItems)) {
        timeline = loaded.uiItems;
      }
      timeline.push({
        kind: 'notice',
        level: 'info',
        text: `Melanjutkan sesi ${sessionId} (${loaded.title || 'tanpa judul'})`,
      });
    }
  }

  // Composer & UI state
  let inputText = '';
  let cursorOffset = 0;
  const inputHistory = [];
  let historyIdx = -1;
  let draftBeforeHistory = '';

  let scrollOffset = 0; // lines from bottom when stickToBottom=false
  let stickToBottom = true;
  let isBusy = false;
  let activeAbort = null;
  let statusInfo = null;
  let spinnerIdx = 0;
  let spinnerTimer = null;

  // Popup / Modal state
  let modal = null; // null | { type: 'models'|'sessions'|'mcp'|'skills'|'topup'|'help', ... }
  let autocompleteIdx = 0;
  let pendingPermission = null; // { tool, summary, dangerous, resolve }
  let ctrlCArmedAt = 0;
  let topupPollTimer = null;
  let transientHint = '';
  let transientHintTimer = null;

  function showTransientHint(msg, ms = 3500) {
    transientHint = msg;
    if (transientHintTimer) clearTimeout(transientHintTimer);
    transientHintTimer = setTimeout(() => {
      transientHint = '';
      scheduleRender();
    }, ms);
    scheduleRender(true);
  }

  function stopTopupPoll() {
    if (topupPollTimer) {
      clearInterval(topupPollTimer);
      topupPollTimer = null;
    }
  }

  // Rendering state
  let prevFrame = [];
  let renderQueued = false;
  let closed = false;
  let exitResolver = null;

  function addNotice(level, text) {
    timeline.push({ kind: 'notice', level, text });
    stickToBottom = true;
    scheduleRender();
  }

  function persistSession() {
    const firstUser = timeline.find((t) => t.kind === 'user');
    const title = customSessionTitle || (firstUser ? firstUser.text.split(/\r?\n/)[0].slice(0, 60) : 'Sesi baru');
    saveSession(cwd, {
      id: sessionId,
      title,
      model: currentModel,
      mode,
      createdAt: sessionCreatedAt,
      spendIdr: sessionSpendIdr,
      messages,
      uiItems: timeline.slice(-120),
    });
  }

  function switchWorkspace(nextDir, opts = {}) {
    const resolved = path.isAbsolute(nextDir)
      ? path.resolve(nextDir)
      : path.resolve(cwd, nextDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      addNotice('warn', `Folder tidak ditemukan: ${resolved}`);
      return false;
    }
    if (resolved === path.resolve(cwd) && !opts.force) {
      addNotice('info', `Workspace sudah berada di: ${cwd}`);
      return true;
    }
    if (timeline.some((t) => t.kind === 'user')) {
      persistSession();
    }
    cwd = resolved;
    try { process.chdir(cwd); } catch {}
    wsContext = gatherWorkspaceContext(cwd);
    skills = discoverSkills(cwd);
    workspaceFiles = [];
    setImmediate(() => {
      try { workspaceFiles = listWorkspaceFiles(cwd, 2000); } catch {}
    });
    mcpManager.disconnectAll();
    mcpManager = new McpManager(cwd);
    void mcpManager.connectAllEnabled({
      onUpdate: () => {
        if (!closed) {
          messages[0] = { role: 'system', content: makeSystemPrompt() };
          scheduleRender();
        }
      },
    });
    if (!opts.keepSession) {
      sessionId = createSessionId();
      sessionCreatedAt = new Date().toISOString();
      customSessionTitle = null;
      sessionSpendIdr = 0;
      lastPromptCostIdr = 0;
      lastPromptTokens = 0;
      todos = [];
      timeline = [];
      queuedAttachments = [];
      messages = [{ role: 'system', content: makeSystemPrompt() }];
    } else {
      messages[0] = { role: 'system', content: makeSystemPrompt() };
    }
    addNotice('ok', opts.notice || `Workspace pindah ke: ${cwd}`);
    scheduleRender(true);
    return true;
  }

  let altScreenActive = false;

  function enterAltScreen() {
    altScreenActive = true;
    process.stdout.write('\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[>4;2m\x1b[>1u\x1b[2J\x1b[H');
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
  }

  function leaveAltScreen() {
    if (spinnerTimer) { clearInterval(spinnerTimer); spinnerTimer = null; }
    if (!altScreenActive) return;
    altScreenActive = false;
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch {}
    process.stdout.write('\x1b[<u\x1b[>4;0m\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l');
  }

  function setMouseTracking(on) {
    mouseEnabled = on;
    process.stdout.write(on ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l');
  }

  function scheduleRender(immediate = false) {
    if (closed) return;
    if (immediate) {
      renderQueued = false;
      render();
      return;
    }
    if (renderQueued) return;
    renderQueued = true;
    setTimeout(() => {
      renderQueued = false;
      if (!closed) render();
    }, 16);
  }

  function getAutocompleteState() {
    if (modal || pendingPermission || isBusy) return null;

    // 1. Slash command autocomplete
    if (inputText.startsWith('/') && !inputText.includes(' ') && !inputText.includes('\n')) {
      const q = inputText.toLowerCase();
      const matches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
      if (matches.length) {
        return { type: 'slash', query: q, items: matches.slice(0, 8) };
      }
    }

    // 2. @file mention autocomplete
    const beforeCursor = inputText.slice(0, cursorOffset);
    const atMatch = beforeCursor.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      const q = atMatch[1].toLowerCase();
      const filtered = workspaceFiles
        .filter((f) => !q || f.toLowerCase().includes(q))
        .slice(0, 8);
      if (filtered.length) {
        return {
          type: 'file',
          query: atMatch[1],
          startOffset: beforeCursor.length - atMatch[1].length - 1,
          items: filtered,
        };
      }
    }
    return null;
  }

  function openModelModal(initialQuery = '') {
    const items = catalogModels.length
      ? catalogModels
      : [{ id: currentModel, name: currentModel, inIdr: 0, outIdr: 0, contextWindow: 128000, online: true }];
    const selIdx = Math.max(0, items.findIndex((m) => m.id === currentModel));
    modal = { type: 'models', query: initialQuery, selected: selIdx, items };
    if (catalogModels.length === 0) void loadCatalog();
    scheduleRender(true);
  }

  function openSessionsModal(scope = 'workspace') {
    const items = scope === 'all' ? listAllSessions(60) : listWorkspaceSessions(cwd, 30);
    modal = {
      type: 'sessions',
      scope,
      query: '',
      selected: 0,
      renaming: false,
      renameText: '',
      items,
    };
    scheduleRender(true);
  }

  function buildProjectItems(dirPath) {
    const resolved = path.resolve(dirPath);
    const items = [
      { kind: 'use-current', name: '.', label: `Gunakan folder ini: ${resolved}`, path: resolved },
    ];
    const parent = path.dirname(resolved);
    if (parent && parent !== resolved) {
      items.push({ kind: 'dir', name: '..', label: `.. (naik ke ${path.basename(parent) || parent})`, path: parent });
    } else if (process.platform === 'win32') {
      for (let code = 67; code <= 90; code++) {
        const drv = `${String.fromCharCode(code)}:\\`;
        if (drv.toLowerCase() !== resolved.toLowerCase() && fs.existsSync(drv)) {
          items.push({ kind: 'drive', name: drv, label: `Drive ${drv}`, path: drv });
        }
      }
    }
    for (const sub of listSubdirectories(resolved)) {
      items.push({ kind: 'dir', name: sub.name, label: `${sub.name}/`, path: sub.path });
    }
    const recent = listRecentWorkspaces(8).filter((w) => path.resolve(w.path) !== resolved);
    for (const rw of recent) {
      items.push({
        kind: 'recent',
        name: rw.name,
        label: rw.path,
        path: rw.path,
        updatedAt: rw.updatedAt,
      });
    }
    return items;
  }

  function openProjectModal(startDir = cwd) {
    const dir = path.resolve(startDir);
    modal = {
      type: 'project',
      currentDir: dir,
      query: '',
      selected: 0,
      items: buildProjectItems(dir),
    };
    scheduleRender(true);
  }

  function openFilesModal() {
    if (!workspaceFiles.length) {
      try { workspaceFiles = listWorkspaceFiles(cwd, 2000); } catch {}
    }
    modal = {
      type: 'files',
      query: '',
      selected: 0,
      items: workspaceFiles,
    };
    scheduleRender(true);
  }

  function openMcpModal() {
    modal = { type: 'mcp', query: '', selected: 0, items: mcpManager.getStatusList() };
    scheduleRender(true);
  }

  function openSkillsModal() {
    modal = { type: 'skills', query: '', selected: 0, items: skills };
    scheduleRender(true);
  }

  function openTopupModal(initialAmount = null) {
    if (transientHintTimer) { clearTimeout(transientHintTimer); transientHintTimer = null; }
    stopTopupPoll();
    // Unified PAYG tiers matching Web & Telegram (1 Kredit = Rp 1, min Rp 1.000)
    const presets = [
      { label: 'Top-Up Rp 1.000', planKey: 'custom-topup', amount: 1000, desc: '1.000 Kredit · Mulai Coba' },
      { label: 'Top-Up Rp 5.000', planKey: 'custom-topup', amount: 5000, desc: '5.000 Kredit · Starter' },
      { label: 'Top-Up Rp 10.000', planKey: 'custom-topup', amount: 10000, desc: '10.000 Kredit · Harian' },
      { label: 'Top-Up Rp 30.000', planKey: 'custom-topup', amount: 30000, desc: '32.500 Kredit · +Bonus Rp 2.500' },
      { label: 'Top-Up Rp 50.000', planKey: 'custom-topup', amount: 50000, desc: '52.500 Kredit · +Bonus Rp 2.500' },
      { label: 'Top-Up Rp 75.000', planKey: 'custom-topup', amount: 75000, desc: '80.000 Kredit · +Bonus Rp 5.000' },
      { label: 'Top-Up Rp 100.000', planKey: 'custom-topup', amount: 100000, desc: '115.000 Kredit · +Bonus Rp 15.000' },
    ];
    modal = {
      type: 'topup',
      step: 'pick', // 'pick' | 'loading' | 'qr' | 'paid' | 'error'
      query: initialAmount ? String(initialAmount) : '',
      selected: 2,
      items: presets,
      order: null,
      qrLines: [],
      error: null,
    };
    scheduleRender(true);

    if (initialAmount && Number(initialAmount) >= 1000) {
      void startTopupOrder({ planKey: 'custom-topup', customAmount: Number(initialAmount) });
    }
  }

  async function startTopupOrder({ planKey = 'custom-topup', customAmount }) {
    if (modal?.type !== 'topup') return;
    if (transientHintTimer) { clearTimeout(transientHintTimer); transientHintTimer = null; }
    stopTopupPoll();
    modal.step = 'loading';
    modal.error = null;
    scheduleRender(true);
    try {
      const order = await createTopupOrder(apiKey, { planKey, customAmount });
      if (modal?.type !== 'topup') return;
      modal.order = order;
      modal.qrLines = order.qrString ? renderQrTerminalLines(order.qrString, 1) : [];
      modal.step = 'qr';
      scheduleRender(true);

      topupPollTimer = setInterval(async () => {
        if (closed || modal?.type !== 'topup' || modal.step !== 'qr') {
          if (transientHintTimer) { clearTimeout(transientHintTimer); transientHintTimer = null; }
    stopTopupPoll();
          return;
        }
        try {
          const st = await checkTopupOrderStatus(apiKey, order.orderId, order.orderToken);
          if (st?.status === 'paid' || st?.status === 'approved') {
            if (transientHintTimer) { clearTimeout(transientHintTimer); transientHintTimer = null; }
    stopTopupPoll();
            if (modal?.type === 'topup') {
              modal.step = 'paid';
              scheduleRender(true);
            }
            addNotice('ok', `Top-up ${fmtRp(order.amount)} (${order.orderId}) LUNAS! Saldo diperbarui.`);
            void refreshBalance();
          } else if (st?.status === 'expired' || st?.status === 'cancelled' || st?.status === 'rejected') {
            if (transientHintTimer) { clearTimeout(transientHintTimer); transientHintTimer = null; }
    stopTopupPoll();
            if (modal?.type === 'topup') {
              modal.step = 'error';
              modal.error = `Status pesanan: ${st.status}`;
              scheduleRender(true);
            }
          }
        } catch {}
      }, 3000);
    } catch (err) {
      if (modal?.type === 'topup') {
        modal.step = 'error';
        modal.error = err.message || 'Gagal membuat order QRIS';
        scheduleRender(true);
      }
    }
  }

  function openHelpModal() {
    modal = { type: 'help', query: '', selected: 0, items: [] };
    scheduleRender(true);
  }

  function getFilteredModalItems() {
    if (!modal) return [];
    const q = modal.query.trim().toLowerCase();
    if (modal.type === 'models') {
      if (!q) return modal.items;
      return modal.items.filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q));
    }
    if (modal.type === 'sessions') {
      if (!q) return modal.items;
      return modal.items.filter((s) =>
        s.title.toLowerCase().includes(q)
        || s.id.toLowerCase().includes(q)
        || (s.cwd || '').toLowerCase().includes(q)
      );
    }
    if (modal.type === 'project') {
      if (!q) return modal.items;
      return modal.items.filter((p) =>
        p.kind === 'use-current'
        || p.label.toLowerCase().includes(q)
        || p.path.toLowerCase().includes(q)
      );
    }
    if (modal.type === 'files') {
      const list = modal.items || [];
      if (!q) return list.slice(0, 150);
      return list
        .filter((f) => f.toLowerCase().includes(q))
        .sort((a, b) => {
          const ab = path.basename(a.replace(/\/$/, '')).toLowerCase();
          const bb = path.basename(b.replace(/\/$/, '')).toLowerCase();
          const aStart = ab.startsWith(q) ? 0 : 1;
          const bStart = bb.startsWith(q) ? 0 : 1;
          if (aStart !== bStart) return aStart - bStart;
          return a.length - b.length;
        })
        .slice(0, 150);
    }
    if (modal.type === 'mcp') {
      const list = mcpManager.getStatusList();
      if (!q) return list;
      return list.filter((s) => s.name.toLowerCase().includes(q) || s.source.toLowerCase().includes(q));
    }
    if (modal.type === 'skills') {
      if (!q) return skills;
      return skills.filter((s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q));
    }
    if (modal.type === 'topup') {
      return modal.items || [];
    }
    return [];
  }

  function buildWelcomeLines(width, height) {
    const lines = [];
    const modelInfo = priceMap.get(currentModel);
    const catalogLoaded = catalogModels.length > 0;
    const rateLabel = modelInfo
      ? (modelInfo.isFree ? `${C.green}free${C.reset}` : `${fmtRp(modelInfo.inIdr)} / ${fmtRp(modelInfo.outIdr)}`)
      : (catalogLoaded ? `${C.yellow}unlisted · Ctrl+K${C.reset}` : `${C.subtle}loading...${C.reset}`);
    const ctxLabel = modelInfo ? formatCtx(modelInfo.contextWindow) : '128k';
    const balLabel = balanceInfo
      ? `${C.green}${C.bold}${fmtRp(balanceInfo.balance_idr)}${C.reset}`
      : (balanceFailed ? `${C.yellow}offline${C.reset}` : `${C.subtle}loading...${C.reset}`);
    const gitLabel = wsContext.git
      ? `${wsContext.git.branch}${wsContext.git.dirtyCount ? ` (${wsContext.git.dirtyCount}*)` : ''}`
      : null;
    const mb = modeBadge(mode);

    const mcpList = mcpManager.getStatusList();
    const mcpConnected = mcpList.filter((m) => m.status === 'connected');
    const mcpToolsCount = mcpConnected.reduce((a, b) => a + b.toolCount, 0);

    const contentW = Math.min(92, Math.max(54, width - 6));
    const padLeft = ' '.repeat(Math.max(2, Math.floor((width - contentW) / 2)));
    const push = (s = '') => lines.push(s ? `${padLeft}${s}` : '');
    const rule = () => push(`${C.border}${'─'.repeat(contentW)}${C.reset}`);
    const useWide = contentW >= 74;

    // 1. Minimal OpenCode / AGY-style header
    const hLeft = `${C.blueBright}${C.bold}◆${C.reset} ${C.white}${C.bold}NEXA${C.reset} ${C.muted}Code${C.reset}  ${C.subtle}v${CLI_VERSION}${C.reset}`;
    const hRight = `${C.subtle}nexagate.dev · ${C.reset}${C.cyan}${currentModel}${C.reset}`;
    const hGap = Math.max(2, contentW - strWidth(hLeft) - strWidth(hRight));
    push('');
    push(`${hLeft}${' '.repeat(hGap)}${hRight}`);
    rule();

    // 2. Session & Environment (2 balanced columns on wide terminals)
    push('');
    const colGap = 4;
    const leftW = useWide ? Math.floor((contentW - colGap) * 0.56) : contentW;
    const rightW = useWide ? contentW - colGap - leftW : contentW;
    const kv = (label, value, maxW) => {
      const lbl = `${C.subtle}${label.padEnd(11)}${C.reset}`;
      return `${lbl}${sliceAnsi(value, Math.max(12, maxW - 11))}`;
    };

    const leftMeta = [
      kv('Directory', `${C.fg}${cwd}${C.reset}`, leftW),
      ...(gitLabel ? [kv('Branch', `${C.fg}${gitLabel}${C.reset}`, leftW)] : []),
      kv('Model', `${C.cyan}${C.bold}${currentModel}${C.reset} ${C.subtle}· ${ctxLabel}${C.reset}`, leftW),
      kv('Rate / 1M', rateLabel, leftW),
    ];
    const rightMeta = [
      kv('Mode', `${mb.color}${C.bold}${mb.label}${C.reset} ${C.subtle}· compact ${autoCompact ? 'on' : 'off'}${C.reset}`, rightW),
      kv('Balance', balLabel, rightW),
      ...(sessionBudgetIdr ? [kv('Budget', `${C.yellow}${fmtRp(sessionBudgetIdr)}${C.reset}`, rightW)] : []),
      kv('Catalog', catalogLoaded ? `${C.fg}${catalogModels.length} models${C.reset}` : `${C.subtle}loading...${C.reset}`, rightW),
    ];

    if (useWide) {
      const rows = Math.max(leftMeta.length, rightMeta.length);
      for (let i = 0; i < rows; i++) {
        push(`${padAnsi(leftMeta[i] || '', leftW)}${' '.repeat(colGap)}${rightMeta[i] || ''}`);
      }
    } else {
      for (const l of leftMeta) push(l);
      for (const r of rightMeta) push(r);
    }

    // 3. Real Capabilities: Built-in Tools, MCP Servers, Skills
    push('');
    rule();
    push(
      kv(
        'Tools',
        `${C.fg}10 built-in${C.reset} ${C.subtle}(read, write, edit, list, find, grep, shell, todo, skill, fetch)${C.reset}`,
        contentW,
      ),
    );
    if (mcpList.length > 0) {
      const mcpSummary = `${C.green}${mcpConnected.length}/${mcpList.length} connected${C.reset} ${C.subtle}(${mcpToolsCount} tools)${C.reset}`;
      const chips = mcpList.slice(0, 5).map((m) => {
        const dot = m.status === 'connected' ? `${C.green}●${C.reset}` : `${C.subtle}○${C.reset}`;
        return `${dot} ${m.status === 'connected' ? C.fg : C.subtle}${m.name}${C.reset}`;
      }).join('  ');
      const more = mcpList.length > 5 ? `  ${C.subtle}+${mcpList.length - 5}${C.reset}` : '';
      push(kv('MCP', `${mcpSummary}  ${C.border}│${C.reset}  ${chips}${more}`, contentW));
    } else {
      push(kv('MCP', `${C.subtle}0 servers configured (/mcp)${C.reset}`, contentW));
    }
    const skillText = pinnedSkills.length
      ? `${C.fg}${pinnedSkills.length} pinned${C.reset} ${C.subtle}(${pinnedSkills.slice(0, 4).join(', ')}) · ${skills.length} available${C.reset}`
      : `${C.subtle}${skills.length} available (/skills)${C.reset}`;
    push(kv('Skills', skillText, contentW));

    // 4. Clean 2-column command index (quiet, zero clutter)
    push('');
    rule();
    if (useWide) {
      const c1 = Math.floor(contentW / 2);
      const pairs = [
        [`${C.cyan}Ctrl+K${C.reset}   ${C.subtle}switch model${C.reset}`, `${C.cyan}/mcp${C.reset}      ${C.subtle}manage MCP servers${C.reset}`],
        [`${C.cyan}Ctrl+O${C.reset}   ${C.subtle}switch project${C.reset}`, `${C.cyan}/skills${C.reset}   ${C.subtle}browse & pin skills${C.reset}`],
        [`${C.cyan}Ctrl+P${C.reset}   ${C.subtle}attach @file${C.reset}`, `${C.cyan}/topup${C.reset}    ${C.subtle}QRIS / USDT balance${C.reset}`],
        [`${C.cyan}Alt+V${C.reset}    ${C.subtle}paste image${C.reset}`, `${C.cyan}/sessions${C.reset} ${C.subtle}resume or manage${C.reset}`],
      ];
      for (const [a, b] of pairs) {
        push(`${padAnsi(a, c1)}${b}`);
      }
    } else {
      push(`${C.cyan}Ctrl+K${C.reset} ${C.subtle}model · ${C.cyan}Ctrl+O${C.reset} project · ${C.cyan}Ctrl+P${C.reset} @file · ${C.cyan}/topup${C.reset} QRIS/USDT${C.reset}`);
    }

    // 5. Recent sessions
    const recent = listWorkspaceSessions(cwd, 3);
    if (recent.length > 0 && height > 20) {
      push('');
      rule();
      push(`${C.muted}Recent sessions${C.reset}`);
      for (const s of recent) {
        const meta = `${s.model} · ${fmtRp(s.spendIdr)}`;
        const title = sliceAnsi(s.title, Math.max(18, contentW - strWidth(meta) - 6));
        const gap = Math.max(2, contentW - strWidth(title) - strWidth(meta) - 2);
        push(`${C.subtle}›${C.reset} ${C.fg}${title}${C.reset}${' '.repeat(gap)}${C.subtle}${meta}${C.reset}`);
      }
    }

    push('');
    return lines;
  }

  function buildTimelineLines(width) {
    if (timeline.length === 0) return null;
    const contentW = Math.max(24, width - 4);
    const lines = [];

    for (const item of timeline) {
      if (item.kind === 'user') {
        lines.push('');
        const tag = `${C.blueBright}${C.bold}❯ You${C.reset}`;
        const attParts = [];
        if (item.attachedImages?.length) attParts.push(...item.attachedImages.map((f) => `[IMG: ${f}]`));
        if (item.attachedFiles?.length) attParts.push(...item.attachedFiles.map((f) => `@${f}`));
        const att = attParts.length ? ` ${C.subtle}(${attParts.join(', ')})${C.reset}` : '';
        lines.push(`  ${tag}${att}`);
        for (const rawLine of String(item.text || '').split(/\r?\n/)) {
          const wrapped = wrapAnsiLine(`${C.white}${rawLine}${C.reset}`, contentW - 3);
          for (const wl of wrapped) {
            lines.push(`  ${C.blue}┃${C.reset} ${wl}`);
          }
        }
      } else if (item.kind === 'assistant') {
        lines.push('');
        const tag = `${C.cyan}${C.bold}◆ NEXA${C.reset} ${C.subtle}${item.model || currentModel}${C.reset}`;
        lines.push(`  ${tag}`);

        if (item.reasoning) {
          const rLines = item.reasoning.trim().split(/\r?\n/);
          if (showThinking || item.streaming) {
            const shown = showThinking ? rLines : rLines.slice(-4);
            lines.push(`  ${C.purple}◇ Thinking (${rLines.length} baris):${C.reset}`);
            for (const rl of shown) {
              for (const wl of wrapAnsiLine(`${C.subtle}${C.italic}${rl}${C.reset}`, contentW - 4)) {
                lines.push(`    ${C.purple}│${C.reset} ${wl}`);
              }
            }
          } else {
            lines.push(`  ${C.subtle}◇ Thinking (${rLines.length} baris · Ctrl+T untuk lihat)${C.reset}`);
          }
        }

        if (item.content) {
          const mdLines = renderMarkdown(item.content, contentW);
          for (const ml of mdLines) {
            lines.push(`  ${ml}`);
          }
        } else if (item.streaming && !item.reasoning) {
          lines.push(`  ${C.subtle}${SPINNER[spinnerIdx % SPINNER.length]} Menunggu respons model...${C.reset}`);
        }
      } else if (item.kind === 'tool') {
        const icon = item.status === 'running'
          ? `${C.yellow}${SPINNER[spinnerIdx % SPINNER.length]}${C.reset}`
          : (item.isError ? `${C.red}✗${C.reset}` : `${C.green}✓${C.reset}`);
        const dur = item.durationMs != null ? ` ${C.subtle}(${formatDuration(item.durationMs)})${C.reset}` : '';
        const sum = item.summary ? ` ${C.fg}${sliceAnsi(item.summary, contentW - 28)}${C.reset}` : '';
        const resMeta = item.resultSummary ? ` ${C.cyan}[${item.resultSummary}]${C.reset}` : '';
        lines.push(`  ${icon} ${C.bold}${C.muted}${item.name}${C.reset}${sum}${resMeta}${dur}`);

        if (item.diff && item.diff.diffLines?.length) {
          const dLines = renderDiffLines(item.diff.diffLines, contentW - 4, 14);
          for (const dl of dLines) {
            lines.push(`    ${C.border}│${C.reset} ${dl}`);
          }
        } else if (item.name === 'run_command' && item.status !== 'running' && item.output) {
          const outLines = String(item.output).split(/\r?\n/).slice(0, 8);
          for (const ol of outLines) {
            lines.push(`    ${C.border}│${C.reset} ${C.muted}${sliceAnsi(ol, contentW - 6)}${C.reset}`);
          }
          const totalOut = String(item.output).split(/\r?\n/).length;
          if (totalOut > 8) {
            lines.push(`    ${C.border}│${C.reset} ${C.subtle}… +${totalOut - 8} baris output${C.reset}`);
          }
        } else if (item.isError && item.output) {
          lines.push(`    ${C.border}│${C.reset} ${C.red}${sliceAnsi(item.output.split(/\r?\n/)[0], contentW - 6)}${C.reset}`);
        }
      } else if (item.kind === 'notice') {
        const col = item.level === 'error'
          ? C.red
          : item.level === 'warn'
            ? C.yellow
            : item.level === 'ok'
              ? C.green
              : C.cyan;
        const prefix = item.level === 'error' ? '!' : item.level === 'ok' ? '✓' : '•';
        lines.push('');
        for (const wl of wrapAnsiLine(`${col}${prefix} ${item.text}${C.reset}`, contentW)) {
          lines.push(`  ${wl}`);
        }
      }
    }

    if (todos.length > 0) {
      lines.push('');
      lines.push(`  ${C.bold}${C.cyan}Checklist Tugas:${C.reset}`);
      for (const td of todos) {
        const badge = td.status === 'completed'
          ? `${C.green}[✓]${C.reset}`
          : td.status === 'in_progress'
            ? `${C.yellow}[▶]${C.reset}`
            : td.status === 'cancelled'
              ? `${C.subtle}[×]${C.reset}`
              : `${C.subtle}[ ]${C.reset}`;
        lines.push(`    ${badge} ${td.status === 'completed' ? C.subtle : C.fg}${sliceAnsi(td.content, contentW - 10)}${C.reset}`);
      }
    }

    lines.push('');
    return lines;
  }

  function buildComposerLines(width) {
    const innerW = Math.max(20, width - 4);
    const mb = modeBadge(mode);

    if (pendingPermission) {
      const boxLines = [];
      const title = pendingPermission.dangerous
        ? ` ${C.red}${C.bold}⚠ KONFIRMASI COMMAND BERISIKO${C.reset} `
        : ` ${C.yellow}${C.bold}Konfirmasi Eksekusi Command${C.reset} `;
      const topFill = Math.max(2, width - strWidth(title) - 3);
      boxLines.push(`${C.yellow}╭─${title}${C.yellow}${'─'.repeat(topFill)}╮${C.reset}`);
      const cmdPreview = sliceAnsi(pendingPermission.summary || '', innerW);
      boxLines.push(`${C.yellow}│${C.reset} ${C.cyan}$ ${padAnsi(cmdPreview, innerW - 2)}${C.reset} ${C.yellow}│${C.reset}`);
      const choices = `${C.green}${C.bold}[Y]${C.reset} Jalankan sekali   ${C.cyan}${C.bold}[A]${C.reset} Selalu izinkan sesi ini   ${C.red}${C.bold}[N]${C.reset} Tolak`;
      boxLines.push(`${C.yellow}│${C.reset} ${padAnsi(choices, innerW)} ${C.yellow}│${C.reset}`);
      boxLines.push(`${C.yellow}╰${'─'.repeat(width - 2)}╯${C.reset}`);
      return { boxLines, cursorScreenRowOffset: -1, cursorScreenCol: 0 };
    }

    // Wrap inputText while tracking exact cursor row/col
    const wrappedRows = [];
    let cursorRow = 0;
    let cursorCol = 0;

    if (inputText.length === 0) {
      const placeholder = transientHint
        ? `${C.yellow}${transientHint}${C.reset}`
        : `${C.subtle}Ask or assign a task... (@file · Alt+V image)${C.reset}`;
      wrappedRows.push(placeholder);
      cursorRow = 0;
      cursorCol = 0;
    } else {
      let idx = 0;
      const logicalLines = inputText.split('\n');
      for (let li = 0; li < logicalLines.length; li++) {
        const line = logicalLines[li];
        const lineStart = idx;
        const lineEnd = idx + line.length;

        if (line.length === 0) {
          if (cursorOffset >= lineStart && cursorOffset <= lineEnd) {
            cursorRow = wrappedRows.length;
            cursorCol = 0;
          }
          wrappedRows.push('');
        } else {
          // Simple character wrap aligned to innerW - 2 (room for '❯ ')
          const usable = Math.max(12, innerW - 2);
          let pos = 0;
          while (pos < line.length) {
            let chunk = '';
            let w = 0;
            const segStart = lineStart + pos;
            while (pos < line.length) {
              const ch = line[pos];
              const cw = Math.max(1, strWidth(ch));
              if (w + cw > usable && chunk.length > 0) break;
              chunk += ch;
              w += cw;
              pos++;
            }
            const segEnd = lineStart + pos;
            if (cursorOffset >= segStart && cursorOffset <= segEnd) {
              // If cursor is strictly at end and more segments remain for same line, prefer next segment only if pos < line.length and cursor === segEnd
              if (!(cursorOffset === segEnd && pos < line.length)) {
                cursorRow = wrappedRows.length;
                cursorCol = strWidth(inputText.slice(segStart, cursorOffset));
              }
            }
            wrappedRows.push(chunk);
          }
        }
        idx = lineEnd + 1;
      }
    }

    const maxVisibleInputRows = 8;
    let startRow = 0;
    if (wrappedRows.length > maxVisibleInputRows) {
      startRow = Math.max(0, Math.min(cursorRow - maxVisibleInputRows + 1, wrappedRows.length - maxVisibleInputRows));
    }
    const visibleInputRows = wrappedRows.slice(startRow, startRow + maxVisibleInputRows);
    const localCursorRow = Math.max(0, Math.min(visibleInputRows.length - 1, cursorRow - startRow));

    const statusNote = isBusy ? ` ${C.subtle}· Esc: stop${C.reset}` : '';
    const isMultiline = inputText.includes('\n');
    const totalLogicalLines = isMultiline ? inputText.split('\n').length : 1;
    const curLogicalLine = isMultiline ? inputText.slice(0, cursorOffset).split('\n').length : 1;
    const multiNote = (isMultiline && !isBusy)
      ? ` ${C.cyan}· Baris ${curLogicalLine}/${totalLogicalLines}${C.reset} ${C.subtle}· Enter: kirim · Shift+Enter: baris baru${C.reset}`
      : '';
    const rawHeaderTag = ` ${C.subtle}Prompt${C.reset}${statusNote}${multiNote} `;
    const headerTag = strWidth(rawHeaderTag) > Math.max(12, width - 5)
      ? sliceAnsi(rawHeaderTag, Math.max(12, width - 5), '')
      : rawHeaderTag;
    const topFill = Math.max(2, width - strWidth(headerTag) - 3);
    const boxLines = [];
    boxLines.push(`${mb.color}╭─${headerTag}${mb.color}${'─'.repeat(topFill)}╮${C.reset}`);

    let attachmentRows = 0;
    if (queuedAttachments.length > 0) {
      let imgIdx = 0;
      const chips = queuedAttachments.map((a) => {
        const kb = Math.max(1, Math.round((a.sizeBytes || 0) / 1024));
        if (a.kind === 'image') {
          imgIdx++;
          return `${C.bgSurface}${C.cyan} [Image #${imgIdx}: ${kb} KB] ${C.reset}`;
        }
        return `${C.bgSurface}${C.fg} [@${sliceAnsi(a.name, 22)}] ${C.reset}`;
      });
      const hint = `${C.subtle}(Ctrl+X: hapus)${C.reset}`;
      const attLine = `  ${chips.join(' ')} ${hint}`;
      boxLines.push(`${mb.color}│${C.reset} ${padAnsi(attLine, innerW)} ${mb.color}│${C.reset}`);
      attachmentRows = 1;
    }

    visibleInputRows.forEach((rowText, rIdx) => {
      const promptCh = (startRow + rIdx === 0) ? `${mb.color}❯${C.reset} ` : `${C.subtle}·${C.reset} `;
      const rendered = inputText.length === 0 ? `${promptCh}${rowText}` : `${promptCh}${C.white}${rowText}${C.reset}`;
      boxLines.push(`${mb.color}│${C.reset} ${padAnsi(rendered, innerW)} ${mb.color}│${C.reset}`);
    });

    boxLines.push(`${mb.color}╰${'─'.repeat(width - 2)}╯${C.reset}`);

    return {
      boxLines,
      cursorScreenRowOffset: 1 + attachmentRows + localCursorRow,
      cursorScreenCol: 4 + cursorCol, // '│ ' (2) + '❯ ' (2) = 4 (0-based -> +1 for 1-based ANSI)
    };
  }

  function overlayAutocomplete(frameRows, composerTopRow, width) {
    const ac = getAutocompleteState();
    if (!ac || ac.items.length === 0) return;

    const popupW = Math.min(68, Math.max(32, width - 4));
    const inner = popupW - 4;
    const rows = [];
    const title = ac.type === 'slash' ? ' Perintah ' : ' File Workspace ';
    rows.push(`${C.cyan}╭─${C.bold}${title}${C.reset}${C.cyan}${'─'.repeat(Math.max(2, popupW - strWidth(title) - 3))}╮${C.reset}`);

    const sel = Math.max(0, Math.min(autocompleteIdx, ac.items.length - 1));
    ac.items.forEach((item, i) => {
      const isSel = i === sel;
      let text = '';
      if (ac.type === 'slash') {
        const cmdPart = `${item.cmd}${item.args ? ` ${item.args}` : ''}`;
        text = `${isSel ? C.white + C.bold : C.cyan}${cmdPart.padEnd(18)}${C.reset} ${isSel ? C.fg : C.muted}${item.desc}`;
      } else {
        text = `${isSel ? C.white + C.bold : C.fg}@${item}${C.reset}`;
      }
      const lineStr = padAnsi(text, inner);
      if (isSel) {
        rows.push(`${C.cyan}│${C.reset}${C.bgBlue} ${lineStr} ${C.reset}${C.cyan}│${C.reset}`);
      } else {
        rows.push(`${C.cyan}│${C.reset} ${lineStr} ${C.cyan}│${C.reset}`);
      }
    });
    rows.push(`${C.cyan}╰${'─'.repeat(popupW - 2)}╯${C.reset}`);

    const startRow = Math.max(2, composerTopRow - rows.length);
    for (let i = 0; i < rows.length && (startRow + i) < composerTopRow; i++) {
      const existing = frameRows[startRow + i] || '';
      const rest = '';
      void existing;
      void rest;
      frameRows[startRow + i] = padAnsi(`  ${rows[i]}`, width);
    }
  }

  function overlayModal(frameRows, width, height) {
    if (!modal) return;
    const boxW = Math.min(92, Math.max(48, width - 6));
    const boxH = modal.type === 'topup' && modal.step === 'qr'
      ? Math.max(18, height - 3)
      : Math.min(height - 4, 24);
    const inner = boxW - 4;
    const boxRows = [];

    if (modal.type === 'models') {
      const filtered = getFilteredModalItems();
      modal.selected = Math.max(0, Math.min(modal.selected, Math.max(0, filtered.length - 1)));
      const title = ` Pilih Model NEXA (${filtered.length}/${modal.items.length}) `;
      boxRows.push(`${C.blueBright}╭─${C.bold}${title}${C.reset}${C.blueBright}${'─'.repeat(Math.max(2, boxW - strWidth(title) - 3))}╮${C.reset}`);
      const searchRow = `${C.muted}Cari:${C.reset} ${C.white}${modal.query}${C.cyan}▌${C.reset}  ${C.subtle}(ketik untuk filter · ↑↓ pilih · Enter ganti · Esc tutup)${C.reset}`;
      boxRows.push(`${C.blueBright}│${C.reset} ${padAnsi(searchRow, inner)} ${C.blueBright}│${C.reset}`);
      boxRows.push(`${C.blueBright}├${'─'.repeat(boxW - 2)}┤${C.reset}`);

      const listH = Math.max(4, boxH - 5);
      const start = Math.max(0, Math.min(modal.selected - Math.floor(listH / 2), Math.max(0, filtered.length - listH)));
      const slice = filtered.slice(start, start + listH);

      for (let i = 0; i < listH; i++) {
        const m = slice[i];
        if (!m) {
          boxRows.push(`${C.blueBright}│${C.reset} ${' '.repeat(inner)} ${C.blueBright}│${C.reset}`);
          continue;
        }
        const absIdx = start + i;
        const isSel = absIdx === modal.selected;
        const isCur = m.id === currentModel;
        const dot = m.online ? `${C.green}●${C.reset}` : `${C.red}●${C.reset}`;
        const star = isCur ? `${C.yellow}★${C.reset}` : ' ';
        const priceStr = m.isFree
          ? `${C.green}GRATIS${C.reset}`
          : `${fmtRp(m.inIdr)} / ${fmtRp(m.outIdr)}`;
        const ctx = formatCtx(m.contextWindow);
        const left = `${dot} ${star} ${isSel ? C.white + C.bold : C.cyan}${sliceAnsi(m.id, 28).padEnd(28)}${C.reset} ${C.muted}${sliceAnsi(m.name, Math.max(10, inner - 62))}${C.reset}`;
        const right = `${C.subtle}${ctx.padStart(5)}${C.reset}  ${priceStr}`;
        const gap = Math.max(1, inner - strWidth(left) - strWidth(right));
        const rowContent = padAnsi(`${left}${' '.repeat(gap)}${right}`, inner);
        if (isSel) {
          boxRows.push(`${C.blueBright}│${C.reset}${C.bgBlue} ${rowContent} ${C.reset}${C.blueBright}│${C.reset}`);
        } else {
          boxRows.push(`${C.blueBright}│${C.reset} ${rowContent} ${C.blueBright}│${C.reset}`);
        }
      }
      boxRows.push(`${C.blueBright}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
    } else if (modal.type === 'sessions') {
      const filtered = getFilteredModalItems();
      modal.selected = Math.max(0, Math.min(modal.selected, Math.max(0, filtered.length - 1)));
      const scopeTag = modal.scope === 'all' ? 'Semua Project' : 'Workspace Ini';
      const title = ` Session Manager · ${scopeTag} (${filtered.length}) `;
      boxRows.push(`${C.cyan}╭─${C.bold}${title}${C.reset}${C.cyan}${'─'.repeat(Math.max(2, boxW - strWidth(title) - 3))}╮${C.reset}`);
      const subRow = modal.renaming
        ? `${C.yellow}Judul baru:${C.reset} ${C.white}${modal.renameText}${C.cyan}▌${C.reset}  ${C.subtle}(Enter simpan · Esc batal)${C.reset}`
        : `${C.muted}Cari:${C.reset} ${C.white}${modal.query}${C.cyan}▌${C.reset}  ${C.subtle}(Tab: ${modal.scope === 'all' ? 'workspace ini' : 'semua project'} · Enter: buka · Ctrl+R: rename · Del: hapus)${C.reset}`;
      boxRows.push(`${C.cyan}│${C.reset} ${padAnsi(subRow, inner)} ${C.cyan}│${C.reset}`);
      boxRows.push(`${C.cyan}├${'─'.repeat(boxW - 2)}┤${C.reset}`);

      const listH = Math.max(4, boxH - 5);
      if (filtered.length === 0) {
        boxRows.push(`${C.cyan}│${C.reset} ${padAnsi(`${C.subtle}Belum ada sesi tersimpan.${C.reset}`, inner)} ${C.cyan}│${C.reset}`);
        for (let i = 1; i < listH; i++) boxRows.push(`${C.cyan}│${C.reset} ${' '.repeat(inner)} ${C.cyan}│${C.reset}`);
      } else {
        const start = Math.max(0, Math.min(modal.selected - Math.floor(listH / 2), Math.max(0, filtered.length - listH)));
        const slice = filtered.slice(start, start + listH);
        for (let i = 0; i < listH; i++) {
          const s = slice[i];
          if (!s) {
            boxRows.push(`${C.cyan}│${C.reset} ${' '.repeat(inner)} ${C.cyan}│${C.reset}`);
            continue;
          }
          const isSel = (start + i) === modal.selected;
          const dateStr = s.updatedAt ? new Date(s.updatedAt).toLocaleString('id-ID', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
          const projTag = modal.scope === 'all' && s.cwd ? `${C.cyan}[${sliceAnsi(path.basename(s.cwd) || s.cwd, 14)}]${C.reset} ` : '';
          const isActive = s.id === sessionId;
          const star = isActive ? `${C.green}*${C.reset} ` : '';
          const right = `${C.subtle}${sliceAnsi(s.model || '', 18)} · ${fmtRp(s.spendIdr)} · ${dateStr}${C.reset}`;
          const maxTitleW = Math.max(12, inner - strWidth(right) - strWidth(projTag) - strWidth(star) - 2);
          const left = `${star}${projTag}${isSel ? C.white + C.bold : C.fg}${sliceAnsi(s.title, maxTitleW)}${C.reset}`;
          const gap = Math.max(1, inner - strWidth(left) - strWidth(right));
          const rowContent = padAnsi(`${left}${' '.repeat(gap)}${right}`, inner);
          if (isSel) {
            boxRows.push(`${C.cyan}│${C.reset}${C.bgBlue} ${rowContent} ${C.reset}${C.cyan}│${C.reset}`);
          } else {
            boxRows.push(`${C.cyan}│${C.reset} ${rowContent} ${C.cyan}│${C.reset}`);
          }
        }
      }
      boxRows.push(`${C.cyan}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
    } else if (modal.type === 'project') {
      const filtered = getFilteredModalItems();
      modal.selected = Math.max(0, Math.min(modal.selected, Math.max(0, filtered.length - 1)));
      const title = ` Pilih Folder Project (${sliceAnsi(modal.currentDir, Math.max(20, boxW - 28))}) `;
      boxRows.push(`${C.green}╭─${C.bold}${title}${C.reset}${C.green}${'─'.repeat(Math.max(2, boxW - strWidth(title) - 3))}╮${C.reset}`);
      const searchRow = `${C.muted}Cari:${C.reset} ${C.white}${modal.query}${C.cyan}▌${C.reset}  ${C.subtle}(Enter: masuk/pilih · Ctrl+S: pakai folder terseleksi · Backspace: naik · Esc: tutup)${C.reset}`;
      boxRows.push(`${C.green}│${C.reset} ${padAnsi(searchRow, inner)} ${C.green}│${C.reset}`);
      boxRows.push(`${C.green}├${'─'.repeat(boxW - 2)}┤${C.reset}`);

      const listH = Math.max(4, boxH - 5);
      const start = Math.max(0, Math.min(modal.selected - Math.floor(listH / 2), Math.max(0, filtered.length - listH)));
      const slice = filtered.slice(start, start + listH);
      for (let i = 0; i < listH; i++) {
        const it = slice[i];
        if (!it) {
          boxRows.push(`${C.green}│${C.reset} ${' '.repeat(inner)} ${C.green}│${C.reset}`);
          continue;
        }
        const isSel = (start + i) === modal.selected;
        const badge = it.kind === 'use-current'
          ? `${C.green}[PAKAI] ${C.reset}`
          : it.kind === 'recent'
            ? `${C.purple}[RECENT]${C.reset}`
            : it.kind === 'drive'
              ? `${C.yellow}[DRIVE] ${C.reset}`
              : `${C.cyan}[DIR]   ${C.reset}`;
        const right = it.kind === 'recent' && it.updatedAt
          ? `${C.subtle}${new Date(it.updatedAt).toLocaleDateString('id-ID', { month: 'short', day: 'numeric' })}${C.reset}`
          : '';
        const left = `${badge} ${isSel ? C.white + C.bold : C.fg}${sliceAnsi(it.label, Math.max(16, inner - 18))}${C.reset}`;
        const gap = Math.max(1, inner - strWidth(left) - strWidth(right));
        const rowContent = padAnsi(`${left}${' '.repeat(gap)}${right}`, inner);
        if (isSel) boxRows.push(`${C.green}│${C.reset}${C.bgBlue} ${rowContent} ${C.reset}${C.green}│${C.reset}`);
        else boxRows.push(`${C.green}│${C.reset} ${rowContent} ${C.green}│${C.reset}`);
      }
      boxRows.push(`${C.green}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
    } else if (modal.type === 'files') {
      const filtered = getFilteredModalItems();
      modal.selected = Math.max(0, Math.min(modal.selected, Math.max(0, filtered.length - 1)));
      const title = ` Pilih File / Folder Workspace (${filtered.length}) `;
      boxRows.push(`${C.blueBright}╭─${C.bold}${title}${C.reset}${C.blueBright}${'─'.repeat(Math.max(2, boxW - strWidth(title) - 3))}╮${C.reset}`);
      const searchRow = `${C.muted}Cari:${C.reset} ${C.white}${modal.query}${C.cyan}▌${C.reset}  ${C.subtle}(Enter: lampirkan @path · ↑↓ pilih · Esc tutup)${C.reset}`;
      boxRows.push(`${C.blueBright}│${C.reset} ${padAnsi(searchRow, inner)} ${C.blueBright}│${C.reset}`);
      boxRows.push(`${C.blueBright}├${'─'.repeat(boxW - 2)}┤${C.reset}`);

      const listH = Math.max(4, boxH - 5);
      if (filtered.length === 0) {
        boxRows.push(`${C.blueBright}│${C.reset} ${padAnsi(`${C.subtle}Tidak ada file/folder cocok di ${cwd}.${C.reset}`, inner)} ${C.blueBright}│${C.reset}`);
        for (let i = 1; i < listH; i++) boxRows.push(`${C.blueBright}│${C.reset} ${' '.repeat(inner)} ${C.blueBright}│${C.reset}`);
      } else {
        const start = Math.max(0, Math.min(modal.selected - Math.floor(listH / 2), Math.max(0, filtered.length - listH)));
        const slice = filtered.slice(start, start + listH);
        for (let i = 0; i < listH; i++) {
          const f = slice[i];
          if (!f) {
            boxRows.push(`${C.blueBright}│${C.reset} ${' '.repeat(inner)} ${C.blueBright}│${C.reset}`);
            continue;
          }
          const isSel = (start + i) === modal.selected;
          const isDir = f.endsWith('/');
          const isImg = !isDir && isImagePath(f);
          const badge = isDir ? `${C.yellow}[DIR] ${C.reset}` : (isImg ? `${C.green}[IMG] ${C.reset}` : `${C.cyan}[FILE]${C.reset}`);
          const left = `${badge} ${isSel ? C.white + C.bold : C.fg}${sliceAnsi(f, Math.max(16, inner - 10))}${C.reset}`;
          const rowContent = padAnsi(left, inner);
          if (isSel) boxRows.push(`${C.blueBright}│${C.reset}${C.bgBlue} ${rowContent} ${C.reset}${C.blueBright}│${C.reset}`);
          else boxRows.push(`${C.blueBright}│${C.reset} ${rowContent} ${C.blueBright}│${C.reset}`);
        }
      }
      boxRows.push(`${C.blueBright}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
    } else if (modal.type === 'mcp') {
      const filtered = getFilteredModalItems();
      modal.selected = Math.max(0, Math.min(modal.selected, Math.max(0, filtered.length - 1)));
      const title = ` MCP Servers (${filtered.length}) `;
      boxRows.push(`${C.cyan}╭─${C.bold}${title}${C.reset}${C.cyan}${'─'.repeat(Math.max(2, boxW - strWidth(title) - 3))}╮${C.reset}`);
      const hint = `${C.subtle}↑↓ pilih · Enter connect/disconnect · R reload · Esc tutup${C.reset}`;
      boxRows.push(`${C.cyan}│${C.reset} ${padAnsi(hint, inner)} ${C.cyan}│${C.reset}`);
      boxRows.push(`${C.cyan}├${'─'.repeat(boxW - 2)}┤${C.reset}`);

      const listH = Math.max(4, boxH - 5);
      if (filtered.length === 0) {
        boxRows.push(`${C.cyan}│${C.reset} ${padAnsi(`${C.subtle}Belum ada MCP server di .mcp.json / ~/.nexa/mcp.json / opencode.jsonc.${C.reset}`, inner)} ${C.cyan}│${C.reset}`);
        for (let i = 1; i < listH; i++) boxRows.push(`${C.cyan}│${C.reset} ${' '.repeat(inner)} ${C.cyan}│${C.reset}`);
      } else {
        const start = Math.max(0, Math.min(modal.selected - Math.floor(listH / 2), Math.max(0, filtered.length - listH)));
        const slice = filtered.slice(start, start + listH);
        for (let i = 0; i < listH; i++) {
          const s = slice[i];
          if (!s) {
            boxRows.push(`${C.cyan}│${C.reset} ${' '.repeat(inner)} ${C.cyan}│${C.reset}`);
            continue;
          }
          const isSel = (start + i) === modal.selected;
          const dot = s.status === 'connected'
            ? `${C.green}●${C.reset}`
            : s.status === 'connecting'
              ? `${C.yellow}◐${C.reset}`
              : s.status === 'error'
                ? `${C.red}✗${C.reset}`
                : `${C.subtle}○${C.reset}`;
          const info = s.status === 'connected'
            ? `${C.green}${s.toolCount} tools${C.reset}`
            : s.status === 'error'
              ? `${C.red}${sliceAnsi(s.error || 'error', 28)}${C.reset}`
              : `${C.subtle}${s.status}${C.reset}`;
          const left = `${dot} ${isSel ? C.white + C.bold : C.cyan}${s.name.padEnd(22)}${C.reset} ${C.subtle}[${s.source} · ${s.transport}]${C.reset}`;
          const gap = Math.max(1, inner - strWidth(left) - strWidth(info));
          const rowContent = padAnsi(`${left}${' '.repeat(gap)}${info}`, inner);
          if (isSel) {
            boxRows.push(`${C.cyan}│${C.reset}${C.bgBlue} ${rowContent} ${C.reset}${C.cyan}│${C.reset}`);
          } else {
            boxRows.push(`${C.cyan}│${C.reset} ${rowContent} ${C.cyan}│${C.reset}`);
          }
        }
      }
      boxRows.push(`${C.cyan}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
    } else if (modal.type === 'skills') {
      const filtered = getFilteredModalItems();
      modal.selected = Math.max(0, Math.min(modal.selected, Math.max(0, filtered.length - 1)));
      const pinnedSet = new Set(pinnedSkills.map((s) => s.toLowerCase()));
      const title = ` Skills (${filtered.length} · ${pinnedSkills.length} aktif) `;
      boxRows.push(`${C.purple}╭─${C.bold}${title}${C.reset}${C.purple}${'─'.repeat(Math.max(2, boxW - strWidth(title) - 3))}╮${C.reset}`);
      const searchRow = `${C.muted}Cari:${C.reset} ${C.white}${modal.query}${C.cyan}▌${C.reset}  ${C.subtle}(Enter toggle aktif/pin · Esc tutup)${C.reset}`;
      boxRows.push(`${C.purple}│${C.reset} ${padAnsi(searchRow, inner)} ${C.purple}│${C.reset}`);
      boxRows.push(`${C.purple}├${'─'.repeat(boxW - 2)}┤${C.reset}`);

      const listH = Math.max(4, boxH - 5);
      const start = Math.max(0, Math.min(modal.selected - Math.floor(listH / 2), Math.max(0, filtered.length - listH)));
      const slice = filtered.slice(start, start + listH);
      for (let i = 0; i < listH; i++) {
        const sk = slice[i];
        if (!sk) {
          boxRows.push(`${C.purple}│${C.reset} ${' '.repeat(inner)} ${C.purple}│${C.reset}`);
          continue;
        }
        const isSel = (start + i) === modal.selected;
        const isPin = pinnedSet.has(sk.name);
        const badge = isPin ? `${C.green}[AKTIF]${C.reset}` : `${C.subtle}[     ]${C.reset}`;
        const left = `${badge} ${isSel ? C.white + C.bold : C.cyan}${sliceAnsi(sk.name, 22).padEnd(22)}${C.reset} ${C.muted}${sliceAnsi(sk.description, Math.max(10, inner - 44))}${C.reset}`;
        const right = `${C.subtle}${sliceAnsi(sk.source, 12)}${C.reset}`;
        const gap = Math.max(1, inner - strWidth(left) - strWidth(right));
        const rowContent = padAnsi(`${left}${' '.repeat(gap)}${right}`, inner);
        if (isSel) {
          boxRows.push(`${C.purple}│${C.reset}${C.bgBlue} ${rowContent} ${C.reset}${C.purple}│${C.reset}`);
        } else {
          boxRows.push(`${C.purple}│${C.reset} ${rowContent} ${C.purple}│${C.reset}`);
        }
      }
      boxRows.push(`${C.purple}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
    } else if (modal.type === 'topup') {
      if (modal.step === 'qr' && modal.order) {
        const o = modal.order;
        const qrW = modal.qrLines.length ? strWidth(modal.qrLines[0]) : 0;
        const canSideBySide = qrW > 0 && (qrW + 38) <= width;

        if (canSideBySide && modal.qrLines.length <= height) {
          // Full-height side-by-side QRIS layout (fits even 120x30 terminals cleanly!)
          const sideW = Math.max(32, width - qrW - 4);
          const sideInner = sideW - 4;
          const sideCard = [
            `${C.green}╭─${C.bold} Top-Up QRIS NEXA ${C.reset}${C.green}${'─'.repeat(Math.max(2, sideW - 20))}╮${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.muted}Total Bayar :${C.reset} ${C.green}${C.bold}${fmtRp(o.amount)}${C.reset}`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.muted}Order ID    :${C.reset} ${C.cyan}${o.orderId}${C.reset}`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.muted}Gateway     :${C.reset} ${o.paymentSource || 'QRIS'}`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.yellow}● Menunggu pembayaran...${C.reset}`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.subtle}Cek status otomatis tiap 3 detik${C.reset}`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}├${'─'.repeat(sideW - 2)}┤${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.white}Scan QR di kiri${C.reset} pakai GoPay, OVO, DANA,`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`ShopeePay, BCA, Mandiri, atau QRIS.`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${' '.repeat(sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.cyan}[B]${C.reset} Buka gambar QR di browser`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.cyan}[P]${C.reset} Print QR ke scrollback`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}│${C.reset} ${padAnsi(`${C.cyan}[Esc]${C.reset} Tutup modal`, sideInner)} ${C.green}│${C.reset}`,
            `${C.green}╰${'─'.repeat(sideW - 2)}╯${C.reset}`,
          ];
          const qrTop = Math.max(0, Math.floor((height - modal.qrLines.length) / 2));
          const cardTop = Math.max(0, Math.floor((height - sideCard.length) / 2));
          for (let r = 0; r < height; r++) {
            const ql = modal.qrLines[r - qrTop] ?? '';
            const sc = sideCard[r - cardTop] ?? '';
            const leftCol = ql ? ` ${padAnsi(ql, qrW)} ` : ' '.repeat(qrW + 2);
            frameRows[r] = padAnsi(`${leftCol}${sc}`, width);
          }
          return;
        }
      }

      const title = ' Top-Up Balance (QRIS / USDT) ';
      boxRows.push(`${C.green}╭─${C.bold}${title}${C.reset}${C.green}${'─'.repeat(Math.max(2, boxW - strWidth(title) - 3))}╮${C.reset}`);
      if (modal.step === 'pick') {
        const customRow = `${C.muted}Custom amount (IDR):${C.reset} ${C.white}${modal.query}${C.cyan}▌${C.reset}  ${C.subtle}(min 1000 · ↑↓ select · Enter QRIS · USDT on nexagate.dev · Esc close)${C.reset}`;
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(customRow, inner)} ${C.green}│${C.reset}`);
        boxRows.push(`${C.green}├${'─'.repeat(boxW - 2)}┤${C.reset}`);
        const items = getFilteredModalItems();
        modal.selected = Math.max(0, Math.min(modal.selected, Math.max(0, items.length - 1)));
        const listH = Math.max(4, boxH - 5);
        const start = Math.max(0, Math.min(modal.selected - Math.floor(listH / 2), Math.max(0, items.length - listH)));
        const slice = items.slice(start, start + listH);
        for (let i = 0; i < listH; i++) {
          const it = slice[i];
          if (!it) {
            boxRows.push(`${C.green}│${C.reset} ${' '.repeat(inner)} ${C.green}│${C.reset}`);
            continue;
          }
          const isSel = (start + i) === modal.selected;
          const left = `${isSel ? C.white + C.bold : C.cyan}${sliceAnsi(it.label, 28).padEnd(28)}${C.reset} ${C.muted}${sliceAnsi(it.desc, Math.max(8, inner - 32))}${C.reset}`;
          const rowContent = padAnsi(left, inner);
          if (isSel) boxRows.push(`${C.green}│${C.reset}${C.bgBlue} ${rowContent} ${C.reset}${C.green}│${C.reset}`);
          else boxRows.push(`${C.green}│${C.reset} ${rowContent} ${C.green}│${C.reset}`);
        }
      } else if (modal.step === 'loading') {
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.cyan}${SPINNER[spinnerIdx % SPINNER.length]} Membuat invoice & QRIS pembayaran...${C.reset}`, inner)} ${C.green}│${C.reset}`);
      } else if (modal.step === 'qr' && modal.order) {
        const o = modal.order;
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.bold}${C.white}Total Bayar: ${C.green}${fmtRp(o.amount)}${C.reset}  ${C.subtle}(${o.orderId} · ${o.paymentSource || 'QRIS'})${C.reset}`, inner)} ${C.green}│${C.reset}`);
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.yellow}● Menunggu pembayaran...${C.reset} ${C.subtle}(cek otomatis tiap 3 detik · Esc tutup)${C.reset}`, inner)} ${C.green}│${C.reset}`);
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.yellow}Tinggi terminal (${width}x${height}) lebih kecil dari QR (${modal.qrLines.length} baris).${C.reset}`, inner)} ${C.green}│${C.reset}`);
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.cyan}[B]${C.reset} Buka QRIS di Browser   ${C.cyan}[P]${C.reset} Print QR Penuh ke Terminal   ${C.cyan}[Esc]${C.reset} Tutup`, inner)} ${C.green}│${C.reset}`);
        if (o.qrImageUrl) {
          boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.subtle}${sliceAnsi(o.qrImageUrl, inner)}${C.reset}`, inner)} ${C.green}│${C.reset}`);
        }
      } else if (modal.step === 'paid' && modal.order) {
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.green}${C.bold}✓ PEMBAYARAN LUNAS!${C.reset} ${fmtRp(modal.order.amount)} (${modal.order.orderId})`, inner)} ${C.green}│${C.reset}`);
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.subtle}Saldo NEXA sudah ditambahkan ke akun kamu. Tekan Enter atau Esc untuk lanjut.${C.reset}`, inner)} ${C.green}│${C.reset}`);
      } else {
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.red}! ${modal.error || 'Gagal memproses top-up.'}${C.reset}`, inner)} ${C.green}│${C.reset}`);
        boxRows.push(`${C.green}│${C.reset} ${padAnsi(`${C.subtle}Tekan Esc untuk menutup.${C.reset}`, inner)} ${C.green}│${C.reset}`);
      }
      boxRows.push(`${C.green}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
    } else if (modal.type === 'help') {
      const title = ` NEXA Code v${CLI_VERSION} Help `;
      boxRows.push(`${C.blueBright}╭─${C.bold}${title}${C.reset}${C.blueBright}${'─'.repeat(Math.max(2, boxW - strWidth(title) - 3))}╮${C.reset}`);
      const helpLines = [
        `${C.bold}${C.cyan}Navigation & Shortcuts:${C.reset}`,
        `  ${C.white}Enter${C.reset}          Send prompt / confirm selection`,
        `  ${C.white}Shift+↵ / Ctrl+J${C.reset} Insert newline (or Alt+↵ / Ctrl+↵ / \\+↵)`,
        `  ${C.white}Tab${C.reset}            Cycle mode: BUILD -> AUTO -> PLAN`,
        `  ${C.white}Ctrl+K${C.reset}         Open live model picker`,
        `  ${C.white}Ctrl+O${C.reset}         Switch project folder (/project)`,
        `  ${C.white}Ctrl+P${C.reset}         Search & attach @file / @folder/ (/files)`,
        `  ${C.white}Alt+V / F3${C.reset}     Paste image/screenshot from clipboard`,
        `  ${C.white}PgUp / PgDn${C.reset}    Scroll chat history (or mouse wheel)`,
        `  ${C.white}Ctrl+T${C.reset}         Toggle thinking/reasoning blocks`,
        `  ${C.white}Esc / Ctrl+C${C.reset}   Stop generation / close modal / exit (2x)`,
        '',
        `${C.bold}${C.cyan}Slash Commands:${C.reset}`,
        ...SLASH_COMMANDS.slice(0, 12).map((c) => `  ${C.cyan}${(c.cmd + (c.args ? ' ' + c.args : '')).padEnd(16)}${C.reset} ${C.muted}${c.desc}${C.reset}`),
        '',
        `${C.subtle}Press Esc or Enter to close help.${C.reset}`,
      ];
      for (const hl of helpLines) {
        boxRows.push(`${C.blueBright}│${C.reset} ${padAnsi(hl, inner)} ${C.blueBright}│${C.reset}`);
      }
      boxRows.push(`${C.blueBright}╰${'─'.repeat(boxW - 2)}╯${C.reset}`);
    }

    const startY = Math.max(2, Math.floor((height - boxRows.length) / 2));
    const leftPad = Math.max(1, Math.floor((width - boxW) / 2));
    for (let i = 0; i < boxRows.length && (startY + i) < height - 1; i++) {
      frameRows[startY + i] = padAnsi(' '.repeat(leftPad) + boxRows[i], width);
    }
  }

  function render() {
    const width = Math.max(40, process.stdout.columns || 100);
    const height = Math.max(16, process.stdout.rows || 30);

    // 1. Header (2 rows)
    const wsName = path.basename(cwd) || cwd;
    const gitStr = wsContext.git
      ? ` ${C.subtle}(${C.cyan}${wsContext.git.branch}${wsContext.git.dirtyCount ? `${C.yellow}*` : ''}${C.subtle})${C.reset}`
      : '';
    const leftHdr = `${C.bgBlue}${C.white}${C.bold} ◆ NEXA CODE ${C.reset} ${C.bold}${C.fg}${wsName}${C.reset}${gitStr}`;
    const balStr = balanceInfo
      ? `Balance ${C.green}${C.bold}${fmtRp(balanceInfo.balance_idr)}${C.reset}`
      : (balanceFailed ? `${C.yellow}Balance offline${C.reset}` : `${C.subtle}Balance ...${C.reset}`);
    const rightHdr = `${C.cyan}${currentModel}${C.reset} ${C.subtle}│${C.reset} ${balStr} `;
    const gapHdr = Math.max(1, width - strWidth(leftHdr) - strWidth(rightHdr));
    const hdrRow1 = padAnsi(`${leftHdr}${' '.repeat(gapHdr)}${rightHdr}`, width);
    const hdrRow2 = `${C.border}${'─'.repeat(width)}${C.reset}`;

    // 2. Composer & Footer
    const composer = buildComposerLines(width);
    const statusRow = (() => {
      const mb = modeBadge(mode);
      const modelMeta = priceMap.get(currentModel);
      const ctxMax = modelMeta?.contextWindow || 128000;
      const ctxUsed = lastPromptTokens || estimateContextTokens(messages);
      const ctxPct = Math.min(100, Math.round((ctxUsed / ctxMax) * 100));

      let statusLeft = `${mb.bg}${C.white}${C.bold} ${mb.label} ${C.reset} `;
      if (isBusy && statusInfo) {
        const sp = `${C.cyan}${SPINNER[spinnerIdx % SPINNER.length]}${C.reset}`;
        const sec = formatDuration(statusInfo.elapsedMs || 0);
        const phaseTxt = statusInfo.phase === 'tool'
          ? `Menjalankan ${statusInfo.toolName}...`
          : statusInfo.phase === 'compacting'
            ? 'Auto-compacting context...'
            : statusInfo.phase === 'reasoning'
              ? `Thinking ${statusInfo.tokPerSec ? `${statusInfo.tokPerSec} tok/s` : ''}`
              : statusInfo.phase === 'streaming'
                ? `Streaming ${statusInfo.tokPerSec ? `${statusInfo.tokPerSec} tok/s` : ''}`
                : statusInfo.phase === 'permission'
                  ? 'Menunggu konfirmasi...'
                  : `Memproses (step ${statusInfo.step || 1})...`;
        statusLeft += `${sp} ${C.fg}${phaseTxt}${C.reset} ${C.subtle}(${sec})${C.reset}`;
      } else {
        const budgetPart = sessionBudgetIdr ? ` / ${fmtRp(sessionBudgetIdr)}` : '';
        const cachePart = totalCacheHitPct > 0 ? ` · ${totalCacheHitPct}% cache` : '';
        const speedPart = lastTokPerSec > 0 ? ` · ${lastTokPerSec} tok/s` : '';
        statusLeft +=
          `${C.subtle}Ctx ${formatCtx(ctxUsed)}/${formatCtx(ctxMax)} (${ctxPct}%)${C.reset} │ ` +
          `${C.muted}Last:${C.reset} ${C.fg}${fmtRp(lastPromptCostIdr, true)}${C.reset} │ ` +
          `${C.muted}Session:${C.reset} ${C.green}${C.bold}${fmtRp(sessionSpendIdr)}${C.reset}${C.subtle}${budgetPart}${cachePart}${speedPart}${C.reset}`;
      }

      const hints = `${C.subtle}Tab: mode · Ctrl+K: model · Ctrl+O: project · F1: help${C.reset} `;
      const gap = Math.max(1, width - strWidth(statusLeft) - strWidth(hints));
      return padAnsi(`${statusLeft}${' '.repeat(gap)}${hints}`, width);
    })();

    const composerHeight = composer.boxLines.length;
    const footerHeight = 1;
    const viewportHeight = Math.max(4, height - 2 - composerHeight - footerHeight);

    // 3. Viewport content
    const timelineLines = buildTimelineLines(width);
    const allLines = timelineLines || buildWelcomeLines(width, viewportHeight);
    const maxScroll = Math.max(0, allLines.length - viewportHeight);
    if (stickToBottom) scrollOffset = 0;
    else scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));

    const startLine = Math.max(0, allLines.length - viewportHeight - scrollOffset);
    const viewRows = [];
    for (let i = 0; i < viewportHeight; i++) {
      const l = allLines[startLine + i];
      viewRows.push(padAnsi(l ?? '', width));
    }

    if (!stickToBottom && scrollOffset > 0 && viewRows.length > 0) {
      const jumpHint = ` ${C.bgBlue}${C.white} ↓ ${scrollOffset} baris di bawah (End/PgDn) ${C.reset} `;
      const base = viewRows[viewRows.length - 1];
      const leftPart = sliceAnsi(base, Math.max(0, width - strWidth(jumpHint) - 1), '');
      viewRows[viewRows.length - 1] = padAnsi(`${leftPart}${jumpHint}`, width);
    }

    // 4. Assemble full frame
    const frame = [
      hdrRow1,
      hdrRow2,
      ...viewRows,
      ...composer.boxLines.map((l) => padAnsi(l, width)),
      statusRow,
    ];

    const composerTopRow = 2 + viewportHeight;
    overlayAutocomplete(frame, composerTopRow, width);
    overlayModal(frame, width, height);

    // 5. Diff and write inside synchronized update
    let out = '\x1b[?2026h\x1b[?25l';
    const forceAll = prevFrame.length !== frame.length;
    for (let r = 0; r < frame.length; r++) {
      if (forceAll || prevFrame[r] !== frame[r]) {
        out += `\x1b[${r + 1};1H${frame[r]}`;
      }
    }
    prevFrame = frame;

    // Place hardware cursor inside composer when active
    if (!modal && !pendingPermission && composer.cursorScreenRowOffset >= 0) {
      const curRow = Math.min(height, composerTopRow + composer.cursorScreenRowOffset + 1);
      const curCol = Math.min(width - 1, composer.cursorScreenCol + 1);
      out += `\x1b[${curRow};${curCol}H\x1b[?25h`;
    }
    out += '\x1b[?2026l';
    process.stdout.write(out);
  }

  async function loadCatalog(retries = 1) {
    try {
      const res = await fetchModels(apiKey);
      catalogModels = res.models;
      priceMap = res.priceMap;
      if (initialModel && !priceMap.has(initialModel)) {
        const ci = catalogModels.find((m) => m.id.toLowerCase() === initialModel.toLowerCase());
        if (ci) currentModel = ci.id;
      }
      if (modal?.type === 'models' && catalogModels.length) {
        modal.items = catalogModels;
        modal.selected = Math.max(0, catalogModels.findIndex((m) => m.id === currentModel));
      }
      scheduleRender();
    } catch {
      if (retries > 0 && !closed) {
        setTimeout(() => { if (!closed) void loadCatalog(retries - 1); }, 1500);
      }
    }
  }

  async function refreshBalance() {
    try {
      balanceInfo = await fetchBalance(apiKey);
      balanceFailed = false;
      scheduleRender();
    } catch {
      balanceFailed = true;
      scheduleRender();
    }
  }

  async function handleSlashCommand(raw) {
    const parts = raw.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = raw.trim().slice(parts[0].length).trim();

    if (cmd === '/exit' || cmd === '/quit') {
      closeTui(0);
      return;
    }
    if (cmd === '/help') {
      openHelpModal();
      return;
    }
    if (cmd === '/models' || (cmd === '/model' && !arg)) {
      openModelModal('');
      return;
    }
    if (cmd === '/model' && arg) {
      currentModel = arg;
      saveConfig({ defaultModel: currentModel });
      addNotice('ok', `Model aktif diganti ke ${currentModel}`);
      persistSession();
      return;
    }
    if (cmd === '/attach' || cmd === '/image') {
      if (!arg) {
        showTransientHint('Gunakan: /attach <path-gambar-atau-file>');
        return;
      }
      try {
        const item = loadAttachmentFromPath(arg, cwd);
        queuedAttachments.push(item);
        scheduleRender(true);
      } catch (err) {
        showTransientHint(err.message);
      }
      return;
    }
    if (cmd === '/paste') {
      attachClipboardImage(false);
      return;
    }
    if (cmd === '/clear-attach') {
      queuedAttachments = [];
      scheduleRender(true);
      return;
    }
    if (cmd === '/mcp') {
      openMcpModal();
      return;
    }
    if (cmd === '/skills') {
      openSkillsModal();
      return;
    }
    if (cmd === '/skill') {
      const target = arg.toLowerCase();
      const found = skills.find((s) => s.name === target || s.name.includes(target));
      if (!found) {
        addNotice('warn', `Skill "${arg}" tidak ditemukan. Ketik /skills untuk daftar.`);
      } else {
        if (!pinnedSkills.includes(found.name)) pinnedSkills = [...pinnedSkills, found.name];
        saveConfig({ pinnedSkills });
        messages[0] = { role: 'system', content: makeSystemPrompt() };
        addNotice('ok', `Skill "${found.name}" diaktifkan & dipin.`);
      }
      return;
    }
    if (cmd === '/plan') {
      mode = 'plan';
      messages[0] = { role: 'system', content: makeSystemPrompt() };
      addNotice('info', 'Mode PLAN aktif (read-only: edit file & command diblokir).');
      return;
    }
    if (cmd === '/build') {
      mode = 'build';
      alwaysAllowCommands.value = false;
      messages[0] = { role: 'system', content: makeSystemPrompt() };
      addNotice('ok', 'Mode BUILD aktif (edit otomatis, konfirmasi saat run_command).');
      return;
    }
    if (cmd === '/auto') {
      mode = 'auto';
      alwaysAllowCommands.value = true;
      messages[0] = { role: 'system', content: makeSystemPrompt() };
      addNotice('ok', 'Mode AUTO aktif (edit & command berjalan otomatis kecuali command berbahaya).');
      return;
    }
    if (cmd === '/budget') {
      const amt = Number(arg);
      if (Number.isFinite(amt) && amt > 0) {
        sessionBudgetIdr = amt;
        addNotice('ok', `Batas anggaran sesi diset ke ${fmtRp(sessionBudgetIdr)} (terpakai: ${fmtRp(sessionSpendIdr)}).`);
      } else if (arg === 'off' || arg === '0') {
        sessionBudgetIdr = null;
        addNotice('info', 'Batas anggaran sesi dinonaktifkan.');
      } else {
        addNotice('info', `Anggaran sesi: ${sessionBudgetIdr ? fmtRp(sessionBudgetIdr) : 'Tanpa batas'} (terpakai: ${fmtRp(sessionSpendIdr)}).`);
      }
      return;
    }
    if (cmd === '/undo') {
      const last = undoStack.pop();
      if (!last) {
        addNotice('warn', 'Tidak ada perubahan file untuk di-undo.');
      } else if (last.existed) {
        fs.writeFileSync(last.abs, last.prevContent, 'utf8');
        addNotice('ok', `Undo berhasil: ${path.relative(cwd, last.abs)}`);
      } else {
        try { fs.unlinkSync(last.abs); } catch {}
        addNotice('ok', `File baru dihapus (undo): ${path.relative(cwd, last.abs)}`);
      }
      return;
    }
    if (cmd === '/balance') {
      try {
        balanceInfo = await fetchBalance(apiKey);
        balanceFailed = false;
        addNotice('ok', `Saldo aktif: ${fmtRp(balanceInfo.balance_idr)} (${balanceInfo.email || ''})`);
      } catch (err) {
        addNotice('error', `Gagal cek saldo: ${err.message}`);
      }
      return;
    }
    if (cmd === '/topup') {
      const amt = Number(arg.replace(/[^0-9]/g, ''));
      openTopupModal(Number.isFinite(amt) && amt >= 1000 ? amt : null);
      return;
    }
    if (cmd === '/thinking') {
      showThinking = !showThinking;
      addNotice('info', `Blok reasoning/thinking: ${showThinking ? 'TAMPIL' : 'TERSEMBUNYI'}`);
      return;
    }
    if (cmd === '/mouse') {
      setMouseTracking(!mouseEnabled);
      addNotice('info', `Mouse scroll tracking: ${mouseEnabled ? 'AKTIF' : 'NONAKTIF (tekan PgUp/PgDn untuk scroll, drag mouse bebas copy teks)'}`);
      return;
    }
    if (cmd === '/sessions') {
      openSessionsModal(arg === 'all' ? 'all' : 'workspace');
      return;
    }
    if (cmd === '/project' || cmd === '/cd') {
      if (arg) switchWorkspace(arg);
      else openProjectModal(cwd);
      return;
    }
    if (cmd === '/files') {
      openFilesModal();
      return;
    }
    if (cmd === '/new' || cmd === '/clear') {
      sessionId = createSessionId();
      sessionCreatedAt = new Date().toISOString();
      customSessionTitle = null;
      sessionSpendIdr = 0;
      lastPromptCostIdr = 0;
      lastPromptTokens = 0;
      todos = [];
      timeline = [];
      queuedAttachments = [];
      messages = [{ role: 'system', content: makeSystemPrompt() }];
      addNotice('info', `Sesi baru dimulai (${sessionId}).`);
      return;
    }
    if (cmd === '/copy') {
      const lastAsst = [...timeline].reverse().find((t) => t.kind === 'assistant' && t.content);
      if (!lastAsst) {
        addNotice('warn', 'Belum ada jawaban assistant untuk disalin.');
      } else if (copyToClipboard(lastAsst.content)) {
        addNotice('ok', 'Jawaban terakhir berhasil disalin ke clipboard.');
      } else {
        addNotice('error', 'Gagal menyalin ke clipboard.');
      }
      return;
    }
    if (cmd === '/compact') {
      const sub = arg.toLowerCase();
      if (sub === 'auto on' || sub === 'on') {
        autoCompact = true;
        saveConfig({ autoCompact: true });
        addNotice('ok', 'Auto-compact konteks: AKTIF (otomatis meringkas saat mendekati 78% limit).');
        return;
      }
      if (sub === 'auto off' || sub === 'off') {
        autoCompact = false;
        saveConfig({ autoCompact: false });
        addNotice('info', 'Auto-compact konteks: NONAKTIF.');
        return;
      }
      if (sub === 'auto') {
        autoCompact = !autoCompact;
        saveConfig({ autoCompact });
        addNotice('info', `Auto-compact konteks: ${autoCompact ? 'AKTIF' : 'NONAKTIF'}.`);
        return;
      }
      if (isBusy) return;
      isBusy = true;
      statusInfo = { phase: 'compacting', step: 1, elapsedMs: 0 };
      scheduleRender(true);
      try {
        const res = await compactConversation({ apiKey, model: currentModel, messages, priceMap });
        if (!res.compacted) {
          addNotice('warn', res.reason);
        } else {
          messages = res.nextMessages;
          sessionSpendIdr += res.costIdr;
          lastPromptCostIdr = res.costIdr;
          addNotice('ok', `Riwayat diringkas (${fmtRp(res.costIdr, true)}). Konteks kini lebih hemat.`);
          persistSession();
        }
      } catch (err) {
        addNotice('error', `Gagal compact: ${err.message}`);
      } finally {
        isBusy = false;
        statusInfo = null;
        scheduleRender(true);
      }
      return;
    }

    addNotice('warn', `Perintah tidak dikenal: ${cmd}. Ketik /help untuk daftar perintah.`);
  }

  async function submitPrompt(rawInput) {
    const text = rawInput.trim();
    if (!text) return;

    if (inputHistory[inputHistory.length - 1] !== text) {
      inputHistory.push(text);
    }
    historyIdx = -1;

    if (text.startsWith('/')) {
      await handleSlashCommand(text);
      return;
    }

    if (sessionBudgetIdr && sessionSpendIdr >= sessionBudgetIdr) {
      addNotice('error', `Batas anggaran sesi (${fmtRp(sessionBudgetIdr)}) telah tercapai. Naikkan dengan /budget <rp>.`);
      return;
    }

    const { content, attachedFiles, attachedImages } = buildUserMessagePayload(text, cwd, queuedAttachments);
    queuedAttachments = [];
    timeline.push({ kind: 'user', text, attachedFiles, attachedImages, ts: Date.now() });
    messages.push({ role: 'user', content });
    stickToBottom = true;
    isBusy = true;
    activeAbort = new AbortController();
    statusInfo = { phase: 'thinking', step: 1, elapsedMs: 0 };

    if (!spinnerTimer) {
      spinnerTimer = setInterval(() => {
        spinnerIdx = (spinnerIdx + 1) % SPINNER.length;
        scheduleRender();
      }, 90);
    }
    scheduleRender(true);

    try {
      const stats = await runAgentTurn({
        apiKey,
        model: currentModel,
        cwd,
        mode,
        messages,
        priceMap,
        undoStack,
        skills,
        mcpManager,
        autoCompact,
        sessionBudgetIdr,
        sessionSpendIdr,
        alwaysAllowCommands,
        signal: activeAbort.signal,
        onAutoCompact: (info) => {
          sessionSpendIdr += info.costIdr;
          addNotice('info', `✦ Auto-compact: konteks diringkas ${formatCtx(info.beforeTokens)} -> ${formatCtx(info.afterTokens)} (${fmtRp(info.costIdr, true)})`);
        },
        onStatus: (st) => {
          statusInfo = st;
          scheduleRender();
        },
        onAssistantStart: () => {
          const item = { kind: 'assistant', content: '', reasoning: '', streaming: true, model: currentModel };
          timeline.push(item);
          scheduleRender();
          return item;
        },
        onAssistantUpdate: (item, data) => {
          if (!item) return;
          if (data.content !== undefined) item.content = data.content;
          if (data.reasoning !== undefined) item.reasoning = data.reasoning;
          scheduleRender();
        },
        onAssistantEnd: (item, data) => {
          if (!item) return;
          item.streaming = false;
          if (data.content !== undefined) item.content = data.content;
          if (data.reasoning !== undefined) item.reasoning = data.reasoning;
          // Remove completely empty assistant bubble if it only yielded tool calls
          if (!item.content && !item.reasoning) {
            const idx = timeline.indexOf(item);
            if (idx !== -1) timeline.splice(idx, 1);
          }
          scheduleRender();
        },
        onToolStart: ({ name, summary }) => {
          const item = { kind: 'tool', name, summary, status: 'running' };
          timeline.push(item);
          scheduleRender();
          return item;
        },
        onToolEnd: (item, res) => {
          if (!item) return;
          item.status = res.isError ? 'error' : 'done';
          item.durationMs = res.durationMs;
          item.output = res.output;
          item.diff = res.diff;
          item.isError = res.isError;
          item.resultSummary = res.summary;
          scheduleRender();
        },
        onTodos: (nextTodos) => {
          todos = nextTodos;
          scheduleRender();
        },
        requestPermission: ({ tool, summary, dangerous }) => {
          return new Promise((resolve) => {
            pendingPermission = { tool, summary, dangerous, resolve };
            stickToBottom = true;
            scheduleRender(true);
          });
        },
      });

      lastPromptCostIdr = stats.turnCostIdr;
      sessionSpendIdr += stats.turnCostIdr;
      lastTokPerSec = stats.tokPerSec;
      lastPromptTokens = stats.lastPromptTokens || lastPromptTokens;
      totalCacheHitPct = stats.turnPromptTokens > 0
        ? Math.round((stats.turnCachedTokens / stats.turnPromptTokens) * 100)
        : 0;

      if (activeAbort?.signal.aborted) {
        addNotice('warn', 'Generasi dihentikan oleh pengguna.');
      } else if (sessionBudgetIdr && sessionSpendIdr >= sessionBudgetIdr * 0.8 && sessionSpendIdr < sessionBudgetIdr) {
        addNotice('warn', `Pemakaian sesi mencapai ${Math.round((sessionSpendIdr / sessionBudgetIdr) * 100)}% dari /budget.`);
      }

      persistSession();
      void refreshBalance();
    } catch (err) {
      if (activeAbort?.signal.aborted || err.name === 'AbortError') {
        addNotice('warn', 'Generasi dihentikan.');
      } else {
        addNotice('error', err.message || 'Terjadi kesalahan API.');
      }
    } finally {
      isBusy = false;
      activeAbort = null;
      pendingPermission = null;
      statusInfo = null;
      if (spinnerTimer) { clearInterval(spinnerTimer); spinnerTimer = null; }
      scheduleRender(true);
    }
  }

  function insertAtCursor(str) {
    inputText = inputText.slice(0, cursorOffset) + str + inputText.slice(cursorOffset);
    cursorOffset += str.length;
    autocompleteIdx = 0;
  }

  function applyAutocomplete(ac, executeIfSlash = false) {
    if (!ac || !ac.items.length) return false;
    const sel = ac.items[Math.max(0, Math.min(autocompleteIdx, ac.items.length - 1))];
    if (ac.type === 'slash') {
      if (executeIfSlash && !sel.args) {
        inputText = '';
        cursorOffset = 0;
        void submitPrompt(sel.cmd);
      } else {
        inputText = sel.args ? `${sel.cmd} ` : sel.cmd;
        cursorOffset = inputText.length;
      }
      autocompleteIdx = 0;
      return true;
    }
    if (ac.type === 'file') {
      const replacement = `@${sel} `;
      inputText = inputText.slice(0, ac.startOffset) + replacement + inputText.slice(cursorOffset);
      cursorOffset = ac.startOffset + replacement.length;
      autocompleteIdx = 0;
      return true;
    }
    return false;
  }

  function attachClipboardImage(quietHint = false) {
    const img = readClipboardImage();
    if (img) {
      queuedAttachments.push(img);
      transientHint = '';
      scheduleRender(true);
      return true;
    }
    if (!quietHint) {
      showTransientHint('Clipboard kosong/bukan gambar. Ambil screenshot (Win+Shift+S) lalu Alt+V.');
    }
    return false;
  }

  function handleEvent(ev) {
    if (closed) return;

    // Mouse wheel scroll
    if (ev.type === 'mouse') {
      if (ev.btn === 64) {
        stickToBottom = false;
        scrollOffset += 3;
        scheduleRender();
      } else if (ev.btn === 65) {
        scrollOffset = Math.max(0, scrollOffset - 3);
        if (scrollOffset === 0) stickToBottom = true;
        scheduleRender();
      }
      return;
    }

    // Permission confirmation
    if (pendingPermission) {
      if (ev.type === 'char') {
        const k = ev.ch.toLowerCase();
        if (k === 'y') {
          const r = pendingPermission.resolve;
          pendingPermission = null;
          r('allow');
        } else if (k === 'a') {
          const r = pendingPermission.resolve;
          pendingPermission = null;
          r('always');
        } else if (k === 'n') {
          const r = pendingPermission.resolve;
          pendingPermission = null;
          r('deny');
        }
      } else if (ev.type === 'key' && (ev.name === 'enter')) {
        const r = pendingPermission.resolve;
        pendingPermission = null;
        r('allow');
      } else if (ev.type === 'key' && (ev.name === 'esc' || ev.name === 'ctrl-c')) {
        const r = pendingPermission.resolve;
        pendingPermission = null;
        r('deny');
      }
      scheduleRender(true);
      return;
    }

    // Modal overlays
    if (modal) {
      if (modal.type === 'sessions' && modal.renaming) {
        if (ev.type === 'key') {
          if (ev.name === 'esc' || ev.name === 'ctrl-c') {
            modal.renaming = false;
            modal.renameText = '';
            scheduleRender(true);
            return;
          }
          if (ev.name === 'backspace') {
            modal.renameText = modal.renameText.slice(0, -1);
            scheduleRender(true);
            return;
          }
          if (ev.name === 'enter') {
            const filtered = getFilteredModalItems();
            const chosen = filtered[modal.selected];
            const nextTitle = modal.renameText.trim();
            if (chosen && nextTitle) {
              const targetCwd = chosen.cwd || cwd;
              renameSession(targetCwd, chosen.id, nextTitle);
              if (chosen.id === sessionId) customSessionTitle = nextTitle;
              modal.items = modal.scope === 'all' ? listAllSessions(60) : listWorkspaceSessions(cwd, 30);
            }
            modal.renaming = false;
            modal.renameText = '';
            scheduleRender(true);
            return;
          }
        } else if (ev.type === 'char') {
          modal.renameText += ev.ch;
          scheduleRender(true);
        }
        return;
      }
      if (ev.type === 'key') {
        if (ev.name === 'esc' || ev.name === 'ctrl-c') {
          if (transientHintTimer) { clearTimeout(transientHintTimer); transientHintTimer = null; }
    stopTopupPoll();
          modal = null;
          scheduleRender(true);
          return;
        }
        if (modal.type === 'help') {
          if (ev.name === 'enter') {
            modal = null;
            scheduleRender(true);
          }
          return;
        }
        if (modal.type === 'topup' && modal.step !== 'pick') {
          if (ev.name === 'enter' && (modal.step === 'paid' || modal.step === 'error')) {
            if (transientHintTimer) { clearTimeout(transientHintTimer); transientHintTimer = null; }
    stopTopupPoll();
            modal = null;
            scheduleRender(true);
          }
          return;
        }
        const filtered = getFilteredModalItems();
        if (modal.type === 'sessions') {
          if (ev.name === 'tab' || ev.name === 'shift-tab') {
            const nextScope = modal.scope === 'all' ? 'workspace' : 'all';
            openSessionsModal(nextScope);
            return;
          }
          const chosen = filtered[modal.selected];
          if (ev.name === 'ctrl-r' && chosen) {
            modal.renaming = true;
            modal.renameText = chosen.title || '';
            scheduleRender(true);
            return;
          }
          if ((ev.name === 'delete' || ev.name === 'ctrl-d') && chosen) {
            deleteSession(chosen.cwd || cwd, chosen.id);
            modal.items = modal.scope === 'all' ? listAllSessions(60) : listWorkspaceSessions(cwd, 30);
            modal.selected = Math.max(0, Math.min(modal.selected, modal.items.length - 1));
            scheduleRender(true);
            return;
          }
        }
        if (modal.type === 'project') {
          const chosen = filtered[modal.selected];
          if (ev.name === 'ctrl-s') {
            const targetPath = chosen ? chosen.path : modal.currentDir;
            modal = null;
            switchWorkspace(targetPath);
            return;
          }
        }
        if (ev.name === 'up') {
          modal.selected = Math.max(0, modal.selected - 1);
          scheduleRender(true);
          return;
        }
        if (ev.name === 'down') {
          modal.selected = Math.min(Math.max(0, filtered.length - 1), modal.selected + 1);
          scheduleRender(true);
          return;
        }
        if (ev.name === 'pgup') {
          modal.selected = Math.max(0, modal.selected - 8);
          scheduleRender(true);
          return;
        }
        if (ev.name === 'pgdn') {
          modal.selected = Math.min(Math.max(0, filtered.length - 1), modal.selected + 8);
          scheduleRender(true);
          return;
        }
        if (ev.name === 'backspace') {
          if (modal.type === 'project' && modal.query.length === 0) {
            const parent = path.dirname(modal.currentDir);
            if (parent && parent !== modal.currentDir) {
              openProjectModal(parent);
            }
            return;
          }
          modal.query = modal.query.slice(0, -1);
          modal.selected = 0;
          scheduleRender(true);
          return;
        }
        if (ev.name === 'enter') {
          const chosen = filtered[modal.selected];
          const mType = modal.type;
          if (mType === 'topup') {
            const typedAmt = Number(modal.query.replace(/[^0-9]/g, ''));
            if (modal.query.trim() && Number.isFinite(typedAmt)) {
              if (typedAmt < 1000) {
                modal.step = 'error';
                modal.error = 'Nominal top-up bebas minimal Rp 1.000.';
                scheduleRender(true);
              } else {
                void startTopupOrder({ planKey: 'custom-topup', customAmount: typedAmt });
              }
            } else if (chosen) {
              void startTopupOrder({ planKey: chosen.planKey, customAmount: chosen.amount });
            }
            return;
          }
          if (mType === 'project') {
            if (!chosen) return;
            if (chosen.kind === 'use-current' || chosen.kind === 'recent') {
              const target = chosen.path;
              modal = null;
              switchWorkspace(target);
            } else {
              openProjectModal(chosen.path);
            }
            return;
          }
          if (mType === 'files') {
            modal = null;
            if (chosen) {
              if (!chosen.endsWith('/') && isImagePath(chosen)) {
                try {
                  const att = loadAttachmentFromPath(chosen, cwd);
                  queuedAttachments.push(att);
                } catch (err) {
                  showTransientHint(err.message);
                }
              } else {
                insertAtCursor(`@${chosen} `);
              }
            }
            scheduleRender(true);
            return;
          }
          if (mType === 'mcp') {
            if (chosen) {
              if (chosen.status === 'connected') {
                mcpManager.disconnectServer(chosen.name);
              } else {
                void mcpManager.connectServer(chosen.name).then(() => {
                  messages[0] = { role: 'system', content: makeSystemPrompt() };
                  scheduleRender();
                });
              }
            }
            scheduleRender(true);
            return;
          }
          if (mType === 'skills') {
            if (chosen) {
              const idx = pinnedSkills.indexOf(chosen.name);
              if (idx === -1) pinnedSkills = [...pinnedSkills, chosen.name];
              else pinnedSkills = pinnedSkills.filter((n) => n !== chosen.name);
              saveConfig({ pinnedSkills });
              messages[0] = { role: 'system', content: makeSystemPrompt() };
            }
            scheduleRender(true);
            return;
          }
          modal = null;
          if (chosen && mType === 'models') {
            currentModel = chosen.id;
            saveConfig({ defaultModel: currentModel });
            addNotice('ok', `Model aktif diganti ke ${currentModel} (${chosen.name})`);
            persistSession();
          } else if (chosen && mType === 'sessions') {
            const targetCwd = chosen.cwd || cwd;
            if (path.resolve(targetCwd) !== path.resolve(cwd)) {
              switchWorkspace(targetCwd, {
                keepSession: true,
                force: true,
                notice: `Pindah project ke ${targetCwd}`,
              });
            }
            const loaded = loadSession(cwd, chosen.id);
            if (loaded) {
              sessionId = loaded.id;
              sessionCreatedAt = loaded.createdAt || sessionCreatedAt;
              customSessionTitle = (loaded.title && loaded.title !== 'Sesi baru') ? loaded.title : null;
              if (loaded.model) currentModel = loaded.model;
              sessionSpendIdr = Number(loaded.spendIdr || 0);
              messages = Array.isArray(loaded.messages) && loaded.messages.length
                ? loaded.messages
                : [{ role: 'system', content: makeSystemPrompt() }];
              messages[0] = { role: 'system', content: makeSystemPrompt() };
              timeline = Array.isArray(loaded.uiItems) ? loaded.uiItems : [];
              queuedAttachments = [];
              addNotice('ok', `Sesi ${sessionId} dimuat (${loaded.title || 'tanpa judul'}).`);
            }
          }
          scheduleRender(true);
          return;
        }
      } else if (ev.type === 'char' && modal.type === 'mcp') {
        if (ev.ch.toLowerCase() === 'r') {
          mcpManager.refreshConfigs();
          void mcpManager.connectAllEnabled({
            onUpdate: () => {
              messages[0] = { role: 'system', content: makeSystemPrompt() };
              scheduleRender();
            },
          });
          scheduleRender(true);
        }
      } else if (ev.type === 'char' && modal.type === 'topup' && modal.step === 'qr' && modal.order) {
        const k = ev.ch.toLowerCase();
        if (k === 'b' && modal.order.qrImageUrl) {
          openUrlInBrowser(modal.order.qrImageUrl);
          addNotice('info', `Membuka QRIS di browser: ${modal.order.qrImageUrl}`);
        } else if (k === 'p' && modal.qrLines.length) {
          // Print full QR into normal scrollback, wait for any key, then resume TUI
          leaveAltScreen();
          console.log(`\n${C.green}${C.bold}Top-Up QRIS NEXA AI${C.reset} · Total: ${C.green}${C.bold}${fmtRp(modal.order.amount)}${C.reset} (${modal.order.orderId})`);
          for (const ql of modal.qrLines) console.log(`  ${ql}`);
          if (modal.order.qrImageUrl) console.log(`\n  ${C.cyan}${modal.order.qrImageUrl}${C.reset}`);
          console.log(`\n  ${C.subtle}Scan QR di atas (bisa Ctrl+- jika perlu), lalu tekan Enter untuk kembali ke NEXA Code...${C.reset}`);
          modal.step = 'qr-paused';
          const resumeOnce = (chunk) => {
            if (chunk.includes('\r') || chunk.includes('\n') || chunk.includes('\x1b')) {
              process.stdin.off('data', resumeOnce);
              enterAltScreen();
              if (modal?.type === 'topup' && modal.step === 'qr-paused') modal.step = 'qr';
              prevFrame = [];
              scheduleRender(true);
            }
          };
          process.stdin.on('data', resumeOnce);
        }
      } else if (ev.type === 'char' && modal.type === 'topup' && modal.step === 'pick') {
        if (/[0-9]/.test(ev.ch)) {
          modal.query += ev.ch;
          scheduleRender(true);
        }
      } else if (ev.type === 'char' && (modal.type === 'models' || modal.type === 'sessions' || modal.type === 'skills' || modal.type === 'project' || modal.type === 'files')) {
        modal.query += ev.ch;
        modal.selected = 0;
        scheduleRender(true);
      }
      return;
    }

    // Paste (also handles drag & drop file/image paths AND empty bracketed paste when clipboard holds an image!)
    if (ev.type === 'paste') {
      if (!isBusy) {
        if (!ev.text) {
          attachClipboardImage(false);
          return;
        }
        const dropped = detectDroppedFilePath(ev.text, cwd);
        if (dropped && isImagePath(dropped)) {
          try {
            const att = loadAttachmentFromPath(dropped, cwd);
            queuedAttachments.push(att);
            scheduleRender(true);
            return;
          } catch {}
        }
        const normalized = ev.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        insertAtCursor(normalized);
        scheduleRender();
      }
      return;
    }

    if (ev.type === 'char') {
      if (isBusy) return;
      ctrlCArmedAt = 0;
      insertAtCursor(ev.ch);
      scheduleRender();
      return;
    }

    if (ev.type !== 'key') return;
    const { name } = ev;

    if (name === 'ctrl-c') {
      if (isBusy && activeAbort) {
        activeAbort.abort();
        return;
      }
      const now = Date.now();
      if (inputText.length > 0) {
        inputText = '';
        cursorOffset = 0;
        ctrlCArmedAt = now;
        addNotice('info', 'Input dibersihkan. Tekan Ctrl+C lagi atau ketik /exit untuk keluar.');
        return;
      }
      if (now - ctrlCArmedAt < 2000) {
        closeTui(0);
        return;
      }
      ctrlCArmedAt = now;
      addNotice('info', 'Tekan Ctrl+C sekali lagi untuk keluar dari NEXA Code.');
      return;
    }

    if (name === 'esc') {
      if (isBusy && activeAbort) {
        activeAbort.abort();
        return;
      }
      if (getAutocompleteState()) {
        // Hide by appending/notifying or wait — just ignore? No, let's clear if single '/'
        if (inputText === '/') {
          inputText = '';
          cursorOffset = 0;
          scheduleRender();
        }
        return;
      }
      return;
    }

    if (name === 'ctrl-l') {
      prevFrame = [];
      process.stdout.write('\x1b[2J\x1b[H');
      scheduleRender(true);
      return;
    }

    if (name === 'ctrl-k') {
      if (!isBusy) openModelModal('');
      return;
    }

    if (name === 'ctrl-o') {
      if (!isBusy) openProjectModal(cwd);
      return;
    }

    if (name === 'ctrl-p') {
      if (!isBusy) openFilesModal();
      return;
    }

    if (name === 'f1') {
      openHelpModal();
      return;
    }

    if (name === 'f2') {
      setMouseTracking(!mouseEnabled);
      addNotice('info', `Mouse scroll tracking: ${mouseEnabled ? 'AKTIF' : 'NONAKTIF'}`);
      return;
    }

    if (name === 'ctrl-t') {
      showThinking = !showThinking;
      scheduleRender(true);
      return;
    }

    if (name === 'ctrl-n') {
      if (!isBusy) void handleSlashCommand('/new');
      return;
    }

    if (name === 'ctrl-v' || name === 'alt-v' || name === 'f3') {
      if (!isBusy) attachClipboardImage(false);
      return;
    }

    if (name === 'ctrl-x') {
      if (!isBusy && queuedAttachments.length > 0) {
        queuedAttachments = [];
        scheduleRender(true);
      }
      return;
    }

    // Viewport scrolling (always works even while streaming!)
    const pageStep = Math.max(5, Math.floor((process.stdout.rows || 30) * 0.5));
    if (name === 'pgup' || name === 'ctrl-u') {
      stickToBottom = false;
      scrollOffset += pageStep;
      scheduleRender();
      return;
    }
    if (name === 'pgdn' || name === 'ctrl-d') {
      if (name === 'ctrl-d' && inputText.length === 0 && !isBusy && scrollOffset === 0) {
        closeTui(0);
        return;
      }
      scrollOffset = Math.max(0, scrollOffset - pageStep);
      if (scrollOffset === 0) stickToBottom = true;
      scheduleRender();
      return;
    }

    if (isBusy) return;

    // Mode switch with Tab (unless autocomplete popup is open)
    const ac = getAutocompleteState();
    if (name === 'tab' || name === 'shift-tab') {
      if (ac && name === 'tab') {
        applyAutocomplete(ac, false);
        scheduleRender();
        return;
      }
      const nextIdx = (MODES.indexOf(mode) + 1) % MODES.length;
      mode = MODES[nextIdx];
      alwaysAllowCommands.value = mode === 'auto';
      messages[0] = { role: 'system', content: makeSystemPrompt() };
      saveConfig({ agentMode: mode });
      scheduleRender(true);
      return;
    }

    if (ac) {
      if (name === 'up') {
        autocompleteIdx = Math.max(0, autocompleteIdx - 1);
        scheduleRender();
        return;
      }
      if (name === 'down') {
        autocompleteIdx = Math.min(ac.items.length - 1, autocompleteIdx + 1);
        scheduleRender();
        return;
      }
      if (name === 'enter') {
        // If user typed exact slash command with no args, submit directly; otherwise apply autocomplete
        if (ac.type === 'slash') {
          const exact = SLASH_COMMANDS.find((c) => c.cmd === inputText.trim().toLowerCase());
          if (exact) {
            const payload = inputText;
            inputText = '';
            cursorOffset = 0;
            void submitPrompt(payload);
          } else {
            applyAutocomplete(ac, true);
          }
        } else {
          applyAutocomplete(ac, false);
        }
        scheduleRender();
        return;
      }
    }

    if (name === 'newline') {
      insertAtCursor('\n');
      scheduleRender();
      return;
    }

    if (name === 'enter') {
      // Allow backslash + Enter at cursor for reliable multiline fallback
      if (cursorOffset > 0 && inputText[cursorOffset - 1] === '\\') {
        inputText = inputText.slice(0, cursorOffset - 1) + '\n' + inputText.slice(cursorOffset);
        autocompleteIdx = 0;
        scheduleRender();
        return;
      }
      const payload = inputText;
      inputText = '';
      cursorOffset = 0;
      autocompleteIdx = 0;
      void submitPrompt(payload);
      return;
    }

    if (name === 'backspace') {
      if (cursorOffset > 0) {
        inputText = inputText.slice(0, cursorOffset - 1) + inputText.slice(cursorOffset);
        cursorOffset--;
        autocompleteIdx = 0;
        scheduleRender();
      } else if (inputText.length === 0 && queuedAttachments.length > 0) {
        queuedAttachments.pop();
        scheduleRender(true);
      }
      return;
    }

    if (name === 'delete') {
      if (cursorOffset < inputText.length) {
        inputText = inputText.slice(0, cursorOffset) + inputText.slice(cursorOffset + 1);
        scheduleRender();
      }
      return;
    }

    if (name === 'ctrl-w') {
      const before = inputText.slice(0, cursorOffset);
      const trimmed = before.replace(/\S+\s*$/, '');
      inputText = trimmed + inputText.slice(cursorOffset);
      cursorOffset = trimmed.length;
      scheduleRender();
      return;
    }

    if (name === 'left') {
      if (cursorOffset > 0) cursorOffset--;
      scheduleRender();
      return;
    }
    if (name === 'right') {
      if (cursorOffset < inputText.length) cursorOffset++;
      scheduleRender();
      return;
    }
    if (name === 'alt-left') {
      const before = inputText.slice(0, cursorOffset);
      const m = before.match(/\S+\s*$/);
      if (m && m[0].length > 0) {
        cursorOffset = Math.max(0, cursorOffset - m[0].length);
      } else {
        cursorOffset = 0;
      }
      scheduleRender();
      return;
    }
    if (name === 'alt-right') {
      const after = inputText.slice(cursorOffset);
      const m = after.match(/^\s*\S+/);
      if (m && m[0].length > 0) {
        cursorOffset = Math.min(inputText.length, cursorOffset + m[0].length);
      } else {
        cursorOffset = inputText.length;
      }
      scheduleRender();
      return;
    }
    if (name === 'home' || name === 'ctrl-a') {
      const lineStart = inputText.lastIndexOf('\n', cursorOffset - 1) + 1;
      cursorOffset = lineStart;
      scheduleRender();
      return;
    }
    if (name === 'end' || name === 'ctrl-e') {
      const nextNl = inputText.indexOf('\n', cursorOffset);
      cursorOffset = nextNl === -1 ? inputText.length : nextNl;
      scheduleRender();
      return;
    }

    if (name === 'up') {
      if (!inputText.includes('\n') && inputHistory.length > 0) {
        if (historyIdx === -1) {
          draftBeforeHistory = inputText;
          historyIdx = inputHistory.length - 1;
        } else if (historyIdx > 0) {
          historyIdx--;
        }
        inputText = inputHistory[historyIdx];
        cursorOffset = inputText.length;
        scheduleRender();
      } else {
        // Move cursor to previous line
        const curLineStart = inputText.lastIndexOf('\n', cursorOffset - 1) + 1;
        if (curLineStart > 0) {
          const col = cursorOffset - curLineStart;
          const prevLineEnd = curLineStart - 1;
          const prevLineStart = inputText.lastIndexOf('\n', prevLineEnd - 1) + 1;
          cursorOffset = Math.min(prevLineEnd, prevLineStart + col);
          scheduleRender();
        }
      }
      return;
    }

    if (name === 'down') {
      if (!inputText.includes('\n') && historyIdx !== -1) {
        if (historyIdx < inputHistory.length - 1) {
          historyIdx++;
          inputText = inputHistory[historyIdx];
        } else {
          historyIdx = -1;
          inputText = draftBeforeHistory;
        }
        cursorOffset = inputText.length;
        scheduleRender();
      } else {
        const nextNl = inputText.indexOf('\n', cursorOffset);
        if (nextNl !== -1) {
          const curLineStart = inputText.lastIndexOf('\n', cursorOffset - 1) + 1;
          const col = cursorOffset - curLineStart;
          const nextLineStart = nextNl + 1;
          const nextNextNl = inputText.indexOf('\n', nextLineStart);
          const nextLineEnd = nextNextNl === -1 ? inputText.length : nextNextNl;
          cursorOffset = Math.min(nextLineEnd, nextLineStart + col);
          scheduleRender();
        }
      }
    }
  }

  const keyParser = createKeyParser(handleEvent);
  const onStdinData = (chunk) => keyParser.feed(chunk);
  const onResize = () => {
    prevFrame = [];
    scheduleRender(true);
  };

  function closeTui(code = 0) {
    if (closed) return;
    closed = true;
    keyParser.dispose();
    process.stdin.off('data', onStdinData);
    process.stdout.off('resize', onResize);
    if (activeAbort) {
      try { activeAbort.abort(); } catch {}
    }
    if (transientHintTimer) { clearTimeout(transientHintTimer); transientHintTimer = null; }
    stopTopupPoll();
    mcpManager.disconnectAll();
    leaveAltScreen();
    if (timeline.some((t) => t.kind === 'user')) {
      persistSession();
      console.log(`\n${C.blueBright}${C.bold}NEXA Code${C.reset} ${C.muted}· Sesi ${sessionId} · Total biaya: ${C.green}${C.bold}${fmtRp(sessionSpendIdr, true)}${C.reset}`);
      console.log(`${C.subtle}Lanjutkan kapan saja dengan: nexa code --continue${C.reset}\n`);
    }
    if (exitResolver) exitResolver(code);
  }

  process.once('SIGTERM', () => closeTui(0));
  process.once('exit', () => leaveAltScreen());
  process.once('uncaughtException', (err) => {
    leaveAltScreen();
    console.error(err);
    process.exit(1);
  });

  enterAltScreen();
  process.stdin.on('data', onStdinData);
  process.stdout.on('resize', onResize);
  render();

  // Hydrate live model catalog, wallet balance, and MCP servers in background
  void loadCatalog(2);
  void refreshBalance();
  void mcpManager.connectAllEnabled({
    onUpdate: () => {
      if (!closed) {
        messages[0] = { role: 'system', content: makeSystemPrompt() };
        scheduleRender();
      }
    },
  });

  return await new Promise((resolve) => {
    exitResolver = resolve;
  });
}
