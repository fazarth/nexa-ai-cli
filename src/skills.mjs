import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_SKILLS_DIR = path.resolve(__dirname, '../skills');

function parseSkillFile(filePath, sourceLabel, fallbackName) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    let name = fallbackName;
    let description = '';
    let body = raw.trim();

    if (raw.startsWith('---')) {
      const end = raw.indexOf('\n---', 3);
      if (end !== -1) {
        const fm = raw.slice(3, end);
        body = raw.slice(end + 4).trim();
        const nameMatch = fm.match(/^name:\s*(.+)$/m);
        if (nameMatch) name = nameMatch[1].trim().replace(/^["']|["']$/g, '');

        const fmLines = fm.split(/\r?\n/);
        for (let i = 0; i < fmLines.length; i++) {
          const dm = fmLines[i].match(/^description:\s*(.*)$/);
          if (!dm) continue;
          const val = dm[1].trim();
          if (val === '>' || val === '>-' || val === '|' || val === '|-') {
            const collected = [];
            for (let j = i + 1; j < fmLines.length; j++) {
              if (/^[a-zA-Z0-9_-]+:\s*/.test(fmLines[j])) break;
              const trimmedLine = fmLines[j].trim();
              if (trimmedLine) collected.push(trimmedLine);
            }
            description = collected.join(' ').slice(0, 140);
          } else {
            description = val.replace(/^["']|["']$/g, '').slice(0, 140);
          }
          break;
        }
      }
    }

    if (!description) {
      const lines = body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && !l.startsWith('>') && !/^[-=*_]{3,}$/.test(l));
      description = (lines[0] || 'Custom skill').slice(0, 140);
    }

    return {
      name: String(name || fallbackName).toLowerCase(),
      description,
      filePath,
      source: sourceLabel,
      content: body,
    };
  } catch {
    return null;
  }
}

function scanSkillDir(dirPath, sourceLabel, map) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isFile() && ent.name.endsWith('.md')) {
      const fallback = ent.name.replace(/\.md$/i, '');
      const sk = parseSkillFile(full, sourceLabel, fallback);
      if (sk) map.set(sk.name, sk);
    } else if (ent.isDirectory()) {
      const skillMd = path.join(full, 'SKILL.md');
      if (fs.existsSync(skillMd)) {
        const sk = parseSkillFile(skillMd, sourceLabel, ent.name);
        if (sk) map.set(sk.name, sk);
      }
    }
  }
}

function scanGeminiPluginSkills(pluginsRoot, map) {
  if (!fs.existsSync(pluginsRoot)) return;
  let plugins;
  try {
    plugins = fs.readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const p of plugins) {
    if (!p.isDirectory()) continue;
    const skillsDir = path.join(pluginsRoot, p.name, 'skills');
    if (fs.existsSync(skillsDir)) {
      scanSkillDir(skillsDir, `plugin:${p.name}`, map);
    }
  }
}

/**
 * Discover skills across built-in NEXA skills, user global dirs (OpenCode, Claude, Agents, Gemini),
 * and project-local directories. Later/local entries override earlier ones with the same name.
 */
export function discoverSkills(cwd = process.cwd()) {
  const home = os.homedir();
  const root = path.resolve(cwd);
  const map = new Map();

  // 1. Built-in NEXA skills (antislop, ponytail, debugging, code-review, frontend-ui, conventional-commit)
  scanSkillDir(BUILTIN_SKILLS_DIR, 'builtin', map);

  // 2. Global user skills
  scanGeminiPluginSkills(path.join(home, '.gemini', 'config', 'plugins'), map);
  scanSkillDir(path.join(home, '.agents', 'skills'), 'user:agents', map);
  scanSkillDir(path.join(home, '.claude', 'skills'), 'user:claude', map);
  scanSkillDir(path.join(home, '.config', 'opencode', 'skills'), 'user:opencode', map);
  scanSkillDir(path.join(home, '.nexa', 'skills'), 'user:nexa', map);

  // 3. Project-local skills & rules
  scanSkillDir(path.join(root, '.clinerules'), 'project:clinerules', map);
  scanSkillDir(path.join(root, '.agents', 'skills'), 'project:agents', map);
  scanSkillDir(path.join(root, '.claude', 'skills'), 'project:claude', map);
  scanSkillDir(path.join(root, '.nexa', 'skills'), 'project:nexa', map);

  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function loadGlobalAgentsInstructions() {
  const home = os.homedir();
  const nexaAgents = path.join(home, '.nexa', 'AGENTS.md');
  if (fs.existsSync(nexaAgents)) {
    try {
      const text = fs.readFileSync(nexaAgents, 'utf8').trim();
      if (text) return { file: nexaAgents, content: text.slice(0, 1200) };
    } catch {}
  }
  return null;
}
