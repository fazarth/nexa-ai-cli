import { createRequire } from 'node:module';
import { DEFAULT_API_BASE, DEFAULT_SITE_URL } from './config.mjs';

const require = createRequire(import.meta.url);
export const CLI_VERSION = (() => {
  try {
    return require('../package.json').version || '2.1.1';
  } catch {
    return '2.1.1';
  }
})();
export const CLI_USER_AGENT = `nexa-ai-cli/${CLI_VERSION}`;

async function readErrorMessage(res) {
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      const parsed = JSON.parse(text);
      const msg = parsed?.error?.message || parsed?.message || parsed?.error;
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    } catch {
      const titleMatch = text.match(/<title>([^<]+)<\/title>/i);
      if (titleMatch?.[1]) return `HTTP ${res.status} (${titleMatch[1].trim()})`;
    }
  }
  return `HTTP ${res.status}`;
}

async function fetchWithRetry(url, init, retries = 2) {
  let lastRes = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const res = await fetch(url, init);
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < retries) {
        lastRes = res;
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (err?.name === 'AbortError' || attempt >= retries) throw err;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  if (lastRes) return lastRes;
  throw lastErr || new Error('Network request failed');
}

export async function apiGet(endpoint, apiKey) {
  const url = endpoint.startsWith('http') ? endpoint : `${DEFAULT_API_BASE}${endpoint}`;
  const headers = { Accept: 'application/json', 'User-Agent': CLI_USER_AGENT };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetchWithRetry(url, { headers }, 2);
  if (!res.ok) {
    throw new Error(await readErrorMessage(res));
  }
  return await res.json().catch(() => ({}));
}

export async function fetchModels(apiKey) {
  const data = await apiGet('/models/public', apiKey);
  const raw = (data.models || data.data || []).filter((m) => !m.hidden);
  const models = [];
  const priceMap = new Map();

  for (const m of raw) {
    const item = {
      id: m.id,
      name: m.name || m.id,
      tier: m.tier || '',
      online: m.online !== false && m.available !== false,
      category: m.category || 'chat',
      contextWindow: Number(m.context_window || m.context_length || 128000),
      maxOutputTokens: m.max_output_tokens ? Number(m.max_output_tokens) : null,
      inIdr: m.priceInIdr != null ? Number(m.priceInIdr) : 0,
      outIdr: m.priceOutIdr != null ? Number(m.priceOutIdr) : 0,
      isFree: m.priceInIdr === 0 && (m.priceOutIdr ?? 0) === 0,
      cacheFactor: Number(m.cacheFactor ?? 0.55),
      promo: Boolean(m.promo),
    };
    models.push(item);
    priceMap.set(m.id, item);
  }

  return { models, priceMap };
}

export async function fetchBalance(apiKey) {
  return apiGet('/balance', apiKey);
}

export async function fetchPackages() {
  const res = await fetchWithRetry(`${DEFAULT_SITE_URL}/api/packages`, {
    headers: { Accept: 'application/json', 'User-Agent': CLI_USER_AGENT },
  }, 1);
  if (!res.ok) throw new Error(await readErrorMessage(res));
  return await res.json();
}

export async function createTopupOrder(apiKey, { planKey = 'custom-topup', customAmount } = {}) {
  const body = { planKey };
  if (planKey === 'custom-topup') {
    body.customAmount = Math.floor(Number(customAmount) || 0);
  }
  const res = await fetch(`${DEFAULT_SITE_URL}/api/order/create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': CLI_USER_AGENT,
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res));
  return await res.json();
}

export async function checkTopupOrderStatus(apiKey, orderId, orderToken) {
  const qs = new URLSearchParams({ orderId, token: orderToken }).toString();
  const res = await fetch(`${DEFAULT_SITE_URL}/api/order/status?${qs}`, {
    headers: {
      Accept: 'application/json',
      'User-Agent': CLI_USER_AGENT,
      Authorization: `Bearer ${apiKey}`,
    },
  });
  if (!res.ok) throw new Error(await readErrorMessage(res));
  return await res.json();
}

export function estimateCostIdr(priceMap, modelId, promptTok, compTok, cachedTok) {
  const rate = priceMap?.get(modelId) || { inIdr: 1000, outIdr: 5000, cacheFactor: 0.55 };
  const uncached = Math.max(0, promptTok - cachedTok);
  const effectiveIn = uncached + cachedTok * rate.cacheFactor;
  return ((effectiveIn / 1_000_000) * rate.inIdr) + ((compTok / 1_000_000) * rate.outIdr);
}

export function estimateTokens(textOrMessages) {
  const raw = typeof textOrMessages === 'string' ? textOrMessages : JSON.stringify(textOrMessages || '');
  return Math.max(1, Math.ceil(raw.length / 3.8));
}

/**
 * Stream chat completions from NEXA API (/v1/chat/completions).
 * Supports SSE streaming, tool call delta accumulation, reasoning_content,
 * and falls back cleanly if upstream returns non-streaming JSON.
 */
export async function streamChat({
  apiKey,
  model,
  messages,
  tools,
  signal,
  onToken,
  onReasoning,
  onToolDelta,
}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'User-Agent': CLI_USER_AGENT,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetchWithRetry(
    `${DEFAULT_API_BASE}/chat/completions`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages,
        tools,
        stream: true,
      }),
      signal,
    },
    1,
  );

  const ctype = (res.headers.get('content-type') || '').toLowerCase();

  if (!res.ok) {
    throw new Error(await readErrorMessage(res));
  }

  // Fallback if response is plain JSON instead of SSE
  if (ctype.includes('application/json') || !res.body) {
    const data = await res.json();
    const msg = data.choices?.[0]?.message || {};
    const content = msg.content || '';
    const reasoning = msg.reasoning_content || '';
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (reasoning && onReasoning) onReasoning(reasoning, reasoning);
    if (content && onToken) onToken(content, content);
    const u = data.usage || {};
    return {
      content,
      reasoning,
      tool_calls: toolCalls,
      finishReason: data.choices?.[0]?.finish_reason || 'stop',
      usage: {
        prompt_tokens: Number(u.prompt_tokens || estimateTokens(messages)),
        completion_tokens: Number(u.completion_tokens || estimateTokens(content + reasoning)),
        cached_tokens: Number(u.prompt_tokens_details?.cached_tokens || u.cached_tokens || 0),
      },
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let finishReason = '';
  let usage = null;
  const toolMap = new Map();

  function processLine(rawLine) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) return;
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    if (parsed.error) {
      throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    }

    if (parsed.usage) {
      usage = {
        prompt_tokens: Number(parsed.usage.prompt_tokens || 0),
        completion_tokens: Number(parsed.usage.completion_tokens || 0),
        cached_tokens: Number(
          parsed.usage.prompt_tokens_details?.cached_tokens ??
          parsed.usage.cached_tokens ??
          0,
        ),
      };
    }

    const choice = parsed.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta || choice.message || {};
    const rChunk = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
    if (rChunk) {
      reasoning += rChunk;
      if (onReasoning) onReasoning(rChunk, reasoning);
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      content += delta.content;
      if (onToken) onToken(delta.content, content);
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let entry = toolMap.get(idx);
        if (!entry) {
          entry = {
            id: tc.id || `call_${idx}_${Date.now()}`,
            type: 'function',
            function: { name: '', arguments: '' },
          };
          toolMap.set(idx, entry);
        }
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.function.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') entry.function.arguments += tc.function.arguments;
        if (onToolDelta) onToolDelta(entry);
      }
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      processLine(line);
    }
  }
  if (buffer.trim()) {
    processLine(buffer);
  }

  const toolCalls = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  const finalUsage = usage || {
    prompt_tokens: estimateTokens(messages),
    completion_tokens: estimateTokens(content + reasoning + JSON.stringify(toolCalls)),
    cached_tokens: 0,
  };

  return {
    content,
    reasoning,
    tool_calls: toolCalls,
    finishReason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop'),
    usage: finalUsage,
  };
}
