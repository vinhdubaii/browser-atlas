// End-to-end test of the agent process against a real Chromium over CDP.
// Plays the role of the Rust backend (stdio protocol) with a scripted mock model.
//
//   node test/run.mjs            (needs Chrome/Chromium; set CHROME=/path if not on PATH)

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startSite } from './site-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'index.mjs');

function findChrome() {
  const cands = [process.env.CHROME, 'google-chrome', 'chromium', 'chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
  for (const c of cands) {
    if (path.isAbsolute(c) ? fs.existsSync(c) : spawnSync(process.platform === 'win32' ? 'where' : 'which', [c]).status === 0) return c;
  }
  return null;
}

const chromePath = findChrome();
if (!chromePath) { console.log('SKIP: no Chrome/Chromium found (set CHROME).'); process.exit(0); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${extra}`}`); };

// ---- infrastructure ------------------------------------------------------
const site = await startSite();
process.env.TEST_SITE_PORT = String(site.port);
const cdpPort = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-test-'));
const chrome = spawn(chromePath, [
  '--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  '--no-sandbox', '--disable-gpu', '--no-first-run', 'about:blank',
], { stdio: 'ignore' });

function startAgent(extra = {}) {
  const proc = spawn('node', [entry], {
    env: { ...process.env, AGENT_ALLOW_MOCK: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const msgs = [];
  const waiters = [];
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch { m = { type: 'raw', line }; }
    msgs.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  proc.stderr.on('data', (d) => { if (process.env.VERBOSE) process.stderr.write(d); });
  const send = (o) => proc.stdin.write(`${JSON.stringify(o)}\n`);
  const waitFor = (pred, ms = 20000) => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error('timeout waiting for message')); }, ms);
    });
  };
  const config = {
    apis: [{ provider: 'mock', apiKey: 'sk-test-secret-123456' }], targetUrl: `http://127.0.0.1:${site.port}/`,
    cdpPort, maxSteps: 40, maxMinutes: 5, ...extra,
  };
  send({ type: 'start', config });
  return { proc, msgs, send, waitFor, config, mark: () => msgs.length };
}

/** Send a prompt and wait for the agent to go idle/stopped/error again. */
async function ask(a, text, { onConfirm } = {}) {
  const from = a.mark();
  const confirmations = [];
  const onMsg = setInterval(() => {
    for (const m of a.msgs.slice(from)) {
      if (m.type === 'confirm' && !confirmations.includes(m.id)) {
        confirmations.push(m.id);
        a.send({ type: 'confirm_response', id: m.id, approved: onConfirm ? onConfirm(m) : false });
      }
    }
  }, 50);
  a.send({ type: 'prompt', text });
  const end = await a.waitFor((m) => m.type === 'state' && ['idle', 'stopped', 'error'].includes(m.state) && a.msgs.indexOf(m) >= from, 60000);
  clearInterval(onMsg);
  return { slice: a.msgs.slice(from), end, confirmations };
}

const logs = (slice, action) => slice.filter((m) => m.type === 'log' && (!action || m.action === action));
const finalById = (slice, action) => {
  const byId = new Map();
  for (const m of logs(slice, action)) byId.set(m.id, m);
  return [...byId.values()];
};

/** OpenAI-compatible endpoint: the first key runs out after one reply. */
async function startFakeLlm() {
  const calls = [];
  let firstKeyReplies = 1;
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const key = String(req.headers.authorization).replace('Bearer ', '');
      const messages = JSON.parse(data).messages;
      calls.push({ key, roles: messages.map((m) => m.role).join() });
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (key.endsWith('1111') && firstKeyReplies-- <= 0) {
        // The error text echoes the key, as some servers do.
        return reply(429, { error: { code: 'insufficient_quota', message: `Quota used up for ${key}` } });
      }
      // Script: look at the links, then (second key) pause once, then finish.
      const [name, args] = [['get_links', {}], null, ['wait', { ms: 10 }], ['done', { result: 'fake task done' }]][calls.length - 1] ?? ['done', {}];
      return reply(200, { choices: [{ message: { content: null, tool_calls: [{ id: `f${calls.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { calls, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

try {
  // ---- scenario 1: connect + crawl -----------------------------------------
  const a = startAgent();
  await a.waitFor((m) => m.type === 'state' && m.state === 'ready');
  check('connects over CDP and reaches ready', true);
  const conn = logs(a.msgs, 'connect');
  check('connect logged pending then success with the same id', conn[0]?.status === 'pending' && conn.at(-1)?.status === 'success' && conn[0].id === conn.at(-1).id);

  let r = await ask(a, 'crawl');
  const clicks = finalById(r.slice, 'click');
  check('crawl: clicked several links, all succeeded', clicks.length >= 5 && clicks.every((c) => c.status === 'success'), JSON.stringify(clicks.map((c) => [c.target, c.status])));
  const visitedTargets = clicks.map((c) => c.detail).join(' ');
  check('crawl: reached /c through the chain', /\/c\b/.test(visitedTargets), visitedTargets);
  check('crawl: no link visited twice', new Set(clicks.map((c) => c.detail)).size === clicks.length, JSON.stringify(clicks.map((c) => c.detail)));
  check('crawl: target=_blank link stayed in the same tab', /\/blank/.test(visitedTargets));
  check('crawl: finished with done and a chat message', r.slice.some((m) => m.type === 'chat' && /crawl complete/.test(m.text)) && r.end.state === 'idle');
  check('crawl: external and mailto links were not followed', !r.slice.some((m) => m.type === 'confirm'));
  check('every action was logged pending then finished', finalById(r.slice).every((m) => m.status !== 'pending'));

  // ---- scenario 2: risky click denied, then approved ------------------------
  r = await ask(a, 'delete', { onConfirm: () => false });
  const asked = r.slice.find((m) => m.type === 'confirm');
  check('risky click: confirmation requested', asked?.action === 'click' && /delete/i.test(asked.reason), JSON.stringify(asked));
  check('risky click: denial blocks the click', finalById(r.slice, 'click').some((c) => c.status === 'blocked') && !site.hits.includes('delete'), JSON.stringify(site.hits));

  r = await ask(a, 'delete', { onConfirm: () => true });
  await sleep(300);
  check('risky click: approval lets it through', finalById(r.slice, 'click').some((c) => c.status === 'success') && site.hits.includes('delete'), JSON.stringify(site.hits));

  // ---- scenario 3: navigation guards ---------------------------------------
  r = await ask(a, 'offsite', { onConfirm: () => false });
  check('off-site navigate asks first and respects denial', r.slice.some((m) => m.type === 'confirm' && m.action === 'navigate') && finalById(r.slice, 'navigate').some((n) => n.status === 'blocked'));
  r = await ask(a, 'badscheme');
  check('file:// is refused without even asking', !r.slice.some((m) => m.type === 'confirm') && finalById(r.slice, 'navigate').some((n) => n.status === 'blocked'));

  // ---- scenario 4: stale refs and typing ------------------------------------
  r = await ask(a, 'stale');
  check('stale ref is rejected, not clicked', finalById(r.slice, 'click').some((c) => c.status === 'failure' && /stale|no longer/i.test(c.detail)), JSON.stringify(finalById(r.slice, 'click')));
  r = await ask(a, 'search');
  check('type + Enter submits the form', finalById(r.slice, 'type').some((t) => t.status === 'success' && /search\?q=hello/.test(t.detail)), JSON.stringify(finalById(r.slice, 'type')));


  // ---- scenario 4b: custom (span) controls --------------------------------------
  r = await ask(a, 'quiz');
  const quizReads = finalById(r.slice, 'read_dom');
  const quizClicks = finalById(r.slice, 'click');
  const quizDom = String(r.slice.filter((m) => m.type === 'log' && m.action === 'read_dom').map((m) => m.detail).join(''));
  await sleep(300);
  check('span controls: Đ/S buttons are listed (role clickable) despite 160 links above them',
    quizClicks.length === 2 && quizClicks.every((c) => c.status === 'success'), JSON.stringify(quizClicks.map((c) => [c.target, c.status, c.detail])));
  check('span controls: the right rows were chosen via the "in:" context',
    site.hits.includes('quiz-b-Đ') && site.hits.includes('quiz-d-S') && !site.hits.some((h) => /^quiz-[ac]-/.test(h)), JSON.stringify(site.hits));
  check('click result reports the visible change (class / colour), not just "Clicked"',
    quizClicks.every((c) => /changed: .*(class \+on|background)/.test(c.detail)), JSON.stringify(quizClicks.map((c) => c.detail)));
  check('quiz read_dom is not empty', quizReads.length === 1 && quizReads[0].status === 'success', quizDom.slice(0, 200));

  r = await ask(a, 'quiz-submit', { onConfirm: () => false });
  check('Vietnamese "Nộp bài" asks for approval before clicking', r.slice.some((m) => m.type === 'confirm' && /nộp bài/i.test(m.reason)) && !site.hits.includes('submit-exam'), JSON.stringify(site.hits));

  r = await ask(a, 'group');
  await sleep(300);
  check('button group: children are targets, not the pointer container', site.hits.includes('seg-Hard'), JSON.stringify(site.hits));

  r = await ask(a, 'deep');
  await sleep(300);
  const deepClicks = finalById(r.slice, 'click');
  check('deep read_dom finds a control that only has a JS listener', site.hits.includes('listener-opened') && deepClicks.some((c) => c.status === 'success'), JSON.stringify([site.hits, deepClicks.map((c) => c.detail)]));
  check('listener-only click reports the page change', deepClicks.some((c) => /changed: .*page content changed/.test(c.detail)), JSON.stringify(deepClicks.map((c) => c.detail)));

  // ---- scenario 5: stop ------------------------------------------------------
  const from = a.mark();
  a.send({ type: 'prompt', text: 'wait' });
  await a.waitFor((m) => m.type === 'state' && m.state === 'running' && a.msgs.indexOf(m) >= from);
  await sleep(400);
  const t0 = Date.now();
  a.send({ type: 'stop' });
  const stopped = await a.waitFor((m) => m.type === 'state' && m.state === 'stopped' && a.msgs.indexOf(m) >= from, 5000).catch(() => null);
  check('stop ends a running request quickly', !!stopped && Date.now() - t0 < 2500, `${Date.now() - t0}ms`);

  // ---- scenario 6: secrets never leak -----------------------------------------
  check('API key never appears in any message', !JSON.stringify(a.msgs).includes(a.config.apis[0].apiKey));
  check('stdout carried only protocol JSON', a.msgs.every((m) => m.type !== 'raw'));

  a.proc.kill();

  // ---- scenario 7: step limit (separate session) -------------------------------
  const b = startAgent({ maxSteps: 3 });
  await b.waitFor((m) => m.type === 'state' && m.state === 'ready');
  r = await ask(b, 'loop');
  check('step limit stops the loop', r.slice.some((m) => m.type === 'chat' && /step limit/i.test(m.text)) && finalById(r.slice, 'get_links').length === 3, `${finalById(r.slice, 'get_links').length} get_links`);
  b.proc.kill();

  // ---- scenario 7b: failover between real adapters, in the middle of a task -----
  const llm = await startFakeLlm();
  const keys = ['sk-first-key-aaaa1111', 'sk-second-key-bbbb2222'];
  const d = startAgent({
    apis: keys.map((apiKey) => ({ provider: 'openai', apiKey, model: 'fake-model', baseUrl: llm.url })),
  });
  await d.waitFor((m) => m.type === 'state' && m.state === 'ready');
  r = await ask(d, 'look around');
  const used = llm.calls.map((c) => c.key.slice(-4)).join();
  check('failover: second API takes over when the first runs out', used === '1111,1111,2222,2222' && r.end.state === 'idle', `${used} ${r.end.state}`);
  check('failover: the task continued without repeating the action', finalById(r.slice, 'get_links').length === 1 && r.slice.some((m) => m.type === 'chat' && /fake task done/.test(m.text)));
  check('failover: the second API received the earlier tool result', llm.calls[2]?.roles === 'system,user,assistant,tool', llm.calls[2]?.roles);
  check('failover: the switch is reported to the panel', finalById(r.slice, 'api').some((l) => l.status === 'failure' && /#1 openai fake-model ••••1111/.test(l.target)) && r.slice.some((m) => m.type === 'chat' && /Now using API #2/.test(m.text)));
  check('failover: no key appears in any message', keys.every((k) => !JSON.stringify(d.msgs).includes(k)));
  d.proc.kill();
  await llm.close();

  // ---- scenario 8: stdin close ends the process ---------------------------------
  const c = startAgent();
  await c.waitFor((m) => m.type === 'state' && m.state === 'ready');
  const exited = new Promise((res) => c.proc.on('exit', res));
  c.proc.stdin.end();
  const code = await Promise.race([exited, sleep(3000).then(() => 'still running')]);
  check('agent exits when the backend closes stdin', code === 0, String(code));
} catch (e) {
  console.log(`FAIL  test run crashed: ${e.stack || e}`);
  results.push(false);
} finally {
  chrome.kill();
  await site.close();
  await sleep(500);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
