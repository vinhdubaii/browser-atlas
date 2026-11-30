// Checks request shaping and response parsing of the provider adapters against
// local fake endpoints. It does NOT prove the real APIs accept these requests.
import http from 'node:http';
import { createProvider } from '../src/providers.mjs';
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
