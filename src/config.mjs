import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';

export const DEFAULT_SITE_URL = (process.env.NEXA_SITE_URL || 'https://nexagate.dev').replace(/\/+$/, '');
export const DEFAULT_API_BASE = (process.env.NEXA_API_BASE || `${DEFAULT_SITE_URL}/v1`).replace(/\/+$/, '');
export const CONFIG_DIR = path.join(os.homedir(), '.nexa');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export const SESSIONS_ROOT = path.join(CONFIG_DIR, 'sessions');

export const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.wrangler',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'coverage',
  '.svelte-kit',
  'target',
]);

export function fmtRp(n, decimals = false) {
  const v = Number(n) || 0;
  if (decimals && v > 0 && v < 1) {
    return `Rp ${v.toFixed(2)}`;
  }
  return `Rp ${Math.round(v).toLocaleString('id-ID')}`;
}

export function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
  } catch {}
  return {};
}

export function saveConfig(patch) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const next = { ...loadConfig(), ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

export function getApiKey() {
  return process.env.NEXA_API_KEY || loadConfig().apiKey || '';
}

function workspaceSessionDir(cwd) {
  const norm = path.resolve(cwd).toLowerCase();
  const hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
  return path.join(SESSIONS_ROOT, hash);
}

export function createSessionId() {
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rand = crypto.randomBytes(2).toString('hex');
  return `${stamp}-${rand}`;
}

export function saveSession(cwd, session) {
  try {
    const dir = workspaceSessionDir(cwd);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${session.id}.json`);
    const payload = {
      ...session,
      cwd: path.resolve(cwd),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
    return file;
  } catch {
    return null;
  }
}

export function listWorkspaceSessions(cwd, limit = 25) {
  try {
    const dir = workspaceSessionDir(cwd);
    if (!fs.existsSync(dir)) return [];
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    const items = [];
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        items.push({
          id: raw.id || f.replace(/\.json$/, ''),
          title: raw.title || 'Sesi tanpa judul',
          cwd: raw.cwd || path.resolve(cwd),
          model: raw.model || 'claude-sonnet-4.6',
          spendIdr: Number(raw.spendIdr || 0),
          messageCount: Array.isArray(raw.messages) ? raw.messages.filter((m) => m.role === 'user').length : 0,
          updatedAt: raw.updatedAt || raw.createdAt || '',
        });
      } catch {}
    }
    items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}

export function listAllSessions(limit = 50) {
  try {
    if (!fs.existsSync(SESSIONS_ROOT)) return [];
    const items = [];
    for (const sub of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const dir = path.join(SESSIONS_ROOT, sub.name);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          items.push({
            id: raw.id || f.replace(/\.json$/, ''),
            title: raw.title || 'Sesi tanpa judul',
            cwd: raw.cwd || '',
            model: raw.model || 'claude-sonnet-4.6',
            spendIdr: Number(raw.spendIdr || 0),
            messageCount: Array.isArray(raw.messages) ? raw.messages.filter((m) => m.role === 'user').length : 0,
            updatedAt: raw.updatedAt || raw.createdAt || '',
          });
        } catch {}
      }
    }
    items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}

export function listRecentWorkspaces(limit = 12) {
  const all = listAllSessions(80);
  const seen = new Set();
  const out = [];
  for (const s of all) {
    if (!s.cwd || seen.has(s.cwd.toLowerCase())) continue;
    if (!fs.existsSync(s.cwd)) continue;
    seen.add(s.cwd.toLowerCase());
    out.push({ path: s.cwd, name: path.basename(s.cwd) || s.cwd, updatedAt: s.updatedAt });
    if (out.length >= limit) break;
  }
  return out;
}

export function deleteSession(cwd, sessionId) {
  try {
    const file = path.join(workspaceSessionDir(cwd), `${sessionId}.json`);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      return true;
    }
  } catch {}
  return false;
}

export function renameSession(cwd, sessionId, newTitle) {
  try {
    const file = path.join(workspaceSessionDir(cwd), `${sessionId}.json`);
    if (!fs.existsSync(file)) return false;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.title = String(newTitle || '').trim() || raw.title;
    fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function loadSession(cwd, sessionId) {
  const dir = workspaceSessionDir(cwd);
  const file = path.join(dir, `${sessionId}.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function getLastWorkspaceSession(cwd) {
  const list = listWorkspaceSessions(cwd, 1);
  if (!list.length) return null;
  return loadSession(cwd, list[0].id);
}

export function getGitInfo(cwd) {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim();
    if (!branch) return null;
    let dirtyCount = 0;
    try {
      const status = execSync('git status --porcelain', {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1500,
      });
      dirtyCount = status.split(/\r?\n/).filter(Boolean).length;
    } catch {}
    return { branch, dirtyCount };
  } catch {
    return null;
  }
}

export function listWorkspaceFiles(cwd, limit = 1800) {
  const root = path.resolve(cwd);
  const items = [];

  function walk(dir, relPrefix, depth) {
    if (items.length >= limit || depth > 8) return;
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
      if (items.length >= limit) break;
      if (ent.name.startsWith('.') && ent.name !== '.env.example' && ent.name !== '.github') {
        if (ent.isDirectory()) continue;
      }
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        const relDir = relPrefix ? `${relPrefix}/${ent.name}/` : `${ent.name}/`;
        items.push(relDir);
        walk(path.join(dir, ent.name), relPrefix ? `${relPrefix}/${ent.name}` : ent.name, depth + 1);
      } else if (ent.isFile()) {
        items.push(relPrefix ? `${relPrefix}/${ent.name}` : ent.name);
      }
    }
  }

  walk(root, '', 0);
  return items;
}

export function listSubdirectories(dirPath) {
  const abs = path.resolve(dirPath);
  const dirs = [];
  try {
    const entries = fs.readdirSync(abs, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name === '$RECYCLE.BIN' || ent.name === 'System Volume Information') continue;
      dirs.push({ name: ent.name, path: path.join(abs, ent.name) });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
  } catch {}
  return dirs;
}

export function gatherWorkspaceContext(cwd) {
  const root = path.resolve(cwd);
  const git = getGitInfo(root);
  let topEntries = [];
  try {
    topEntries = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => !IGNORED_DIRS.has(e.name))
      .slice(0, 30)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  } catch {}

  const ruleFiles = ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md', '.nexa/rules.md'];
  const loadedRules = [];
  for (const rf of ruleFiles) {
    const abs = path.join(root, rf);
    if (fs.existsSync(abs)) {
      try {
        const text = fs.readFileSync(abs, 'utf8').trim();
        if (text) {
          loadedRules.push({ file: rf, content: text.slice(0, 1600) });
          break; // Take the highest-priority instruction file found to save context
        }
      } catch {}
    }
  }

  return { git, topEntries, loadedRules };
}
