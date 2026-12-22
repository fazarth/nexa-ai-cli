import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { C, padAnsi, sliceAnsi, stripAnsi, strWidth, wrapAnsiLine } from '../src/ansi.mjs';
import { renderDiffLines, renderMarkdown } from '../src/markdown.mjs';
import { computeSimpleDiff, executeAgentTool } from '../src/tools.mjs';
import { buildSystemPrompt, buildUserMessagePayload, pruneMessagesForRequest } from '../src/agent.mjs';
import {
  SESSIONS_ROOT,
  deleteSession,
  listAllSessions,
  listRecentWorkspaces,
  listSubdirectories,
  listWorkspaceFiles,
  listWorkspaceSessions,
  loadSession,
  renameSession,
  saveSession,
} from '../src/config.mjs';
import { discoverSkills } from '../src/skills.mjs';
import { detectDroppedFilePath, loadAttachmentFromPath } from '../src/attachments.mjs';
import { McpManager } from '../src/mcp.mjs';
import { createKeyParser } from '../src/tui.mjs';
import { encodeQrMatrix, renderQrTerminalLines } from '../src/qr.mjs';
import { SETUP_TARGETS, runMultiToolSetup } from '../src/setup.mjs';

test('ansi width, slice, pad, and wrap preserve visual alignment', () => {
  const colored = `${C.cyan}hello${C.reset} ${C.bold}world${C.reset}`;
  assert.equal(strWidth(colored), 11);
  assert.equal(stripAnsi(sliceAnsi(colored, 8)), 'hello w…');
  assert.equal(strWidth(padAnsi(colored, 16)), 16);

  const wrapped = wrapAnsiLine(`${C.green}alpha beta gamma delta epsilon${C.reset}`, 12);
  assert.ok(wrapped.length >= 3);
  for (const w of wrapped) {
    assert.ok(strWidth(w) <= 12);
  }
});

test('markdown renderer handles code blocks, lists, and tables within maxWidth', () => {
  const md = [
    '# Judul',
    '',
    '- item satu **tebal** dengan `kode`',
    '',
    '| Model | Harga |',
    '| --- | --- |',
    '| gemini-3.8-flash-high | Rp 7.400 |',
    '',
    '```js',
    'const x = 42;',
    '```',
  ].join('\n');

  const lines = renderMarkdown(md, 60);
  assert.ok(lines.length >= 10);
  assert.ok(lines.some((l) => stripAnsi(l).includes('Judul')));
  assert.ok(lines.some((l) => stripAnsi(l).includes('const x = 42;')));

  const diff = computeSimpleDiff('a\nb\nc', 'a\nb2\nc');
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 1);
  const diffLines = renderDiffLines(diff.diffLines, 60);
  assert.ok(diffLines.some((l) => stripAnsi(l).startsWith('+ b2')));
});

test('agent tools read/write/edit/grep/find/run_command/use_skill and respect PLAN mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-cli-test-'));
  const undoStack = [];
  try {
    const wRes = await executeAgentTool({
      name: 'write_file',
      rawArgs: { path: 'src/app.js', content: 'line1\nconst target = 1;\nline3\n' },
      cwd: tmpDir,
      mode: 'build',
      undoStack,
    });
    assert.equal(wRes.isError, undefined);
    assert.equal(undoStack.length, 1);

    const eRes = await executeAgentTool({
      name: 'edit_file',
      rawArgs: { path: 'src/app.js', old_string: 'const target = 1;', new_string: 'const target = 2;' },
      cwd: tmpDir,
      mode: 'build',
      undoStack,
    });
    assert.equal(eRes.isError, undefined);
    assert.equal(eRes.diff.added, 1);

    const rRes = await executeAgentTool({
      name: 'read_file',
      rawArgs: { path: 'src/app.js', offset: 2, limit: 1 },
      cwd: tmpDir,
      mode: 'plan',
      undoStack,
    });
    assert.ok(rRes.output.includes('2 | const target = 2;'));

    const fRes = await executeAgentTool({
      name: 'find_files',
      rawArgs: { pattern: '*.js' },
      cwd: tmpDir,
      mode: 'plan',
      undoStack,
    });
    assert.ok(fRes.output.includes('src/app.js'));

    const gRes = await executeAgentTool({
      name: 'grep_search',
      rawArgs: { pattern: 'target = 2' },
      cwd: tmpDir,
      mode: 'plan',
      undoStack,
    });
    assert.ok(gRes.output.includes('src/app.js:2:'));

    const blocked = await executeAgentTool({
      name: 'write_file',
      rawArgs: { path: 'src/blocked.js', content: 'no' },
      cwd: tmpDir,
      mode: 'plan',
      undoStack,
    });
    assert.equal(blocked.isError, true);

    const cRes = await executeAgentTool({
      name: 'run_command',
      rawArgs: { command: 'node -e "console.log(123)"' },
      cwd: tmpDir,
      mode: 'auto',
      undoStack,
    });
    assert.equal(cRes.isError, false);
    assert.ok(cRes.output.includes('123'));

    // Built-in skills discovery & use_skill tool
    const skills = discoverSkills(tmpDir);
    assert.ok(skills.some((s) => s.name === 'antislop'));
    assert.ok(skills.some((s) => s.name === 'ponytail'));
    const skRes = await executeAgentTool({
      name: 'use_skill',
      rawArgs: { name: 'ponytail' },
      cwd: tmpDir,
      mode: 'plan',
      undoStack,
      skills,
    });
    assert.ok(skRes.output.includes('Ponytail'));

    const sys = buildSystemPrompt(tmpDir, 'build', { git: null, topEntries: ['src/'], loadedRules: [] }, { skills });
    assert.ok(sys.includes('MODE: BUILD'));
    assert.ok(sys.includes('<active_skill name="antislop">'));
    assert.ok(sys.includes('<active_skill name="ponytail">'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('image & file attachments build multimodal OpenAI payload', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-att-test-'));
  try {
    // 1x1 transparent PNG
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const imgPath = path.join(tmpDir, 'shot.png');
    fs.writeFileSync(imgPath, Buffer.from(pngB64, 'base64'));
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'hello notes', 'utf8');

    assert.equal(detectDroppedFilePath(`"${imgPath}"`, tmpDir), imgPath);
    const att = loadAttachmentFromPath('shot.png', tmpDir);
    assert.equal(att.kind, 'image');
    assert.ok(att.dataUrl.startsWith('data:image/png;base64,'));

    const payload = buildUserMessagePayload('Cek @notes.txt dan gambar ini', tmpDir, [att]);
    assert.ok(Array.isArray(payload.content));
    assert.equal(payload.content[0].type, 'text');
    assert.ok(payload.content[0].text.includes('hello notes'));
    assert.equal(payload.content[1].type, 'image_url');
    assert.deepEqual(payload.attachedFiles, ['notes.txt']);
    assert.deepEqual(payload.attachedImages, ['shot.png']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('McpManager connects to stdio MCP server and invokes tools', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-mcp-test-'));
  const serverScript = path.join(tmpDir, 'mock-mcp.mjs');
  fs.writeFileSync(serverScript, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'Return pong', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong:' + (msg.params.arguments?.msg || '') }] } }) + '\\n');
      }
    });
  `, 'utf8');

  fs.writeFileSync(path.join(tmpDir, '.mcp.json'), JSON.stringify({
    mcpServers: {
      mock: { command: 'node', args: [serverScript] },
    },
  }), 'utf8');

  const mgr = new McpManager(tmpDir);
  try {
    const entry = await mgr.connectServer('mock');
    assert.equal(entry.status, 'connected');
    assert.equal(entry.tools.length, 1);

    const oaTools = mgr.getOpenAiTools();
    assert.equal(oaTools.length, 1);
    const fnName = oaTools[0].function.name;
    assert.ok(mgr.isMcpTool(fnName));

    const res = await mgr.callTool(fnName, { msg: 'nexa' });
    assert.equal(res.output, 'pong:nexa');
    assert.equal(res.isError, false);

    // Lazy MCP search & direct invocation helpers
    assert.equal(mgr.getTotalToolCount(), 1);
    const hits = mgr.searchTools('ping');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].server, 'mock');
    assert.equal(hits[0].tool, 'ping');
    const directRes = await mgr.callDirect('mock', 'ping', { msg: 'lazy' });
    assert.equal(directRes.output, 'pong:lazy');
    assert.equal(directRes.isError, false);
  } finally {
    mgr.disconnectAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QR encoder produces valid matrices and terminal half-block lines for QRIS', () => {
  const qris = '00020101021226670016COM.NOBUBANK.WWW01189360050300000898240214548899110022330303UMI51440014ID.CO.QRIS.WWW0215ID10243123456780303UMI5204573453033605405100005802ID5911NEXA AI IDN6007JAKARTA61051011062070703A016304ABCD';
  const res = encodeQrMatrix(qris);
  assert.equal(res.version, 7);
  assert.equal(res.size, 45);
  const lines = renderQrTerminalLines(qris, 1);
  assert.equal(lines.length, Math.ceil((45 + 2) / 2));
});

test('Session manager CRUD, directory picker helpers, and token optimization work', () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-ws-test-'));
  const wsHash = crypto.createHash('sha1').update(path.resolve(tmpWs)).digest('hex').slice(0, 12);
  const sessionBucket = path.join(SESSIONS_ROOT, wsHash);
  try {
    fs.mkdirSync(path.join(tmpWs, 'src', 'utils'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, 'src', 'index.js'), 'export const x = 1;', 'utf8');

    const files = listWorkspaceFiles(tmpWs, 50);
    assert.ok(files.includes('src/'));
    assert.ok(files.includes('src/utils/'));
    assert.ok(files.includes('src/index.js'));

    const subdirs = listSubdirectories(tmpWs);
    assert.equal(subdirs.length, 1);
    assert.equal(subdirs[0].name, 'src');

    const payload = buildUserMessagePayload('Analisa folder @src/ ini', tmpWs);
    assert.ok(payload.content.includes('<attached_dir path="src/">'));
    assert.ok(payload.content.includes('index.js'));

    // Session CRUD
    saveSession(tmpWs, {
      id: 'sess-test-1',
      title: 'Initial Title',
      model: 'claude-sonnet-4.6',
      mode: 'build',
      spendIdr: 120,
      messages: [{ role: 'user', content: 'halo' }],
      uiItems: [],
    });
    assert.equal(listWorkspaceSessions(tmpWs, 10).length, 1);
    assert.ok(listAllSessions(100).some((s) => s.id === 'sess-test-1'));
    assert.ok(listRecentWorkspaces(50).some((w) => path.resolve(w.path) === path.resolve(tmpWs)));

    assert.equal(renameSession(tmpWs, 'sess-test-1', 'Renamed Test Session'), true);
    const reloaded = loadSession(tmpWs, 'sess-test-1');
    assert.equal(reloaded.title, 'Renamed Test Session');

    assert.equal(deleteSession(tmpWs, 'sess-test-1'), true);
    assert.equal(listWorkspaceSessions(tmpWs, 10).length, 0);

    // Older tool outputs pruned while last 4 messages stay intact
    const longOut = 'X'.repeat(2000);
    const sampleMsgs = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1' },
      { role: 'tool', tool_call_id: 'c1', content: longOut },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'u3' },
      { role: 'tool', tool_call_id: 'c2', content: longOut },
    ];
    const pruned = pruneMessagesForRequest(sampleMsgs);
    assert.ok(pruned[2].content.length < 900);
    assert.ok(pruned[2].content.includes('[trimmed older tool output'));
    assert.equal(pruned[6].content.length, 2000);
    assert.equal(sampleMsgs[2].content.length, 2000);
  } finally {
    fs.rmSync(sessionBucket, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('createKeyParser handles Kitty CSI-u, modifyOtherKeys, Win32 input, and multiline shortcuts', () => {
  const parseSeq = (seq) => {
    const events = [];
    const parser = createKeyParser((ev) => events.push(ev));
    parser.feed(seq);
    parser.dispose();
    return events;
  };

  const newlineSeqs = [
    '\x1b[13;2u',
    '\x1b[13;5u',
    '\x1b[13;3u',
    '\x1b[27;2;13~',
    '\x1b[27;5;13~',
    '\x1b\r',
    '\n',
    '\x1b[13;28;13;1;16;1_',
  ];
  for (const seq of newlineSeqs) {
    assert.deepEqual(
      parseSeq(seq),
      [{ type: 'key', name: 'newline' }],
      `Expected newline for ${JSON.stringify(seq)}`,
    );
  }

  const enterSeqs = ['\x1b[13u', '\r', '\x1b[13;28;13;1;0;1_'];
  for (const seq of enterSeqs) {
    assert.deepEqual(
      parseSeq(seq),
      [{ type: 'key', name: 'enter' }],
      `Expected enter for ${JSON.stringify(seq)}`,
    );
  }

  const releaseSeqs = ['\x1b[13;2:3u', '\x1b[13;28;13;0;16;1_'];
  for (const seq of releaseSeqs) {
    assert.deepEqual(parseSeq(seq), [], `Expected release ignored for ${JSON.stringify(seq)}`);
  }

  const shortcutCases = [
    ['\x1b[27u', 'esc'],
    ['\x1b[9u', 'tab'],
    ['\x1b[9;2u', 'shift-tab'],
    ['\x1b[127u', 'backspace'],
    ['\x1b[99;5u', 'ctrl-c'],
    ['\x1b[107;5u', 'ctrl-k'],
    ['\x1b[106;5u', 'newline'],
    ['\x1b[118;3u', 'alt-v'],
    ['\x1b[1;5D', 'alt-left'],
    ['\x1b[1;5C', 'alt-right'],
  ];
  for (const [seq, name] of shortcutCases) {
    assert.deepEqual(
      parseSeq(seq),
      [{ type: 'key', name }],
      `Expected ${name} for ${JSON.stringify(seq)}`,
    );
  }
});

test('runMultiToolSetup configures all 7 tools cleanly, populates OpenCode models, preserves MCP, and respects targets', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-setup-home-'));
  const tmpAppData = path.join(tmpHome, 'AppData', 'Roaming');
  try {
    const ocPath = path.join(tmpHome, '.config', 'opencode', 'opencode.json');
    fs.mkdirSync(path.dirname(ocPath), { recursive: true });
    fs.writeFileSync(
      ocPath,
      JSON.stringify({
        mcp: { local_tool: { type: 'local', command: ['echo', 'ok'] } },
        provider: { other: { name: 'Other Provider' } },
      }),
      'utf8',
    );

    const liveModels = [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', category: 'chat', online: true, contextWindow: 128000, maxOutputTokens: 16384 },
      { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', category: 'chat', online: true, contextWindow: 200000, maxOutputTokens: 16384 },
      { id: 'nexa-imagen-pro', name: 'Imagen Pro', category: 'image', online: true },
    ];

    const res = runMultiToolSetup({
      apiKey: 'sk-nxw-syn-test-key',
      apiBase: 'https://api.nexa-ai.biz.id/v1',
      siteUrl: 'https://nexa-ai.biz.id',
      model: 'deepseek-v4.1-flash',
      homeDir: tmpHome,
      appDataDir: tmpAppData,
      platform: 'win32',
      models: liveModels,
    });

    assert.equal(res.configured.length, SETUP_TARGETS.length);
    assert.equal(res.skipped.length, 0);

    // Backup and merge check on opencode.json
    assert.equal(fs.existsSync(`${ocPath}.nexa-backup`), true);
    const ocJson = JSON.parse(fs.readFileSync(ocPath, 'utf8'));
    assert.deepEqual(ocJson.mcp, { local_tool: { type: 'local', command: ['echo', 'ok'] } });
    assert.deepEqual(ocJson.provider.other, { name: 'Other Provider' });
    assert.equal(ocJson.provider.nexa.options.baseURL, 'https://api.nexa-ai.biz.id/v1');
    assert.equal(ocJson.provider.nexa.options.apiKey, 'sk-nxw-syn-test-key');
    assert.equal(ocJson.provider.nexa.models['deepseek-v4.1-flash'].name, 'DeepSeek V4.1 Flash');
    assert.equal(ocJson.provider.nexa.models['claude-sonnet-4.6'].limit.context, 200000);
    assert.equal(ocJson.provider.nexa.models['nexa-imagen-pro'], undefined);

    // Codex TOML uses wire_api = "chat"
    const codexToml = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('wire_api = "chat"'));
    assert.ok(codexToml.includes('base_url = "https://api.nexa-ai.biz.id/v1"'));
    const codexAuth = JSON.parse(fs.readFileSync(path.join(tmpHome, '.codex', 'auth.json'), 'utf8'));
    assert.equal(codexAuth.OPENAI_API_KEY, 'sk-nxw-syn-test-key');

    // Continue YAML uses useResponsesApi: false
    const continueYaml = fs.readFileSync(path.join(tmpHome, '.continue', 'config.yaml'), 'utf8');
    assert.ok(continueYaml.includes('useResponsesApi: false'));
    assert.ok(continueYaml.includes('apiBase: "https://api.nexa-ai.biz.id/v1"'));

    // Zed settings never stores raw API key
    const zedJson = JSON.parse(fs.readFileSync(path.join(tmpAppData, 'Zed', 'settings.json'), 'utf8'));
    const zedNexa = zedJson.language_models.openai_compatible['NEXA AI'];
    assert.equal(zedNexa.api_url, 'https://api.nexa-ai.biz.id/v1');
    assert.equal(JSON.stringify(zedNexa).includes('sk-nxw-syn-test-key'), false);

    // Goose custom provider
    const gooseJson = JSON.parse(fs.readFileSync(path.join(tmpHome, '.config', 'goose', 'custom_providers', 'nexa.json'), 'utf8'));
    assert.equal(gooseJson.base_url, 'https://api.nexa-ai.biz.id/v1/chat/completions');

    // Selective --only filter
    const subset = runMultiToolSetup({
      apiKey: 'sk-nxw-syn-subset',
      apiBase: 'https://api.nexa-ai.biz.id/v1',
      siteUrl: 'https://nexa-ai.biz.id',
      homeDir: tmpHome,
      appDataDir: tmpAppData,
      platform: 'linux',
      targets: ['opencode', 'zed'],
      models: liveModels,
    });
    assert.deepEqual(
      subset.configured.map((c) => c.id),
      ['opencode', 'zed'],
    );
    assert.equal(fs.existsSync(path.join(tmpHome, '.config', 'zed', 'settings.json')), true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
