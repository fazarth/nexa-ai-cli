import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

function stripJsonc(str) {
  let out = '';
  let inStr = false;
  let strCh = '';
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];
    if (inStr) {
      out += ch;
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === strCh) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      strCh = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < str.length && str[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < str.length && !(str[i] === '*' && str[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(stripJsonc(raw));
  } catch {
    return null;
  }
}

function normalizeServerEntry(name, raw, source) {
  if (!raw || typeof raw !== 'object') return null;
  const enabled = raw.enabled !== false && raw.disabled !== true;

  // OpenCode style: { type: 'local', command: ['npx', '-y', '...'], environment: {...} }
  if (Array.isArray(raw.command) && raw.command.length > 0) {
    return {
      name,
      source,
      enabled,
      transport: 'stdio',
      command: raw.command[0],
      args: raw.command.slice(1),
      env: raw.environment || raw.env || {},
    };
  }

  // Standard Claude / .mcp.json style: { command: 'npx', args: [...], env: {...} }
  if (typeof raw.command === 'string' && raw.command.trim()) {
    return {
      name,
      source,
      enabled,
      transport: 'stdio',
      command: raw.command.trim(),
      args: Array.isArray(raw.args) ? raw.args : [],
      env: raw.env || raw.environment || {},
    };
  }

  // Remote HTTP/SSE style
  if (typeof raw.url === 'string' && raw.url.trim()) {
    return {
      name,
      source,
      enabled,
      transport: 'http',
      url: raw.url.trim(),
      headers: raw.headers || {},
    };
  }

  return null;
}

export function discoverMcpServers(cwd = process.cwd()) {
  const home = os.homedir();
  const root = path.resolve(cwd);
  const servers = new Map();

  const sources = [
    { file: path.join(home, '.config', 'opencode', 'opencode.jsonc'), label: 'opencode' },
    { file: path.join(home, '.config', 'opencode', 'opencode.json'), label: 'opencode' },
    { file: path.join(home, '.claude.json'), label: 'claude' },
    { file: path.join(home, '.claude', 'settings.json'), label: 'claude' },
    { file: path.join(home, '.nexa', 'mcp.json'), label: 'nexa-global' },
    { file: path.join(root, '.mcp.json'), label: 'project' },
    { file: path.join(root, '.nexa', 'mcp.json'), label: 'nexa-project' },
  ];

  for (const src of sources) {
    const data = safeReadJson(src.file);
    if (!data) continue;
    const block = data.mcpServers || data.mcp || {};
    if (block && typeof block === 'object') {
      for (const [name, cfg] of Object.entries(block)) {
        const norm = normalizeServerEntry(name, cfg, src.label);
        if (norm) servers.set(name, norm);
      }
    }
  }

  return servers;
}

function sanitizeToolId(serverName, toolName) {
  const clean = (s) => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  const full = `mcp__${clean(serverName)}__${clean(toolName)}`;
  return full.slice(0, 64);
}

class StdioMcpClient {
  constructor(cfg) {
    this.cfg = cfg;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.tools = [];
  }

  async connect(timeoutMs = 8000) {
    const mergedEnv = { ...process.env, ...(this.cfg.env || {}) };
    if (process.platform === 'win32') {
      const quote = (s) => (/[\s"&|<>^]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : String(s));
      const fullCmd = [quote(this.cfg.command), ...(this.cfg.args || []).map(quote)].join(' ');
      this.proc = spawn(fullCmd, {
        env: mergedEnv,
        shell: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      this.proc = spawn(this.cfg.command, this.cfg.args || [], {
        env: mergedEnv,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }

    this.proc.stdout.on('data', (chunk) => this._onData(chunk));
    this.proc.on('error', (err) => this._rejectAll(err));
    this.proc.on('close', (code) => this._rejectAll(new Error(`MCP exited (${code})`)));

    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'nexa-ai-cli', version: '2.0.1' },
    }, timeoutMs);

    this.notify('notifications/initialized', {});
    const list = await this.request('tools/list', {}, timeoutMs);
    this.tools = Array.isArray(list?.tools) ? list.tools : [];
    return this.tools;
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length > 0) {
      const asStr = this.buffer.toString('utf8');
      // Check LSP-style Content-Length framing first
      if (asStr.startsWith('Content-Length:')) {
        const hdrEnd = this.buffer.indexOf('\r\n\r\n');
        if (hdrEnd === -1) break;
        const hdr = this.buffer.subarray(0, hdrEnd).toString('utf8');
        const m = hdr.match(/Content-Length:\s*(\d+)/i);
        const len = m ? Number(m[1]) : 0;
        const bodyStart = hdrEnd + 4;
        if (this.buffer.length < bodyStart + len) break;
        const body = this.buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
        this.buffer = this.buffer.subarray(bodyStart + len);
        this._handleMessage(body);
        continue;
      }

      // Newline-delimited JSON-RPC
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.buffer.subarray(0, nl).toString('utf8').trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (line) this._handleMessage(line);
    }
  }

  _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id != null && this.pending.has(msg.id)) {
      const { resolve, reject, timer } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }

  _rejectAll(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  notify(method, params) {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  request(method, params, timeoutMs = 30000) {
    if (!this.proc?.stdin?.writable) return Promise.reject(new Error('MCP stdin closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout (${method})`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(name, args) {
    return await this.request('tools/call', { name, arguments: args || {} }, 30000);
  }

  close() {
    this._rejectAll(new Error('MCP disconnected'));
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      if (process.platform === 'win32' && proc.pid) {
        spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }).unref();
      } else {
        proc.kill('SIGTERM');
      }
    } catch {}
  }
}

class HttpMcpClient {
  constructor(cfg) {
    this.cfg = cfg;
    this.nextId = 1;
    this.tools = [];
    this.sessionId = null;
  }

  async request(method, params, timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.cfg.headers || {}),
      };
      if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
      const res = await fetch(this.cfg.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
        signal: controller.signal,
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      const text = await res.text();
      if (ctype.includes('text/event-stream')) {
        const dataLine = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).pop();
        if (!dataLine) return {};
        const parsed = JSON.parse(dataLine.slice(5).trim());
        if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
        return parsed.result;
      }
      const parsed = JSON.parse(text);
      if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
      return parsed.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async connect(timeoutMs = 8000) {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'nexa-ai-cli', version: '2.0.1' },
    }, timeoutMs);
    const list = await this.request('tools/list', {}, timeoutMs);
    this.tools = Array.isArray(list?.tools) ? list.tools : [];
    return this.tools;
  }

  async callTool(name, args) {
    return await this.request('tools/call', { name, arguments: args || {} }, 30000);
  }

  close() {}
}

export class McpManager {
  constructor(cwd = process.cwd()) {
    this.cwd = cwd;
    this.configs = discoverMcpServers(cwd);
    this.clients = new Map(); // name -> { cfg, client, status, error, tools }
    this.toolIndex = new Map(); // openAiFnName -> { serverName, toolName, schema }
  }

  refreshConfigs() {
    this.configs = discoverMcpServers(this.cwd);
  }

  async connectServer(name) {
    const cfg = this.configs.get(name);
    if (!cfg) throw new Error(`MCP server tidak ditemukan: ${name}`);
    this.disconnectServer(name);

    const client = cfg.transport === 'http' ? new HttpMcpClient(cfg) : new StdioMcpClient(cfg);
    const entry = { cfg, client, status: 'connecting', error: null, tools: [] };
    this.clients.set(name, entry);

    try {
      const tools = await client.connect(8000);
      if (this.clients.get(name) !== entry) {
        try { client.close(); } catch {}
        return entry;
      }
      entry.status = 'connected';
      entry.tools = tools;
      this._rebuildToolIndex();
      return entry;
    } catch (err) {
      try { client.close(); } catch {}
      entry.client = null;
      entry.status = 'error';
      entry.error = err.message;
      this._rebuildToolIndex();
      return entry;
    }
  }

  disconnectServer(name) {
    const existing = this.clients.get(name);
    if (existing?.client) {
      try { existing.client.close(); } catch {}
    }
    this.clients.delete(name);
    this._rebuildToolIndex();
  }

  disconnectAll() {
    for (const [name] of this.clients) {
      this.disconnectServer(name);
    }
  }

  async connectAllEnabled({ onUpdate } = {}) {
    const enabled = Array.from(this.configs.values()).filter((c) => c.enabled);
    await Promise.allSettled(
      enabled.map(async (cfg) => {
        await this.connectServer(cfg.name);
        if (onUpdate) onUpdate();
      }),
    );
  }

  _rebuildToolIndex() {
    this.toolIndex.clear();
    for (const [serverName, entry] of this.clients) {
      if (entry.status !== 'connected') continue;
      for (const t of entry.tools) {
        let fnName = sanitizeToolId(serverName, t.name);
        if (this.toolIndex.has(fnName)) {
          fnName = `${fnName.slice(0, 58)}_${this.toolIndex.size}`;
        }
        this.toolIndex.set(fnName, {
          serverName,
          toolName: t.name,
          description: t.description || `MCP tool ${t.name} from ${serverName}`,
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
        });
      }
    }
  }

  getTotalToolCount() {
    return this.toolIndex.size;
  }

  getSummaryLine() {
    const parts = [];
    for (const [serverName, entry] of this.clients) {
      if (entry.status === 'connected') {
        parts.push(`${serverName}(${entry.tools.length})`);
      }
    }
    return parts.join(', ');
  }

  searchTools(query = '', server = '') {
    const q = String(query || '').trim().toLowerCase();
    const srv = String(server || '').trim().toLowerCase();
    const hits = [];
    for (const [, meta] of this.toolIndex) {
      if (srv && meta.serverName.toLowerCase() !== srv) continue;
      if (q && !meta.toolName.toLowerCase().includes(q) && !meta.description.toLowerCase().includes(q) && !meta.serverName.toLowerCase().includes(q)) {
        continue;
      }
      hits.push({
        server: meta.serverName,
        tool: meta.toolName,
        description: meta.description.slice(0, 160),
        parameters: meta.inputSchema,
      });
      if (hits.length >= 15) break;
    }
    return hits;
  }

  async callDirect(serverName, toolName, args = {}) {
    const entry = this.clients.get(serverName);
    if (!entry?.client || entry.status !== 'connected') {
      return { output: `MCP server "${serverName}" tidak terhubung.`, isError: true, summary: 'mcp offline' };
    }
    try {
      const res = await entry.client.callTool(toolName, args || {});
      const parts = Array.isArray(res?.content) ? res.content : [];
      const text = parts
        .map((p) => (p.type === 'text' ? p.text : JSON.stringify(p)))
        .join('\n')
        .trim();
      return {
        output: (text || JSON.stringify(res || {})).slice(0, 16_000),
        isError: Boolean(res?.isError),
        summary: `${serverName}:${toolName}`,
      };
    } catch (err) {
      return { output: `MCP error (${serverName}): ${err.message}`, isError: true, summary: 'mcp error' };
    }
  }

  getOpenAiTools() {
    const out = [];
    for (const [fnName, meta] of this.toolIndex) {
      out.push({
        type: 'function',
        function: {
          name: fnName,
          description: `[MCP:${meta.serverName}] ${meta.description}`.slice(0, 1024),
          parameters: meta.inputSchema,
        },
      });
    }
    return out;
  }

  isMcpTool(fnName) {
    return this.toolIndex.has(fnName);
  }

  async callTool(fnName, rawArgs) {
    const meta = this.toolIndex.get(fnName);
    if (!meta) return { output: `Unknown MCP tool: ${fnName}`, isError: true };
    const entry = this.clients.get(meta.serverName);
    if (!entry?.client) return { output: `MCP server ${meta.serverName} not connected`, isError: true };

    let args = {};
    try {
      args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {});
    } catch (err) {
      return { output: `Invalid JSON args: ${err.message}`, isError: true };
    }

    try {
      const res = await entry.client.callTool(meta.toolName, args);
      const parts = Array.isArray(res?.content) ? res.content : [];
      const text = parts
        .map((p) => (p.type === 'text' ? p.text : JSON.stringify(p)))
        .join('\n')
        .trim();
      const out = (text || JSON.stringify(res || {})).slice(0, 20_000);
      return {
        output: out,
        isError: Boolean(res?.isError),
        summary: `${meta.serverName}:${meta.toolName}`,
      };
    } catch (err) {
      return { output: `MCP error (${meta.serverName}): ${err.message}`, isError: true, summary: 'mcp error' };
    }
  }

  getStatusList() {
    const list = [];
    for (const [name, cfg] of this.configs) {
      const state = this.clients.get(name);
      list.push({
        name,
        source: cfg.source,
        transport: cfg.transport,
        enabled: cfg.enabled,
        status: state?.status || (cfg.enabled ? 'disconnected' : 'disabled'),
        toolCount: state?.tools?.length || 0,
        error: state?.error || null,
      });
    }
    return list;
  }
}
