// Agent process entry point. Started by the Tauri backend (src-tauri/src/agent.rs).
// Speaks newline-delimited JSON on stdin/stdout. The API key arrives in the first
// `start` message and is never written to argv, the environment or the logs.

import readline from 'node:readline';
import { Agent } from './src/agent.mjs';
import { BrowserDriver } from './src/browser.mjs';
import {
  answerConfirm, chat, denyAllConfirms, logAction, setState,
} from './src/protocol.mjs';
import { createProvider } from './src/providers.mjs';
import { errMessage, redact } from './src/util.mjs';

// stdout is the protocol channel; make stray console output harmless.
console.log = console.info = console.warn = (...a) => console.error(...a);

let secret = '';
let session = null; // { agent, config }
let run = null; // { controller, timer } while a request is running
let queue = Promise.resolve();

const safe = (e) => redact(errMessage(e), secret);

async function start(cfg) {
  denyAllConfirms();
  run?.controller.abort('stop');
  session = null;
  secret = String(cfg.apiKey ?? '');

  const config = {
    targetUrl: String(cfg.targetUrl),
    maxSteps: Math.max(1, Math.min(Number(cfg.maxSteps) || 40, 500)),
    maxMinutes: Math.max(1, Math.min(Number(cfg.maxMinutes) || 10, 120)),
  };

  let provider;
  if (cfg.provider === 'mock') {
    // Test hook for agent/test/run.mjs only; refused unless explicitly enabled.
    if (process.env.AGENT_ALLOW_MOCK !== '1') throw new Error('Unknown provider "mock".');
    provider = (await import('./test/mock-provider.mjs')).createMockProvider();
  } else {
    provider = createProvider({ provider: cfg.provider, apiKey: secret, model: cfg.model, baseUrl: cfg.baseUrl });
  }

  const driver = new BrowserDriver({ cdpPort: Number(cfg.cdpPort), targetUrl: config.targetUrl });

  const connectId = logAction('connect', `browser over CDP (port ${cfg.cdpPort})`, 'pending');
  await driver.connect();
  logAction('connect', `browser over CDP (port ${cfg.cdpPort})`, 'success', { id: connectId });

  const navId = logAction('navigate', config.targetUrl, 'pending');
  try {
    const result = await driver.navigate(config.targetUrl);
    logAction('navigate', config.targetUrl, 'success', { id: navId, detail: result });
  } catch (e) {
    logAction('navigate', config.targetUrl, 'failure', { id: navId, detail: safe(e) });
    chat('system', `Could not open the target URL: ${safe(e)}`);
  }

  session = { agent: new Agent({ driver, provider, config }), config };
  setState('ready');
}

async function prompt(text) {
  if (!session) {
    chat('system', 'No active session.');
    setState('error');
    return;
  }
  if (run) {
    chat('system', 'The agent is busy. Press Stop first.');
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('timeout'), session.config.maxMinutes * 60_000);
  run = { controller, timer };
  setState('running');
  let outcome = 'error';
  try {
    outcome = await session.agent.run(text, controller.signal);
  } catch (e) {
    logAction('agent', 'unexpected error', 'failure', { detail: safe(e) });
    chat('system', `Unexpected error: ${safe(e)}`);
  } finally {
    clearTimeout(timer);
    denyAllConfirms();
    run = null;
  }
  setState(outcome === 'error' ? 'error' : outcome === 'stopped' || outcome === 'timeout' ? 'stopped' : 'idle');
}

function handle(msg) {
  switch (msg?.type) {
    case 'start':
      queue = queue
        .then(() => start(msg.config ?? {}))
        .catch((e) => {
          logAction('connect', 'session', 'failure', { detail: safe(e) });
          chat('system', `Could not start the session: ${safe(e)}`);
          setState('error');
        });
      break;
    case 'prompt':
      queue = queue.then(() => prompt(String(msg.text ?? ''))).catch(() => {});
      break;
    case 'confirm_response':
      answerConfirm(String(msg.id), msg.approved === true);
      break;
    case 'stop':
      run?.controller.abort('stop');
      denyAllConfirms();
      break;
    default:
      break;
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    handle(JSON.parse(line));
  } catch (e) {
    console.error(`bad message: ${safe(e)}`);
  }
});
// The backend closes our stdin when the session ends or the app exits.
rl.on('close', () => process.exit(0));

process.on('unhandledRejection', (e) => console.error(`unhandled rejection: ${safe(e)}`));
process.on('uncaughtException', (e) => {
  console.error(`uncaught exception: ${safe(e)}`);
  process.exit(1);
});
