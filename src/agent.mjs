import fs from 'node:fs';
import path from 'node:path';
import { estimateCostIdr, estimateTokens, streamChat } from './api.mjs';
import { C } from './ansi.mjs';
import { fmtRp, IGNORED_DIRS } from './config.mjs';
import { loadAttachmentFromPath } from './attachments.mjs';
import { loadGlobalAgentsInstructions } from './skills.mjs';
import {
  AGENT_TOOLS,
  executeAgentTool,
  formatToolSummary,
  isDangerousCommand,
  isMutatingTool,
} from './tools.mjs';

const MCP_DEFERRED_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'mcp_search',
      description: 'Search connected MCP server tools by keyword or server name and inspect their schemas.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keyword to match tool name/description' },
          server: { type: 'string', description: 'Optional MCP server name filter' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'mcp_call',
      description: 'Invoke a tool on a connected MCP server (discover names/schemas via mcp_search first).',
      parameters: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'MCP server name' },
          tool: { type: 'string', description: 'MCP tool name' },
          arguments: { type: 'object', description: 'Tool arguments JSON object' },
        },
        required: ['server', 'tool'],
      },
    },
  },
];

export function buildSystemPrompt(cwd, mode, wsContext, opts = {}) {
  const { skills = [], pinnedSkills = ['antislop', 'ponytail'], mcpManager = null } = opts;
  const gitLine = wsContext?.git
    ? `Git: ${wsContext.git.branch}${wsContext.git.dirtyCount ? ` (${wsContext.git.dirtyCount} modified)` : ''}`
    : '';
  const topList = wsContext?.topEntries?.length
    ? `Root: ${wsContext.topEntries.slice(0, 20).join(', ')}`
    : '';

  const globalRules = loadGlobalAgentsInstructions();
  const globalBlock = globalRules
    ? `Global rules (${globalRules.file}):\n${globalRules.content}`
    : '';
  const rulesBlock = wsContext?.loadedRules?.length
    ? `Project rules (${wsContext.loadedRules[0].file}):\n${wsContext.loadedRules[0].content}`
    : '';

  const modeNote = mode === 'plan'
    ? 'MODE: PLAN (read-only). Do NOT call write_file, edit_file, or run_command.'
    : 'MODE: BUILD. Inspect before editing, prefer surgical edit_file, verify with tests when relevant.';

  const pinnedSet = new Set(pinnedSkills.map((s) => s.toLowerCase()));
  const pinnedBodies = skills
    .filter((s) => pinnedSet.has(s.name))
    .map((s) => `<active_skill name="${s.name}">\n${s.content.slice(0, 1000)}\n</active_skill>`)
    .join('\n');

  const unpinnedNames = skills
    .filter((s) => !pinnedSet.has(s.name))
    .map((s) => s.name);
  const skillsCatalog = unpinnedNames.length
    ? `Skills (load via use_skill): ${unpinnedNames.slice(0, 60).join(', ')}`
    : '';

  const mcpSummary = mcpManager && mcpManager.getTotalToolCount() > 8
    ? `MCP servers (use mcp_search/mcp_call): ${mcpManager.getSummaryLine()}`
    : '';

  return [
    `You are NEXA Code, a concise terminal coding agent in ${cwd} (${process.platform}).`,
    [gitLine, topList].filter(Boolean).join(' | '),
    modeNote,
    'Rules: inspect files before editing; never fabricate paths/outputs; keep responses concise in the user language.',
    globalBlock,
    rulesBlock,
    pinnedBodies,
    skillsCatalog,
    mcpSummary,
  ].filter(Boolean).join('\n');
}

/**
 * Expand @path mentions (files, directories, and images) and combine with queued UI attachments
 * into either a plain string or OpenAI multimodal content array.
 */
export function buildUserMessagePayload(input, cwd, queuedAttachments = []) {
  const root = path.resolve(cwd);
  const attachedFiles = [];
  const attachedImages = [];
  const textBlocks = [];

  for (const item of queuedAttachments) {
    if (item.kind === 'image') {
      attachedImages.push(item);
    } else if (item.kind === 'dir') {
      attachedFiles.push(item.name);
      textBlocks.push(`<attached_dir path="${item.name}">\n${item.text}\n</attached_dir>`);
    } else if (item.kind === 'file') {
      attachedFiles.push(item.name);
      textBlocks.push(`<attached_file path="${item.name}">\n${item.text}\n</attached_file>`);
    }
  }

  const matches = [...String(input || '').matchAll(/(?:^|\s)@([A-Za-z0-9_.\-/\\:]+)/g)];
  const seen = new Set(attachedFiles.concat(attachedImages.map((i) => i.name)));

  for (const m of matches) {
    if ((attachedFiles.length + attachedImages.length) >= 8) break;
    const rawRef = m[1].replace(/[.,;:!?)]+$/, '');
    if (!rawRef || seen.has(rawRef)) continue;

    // Check if @mention points to a directory
    const abs = path.isAbsolute(rawRef) ? rawRef : path.resolve(root, rawRef);
    if (fs.existsSync(abs)) {
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory()) {
          const entries = fs.readdirSync(abs, { withFileTypes: true })
            .filter((e) => !IGNORED_DIRS.has(e.name))
            .slice(0, 80)
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
          const relDir = (path.relative(root, abs).replace(/\\/g, '/') || '.') + '/';
          seen.add(rawRef);
          attachedFiles.push(relDir);
          textBlocks.push(`<attached_dir path="${relDir}">\n${entries.join('\n')}\n</attached_dir>`);
          continue;
        }
      } catch {}
    }

    try {
      const loaded = loadAttachmentFromPath(rawRef, cwd);
      seen.add(rawRef);
      if (loaded.kind === 'image') {
        attachedImages.push(loaded);
      } else {
        attachedFiles.push(loaded.name);
        textBlocks.push(`<attached_file path="${loaded.name}">\n${loaded.text}\n</attached_file>`);
      }
    } catch {}
  }

  const combinedText = textBlocks.length ? `${input}\n\n${textBlocks.join('\n\n')}` : input;
  const content = attachedImages.length
    ? [
        { type: 'text', text: combinedText },
        ...attachedImages.map((img) => ({
          type: 'image_url',
          image_url: { url: img.dataUrl },
        })),
      ]
    : combinedText;

  return {
    content,
    attachedFiles,
    attachedImages: attachedImages.map((i) => i.name),
  };
}

/**
 * Trim oversized stale tool outputs from older turns before sending to API
 * so multi-step coding stays fast and token-lean without losing recent context.
 */
export function pruneMessagesForRequest(messages) {
  const cutoff = Math.max(1, messages.length - 4);
  return messages.map((m, idx) => {
    if (idx < cutoff && m.role === 'tool' && typeof m.content === 'string' && m.content.length > 700) {
      return {
        ...m,
        content: `${m.content.slice(0, 650)}\n... [trimmed older tool output (${m.content.length} chars) to save tokens]`,
      };
    }
    return m;
  });
}

export function estimateContextTokens(messages) {
  return estimateTokens(pruneMessagesForRequest(messages));
}

/**
 * Compact conversation history into a concise summary to save tokens & cost.
 */
export async function compactConversation({ apiKey, model, messages, priceMap, signal }) {
  if (messages.length <= 3) {
    return { compacted: false, reason: 'Riwayat terlalu pendek untuk diringkas.' };
  }
  const systemMsg = messages[0];
  const tail = messages.slice(-2);
  const middle = messages.slice(1, -2);
  if (!middle.length) {
    return { compacted: false, reason: 'Belum ada riwayat lama untuk diringkas.' };
  }

  const digestInput = middle
    .map((m) => {
      const role = m.role.toUpperCase();
      let body = '';
      if (typeof m.content === 'string') body = m.content.slice(0, 900);
      else if (Array.isArray(m.content)) {
        body = m.content.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join(' ').slice(0, 900);
      } else {
        body = JSON.stringify(m).slice(0, 700);
      }
      return `[${role}]: ${body}`;
    })
    .join('\n');

  const res = await streamChat({
    apiKey,
    model,
    signal,
    messages: [
      {
        role: 'system',
        content: 'Summarize the coding session history into concise bullet points: goals, files inspected/edited, decisions made, and remaining tasks. Keep exact file paths and symbol names.',
      },
      { role: 'user', content: digestInput.slice(0, 20_000) },
    ],
  });

  const costIdr = estimateCostIdr(
    priceMap,
    model,
    res.usage.prompt_tokens,
    res.usage.completion_tokens,
    res.usage.cached_tokens,
  );

  const nextMessages = [
    systemMsg,
    {
      role: 'user',
      content: `[Ringkasan sesi sebelumnya]\n${res.content}`,
    },
    ...tail,
  ];

  return {
    compacted: true,
    nextMessages,
    summary: res.content,
    costIdr,
    usage: res.usage,
  };
}

/**
 * Multi-step streaming agent turn with lazy MCP support, tool-output pruning, and auto-compact.
 */
export async function runAgentTurn({
  apiKey,
  model,
  cwd,
  mode,
  messages,
  priceMap,
  undoStack,
  skills = [],
  mcpManager = null,
  autoCompact = true,
  sessionBudgetIdr,
  sessionSpendIdr,
  alwaysAllowCommands,
  signal,
  onAssistantStart,
  onAssistantUpdate,
  onAssistantEnd,
  onToolStart,
  onToolEnd,
  onTodos,
  onStatus,
  onAutoCompact,
  requestPermission,
}) {
  const MAX_STEPS = 40;
  const turnStart = Date.now();
  let turnPromptTokens = 0;
  let turnCompTokens = 0;
  let turnCachedTokens = 0;
  let lastPromptTokens = 0;

  const modelMeta = priceMap?.get(model);
  const ctxLimit = Number(modelMeta?.contextWindow || 128_000);
  const compactThreshold = Math.floor(ctxLimit * 0.78);

  for (let step = 0; step < MAX_STEPS; step++) {
    if (signal?.aborted) break;

    const currentCtx = lastPromptTokens || estimateContextTokens(messages);
    if (autoCompact && messages.length >= 5 && currentCtx >= compactThreshold) {
      try {
        if (onStatus) onStatus({ phase: 'compacting', step: step + 1, elapsedMs: Date.now() - turnStart });
        const cmp = await compactConversation({ apiKey, model, messages, priceMap, signal });
        if (cmp.compacted) {
          messages.splice(0, messages.length, ...cmp.nextMessages);
          turnPromptTokens += Number(cmp.usage.prompt_tokens || 0);
          turnCompTokens += Number(cmp.usage.completion_tokens || 0);
          turnCachedTokens += Number(cmp.usage.cached_tokens || 0);
          lastPromptTokens = estimateContextTokens(messages);
          if (onAutoCompact) {
            onAutoCompact({
              beforeTokens: currentCtx,
              afterTokens: lastPromptTokens,
              costIdr: cmp.costIdr,
            });
          }
        }
      } catch {}
    }

    const currentCostSoFar = estimateCostIdr(priceMap, model, turnPromptTokens, turnCompTokens, turnCachedTokens);
    if (sessionBudgetIdr && (sessionSpendIdr + currentCostSoFar) >= sessionBudgetIdr) {
      throw new Error(`Batas anggaran sesi (${fmtRp(sessionBudgetIdr)}) tercapai. Naikkan dengan /budget <rp>.`);
    }

    if (onStatus) onStatus({ phase: 'thinking', step: step + 1, tokPerSec: 0, elapsedMs: Date.now() - turnStart });

    const assistantHandle = onAssistantStart ? onAssistantStart() : null;
    const stepStart = Date.now();
    let streamedChars = 0;
    let res;

    // Lazy MCP loading: inject schemas directly only when <= 8 tools total; otherwise use mcp_search + mcp_call!
    let mcpTools = [];
    if (mcpManager) {
      const totalMcp = mcpManager.getTotalToolCount();
      if (totalMcp > 0 && totalMcp <= 8) mcpTools = mcpManager.getOpenAiTools();
      else if (totalMcp > 8) mcpTools = MCP_DEFERRED_TOOLS;
    }
    const allTools = [...AGENT_TOOLS, ...mcpTools];
    const reqMessages = pruneMessagesForRequest(messages);

    try {
      res = await streamChat({
        apiKey,
        model,
        messages: reqMessages,
        tools: allTools,
        signal,
        onReasoning: (_, fullReasoning) => {
          streamedChars += 1;
          if (onAssistantUpdate) {
            onAssistantUpdate(assistantHandle, { reasoning: fullReasoning, streaming: true });
          }
          if (onStatus) {
            const sec = Math.max(0.2, (Date.now() - stepStart) / 1000);
            onStatus({ phase: 'reasoning', step: step + 1, tokPerSec: Math.round((streamedChars / 4) / sec), elapsedMs: Date.now() - turnStart });
          }
        },
        onToken: (_, fullContent) => {
          streamedChars += 1;
          if (onAssistantUpdate) {
            onAssistantUpdate(assistantHandle, { content: fullContent, streaming: true });
          }
          if (onStatus) {
            const sec = Math.max(0.2, (Date.now() - stepStart) / 1000);
            onStatus({ phase: 'streaming', step: step + 1, tokPerSec: Math.round((fullContent.length / 4) / sec), elapsedMs: Date.now() - turnStart });
          }
        },
      });
    } catch (err) {
      if (onAssistantEnd) {
        onAssistantEnd(assistantHandle, { streaming: false });
      }
      throw err;
    }

    turnPromptTokens += Number(res.usage.prompt_tokens || 0);
    turnCompTokens += Number(res.usage.completion_tokens || 0);
    turnCachedTokens += Number(res.usage.cached_tokens || 0);
    lastPromptTokens = Number(res.usage.prompt_tokens || 0);

    if (onAssistantEnd) {
      onAssistantEnd(assistantHandle, {
        content: res.content,
        reasoning: res.reasoning,
        streaming: false,
      });
    }

    const assistantMsg = {
      role: 'assistant',
      content: res.content || (res.tool_calls.length ? null : ''),
    };
    if (res.tool_calls.length > 0) {
      assistantMsg.tool_calls = res.tool_calls;
    }
    messages.push(assistantMsg);

    if (!res.tool_calls.length) {
      break;
    }

    for (const tc of res.tool_calls) {
      if (signal?.aborted) break;
      const fnName = tc.function?.name || 'unknown';
      const rawArgs = tc.function?.arguments || '{}';
      const isDirectMcp = Boolean(mcpManager && mcpManager.isMcpTool(fnName));
      const summary = (isDirectMcp || fnName === 'mcp_search' || fnName === 'mcp_call')
        ? rawArgs.slice(0, 64)
        : formatToolSummary(fnName, rawArgs);
      const toolHandle = onToolStart ? onToolStart({ name: fnName, summary, rawArgs }) : null;
      const toolStart = Date.now();

      let allowed = true;
      let denyReason = 'Ditolak oleh pengguna.';

      if (mode === 'plan' && isMutatingTool(fnName)) {
        allowed = false;
        denyReason = 'Mode PLAN (read-only) aktif. Gunakan Tab atau /build untuk mengizinkan perubahan.';
      } else if (fnName === 'run_command') {
        let cmdStr = '';
        try { cmdStr = JSON.parse(rawArgs || '{}').command || ''; } catch {}
        const dangerous = isDangerousCommand(cmdStr);
        const needsPrompt = dangerous || (mode === 'build' && !alwaysAllowCommands?.value);
        if (needsPrompt && requestPermission) {
          if (onStatus) onStatus({ phase: 'permission', step: step + 1, elapsedMs: Date.now() - turnStart });
          const decision = await requestPermission({
            tool: fnName,
            summary: cmdStr,
            dangerous,
          });
          if (decision === 'always' && !dangerous && alwaysAllowCommands) {
            alwaysAllowCommands.value = true;
            allowed = true;
          } else if (decision === 'allow' || decision === 'always') {
            allowed = true;
          } else {
            allowed = false;
          }
        }
      }

      let toolRes;
      if (!allowed) {
        toolRes = { output: `Permission denied: ${denyReason}`, isError: true, summary: 'ditolak' };
      } else {
        if (onStatus) onStatus({ phase: 'tool', toolName: fnName, step: step + 1, elapsedMs: Date.now() - turnStart });
        if (fnName === 'mcp_search' && mcpManager) {
          let p = {};
          try { p = JSON.parse(rawArgs || '{}'); } catch {}
          const found = mcpManager.searchTools(p.query || '', p.server || '');
          toolRes = {
            output: found.length ? JSON.stringify(found, null, 2).slice(0, 14_000) : 'No matching MCP tools found.',
            summary: `${found.length} tools`,
          };
        } else if (fnName === 'mcp_call' && mcpManager) {
          let p = {};
          try { p = JSON.parse(rawArgs || '{}'); } catch {}
          toolRes = await mcpManager.callDirect(p.server, p.tool, p.arguments || {});
        } else if (isDirectMcp) {
          toolRes = await mcpManager.callTool(fnName, rawArgs);
        } else {
          toolRes = await executeAgentTool({
            name: fnName,
            rawArgs,
            cwd,
            mode,
            undoStack,
            skills,
            onTodos,
            signal,
          });
        }
      }

      const durMs = Date.now() - toolStart;
      if (onToolEnd) {
        onToolEnd(toolHandle, {
          name: fnName,
          summary,
          rawArgs,
          durationMs: durMs,
          ...toolRes,
        });
      }

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: String(toolRes.output || ''),
      });
    }
  }

  const elapsedSec = Math.max(0.1, (Date.now() - turnStart) / 1000);
  const tokPerSec = Math.round(turnCompTokens / elapsedSec);
  const turnCostIdr = estimateCostIdr(priceMap, model, turnPromptTokens, turnCompTokens, turnCachedTokens);

  return {
    turnPromptTokens,
    turnCompTokens,
    turnCachedTokens,
    lastPromptTokens,
    turnCostIdr,
    tokPerSec,
    elapsedSec,
  };
}

/**
 * Headless one-shot runner for `nexa -p "..."` / `nexa code -p "..."` or piped stdin.
 */
export async function runHeadlessPrompt({
  prompt,
  apiKey,
  model,
  cwd,
  mode,
  priceMap,
  wsContext,
  skills = [],
  mcpManager = null,
  attachments = [],
  budgetIdr,
}) {
  const { content } = buildUserMessagePayload(prompt, cwd, attachments);
  const messages = [
    { role: 'system', content: buildSystemPrompt(cwd, mode, wsContext, { skills, mcpManager }) },
    { role: 'user', content },
  ];
  const undoStack = [];
  let printedHeader = false;

  const stats = await runAgentTurn({
    apiKey,
    model,
    cwd,
    mode,
    messages,
    priceMap,
    undoStack,
    skills,
    mcpManager,
    sessionBudgetIdr: budgetIdr,
    sessionSpendIdr: 0,
    alwaysAllowCommands: { value: mode === 'auto' },
    onAssistantStart: () => {
      printedHeader = false;
      return { printedLen: 0 };
    },
    onAssistantUpdate: (h, data) => {
      if (data.content && h) {
        if (!printedHeader) {
          process.stdout.write('\n');
          printedHeader = true;
        }
        const delta = data.content.slice(h.printedLen);
        if (delta) {
          process.stdout.write(delta);
          h.printedLen = data.content.length;
        }
      }
    },
    onAssistantEnd: (h, data) => {
      if (data.content && h && h.printedLen < data.content.length) {
        process.stdout.write(data.content.slice(h.printedLen));
      }
      if (printedHeader || data.content) process.stdout.write('\n');
    },
    onToolStart: ({ name, summary }) => {
      process.stderr.write(`${C.subtle}⚙ ${name}(${summary})${C.reset}\n`);
      return {};
    },
    onToolEnd: (_, res) => {
      if (res.isError) {
        process.stderr.write(`${C.red}  ✗ ${res.summary || 'error'}${C.reset}\n`);
      } else {
        process.stderr.write(`${C.green}  ✓ ${res.summary || 'done'} (${res.durationMs}ms)${C.reset}\n`);
      }
    },
    requestPermission: async () => 'allow',
  });

  process.stderr.write(
    `${C.subtle}── ${fmtRp(stats.turnCostIdr, true)} │ In ${(stats.turnPromptTokens / 1000).toFixed(1)}k · Out ${stats.turnCompTokens} tok · ${stats.tokPerSec} tok/s · ${model} ──${C.reset}\n`,
  );
}
