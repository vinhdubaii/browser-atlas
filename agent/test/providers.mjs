// Checks request shaping and response parsing of the provider adapters against
// local fake endpoints. It does NOT prove the real APIs accept these requests.
import http from 'node:http';
import { classifyError, createProvider } from '../src/providers.mjs';
import { TOOLS } from '../src/tools.mjs';

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${extra}`}`); };

const KEY = 'sk-super-secret-key-999';
let seen = null;
let reply = { status: 200, body: {} };
const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    seen = { url: req.url, headers: req.headers, body: JSON.parse(data || '{}') };
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const history = [
  { role: 'user', text: 'open the docs' },
  { role: 'assistant', text: 'Opening.', toolCalls: [{ id: 'call_1', name: 'navigate', args: { url: 'https://x.test/' } }],
    raw: { role: 'model', parts: [{ text: 'Opening.' }, { functionCall: { name: 'navigate', args: { url: 'https://x.test/' } }, thoughtSignature: 'SIG123' }] } },
  { role: 'tool', results: [{ id: 'call_1', name: 'navigate', content: 'Navigated.', isError: false }] },
  { role: 'user', text: 'now go back' },
];
const args = { system: 'SYS', history, tools: TOOLS };

try {
  // ---- OpenAI ----------------------------------------------------------
  reply = { status: 200, body: { choices: [{ message: { content: 'ok', tool_calls: [{ id: 'c9', type: 'function', function: { name: 'click', arguments: '{"ref":"4"}' } }] } }] } };
  let out = await createProvider({ provider: 'openai', apiKey: KEY, model: 'm', baseUrl: base }).generate(args);
  check('openai: path, auth header', seen.url === '/chat/completions' && seen.headers.authorization === `Bearer ${KEY}`);
  check('openai: message order', seen.body.messages.map((m) => m.role).join() === 'system,user,assistant,tool,user', seen.body.messages.map((m) => m.role).join());
  check('openai: tool result linked to call id', seen.body.messages[3].tool_call_id === 'call_1' && seen.body.messages[2].tool_calls[0].id === 'call_1');
  check('openai: tools sent as functions', seen.body.tools.length === TOOLS.length && seen.body.tools[0].type === 'function');
  check('openai: parses tool call + text', out.toolCalls[0].name === 'click' && out.toolCalls[0].args.ref === '4' && out.text === 'ok');

  // ---- Anthropic -------------------------------------------------------
  reply = { status: 200, body: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'tu_1', name: 'go_back', input: {} }] } };
  out = await createProvider({ provider: 'anthropic', apiKey: KEY, model: 'm', baseUrl: base }).generate(args);
  check('anthropic: path, headers', seen.url === '/v1/messages' && seen.headers['x-api-key'] === KEY && seen.headers['anthropic-version'] === '2023-06-01');
  check('anthropic: roles alternate (tool result merged with next user turn)', seen.body.messages.map((m) => m.role).join() === 'user,assistant,user', seen.body.messages.map((m) => m.role).join());
  const lastContent = seen.body.messages[2].content;
  check('anthropic: tool_result comes first in the merged user message', lastContent[0].type === 'tool_result' && lastContent[0].tool_use_id === 'call_1' && lastContent[1].type === 'text');
  check('anthropic: system + input_schema', seen.body.system === 'SYS' && seen.body.tools[0].input_schema.type === 'object' && seen.body.max_tokens > 0);
  check('anthropic: parses tool_use', out.toolCalls[0].id === 'tu_1' && out.toolCalls[0].name === 'go_back');

  // ---- Gemini ----------------------------------------------------------
  const candidateParts = [{ text: 'thinking', thought: true }, { text: 'go' }, { functionCall: { name: 'scroll', args: { direction: 'down' } }, thoughtSignature: 'SIG456' }];
  reply = { status: 200, body: { candidates: [{ content: { role: 'model', parts: candidateParts } }] } };
  out = await createProvider({ provider: 'gemini', apiKey: KEY, model: 'models/some-model', baseUrl: base }).generate(args);
  check('gemini: path, key header', seen.url === '/v1beta/models/some-model:generateContent' && seen.headers['x-goog-api-key'] === KEY, seen.url);
  check('gemini: roles alternate', seen.body.contents.map((c) => c.role).join() === 'user,model,user', seen.body.contents.map((c) => c.role).join());
  check('gemini: model turn replayed verbatim with thought signature', JSON.stringify(seen.body.contents[1].parts).includes('SIG123'));
  check('gemini: functionResponse follows, merged with next user text', seen.body.contents[2].parts[0].functionResponse?.name === 'navigate' && seen.body.contents[2].parts[1].text === 'now go back');
  const decls = seen.body.tools[0].functionDeclarations;
  check('gemini: parameterless tools omit parameters', decls.find((d) => d.name === 'go_back').parameters === undefined && decls.find((d) => d.name === 'navigate').parameters);
  check('gemini: parses call, ignores thought text, keeps raw parts', out.toolCalls[0].name === 'scroll' && out.text === 'go' && JSON.stringify(out.raw.parts).includes('SIG456'));

  // ---- Gemini history from elsewhere -----------------------------------
  const foreign = [
    { role: 'user', text: 'go' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'toolu_1', name: 'go_back', args: {} }, { id: 'toolu_2', name: 'go_back', args: {} }] },
    { role: 'tool', results: [{ id: 'toolu_1', name: 'go_back', content: 'ok' }, { id: 'toolu_2', name: 'go_back', content: 'ok' }] },
  ];
  const gem = createProvider({ provider: 'gemini', apiKey: KEY, model: 'some-model', baseUrl: base });
  await gem.generate({ ...args, history: foreign });
  let parts = seen.body.contents[1].parts;
  check('gemini: calls from another provider get the placeholder signature on the first call only',
    parts[0].thoughtSignature === 'skip_thought_signature_validator' && parts[1].thoughtSignature === undefined, JSON.stringify(parts));
  const otherModel = history.map((m) => (m.raw ? { ...m, raw: { ...m.raw, model: 'another-model' } } : m));
  await gem.generate({ ...args, history: otherModel });
  check('gemini: another model\'s signature is not replayed', !JSON.stringify(seen.body).includes('SIG123'));
  const again = await gem.generate(args);
  const second = await createProvider({ provider: 'gemini', apiKey: KEY, model: 'some-model', baseUrl: base }).generate(args);
  check('gemini: call ids stay unique across instances', again.toolCalls[0].id !== second.toolCalls[0].id);

  let attempts = 0;
  const okReply = reply;
  const flaky = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      attempts++;
      const refused = data.includes('SIG123');
      res.writeHead(refused ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(refused ? { error: { message: 'Corrupted thought signature.', status: 'INVALID_ARGUMENT' } } : okReply.body));
    });
  });
  await new Promise((r) => flaky.listen(0, '127.0.0.1', r));
  const retried = await createProvider({ provider: 'gemini', apiKey: KEY, model: 'some-model', baseUrl: `http://127.0.0.1:${flaky.address().port}` }).generate(args);
  check('gemini: a refused signature is retried once without it', attempts === 2 && retried.toolCalls.length === 1, String(attempts));
  flaky.close();

  // ---- error classification --------------------------------------------
  const body = (error) => JSON.stringify({ error });
  const quotaFailure = (quotaId) => ({ code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details.', details: [{ violations: [{ quotaId }] }] });
  const cases = [
    ['gemini per-minute', 429, body(quotaFailure('GenerateRequestsPerMinutePerProjectPerModel-FreeTier')), 'rate'],
    ['gemini per-day', 429, body(quotaFailure('GenerateRequestsPerDayPerProjectPerModel-FreeTier')), 'quota'],
    ['gemini bad key', 400, body({ message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' }), 'auth'],
    ['gemini no credit', 402, body({ message: 'Prepayment credits are depleted.' }), 'quota'],
    ['openai rate', 429, body({ code: 'rate_limit_exceeded', message: 'Rate limit reached for requests per min (RPM).' }), 'rate'],
    ['openai quota', 429, body({ type: 'insufficient_quota', code: 'insufficient_quota', message: 'You exceeded your current quota.' }), 'quota'],
    ['openai credits', 429, body({ code: 'credit_balance_exhausted', message: 'x' }), 'quota'],
    ['openai daily', 429, body({ code: 'rate_limit_exceeded', message: 'Rate limit reached on requests per day (RPD).' }), 'quota'],
    ['anthropic rate', 429, body({ type: 'rate_limit_error', message: 'Number of request tokens has exceeded your per-minute rate limit.' }), 'rate'],
    ['anthropic spend cap', 429, body({ type: 'rate_limit_error', message: 'x', details: { error_code: 'enforced_spend_limit_reached' } }), 'quota'],
    ['anthropic credit', 400, body({ type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' }), 'quota'],
    ['anthropic own limit', 400, body({ type: 'invalid_request_error', message: 'You have reached your specified API usage limits.' }), 'quota'],
    ['anthropic overloaded', 529, body({ type: 'overloaded_error', message: 'Overloaded' }), 'server'],
    ['forbidden', 403, body({ message: 'denied' }), 'denied'],
    ['forbidden by a limit', 403, body({ message: 'Key limit exceeded (daily limit)' }), 'quota'],
    ['bad key 401', 401, body({ message: 'invalid x-api-key' }), 'auth'],
    ['too large for the per-minute budget', 413, body({ message: 'Request too large on tokens per minute (TPM)', code: 'rate_limit_exceeded' }), 'quota'],
    ['too large for the model', 413, body({ message: 'Request too large' }), 'request'],
    ['model without tools', 400, body({ message: 'This model does not support tools.' }), 'config'],
    ['unknown model', 404, body({ message: 'model not found' }), 'config'],
    ['bad request', 400, body({ message: 'max_tokens: must be positive' }), 'request'],
    ['html error page', 502, '<html>bad gateway</html>', 'server'],
  ];
  const wrong = cases.map(([n, s, b, want]) => [n, classifyError(s, b), want]).filter(([, got, want]) => got !== want);
  check(`error classification (${cases.length} cases)`, wrong.length === 0, JSON.stringify(wrong));

  reply = { status: 429, body: { error: { ...quotaFailure('PerMinute'), details: [{ retryDelay: '37s' }] } } };
  let limited;
  await createProvider({ provider: 'openai', apiKey: KEY, model: 'm', baseUrl: base }).generate(args).catch((e) => { limited = e; });
  check('429 is handed to the pool at once, with the retry delay', limited?.kind === 'rate' && limited.retryAfterMs === 37000, JSON.stringify(limited));

  reply = { status: 200, body: { error: { code: 429, message: 'All providers are busy' } } };
  const inside = await createProvider({ provider: 'openai', apiKey: KEY, model: 'm', baseUrl: base }).generate(args).catch((e) => e);
  check('an error inside a 200 response is classified', inside.kind === 'rate', `${inside.kind} ${inside.message}`);

  const silent = http.createServer(() => {});
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  const hung = await createProvider({ provider: 'openai', apiKey: KEY, model: 'm', baseUrl: `http://127.0.0.1:${silent.address().port}`, timeoutMs: 200 })
    .generate({ ...args, signal: new AbortController().signal }).catch((e) => e);
  check('an API that never answers is given up on', hung.kind === 'server' && /no answer/.test(hung.message), `${hung.kind} ${hung.message}`);
  silent.closeAllConnections();
  silent.close();

  // ---- errors never leak the key ---------------------------------------
  reply = { status: 401, body: { error: { message: `Incorrect API key provided: ${KEY}` } } };
  let message = '';
  await createProvider({ provider: 'openai', apiKey: KEY, model: 'm', baseUrl: base }).generate(args).catch((e) => { message = e.message; });
  check('401: hints at the key and does not echo it', /401/.test(message) && /Check the API key/.test(message) && !message.includes(KEY), message);

  let unknown = '';
  try { createProvider({ provider: 'openai', apiKey: KEY, baseUrl: base }); } catch (e) { unknown = e.message; }
  check('openai without a model id is rejected', /model id is required/.test(unknown));
} finally {
  server.close();
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
