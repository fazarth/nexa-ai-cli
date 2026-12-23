#!/usr/bin/env node
/**
 * NEXA CLI (nexa-ai-cli)
 * OpenCode-style Terminal Coding Agent & Multi-Tool Auto-Configurator for NEXA AI (https://nexagate.dev).
 *
 * Commands:
 *   nexa login [--key sk-nxw-syn-...]     Browser loopback auth (/cli) or manual key save
 *   nexa setup [--only <tools>] [--list] [--model <id>]
 *                                        Auto-configure & backup OpenCode, Claude Code, Codex, Continue, Aider, Zed, Goose
 *   nexa balance                          Show live Rupiah balance & active pass (/v1/balance)
 *   nexa usage [--days 7]                 Show token & Rupiah spend breakdown (/v1/usage)
 *   nexa models [query] [--free] [--all]  Search & list live NEXA models & per-1M IDR rates
 *   nexa code [model] [options]           Launch interactive TUI coding agent (or -p for one-shot)
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { C } from '../src/ansi.mjs';
import {
  CONFIG_FILE,
  DEFAULT_API_BASE,
  DEFAULT_SITE_URL,
  deleteSession,
  fmtRp,
  gatherWorkspaceContext,
  getApiKey,
  listAllSessions,
  listWorkspaceSessions,
  loadConfig,
  renameSession,
  saveConfig,
} from '../src/config.mjs';
import {
  CLI_VERSION,
  apiGet,
  checkTopupOrderStatus,
  createTopupOrder,
  fetchBalance,
  fetchModels,
  fetchPackages,
} from '../src/api.mjs';
import { renderQrTerminalLines } from '../src/qr.mjs';
import { loadAttachmentFromPath } from '../src/attachments.mjs';
import { SETUP_TARGETS, runMultiToolSetup } from '../src/setup.mjs';
import { discoverSkills } from '../src/skills.mjs';
import { discoverMcpServers } from '../src/mcp.mjs';
import { runHeadlessPrompt } from '../src/agent.mjs';
import { launchCodeTui } from '../src/tui.mjs';

const PKG_VERSION = CLI_VERSION;

function openBrowser(url) {
  const plat = process.platform;
  try {
    if (plat === 'win32') spawn('cmd', ['/c', 'start', '', url.replace(/&/g, '^&')], { detached: true, stdio: 'ignore' }).unref();
    else if (plat === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch {
    return false;
  }
}

function getFlagValue(args, names) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    for (const name of names) {
      if (a === name && args[i + 1] != null) return args[i + 1];
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
    }
  }
  return null;
}

function hasFlag(args, names) {
  return args.some((a) => names.includes(a));
}

function getPositionalArgs(args, valueFlags = []) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      const flagName = a.split('=')[0];
      if (!a.includes('=') && valueFlags.includes(flagName)) {
        i++; // skip value token
      }
      continue;
    }
    out.push(a);
  }
  return out;
}

// ──────────────────────────────────────────────────────────── 1. nexa login ──

async function cmdLogin(args) {
  const manualKey = getFlagValue(args, ['--key', '-k']);
  if (manualKey) {
    saveConfig({ apiKey: manualKey.trim(), siteUrl: DEFAULT_SITE_URL, apiBase: DEFAULT_API_BASE });
    console.log(`${C.green}✓${C.reset} API Key disimpan di ${C.subtle}${CONFIG_FILE}${C.reset}`);
    return;
  }

  const state = crypto.randomBytes(12).toString('hex');
  const server = http.createServer();

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const authUrl = `${DEFAULT_SITE_URL}/cli?state=${encodeURIComponent(state)}&port=${port}`;

  console.log(`\n${C.blueBright}${C.bold}NEXA CLI Authentication${C.reset}`);
  console.log(`Membuka browser untuk menghubungkan akun NEXA kamu...`);
  console.log(`${C.subtle}Jika browser tidak terbuka otomatis, buka URL ini:${C.reset}\n${C.cyan}${authUrl}${C.reset}\n`);
  openBrowser(authUrl);

  const apiKey = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      server.close();
      reject(new Error('Waktu tunggu login habis (120 detik). Jalankan `nexa login --key sk-nxw-syn-...` untuk input manual.'));
    }, 120_000);

    server.on('request', (req, res) => {
      const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      if (u.pathname === '/callback' && u.searchParams.get('state') === state && u.searchParams.get('key')) {
        const receivedKey = u.searchParams.get('key') || '';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body style="font-family:sans-serif;text-align:center;padding:48px;"><h2>NEXA CLI Terhubung</h2><p>Tab ini bisa ditutup. Kembali ke terminal kamu.</p></body></html>');
        clearTimeout(timeout);
        server.close();
        resolve(receivedKey);
      } else {
        res.writeHead(404);
        res.end('Not Found');
      }
    });
  });

  saveConfig({ apiKey, siteUrl: DEFAULT_SITE_URL, apiBase: DEFAULT_API_BASE });
  console.log(`${C.green}✓ Berhasil terhubung!${C.reset} Kunci disimpan di ${C.subtle}${CONFIG_FILE}${C.reset}`);
}

// ──────────────────────────────────────────────────────────── 2. nexa setup ──

async function cmdSetup(args) {
  if (hasFlag(args, ['--list', '-l'])) {
    const homeDir = os.homedir();
    const appDataDir = process.env.APPDATA || '';
    const platform = process.platform;
    console.log(`\n${C.blueBright}${C.bold}Target Auto-Setup nexa-ai-cli${C.reset}\n`);
    for (const target of SETUP_TARGETS) {
      const p = target.getPath({ homeDir, appDataDir, platform });
      console.log(`  ${C.cyan}${target.id.padEnd(10)}${C.reset} ${target.label.padEnd(32)} ${C.subtle}${p}${C.reset}`);
    }
    console.log(`\nContoh: ${C.bold}nexa setup --only opencode,claude,zed --model deepseek-v4.1-flash${C.reset}\n`);
    return;
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    console.log(`${C.yellow}! Belum ada API Key.${C.reset} Jalankan ${C.bold}nexa login${C.reset} atau ${C.bold}nexa login --key sk-nxw-syn-...${C.reset} terlebih dulu.`);
    return;
  }

  const pos = getPositionalArgs(args, ['--model', '-m', '--only', '--target', '-t']);
  const model = getFlagValue(args, ['--model', '-m']) || pos[0] || 'claude-sonnet-4.6';
  const onlyRaw = getFlagValue(args, ['--only', '--target', '-t']);
  const targets = onlyRaw
    ? onlyRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : undefined;

  const cfg = loadConfig();
  const apiBase = cfg.apiBase || DEFAULT_API_BASE;
  const siteUrl = cfg.siteUrl || DEFAULT_SITE_URL;

  const { models } = await fetchModels(apiKey).catch(() => ({ models: [] }));
  const result = runMultiToolSetup({
    apiKey,
    apiBase,
    siteUrl,
    model,
    targets,
    models,
  });

  saveConfig({ defaultModel: model });

  console.log(`\n${C.blueBright}${C.bold}NEXA Multi-Agent Auto-Setup Selesai${C.reset}`);
  console.log(`Model default : ${C.cyan}${model}${C.reset}`);
  console.log(`Model synced  : ${C.cyan}${result.modelCount} model aktif${C.reset}`);
  console.log(`OpenAI Base   : ${C.subtle}${apiBase}${C.reset}`);
  console.log(`Anthropic Base: ${C.subtle}${siteUrl}${C.reset}\n`);
  for (const item of result.configured) {
    console.log(`  ${C.green}✓${C.reset} ${item.label.padEnd(32)} -> ${item.path} ${C.subtle}(backup: *.nexa-backup)${C.reset}`);
    if (item.note) {
      console.log(`    ${C.subtle}↳ ${item.note}${C.reset}`);
    }
  }
  for (const item of result.skipped) {
    console.log(`  ${C.yellow}!${C.reset} ${item.id}: ${item.error}`);
  }
  console.log(`\nUntuk IDE berbasis GUI (Cursor, Windsurf, Trae, Cline, Roo Code, Kilo Code), tempel Base URL ${C.cyan}${apiBase}${C.reset} dan API Key kamu.\n`);
}

// ────────────────────────────────────────────── 3. balance / usage / models ──

async function cmdBalance() {
  const apiKey = getApiKey();
  if (!apiKey) throw new Error('Belum login. Jalankan `nexa login --key sk-nxw-syn-...` dulu.');
  const data = await fetchBalance(apiKey);
  console.log(`\n${C.blueBright}${C.bold}Saldo Dompet NEXA AI${C.reset} (${data.email})`);
  console.log(`  Saldo Aktif   : ${C.green}${C.bold}${fmtRp(data.balance_idr)}${C.reset} (${Number(data.credits || 0).toLocaleString('id-ID')} Kredit)`);
  console.log(`  Rincian       : Berbayar ${fmtRp(data.paid_credits)} · Promo ${fmtRp(data.promo_credits)}`);
  console.log(`  Status Masa   : ${data.permanent ? `${C.green}Permanen (Tanpa Kadaluarsa)${C.reset}` : (data.expires_at ? `Aktif s/d ${new Date(data.expires_at).toLocaleDateString('id-ID')}` : '-')}`);
  if (data.active_pass) {
    console.log(`  Pass Aktif    : ${C.cyan}${data.active_pass.label}${C.reset} (s/d ${new Date(data.active_pass.expires_at).toLocaleString('id-ID')})`);
  }
  console.log('');
}

async function cmdUsage(args) {
  const apiKey = getApiKey();
  if (!apiKey) throw new Error('Belum login. Jalankan `nexa login --key sk-nxw-syn-...` dulu.');
  const daysVal = getFlagValue(args, ['--days', '-d']);
  const days = Number(daysVal) || 7;
  const data = await apiGet(`/usage?days=${days}`, apiKey);
  const t = data.totals || {};
  console.log(`\n${C.blueBright}${C.bold}Pemakaian NEXA API (${data.days} Hari Terakhir)${C.reset}`);
  console.log(`  Total Request : ${Number(t.requests || 0).toLocaleString('id-ID')}`);
  console.log(`  Token Input   : ${Number(t.prompt_tokens || 0).toLocaleString('id-ID')} (Cache Hit: ${Number(t.cached_tokens || 0).toLocaleString('id-ID')})`);
  console.log(`  Token Output  : ${Number(t.completion_tokens || 0).toLocaleString('id-ID')}`);
  console.log(`  Total Biaya   : ${C.green}${C.bold}${fmtRp(t.cost_idr)}${C.reset}\n`);
  if (Array.isArray(data.by_model) && data.by_model.length) {
    console.log(`  ${C.bold}Per Model:${C.reset}`);
    for (const row of data.by_model.slice(0, 12)) {
      console.log(`  - ${row.model.padEnd(30)} ${String(row.requests).padStart(5)} req   ${fmtRp(row.cost_idr)}`);
    }
    console.log('');
  }
}

async function cmdModels(args) {
  const { models } = await fetchModels(getApiKey());
  const pos = getPositionalArgs(args, []);
  const query = pos.join(' ').trim().toLowerCase();
  const freeOnly = hasFlag(args, ['--free']);
  const showAll = hasFlag(args, ['--all', '-a']);

  let filtered = models;
  if (freeOnly) filtered = filtered.filter((m) => m.isFree);
  if (query) {
    filtered = filtered.filter((m) => m.id.toLowerCase().includes(query) || m.name.toLowerCase().includes(query));
  }

  const shown = (showAll || query) ? filtered : filtered.slice(0, 35);

  console.log(`\n${C.blueBright}${C.bold}Katalog Model Live NEXA AI${C.reset} (${filtered.length} dari ${models.length} model${query ? ` · filter "${query}"` : ''})\n`);
  console.log(`  ${'MODEL ID'.padEnd(32)} ${'INPUT / 1M'.padStart(14)} ${'OUTPUT / 1M'.padStart(14)} ${'CTX'.padStart(8)}  ${'STATUS'}`);
  console.log(`  ${'─'.repeat(78)}`);
  for (const m of shown) {
    const inStr = m.isFree ? 'Gratis' : fmtRp(m.inIdr);
    const outStr = m.isFree ? 'Gratis' : fmtRp(m.outIdr);
    const ctx = m.contextWindow >= 1_000_000
      ? `${(m.contextWindow / 1_000_000).toFixed(1)}M`
      : `${Math.round((m.contextWindow || 128000) / 1000)}K`;
    const status = m.online ? `${C.green}● online${C.reset}` : `${C.red}● offline${C.reset}`;
    console.log(`  ${C.cyan}${String(m.id).padEnd(32)}${C.reset} ${inStr.padStart(14)} ${outStr.padStart(14)} ${ctx.padStart(8)}  ${status}`);
  }
  if (!showAll && !query && filtered.length > shown.length) {
    console.log(`\n  ${C.subtle}Menampilkan ${shown.length} dari ${filtered.length} model. Gunakan \`nexa models --all\` atau \`nexa models <kata-kunci>\`.${C.reset}`);
  }
  console.log(`  ${C.subtle}Daftar lengkap web: ${DEFAULT_SITE_URL}/models${C.reset}\n`);
}

async function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return await new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function cmdTopup(args) {
  const apiKey = getApiKey();
  if (!apiKey) throw new Error('Belum login. Jalankan `nexa login --key sk-nxw-syn-...` dulu.');

  const skipConfirm = hasFlag(args, ['--yes', '-y']);
  const pos = getPositionalArgs(args, []);
  let target = pos[0] || '';

  if (!target) {
    const paygTiers = [
      { amount: 1000, label: '1.000 Kredit · Mulai Coba' },
      { amount: 5000, label: '5.000 Kredit · Starter' },
      { amount: 10000, label: '10.000 Kredit · Harian' },
      { amount: 30000, label: '32.500 Kredit · +Bonus Rp 2.500' },
      { amount: 50000, label: '52.500 Kredit · +Bonus Rp 2.500' },
      { amount: 75000, label: '80.000 Kredit · +Bonus Rp 5.000' },
      { amount: 100000, label: '115.000 Kredit · +Bonus Rp 15.000' },
    ];
    console.log(`\n${C.green}${C.bold}Top-Up Saldo Pay-As-You-Go NEXA AI (QRIS Instan)${C.reset}\n`);
    for (const t of paygTiers) {
      console.log(`  - ${C.cyan}${String(t.amount).padEnd(10)}${C.reset} ${fmtRp(t.amount).padStart(12)}  ${C.subtle}${t.label}${C.reset}`);
    }
    console.log(`\n  ${C.subtle}Atau masukkan nominal bebas minimal Rp 1.000 (contoh: nexa topup 15000).${C.reset}\n`);
    if (!process.stdin.isTTY) return;
    target = await promptLine(`Masukkan nominal (Rp) (kosong = batal): `);
    if (!target) return;
  }

  const numeric = Number(String(target).replace(/[^0-9]/g, ''));
  const planKey = 'custom-topup';
  const customAmount = numeric;

  if (!Number.isFinite(customAmount) || customAmount < 1000) {
    throw new Error('Nominal top-up bebas minimal Rp 1.000.');
  }

  if (!skipConfirm && process.stdin.isTTY) {
    const ans = await promptLine(`Buat invoice QRIS untuk Top-Up ${fmtRp(customAmount)}? [Y/n] `);
    if (ans && !/^y(a|es)?$/i.test(ans)) {
      console.log(`${C.subtle}Dibatalkan.${C.reset}`);
      return;
    }
  }

  const order = await createTopupOrder(apiKey, { planKey, customAmount });
  console.log(`\n${C.green}${C.bold}Invoice QRIS Dibuat${C.reset}`);
  console.log(`  Order ID    : ${C.cyan}${order.orderId}${C.reset}`);
  console.log(`  Paket       : ${order.tierName}`);
  console.log(`  Total Bayar : ${C.green}${C.bold}${fmtRp(order.amount)}${C.reset}`);
  if (order.qrImageUrl) {
    console.log(`  Link QRIS   : ${C.cyan}${order.qrImageUrl}${C.reset}`);
  }

  if (order.qrString) {
    console.log('');
    for (const line of renderQrTerminalLines(order.qrString, 2)) {
      console.log(`  ${line}`);
    }
  }

  console.log(`\n  ${C.yellow}Menunggu pembayaran QRIS...${C.reset} ${C.subtle}(cek otomatis tiap 3 detik · Ctrl+C untuk keluar)${C.reset}`);
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const st = await checkTopupOrderStatus(apiKey, order.orderId, order.orderToken).catch(() => null);
    if (st?.status === 'paid' || st?.status === 'approved') {
      console.log(`\n  ${C.green}${C.bold}✓ Pembayaran Diterima!${C.reset} Saldo ${fmtRp(order.amount)} sudah masuk ke akun kamu.\n`);
      await cmdBalance().catch(() => {});
      return;
    }
    if (st?.status === 'expired' || st?.status === 'cancelled' || st?.status === 'rejected') {
      console.log(`\n  ${C.red}! Invoice ${st.status}.${C.reset}\n`);
      return;
    }
  }
}

async function cmdMcp() {
  const servers = discoverMcpServers(process.cwd());
  console.log(`\n${C.blueBright}${C.bold}MCP Servers Terdeteksi (${servers.size})${C.reset}\n`);
  if (servers.size === 0) {
    console.log(`  ${C.subtle}Belum ada konfigurasi MCP di .mcp.json, .nexa/mcp.json, ~/.nexa/mcp.json, ~/.claude.json, atau opencode.jsonc.${C.reset}\n`);
    return;
  }
  for (const [, s] of servers) {
    const status = s.enabled ? `${C.green}enabled${C.reset}` : `${C.subtle}disabled${C.reset}`;
    const target = s.transport === 'http' ? s.url : `${s.command} ${(s.args || []).join(' ')}`;
    console.log(`  - ${C.cyan}${s.name.padEnd(22)}${C.reset} [${s.source}] ${status}  ${C.subtle}${target}${C.reset}`);
  }
  console.log('');
}

async function cmdSkills() {
  const skills = discoverSkills(process.cwd());
  const cfg = loadConfig();
  const pinned = new Set((Array.isArray(cfg.pinnedSkills) ? cfg.pinnedSkills : ['antislop', 'ponytail']).map((s) => s.toLowerCase()));
  console.log(`\n${C.blueBright}${C.bold}Skills Tersedia (${skills.length})${C.reset}\n`);
  for (const sk of skills) {
    const badge = pinned.has(sk.name) ? `${C.green}[AKTIF]${C.reset}` : `${C.subtle}[     ]${C.reset}`;
    console.log(`  ${badge} ${C.cyan}${sk.name.padEnd(24)}${C.reset} ${C.subtle}[${sk.source}]${C.reset} ${sk.description}`);
  }
  console.log(`\n  ${C.subtle}Toggle skill di dalam TUI dengan perintah /skills atau /skill <nama>.${C.reset}\n`);
}

async function cmdSessions(args) {
  const sub = (args[0] || '').toLowerCase();
  if (sub === 'delete' || sub === 'rm') {
    const id = args[1];
    if (!id) throw new Error('Gunakan: nexa sessions delete <session_id>');
    const match = listAllSessions(100).find((s) => s.id === id);
    const ok = deleteSession(match?.cwd || process.cwd(), id);
    console.log(ok ? `${C.green}✓${C.reset} Sesi ${id} dihapus.` : `${C.yellow}!${C.reset} Sesi ${id} tidak ditemukan.`);
    return;
  }
  if (sub === 'rename') {
    const id = args[1];
    const title = args.slice(2).join(' ').trim();
    if (!id || !title) throw new Error('Gunakan: nexa sessions rename <session_id> <judul_baru>');
    const match = listAllSessions(100).find((s) => s.id === id);
    const ok = renameSession(match?.cwd || process.cwd(), id, title);
    console.log(ok ? `${C.green}✓${C.reset} Sesi ${id} diubah judulnya -> "${title}".` : `${C.yellow}!${C.reset} Sesi ${id} tidak ditemukan.`);
    return;
  }

  const showAll = sub === 'all' || hasFlag(args, ['--all', '-a']);
  const sessions = showAll ? listAllSessions(40) : listWorkspaceSessions(process.cwd(), 25);
  const label = showAll ? 'Semua Project' : `Workspace (${path.basename(process.cwd())})`;
  console.log(`\n${C.blueBright}${C.bold}Riwayat Sesi NEXA · ${label} (${sessions.length})${C.reset}\n`);
  if (sessions.length === 0) {
    console.log(`  ${C.subtle}Belum ada sesi tersimpan${showAll ? '.' : ' di folder ini. Coba: nexa sessions --all'}${C.reset}\n`);
    return;
  }
  for (const s of sessions) {
    const dt = s.updatedAt ? new Date(s.updatedAt).toLocaleString('id-ID', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-';
    const proj = showAll && s.cwd ? `  ${C.subtle}[${s.cwd}]${C.reset}` : '';
    console.log(`  ${C.cyan}${s.id.padEnd(20)}${C.reset} ${C.white}${s.title.slice(0, 42).padEnd(42)}${C.reset} ${C.subtle}${s.model} · ${fmtRp(s.spendIdr)} · ${dt}${C.reset}${proj}`);
  }
  console.log(`\n  ${C.subtle}Lanjutkan sesi dengan: nexa --session <id>  (atau /sessions di dalam TUI)${C.reset}\n`);
}

// ────────────────────────────────────── 4. nexa code (TUI / Headless Agent) ──

async function readPipedStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

function getAllFlagValues(args, names) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    for (const name of names) {
      if (a === name && args[i + 1] != null) out.push(args[i + 1]);
      else if (a.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
    }
  }
  return out;
}

async function cmdCode(args) {
  const apiKey = getApiKey();
  const isGuest = !apiKey;

  const cfg = loadConfig();
  const valueFlags = ['--model', '-m', '--budget', '-b', '--mode', '--session', '--cwd', '--dir', '-C', '--prompt', '-p', '--image', '-i', '--attach', '-a'];
  const positional = getPositionalArgs(args, valueFlags);

  const cwdArg = getFlagValue(args, ['--cwd', '--dir', '-C']);
  let targetCwd = cwdArg ? path.resolve(cwdArg) : process.cwd();
  if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
    throw new Error(`Workspace folder not found: ${targetCwd}`);
  }

  const flagModel = getFlagValue(args, ['--model', '-m']);
  const requestedModel = flagModel || positional[0] || cfg.defaultModel || 'nexa-free:fast';
  const initialModel = isGuest ? 'nexa-free:fast' : requestedModel;
  if (isGuest && (flagModel || positional[0]) && requestedModel !== 'nexa-free:fast') {
    console.log(`${C.yellow}! Guest mode only supports nexa-free:fast (5 RPM / 50 req/day). Run \`nexa login\` to unlock all models.${C.reset}`);
  }

  const budgetRaw = getFlagValue(args, ['--budget', '-b']);
  const initialBudgetIdr = budgetRaw && Number.isFinite(Number(budgetRaw)) && Number(budgetRaw) > 0
    ? Number(budgetRaw)
    : null;

  const modeRaw = (getFlagValue(args, ['--mode']) || cfg.agentMode || 'build').toLowerCase();
  const initialMode = ['build', 'auto', 'plan'].includes(modeRaw) ? modeRaw : 'build';

  const continueSession = hasFlag(args, ['--continue', '-c']);
  const sessionIdToLoad = getFlagValue(args, ['--session']);
  if (sessionIdToLoad && !cwdArg) {
    const matched = listAllSessions(100).find((s) => s.id === sessionIdToLoad);
    if (matched?.cwd && fs.existsSync(matched.cwd)) {
      targetCwd = path.resolve(matched.cwd);
    }
  }
  if (targetCwd !== process.cwd()) {
    try { process.chdir(targetCwd); } catch {}
  }

  const flagPrompt = getFlagValue(args, ['--prompt', '-p']);
  const pipedInput = flagPrompt ? '' : await readPipedStdin();
  const headlessPrompt = flagPrompt || pipedInput;

  const attachPaths = getAllFlagValues(args, ['--image', '-i', '--attach', '-a']);
  const attachments = attachPaths.map((p) => loadAttachmentFromPath(p, targetCwd));

  // Headless one-shot mode if -p/--prompt or piped stdin or non-TTY stdout
  if (headlessPrompt || !process.stdout.isTTY || !process.stdin.isTTY) {
    if (!headlessPrompt) {
      throw new Error('Mode interaktif TUI membutuhkan terminal TTY. Gunakan `-p "pertanyaan"` untuk mode non-interaktif.');
    }
    const cwd = targetCwd;
    const wsContext = gatherWorkspaceContext(cwd);
    const skills = discoverSkills(cwd);
    let priceMap = new Map();
    try {
      const res = await fetchModels(apiKey);
      priceMap = res.priceMap;
    } catch {}
    await runHeadlessPrompt({
      prompt: headlessPrompt,
      apiKey,
      model: initialModel,
      cwd,
      mode: initialMode,
      priceMap,
      wsContext,
      skills,
      attachments,
      budgetIdr: initialBudgetIdr,
    });
    return;
  }

  await launchCodeTui({
    apiKey,
    initialModel,
    initialBudgetIdr,
    initialMode,
    continueSession,
    sessionIdToLoad,
    cwd: targetCwd,
  });
}

// ─────────────────────────────────────────────────────────────────── Router ──

function cmdUpdate() {
  return new Promise((resolve, reject) => {
    console.log(`Updating nexa-ai-cli to latest (current: v${PKG_VERSION})...`);
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '-g', 'nexa-ai-cli@latest'], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm install exited with code ${code}`));
    });
  });
}

function printHelp() {
  console.log(`\n${C.blueBright}${C.bold}NEXA CLI v${PKG_VERSION} (nexa-ai-cli)${C.reset} · Terminal Coding Agent (nexagate.dev)`);
  console.log(`\n${C.bold}Usage:${C.reset}`);
  console.log(`  nexa [model]                        Launch interactive TUI coding agent`);
  console.log(`  nexa code [model]                   Explicit alias to launch TUI`);
  console.log(`  nexa -p "task" [-i image.png]       Run one-shot headless prompt`);
  console.log(`  nexa --continue                     Resume last session in this workspace`);
  console.log(`  nexa login [--key sk-nxw-syn-...]   Sign in via browser or save API key`);
  console.log(`  nexa setup [--only <tools>] [--list] [--model <id>]`);
  console.log(`                                      Auto-configure OpenCode, Claude Code, Codex, Continue, Aider, Zed, Goose`);
  console.log(`  nexa models [query] [--free|--all]  List & search live models with rates`);
  console.log(`  nexa mcp                            List detected MCP servers`);
  console.log(`  nexa skills                         List installed skills`);
  console.log(`  nexa sessions [--all]               List, rename, or delete sessions`);
  console.log(`  nexa balance                        Check live account balance`);
  console.log(`  nexa topup [amount] [--yes]         Create top-up QRIS invoice in terminal (USDT on nexagate.dev)`);
  console.log(`  nexa usage [--days 7]               Show token & spend summary`);
  console.log(`  nexa update                         Update nexa-ai-cli to latest from npm`);
  console.log(`  nexa --version, -v                  Print CLI version`);
  console.log(`  nexa --help, -h                     Show this help message\n`);
  console.log(`${C.bold}Agent Options:${C.reset}`);
  console.log(`  -m, --model <id>     Set active model`);
  console.log(`  -b, --budget <rp>    Set session spending cap in IDR`);
  console.log(`  --mode <mode>        Initial mode: build (default), auto, or plan (read-only)`);
  console.log(`  --cwd, --dir <path>  Open workspace at target directory`);
  console.log(`  -c, --continue       Resume last session in workspace`);
  console.log(`  --session <id>       Resume specific session by ID`);
  console.log(`  -i, --attach <path>  Attach image or file in -p mode`);
  console.log(`  -p, --prompt <text>  Headless one-shot prompt\n`);
}

const CODE_FLAGS = new Set([
  '-m', '--model', '-b', '--budget', '--mode', '--cwd', '--dir',
  '-c', '--continue', '--session', '-i', '--attach', '-p', '--prompt',
]);

async function main() {
  const argv = process.argv.slice(2);
  const [cmd = '', ...rest] = argv;
  try {
    if (cmd === '--version' || cmd === '-v' || cmd === '--v' || cmd === '-version' || cmd === 'version') {
      console.log(PKG_VERSION);
      return;
    }
    if (!cmd) {
      if (process.stdin.isTTY && process.stdout.isTTY) {
        await cmdCode([]);
      } else {
        printHelp();
      }
      return;
    }
    if (cmd === 'login') await cmdLogin(rest);
    else if (cmd === 'setup' || cmd === 'init') await cmdSetup(rest);
    else if (cmd === 'balance' || cmd === 'saldo') await cmdBalance();
    else if (cmd === 'topup') await cmdTopup(rest);
    else if (cmd === 'usage') await cmdUsage(rest);
    else if (cmd === 'models') await cmdModels(rest);
    else if (cmd === 'mcp') await cmdMcp();
    else if (cmd === 'skills') await cmdSkills();
    else if (cmd === 'sessions') await cmdSessions(rest);
    else if (cmd === 'update' || cmd === 'upgrade') await cmdUpdate();
    else if (cmd === 'code' || cmd === 'agent') await cmdCode(rest);
    else if (cmd === 'help' || cmd === '--help' || cmd === '-h' || cmd === '-help' || cmd === '--h') printHelp();
    else if (cmd.startsWith('-') && !CODE_FLAGS.has(cmd)) {
      console.error(`${C.red}Unknown flag:${C.reset} ${cmd}`);
      printHelp();
      process.exit(1);
    }
    else {
      // Allow `nexa gemini-3.8-flash-high`, `nexa -p "..."`, `nexa -c`, etc. directly without `code`!
      await cmdCode(argv);
    }
  } catch (err) {
    console.error(`${C.red}Error:${C.reset} ${err.message}`);
    process.exit(1);
  }
}

main();
