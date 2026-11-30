// LLM provider adapters (OpenAI, Anthropic, Gemini) over plain fetch.
//
// Internal history format (provider-neutral):
//   { role: 'user', text }
//   { role: 'assistant', text, toolCalls: [{ id, name, args }], raw }
//   { role: 'tool', results: [{ id, name, content, isError }] }
//
// provider.generate({ system, history, tools, signal }) -> { text, toolCalls, raw }

import { redact, safeJson, sleepAbortable } from './util.mjs';

class ProviderError extends Error {}

function hint(status) {
  if (status === 401 || status === 403) return ' Check the API key.';
  if (status === 404) return ' Check the model id.';
  return '';
}

function apiMessage(text) {
  const j = safeJson(text, null);
  const m = j?.error?.message ?? j?.message ?? (Array.isArray(j) ? j[0]?.error?.message : undefined);
  return String(m ?? text ?? '').slice(0, 400);
}

async function postJson({ name, url, headers, body, signal, secret }) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (attempt < 2) {
        if (!(await sleepAbortable(1000 * 2 ** attempt, signal))) throw e;
        continue;
      }
      throw new ProviderError(`${name}: network error: ${redact(e?.cause?.message || e?.message, secret)}`);
    }
    if (res.ok) return res.json();

    const text = await res.text().catch(() => '');
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt, 20_000);
      if (!(await sleepAbortable(waitMs, signal))) throw new Error('aborted');
      continue;
    }
    throw new ProviderError(`${name} API error ${res.status}: ${redact(apiMessage(text), secret)}.${hint(res.status)}`);
  }
}

const emptyParams = { type: 'object', properties: {} };

// ---------------------------------------------------------------- OpenAI ----

function openai({ apiKey, model, baseUrl }) {
  return {
    async generate({ system, history, tools, signal }) {
      const messages = [{ role: 'system', content: system }];
      for (const m of history) {
        if (m.role === 'user') {
          messages.push({ role: 'user', content: m.text });
        } else if (m.role === 'assistant') {
          const msg = { role: 'assistant', content: m.text || (m.toolCalls?.length ? null : '') };
          if (m.toolCalls?.length) {
            msg.tool_calls = m.toolCalls.map((c) => ({
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
            }));
          }
          messages.push(msg);
        } else {
          for (const r of m.results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
        }
      }
      const data = await postJson({
        name: 'OpenAI',
        url: `${baseUrl.replace(/\/+$/, '')}/chat/completions`,
        headers: { authorization: `Bearer ${apiKey}` },
        body: {
          model,
          messages,
          tools: tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters ?? emptyParams },
          })),
          tool_choice: 'auto',
        },
        signal,
        secret: apiKey,
      });
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new ProviderError('OpenAI returned no message.');
      const text = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content) ? msg.content.map((p) => p.text ?? '').join('') : '';
      const toolCalls = (msg.tool_calls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.function?.name,
        args: safeJson(tc.function?.arguments, {}),
      }));
      return { text: text.trim(), toolCalls };
    },
  };
}

// ------------------------------------------------------------- Anthropic ----

function mergeAdjacent(messages) {
  const out = [];
  for (const m of messages) {
    const last = out.at(-1);
    if (last && last.role === m.role) last.content.push(...m.content);
    else out.push({ role: m.role, content: [...m.content] });
  }
  return out;
}

function anthropic({ apiKey, model, baseUrl }) {
  return {
    async generate({ system, history, tools, signal }) {
      const raw = [];
      for (const m of history) {
        if (m.role === 'user') {
          raw.push({ role: 'user', content: [{ type: 'text', text: m.text }] });
        } else if (m.role === 'assistant') {
          const content = [];
          if (m.text) content.push({ type: 'text', text: m.text });
          for (const c of m.toolCalls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
          if (!content.length) content.push({ type: 'text', text: '(no output)' });
          raw.push({ role: 'assistant', content });
        } else {
          raw.push({
            role: 'user',
            content: m.results.map((r) => ({
              type: 'tool_result',
              tool_use_id: r.id,
              content: r.content,
              ...(r.isError ? { is_error: true } : {}),
            })),
          });
        }
      }
      const data = await postJson({
        name: 'Anthropic',
        url: `${baseUrl.replace(/\/+$/, '')}/v1/messages`,
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: {
          model,
          max_tokens: 4096,
          system,
          tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters ?? emptyParams })),
          messages: mergeAdjacent(raw),
        },
        signal,
        secret: apiKey,
      });
      const blocks = data.content ?? [];
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      const toolCalls = blocks
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
      return { text, toolCalls };
    },
  };
}

// ---------------------------------------------------------------- Gemini ----

function gemini({ apiKey, model, baseUrl }) {
  let counter = 0;
  return {
    async generate({ system, history, tools, signal }) {
      const raw = [];
      for (const m of history) {
        if (m.role === 'user') {
          raw.push({ role: 'user', parts: [{ text: m.text }] });
        } else if (m.role === 'assistant') {
          // Replay the model's own content verbatim: newer Gemini models require
          // the thought signatures it contains to be sent back with tool results.
          if (m.raw) {
            raw.push({ role: 'model', parts: m.raw.parts });
          } else {
            const parts = [];
            if (m.text) parts.push({ text: m.text });
            for (const c of m.toolCalls ?? []) parts.push({ functionCall: { name: c.name, args: c.args ?? {} } });
            raw.push({ role: 'model', parts: parts.length ? parts : [{ text: '(no output)' }] });
          }
        } else {
          raw.push({
            role: 'user',
            parts: m.results.map((r) => ({
              functionResponse: {
                name: r.name,
                ...(r.geminiId ? { id: r.geminiId } : {}),
                response: r.isError ? { error: r.content } : { result: r.content },
              },
            })),
          });
        }
      }
      const contents = [];
      for (const c of raw) {
        const last = contents.at(-1);
        if (last && last.role === c.role) last.parts.push(...c.parts);
        else contents.push({ role: c.role, parts: [...c.parts] });
      }
      const id = String(model).replace(/^models\//, '');
      const data = await postJson({
        name: 'Gemini',
        url: `${baseUrl.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(id)}:generateContent`,
        headers: { 'x-goog-api-key': apiKey },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents,
          tools: [{
            functionDeclarations: tools.map((t) => ({
              name: t.name,
              description: t.description,
              // Gemini rejects an OBJECT schema with no properties.
              ...(Object.keys(t.parameters?.properties ?? {}).length ? { parameters: stripRequiredIfEmpty(t.parameters) } : {}),
            })),
          }],
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        },
        signal,
        secret: apiKey,
      });
      if (data.promptFeedback?.blockReason) throw new ProviderError(`Gemini blocked the request: ${data.promptFeedback.blockReason}.`);
      const content = data.candidates?.[0]?.content;
      if (!content) throw new ProviderError('Gemini returned no content.');
      const parts = content.parts ?? [];
      const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim();
      const toolCalls = parts
        .filter((p) => p.functionCall)
        .map((p) => ({
          id: p.functionCall.id ?? `g${++counter}`,
          geminiId: p.functionCall.id,
          name: p.functionCall.name,
          args: p.functionCall.args ?? {},
        }));
      return { text, toolCalls, raw: { role: 'model', parts } };
    },
  };
}

function stripRequiredIfEmpty(schema) {
  const { required, ...rest } = schema;
  return required?.length ? schema : rest;
}

export function createProvider({ provider, apiKey, model, baseUrl }) {
  switch (provider) {
    case 'anthropic':
      return anthropic({ apiKey, model: model || 'claude-sonnet-5-5', baseUrl: baseUrl || 'https://api.anthropic.com' });
    case 'openai':
      if (!model) throw new Error('A model id is required for OpenAI.');
      return openai({ apiKey, model, baseUrl: baseUrl || 'https://api.openai.com/v1' });
    case 'gemini':
      if (!model) throw new Error('A model id is required for Gemini.');
      return gemini({ apiKey, model, baseUrl: baseUrl || 'https://generativelanguage.googleapis.com' });
    default:
      throw new Error(`Unknown provider "${provider}".`);
  }
}
