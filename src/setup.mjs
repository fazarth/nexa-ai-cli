import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_FALLBACK_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', category: 'chat', online: true, contextWindow: 128000, maxOutputTokens: 16384 },
  { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', category: 'chat', online: true, contextWindow: 128000, maxOutputTokens: 16384 },
  { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', category: 'chat', online: true, contextWindow: 200000, maxOutputTokens: 16384 },
  { id: 'claude-opus-5', name: 'Claude Opus 5', category: 'chat', online: true, contextWindow: 200000, maxOutputTokens: 16384 },
  { id: 'gpt-6-astra', name: 'GPT 6 Astra', category: 'chat', online: true, contextWindow: 200000, maxOutputTokens: 16384 },
  { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash High', category: 'chat', online: true, contextWindow: 1000000, maxOutputTokens: 16384 },
  { id: 'qwen-coder', name: 'Qwen 3.8 Coder 32B', category: 'chat', online: true, contextWindow: 128000, maxOutputTokens: 16384 },
  { id: 'kimi-k3', name: 'Kimi K3', category: 'chat', online: true, contextWindow: 128000, maxOutputTokens: 16384 },
];

export const SETUP_TARGETS = [
  {
    id: 'opencode',
    label: 'OpenCode Desktop & CLI',
    getPath: ({ homeDir }) => path.join(homeDir, '.config', 'opencode', 'opencode.json'),
  },
  {
    id: 'claude',
    label: 'Claude Code',
    getPath: ({ homeDir }) => path.join(homeDir, '.claude', 'settings.json'),
  },
  {
    id: 'codex',
    label: 'OpenAI Codex CLI',
    getPath: ({ homeDir }) => path.join(homeDir, '.codex', 'config.toml'),
  },
  {
    id: 'continue',
    label: 'Continue.dev (VS Code / JetBrains)',
    getPath: ({ homeDir }) => path.join(homeDir, '.continue', 'config.yaml'),
  },
  {
    id: 'aider',
    label: 'Aider CLI',
    getPath: ({ homeDir }) => path.join(homeDir, '.aider.conf.yml'),
  },
  {
    id: 'zed',
    label: 'Zed Editor (ADE)',
    getPath: ({ homeDir, appDataDir, platform }) =>
      platform === 'win32'
        ? path.join(appDataDir || path.join(homeDir, 'AppData', 'Roaming'), 'Zed', 'settings.json')
        : path.join(homeDir, '.config', 'zed', 'settings.json'),
  },
  {
    id: 'goose',
    label: 'Goose CLI',
    getPath: ({ homeDir }) => path.join(homeDir, '.config', 'goose', 'custom_providers', 'nexa.json'),
  },
];

function normalizeChatModels(models, preferredModel) {
  const source = Array.isArray(models) && models.length > 0 ? models : DEFAULT_FALLBACK_MODELS;
  const filtered = source.filter(
    (m) => m && m.id && m.online !== false && (!m.category || m.category === 'chat'),
  );
  const pool = filtered.length > 0 ? filtered : DEFAULT_FALLBACK_MODELS;

  const byId = new Map();
  for (const m of pool) {
    if (!byId.has(m.id)) byId.set(m.id, m);
  }
  if (preferredModel && !byId.has(preferredModel)) {
    byId.set(preferredModel, {
      id: preferredModel,
      name: preferredModel,
      category: 'chat',
      online: true,
      contextWindow: 128000,
      maxOutputTokens: 16384,
    });
  }

  const ordered = [];
  if (preferredModel && byId.has(preferredModel)) {
    ordered.push(byId.get(preferredModel));
  }
  for (const def of DEFAULT_FALLBACK_MODELS) {
    if (byId.has(def.id) && !ordered.some((o) => o.id === def.id)) {
      ordered.push(byId.get(def.id));
    }
  }
  for (const m of byId.values()) {
    if (!ordered.some((o) => o.id === m.id)) ordered.push(m);
  }
  return ordered;
}

export function buildOpenCodeModelsMap(models, preferredModel) {
  const selected = normalizeChatModels(models, preferredModel).slice(0, 40);
  const out = {};
  for (const m of selected) {
    const context = Number(m.contextWindow) > 0 ? Number(m.contextWindow) : 128000;
    const output = Number(m.maxOutputTokens) > 0 ? Number(m.maxOutputTokens) : 16384;
    out[m.id] = {
      name: m.name || m.id,
      limit: { context, output },
    };
  }
  return out;
}

export function buildZedAvailableModels(models, preferredModel) {
  const selected = normalizeChatModels(models, preferredModel).slice(0, 20);
  return selected.map((m) => ({
    name: m.id,
    display_name: m.name || m.id,
    max_tokens: Number(m.contextWindow) > 0 ? Number(m.contextWindow) : 128000,
    capabilities: { tools: true, images: true },
  }));
}

export function backupAndWriteJson(filePath, mutator) {
  let current = {};
  if (fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      if (raw.trim()) current = JSON.parse(raw);
    } catch {
      current = {};
    }
    try {
      fs.copyFileSync(filePath, `${filePath}.nexa-backup`);
    } catch {}
  } else {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const updated = mutator(current && typeof current === 'object' ? current : {});
  fs.writeFileSync(filePath, JSON.stringify(updated, null, 2), 'utf8');
}

export function backupAndWriteText(filePath, content) {
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, `${filePath}.nexa-backup`);
    } catch {}
  } else {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  fs.writeFileSync(filePath, content, 'utf8');
}

function tomlStr(val) {
  return JSON.stringify(String(val ?? ''));
}

function yamlStr(val) {
  return JSON.stringify(String(val ?? ''));
}

export function runMultiToolSetup({
  apiKey,
  apiBase,
  siteUrl,
  model = 'claude-sonnet-4.6',
  homeDir = os.homedir(),
  appDataDir = process.env.APPDATA || '',
  platform = process.platform,
  targets,
  models = [],
}) {
  const validIds = new Set(SETUP_TARGETS.map((t) => t.id));
  const requested = Array.isArray(targets) && targets.length > 0
    ? targets.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
    : SETUP_TARGETS.map((t) => t.id);

  for (const id of requested) {
    if (!validIds.has(id)) {
      throw new Error(`Target tidak dikenal: "${id}". Pilihan: ${SETUP_TARGETS.map((t) => t.id).join(', ')}`);
    }
  }

  const chatModels = normalizeChatModels(models, model);
  const openCodeModels = buildOpenCodeModelsMap(chatModels, model);
  const zedModels = buildZedAvailableModels(chatModels, model);
  const cleanApiBase = String(apiBase).replace(/\/+$/, '');
  const cleanSiteUrl = String(siteUrl).replace(/\/+$/, '');

  const configured = [];
  const skipped = [];

  for (const targetId of requested) {
    const target = SETUP_TARGETS.find((t) => t.id === targetId);
    const targetPath = target.getPath({ homeDir, appDataDir, platform });

    try {
      if (targetId === 'opencode') {
        backupAndWriteJson(targetPath, (prev) => ({
          ...prev,
          $schema: prev.$schema || 'https://opencode.ai/config.json',
          model: prev.model || `nexa/${model}`,
          provider: {
            ...(prev.provider || {}),
            nexa: {
              npm: '@ai-sdk/openai-compatible',
              name: 'NEXA AI',
              options: { baseURL: cleanApiBase, apiKey },
              models: openCodeModels,
            },
          },
        }));
        configured.push({
          id: targetId,
          label: target.label,
          path: targetPath,
          note: `${Object.keys(openCodeModels).length} model aktif ditulis ke provider.nexa.models`,
        });
      } else if (targetId === 'claude') {
        backupAndWriteJson(targetPath, (prev) => ({
          ...prev,
          env: {
            ...(prev.env || {}),
            ANTHROPIC_BASE_URL: cleanSiteUrl,
            ANTHROPIC_API_KEY: apiKey,
            ANTHROPIC_MODEL: model,
          },
        }));
        configured.push({ id: targetId, label: target.label, path: targetPath });
      } else if (targetId === 'codex') {
        const toml = [
          '# Generated by nexa setup',
          `model_provider = "nexa"`,
          `model = ${tomlStr(model)}`,
          '',
          '[model_providers.nexa]',
          'name = "NEXA AI"',
          `base_url = ${tomlStr(cleanApiBase)}`,
          'wire_api = "chat"',
          'env_key = "OPENAI_API_KEY"',
          '',
        ].join('\n');
        backupAndWriteText(targetPath, toml);

        const codexAuthPath = path.join(homeDir, '.codex', 'auth.json');
        backupAndWriteJson(codexAuthPath, (prev) => ({
          ...prev,
          OPENAI_API_KEY: apiKey,
        }));
        configured.push({ id: targetId, label: target.label, path: targetPath });
      } else if (targetId === 'continue') {
        const topModels = chatModels.slice(0, 8);
        const lines = [
          'name: NEXA AI',
          'version: 1.0.0',
          'schema: v1',
          'models:',
        ];
        for (const m of topModels) {
          lines.push(`  - name: ${yamlStr(`${m.name || m.id} (NEXA)`)}`);
          lines.push('    provider: openai');
          lines.push(`    model: ${yamlStr(m.id)}`);
          lines.push(`    apiBase: ${yamlStr(cleanApiBase)}`);
          lines.push(`    apiKey: ${yamlStr(apiKey)}`);
          lines.push('    useResponsesApi: false');
          lines.push('    roles:');
          lines.push('      - chat');
          lines.push('      - edit');
          lines.push('      - apply');
        }
        backupAndWriteText(targetPath, `${lines.join('\n')}\n`);
        configured.push({ id: targetId, label: target.label, path: targetPath });
      } else if (targetId === 'aider') {
        const aiderYaml = [
          '# Generated by nexa setup',
          `openai-api-base: ${yamlStr(cleanApiBase)}`,
          `openai-api-key: ${yamlStr(apiKey)}`,
          `model: ${yamlStr(`openai/${model}`)}`,
          `weak-model: ${yamlStr('openai/deepseek-v4.1-flash')}`,
          '',
        ].join('\n');
        backupAndWriteText(targetPath, aiderYaml);
        configured.push({ id: targetId, label: target.label, path: targetPath });
      } else if (targetId === 'zed') {
        backupAndWriteJson(targetPath, (prev) => ({
          ...prev,
          language_models: {
            ...(prev.language_models || {}),
            openai_compatible: {
              ...((prev.language_models && prev.language_models.openai_compatible) || {}),
              'NEXA AI': {
                api_url: cleanApiBase,
                available_models: zedModels,
              },
            },
          },
        }));
        configured.push({
          id: targetId,
          label: target.label,
          path: targetPath,
          note: 'Set env var NEXA_AI_API_KEY atau masukkan key di Zed Agent Settings (raw key tidak ditulis ke settings.json)',
        });
      } else if (targetId === 'goose') {
        const providerPayload = {
          name: 'nexa',
          engine: 'openai',
          display_name: 'NEXA AI',
          description: 'NEXA AI OpenAI-compatible gateway (IDR Pay-As-You-Go)',
          api_key_env: 'NEXA_API_KEY',
          base_url: `${cleanApiBase}/chat/completions`,
          models: chatModels.slice(0, 20).map((m) => ({
            name: m.id,
            context_limit: Number(m.contextWindow) > 0 ? Number(m.contextWindow) : 128000,
          })),
          supports_streaming: true,
          dynamic_models: true,
        };
        backupAndWriteJson(targetPath, () => providerPayload);

        const gooseCfgPath = path.join(homeDir, '.config', 'goose', 'config.yaml');
        let gooseLines = [];
        if (fs.existsSync(gooseCfgPath)) {
          try {
            gooseLines = fs
              .readFileSync(gooseCfgPath, 'utf8')
              .split(/\r?\n/)
              .filter((l) => !/^\s*(GOOSE_PROVIDER|GOOSE_MODEL)\s*:/.test(l) && l.trim() !== '');
          } catch {}
        }
        gooseLines.unshift(`GOOSE_MODEL: ${yamlStr(model)}`);
        gooseLines.unshift('GOOSE_PROVIDER: nexa');
        backupAndWriteText(gooseCfgPath, `${gooseLines.join('\n')}\n`);
        configured.push({
          id: targetId,
          label: target.label,
          path: targetPath,
          note: 'Set env var NEXA_API_KEY dengan API key NEXA kamu sebelum menjalankan goose',
        });
      }
    } catch (err) {
      skipped.push({ id: targetId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    configured,
    skipped,
    modelCount: Object.keys(openCodeModels).length,
  };
}
