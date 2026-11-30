// Failover rules of the API pool, with fake providers and a fake clock.
import { apiLabel, COOLDOWN, createPool } from '../src/pool.mjs';
import { ProviderError } from '../src/providers.mjs';
import { redact } from '../src/util.mjs';

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${extra}`}`); };

/**
 * Pool over fake APIs. `script[i]` lists what API i does on each call: 'ok', or an
 * error kind (optionally [kind, retryAfterMs]). The last entry repeats.
 */
function setup(...script) {
  let time = 1_000_000;
  const calls = [];
  const events = [];
  const slept = [];
  const members = script.map((steps, i) => {
    let n = 0;
    return {
      label: `#${i + 1}`,
      provider: {
        async generate() {
          calls.push(i + 1);
          const step = steps[Math.min(n++, steps.length - 1)];
          if (step === 'ok') return { text: `from ${i + 1}`, toolCalls: [] };
          if (step === 'bug') throw new TypeError('bug');
          const [kind, retryAfterMs] = [step].flat();
          throw new ProviderError(`boom ${kind}`, { kind, retryAfterMs });
        },
      },
    };
  });
  const pool = createPool(members, {
    onEvent: (e) => events.push(e),
    now: () => time,
    sleep: async (ms) => { slept.push(ms); time += ms; return true; },
  });
  const ask = async () => {
    calls.length = 0;
    try { return (await pool.generate({})).text; } catch (e) { return e; }
  };
  return { ask, calls, events, slept, advance: (ms) => { time += ms; } };
}

// priority and recovery
let t = setup(['ok'], ['ok']);
check('uses the top API while it works', (await t.ask()) === 'from 1' && (await t.ask()) === 'from 1' && t.events.length === 0);

t = setup([['rate', 30_000], 'ok'], ['ok']);
check('rate limit: switches to the next API at once', (await t.ask()) === 'from 2' && t.calls.join() === '1,2' && t.slept.length === 0);
t.advance(10_000);
check('rate limit: stays on the next API while the top one cools down', (await t.ask()) === 'from 2' && t.calls.join() === '2');
t.advance(21_000);
check('rate limit: goes back to the top API after the delay', (await t.ask()) === 'from 1' && t.calls.join() === '1');
check('events: failed, using #2, back to #1', t.events.map((e) => `${e.type}:${e.label}:${e.back ?? ''}`).join() === 'failed:#1:,using:#2:false,using:#1:true', JSON.stringify(t.events));

t = setup(['quota', 'ok'], ['ok']);
await t.ask();
t.advance(COOLDOWN.quota - 1000);
check('quota: not retried before the re-check time', (await t.ask()) === 'from 2' && t.calls.join() === '2');
t.advance(2000);
check('quota: re-checked later and takes over again', (await t.ask()) === 'from 1');

for (const kind of ['auth', 'config']) {
  t = setup([kind, 'ok'], ['ok']);
  await t.ask();
  t.advance(24 * 3600_000);
  check(`${kind}: dropped for the rest of the session`, (await t.ask()) === 'from 2' && t.calls.join() === '2');
}

t = setup(['denied', 'ok'], ['ok']);
await t.ask();
t.advance(COOLDOWN.denied + 1);
check('access denied: switches, but is checked again later', (await t.ask()) === 'from 1');

t = setup(['server', 'ok'], ['quota'], ['ok']);
check('walks down the list until one answers', (await t.ask()) === 'from 3' && t.calls.join() === '1,2,3');
t.advance(COOLDOWN.server + 1);
check('server trouble: top API is back after a short pause', (await t.ask()) === 'from 1');

// errors that must not switch
t = setup(['request'], ['ok']);
let e = await t.ask();
check('a bad request does not switch APIs', e.kind === 'request' && t.calls.join() === '1' && /^#1: boom/.test(e.message), e.message);
t = setup(['bug'], ['ok']);
check('a programming error does not switch APIs', (await t.ask()) instanceof TypeError && t.calls.join() === '1');

// nothing left
t = setup(['quota'], ['auth']);
e = await t.ask();
check('all unavailable: one error naming every API', /#1: Out of quota/.test(e.message) && /#2: Key rejected/.test(e.message), e.message);
check('all unavailable: no waiting, one attempt each', t.slept.length === 0 && t.calls.join() === '1,2');
e = await t.ask();
check('next request re-checks cooling APIs but not rejected ones', t.calls.join() === '1' && e instanceof ProviderError);

t = setup(['auth']);
e = await t.ask();
check('single API: its own error is reported', e.message === 'boom auth');
check('single rejected API: later requests fail without calling it', (await t.ask()).message === 'boom auth' && t.calls.length === 0);

// waiting for short rate limits
t = setup([['rate', 40_000], 'ok'], [['rate', 5_000], 'ok']);
check('all rate limited: waits for the first to recover', (await t.ask()) === 'from 2' && t.slept.join() === '5000' && t.calls.join() === '1,2,2', `${t.slept} ${t.calls}`);

t = setup([['rate', 2_000], 'ok']);
check('single API: waits out a short rate limit', (await t.ask()) === 'from 1' && t.slept.join() === '2000');

t = setup(['rate']);
e = await t.ask();
check('waiting is bounded', e.kind === 'rate' && t.slept.length === 3 && t.calls.length === 4, `${t.slept} ${t.calls.length}`);
check('delay doubles when none is given, up to the maximum', t.slept.join() === `${COOLDOWN.rate},${COOLDOWN.rate * 2},${COOLDOWN.rateMax}`, t.slept.join());

t = setup([['rate', 3600_000]]);
e = await t.ask();
check('a long rate limit is not waited for', e.kind === 'rate' && t.slept.length === 0);

// stop
{
  const controller = new AbortController();
  const pool = createPool([{ label: '#1', provider: { generate: async () => { throw new ProviderError('x', { kind: 'rate', retryAfterMs: 60_000 }); } } }]);
  setTimeout(() => controller.abort('stop'), 50);
  const t0 = Date.now();
  const err = await pool.generate({ signal: controller.signal }).catch((x) => x);
  check('Stop interrupts the wait', err.message === 'aborted' && Date.now() - t0 < 2000, err.message);
}

// labels and redaction
check('label shows position, provider, model and the key tail only', apiLabel({ provider: 'gemini', model: 'm', apiKey: 'AIzaSECRETwxyz' }, 1) === '#2 gemini m ••••wxyz');
check('redact removes every key', redact('aaaaaa11 and bbbbbb22', ['aaaaaa11', 'bbbbbb22']) === '*** and ***');

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
