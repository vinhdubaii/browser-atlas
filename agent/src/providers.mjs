// LLM provider adapters (OpenAI, Anthropic, Gemini) over plain fetch.
//
// Internal history format (provider-neutral):
//   { role: 'user', text }
//   { role: 'assistant', text, toolCalls: [{ id, name, args }], raw }
//   { role: 'tool', results: [{ id, name, content, isError }] }
//
// provider.generate({ system, history, tools, signal }) -> { text, toolCalls, raw }

import { redact, safeJson, sleepAbortable } from './util.mjs';

/**
 * `kind` tells the API pool (pool.mjs) what to do next:
 *   rate    temporary rate limit               -> use another API, come back soon
 *   quota   quota, credit or spend limit used  -> use another API, re-check later
 *   auth    key rejected                       -> drop this API for the session
 *   denied  access refused, maybe for now      -> use another API, re-check later
 *   config  model unusable or not found        -> drop this API for the session
 *   server  5xx, timeout or network trouble    -> use another API, come back soon
 *   request the request itself failed          -> no failover, report it
 */
export class ProviderError extends Error {
  constructor(message, { kind = 'request', status, retryAfterMs } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const QUOTA_CODES = new Set([
  'insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded', 'organization_usage_limit_exceeded', 'quota_exceeded',
  'enforced_spend_limit_reached', 'billing_error', 'payment_required',
]);

function errorObject(text) {
  const j = safeJson(text, null);
  return (Array.isArray(j) ? j[0]?.error : j?.error) ?? {};
}

export function classifyError(status, text) {
  const err = errorObject(text);
  const message = apiMessage(text);
  const details = Array.isArray(err.details) ? err.details : [];
  const codes = [err.code, err.type, err.details?.error_code].map(String);

  if (status === 402) return 'quota';
  if (status === 401) return 'auth';
  // 403 is also used for budgets that reset and for filters, so it is not final.
  if (status === 403) return /limit|quota|credit|budget|spend|balance/i.test(message) ? 'quota' : 'denied';
  if (status === 413) return /per minute|\bTPM\b|rate.?limit|quota/i.test(`${message} ${codes}`) ? 'quota' : 'request';
  if (status === 429) {
    // Gemini words per-minute and per-day limits alike; only the quota id tells them apart.
    const daily = details.some((d) => d?.violations?.some((v) => /per_?day/i.test(`${v?.quotaId} ${v?.quotaMetric}`)));
    const spent = codes.some((c) => QUOTA_CODES.has(c))
      || /\bper day\b|\((?:RPD|TPD)\)|credits? (?:are |is )?(?:depleted|exhausted)|spend(?:ing)? (?:cap|limit)/i.test(message);
    return daily || spent ? 'quota' : 'rate';
  }
  if (status === 400) {
    if (/api[ _]key (?:not valid|expired|invalid)|API_KEY_INVALID|invalid api key/i.test(`${message} ${JSON.stringify(details)}`)) return 'auth';
    if (/credit balance is too low|prepay\w* credits?|credits? (?:are |is )?(?:depleted|exhausted)|reached [\w ]*usage limits?|spend(?:ing)? limit/i.test(message)) return 'quota';
    if (/does not support (?:tools|tool use|tool calling|function)/i.test(message)) return 'config';
    return 'request';
  }
  if (status === 404) return 'config';
  if (status === 408 || status >= 500) return 'server';
  return 'request';
}

/** How long the provider asked us to wait, in ms, if it said. */
function retryAfter(res, text) {
  const header = res.headers.get('retry-after');
  if (header) {
    const secs = Number(header);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(header) - Date.now();
    if (ms > 0) return ms;
  }
  const details = errorObject(text).details;
  const delay = Array.isArray(details) ? details.find((d) => d?.retryDelay)?.retryDelay : undefined;
  const secs = Number.parseFloat(delay);
  return secs > 0 ? secs * 1000 : undefined;
}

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

/** An API that has not answered after this long is given up on. */
const REQUEST_TIMEOUT_MS = 120_000;

async function postJson({ name, url, headers, body, signal, secret, timeoutMs = REQUEST_TIMEOUT_MS }) {
  for (let attempt = 0; ; attempt++) {
    let res;
    const timeout = AbortSignal.timeout(timeoutMs);
    const timedOut = () => new ProviderError(`${name}: no answer within ${Math.ceil(timeoutMs / 1000)}s.`, { kind: 'server' });
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (timeout.aborted) throw timedOut(); // another API is a better bet than waiting again
      if (attempt < 2) {
        if (!(await sleepAbortable(1000 * 2 ** attempt, signal))) throw e;
        continue;
      }
      throw new ProviderError(`${name}: network error: ${redact(e?.cause?.message || e?.message, secret)}`, { kind: 'server' });
    }
    if (res.ok) {
      let data;
      try {
        data = await res.json();
      } catch (e) {
        if (signal?.aborted) throw e;
        if (timeout.aborted) throw timedOut();
        throw new ProviderError(`${name}: the response was not valid JSON.`, { kind: 'server' });
      }
      // Some gateways report a failure inside a successful response.
      if (data?.error) {
        const text = JSON.stringify({ error: data.error });
        const code = Number(data.error.code);
        throw new ProviderError(`${name} API error: ${redact(apiMessage(text), secret)}.`, {
          kind: code >= 400 ? classifyError(code, text) : 'server',
        });
      }
      return data;
    }

    const text = await res.text().catch(() => '');
    const kind = classifyError(res.status, text);
    const retryAfterMs = retryAfter(res, text);
    // Server trouble is retried here. Rate and quota limits go straight to the pool,
    // which can switch to another API instead of waiting.
    if (kind === 'server' && attempt < 3) {
      const waitMs = Math.min(retryAfterMs ?? 1000 * 2 ** attempt, 20_000);
      if (!(await sleepAbortable(waitMs, signal))) throw new Error('aborted');
      continue;
    }
    throw new ProviderError(
      `${name} API error ${res.status}: ${redact(apiMessage(text), secret)}.${hint(res.status)}`,
      { kind, status: res.status, retryAfterMs },
    );
  }
}

const emptyParams = { type: 'object', properties: {} };

// ---------------------------------------------------------------- OpenAI ----

function openai({ apiKey, model, baseUrl, timeoutMs }) {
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
        timeoutMs,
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

/** History may come from another provider, whose call ids Anthropic could reject. */
const toolId = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_');

function anthropic({ apiKey, model, baseUrl, timeoutMs }) {
  return {
    async generate({ system, history, tools, signal }) {
      const raw = [];
      for (const m of history) {
        if (m.role === 'user') {
          raw.push({ role: 'user', content: [{ type: 'text', text: m.text }] });
        } else if (m.role === 'assistant') {
          const content = [];
          if (m.text) content.push({ type: 'text', text: m.text });
          for (const c of m.toolCalls ?? []) content.push({ type: 'tool_use', id: toolId(c.id), name: c.name, input: c.args ?? {} });
          if (!content.length) content.push({ type: 'text', text: '(no output)' });
          raw.push({ role: 'assistant', content });
        } else {
          raw.push({
            role: 'user',
            content: m.results.map((r) => ({
              type: 'tool_result',
              tool_use_id: toolId(r.id),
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
        timeoutMs,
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

// Documented placeholder for function calls that carry no signature of this model
// (they were produced by another provider or another Gemini model).
const NO_SIGNATURE = 'skip_thought_signature_validator';
// Shared by all Gemini instances so that ids stay unique when the pool switches keys.
let geminiCalls = 0;

function geminiContents(history, model, rebuild) {
  const raw = [];
  for (const m of history) {
    if (m.role === 'user') {
      raw.push({ role: 'user', parts: [{ text: m.text }] });
    } else if (m.role === 'assistant') {
      // Replay the model's own content verbatim: newer Gemini models require
      // the thought signatures it contains to be sent back with tool results.
      if (!rebuild && m.raw && (!m.raw.model || m.raw.model === model)) {
        raw.push({ role: 'model', parts: m.raw.parts });
      } else {
        const parts = [];
        if (m.text) parts.push({ text: m.text });
        (m.toolCalls ?? []).forEach((c, i) => parts.push({
          functionCall: { ...(c.geminiId ? { id: c.geminiId } : {}), name: c.name, args: c.args ?? {} },
          ...(i === 0 ? { thoughtSignature: NO_SIGNATURE } : {}),
        }));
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
  return contents;
}

function gemini({ apiKey, model, baseUrl, timeoutMs }) {
  const id = String(model).replace(/^models\//, '');
  return {
    async generate({ system, history, tools, signal }) {
      const send = (rebuild) => postJson({
        name: 'Gemini',
        url: `${baseUrl.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(id)}:generateContent`,
        headers: { 'x-goog-api-key': apiKey },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: geminiContents(history, id, rebuild),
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
        timeoutMs,
      });
      let data;
      try {
        data = await send(false);
      } catch (e) {
        // A signature issued under another key or project may be refused.
        if (e.status !== 400 || !/thought.?signature/i.test(e.message)) throw e;
        data = await send(true);
      }
      if (data.promptFeedback?.blockReason) throw new ProviderError(`Gemini blocked the request: ${data.promptFeedback.blockReason}.`);
      const content = data.candidates?.[0]?.content;
      if (!content) throw new ProviderError('Gemini returned no content.');
      const parts = content.parts ?? [];
      const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim();
      const toolCalls = parts
        .filter((p) => p.functionCall)
        .map((p) => ({
          id: p.functionCall.id ?? `g${++geminiCalls}`,
          geminiId: p.functionCall.id,
          name: p.functionCall.name,
          args: p.functionCall.args ?? {},
        }));
      return { text, toolCalls, raw: { role: 'model', model: id, parts } };
    },
  };
}

function stripRequiredIfEmpty(schema) {
  const { required, ...rest } = schema;
  return required?.length ? schema : rest;
}

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5';

export function createProvider({ provider, apiKey, model, baseUrl, timeoutMs }) {
  switch (provider) {
    case 'anthropic':
      return anthropic({ apiKey, model: model || DEFAULT_ANTHROPIC_MODEL, baseUrl: baseUrl || 'https://api.anthropic.com', timeoutMs });
    case 'openai':
      if (!model) throw new Error('A model id is required for OpenAI.');
      return openai({ apiKey, model, baseUrl: baseUrl || 'https://api.openai.com/v1', timeoutMs });
    case 'gemini':
      if (!model) throw new Error('A model id is required for Gemini.');
      return gemini({ apiKey, model, baseUrl: baseUrl || 'https://generativelanguage.googleapis.com', timeoutMs });
    default:
      throw new Error(`Unknown provider "${provider}".`);
  }
}
