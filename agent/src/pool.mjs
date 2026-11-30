// Several APIs behind the same interface as a single provider.
//
// Priority is the list order. Every request starts at the top, so an API that has
// recovered takes over again by itself. The conversation history lives in the agent,
// not here: a request that fails on one API is simply sent again to the next one,
// and no browser action is repeated.

import { DEFAULT_ANTHROPIC_MODEL, ProviderError } from './providers.mjs';
import { sleepAbortable, trunc } from './util.mjs';

export const COOLDOWN = {
  rate: 20_000, // when the provider gives no retry delay; doubles up to rateMax
  rateMax: 60_000,
  quota: 15 * 60_000, // then one request checks whether the quota is back
  denied: 15 * 60_000,
  server: 30_000,
};
/** If every API is rate limited, wait at most this long for the first to recover... */
const MAX_WAIT_MS = 65_000;
/** ...and only this many times per request. */
const MAX_WAITS = 3;

const REASON = {
  rate: 'Rate limited',
  quota: 'Out of quota or credit',
  auth: 'Key rejected',
  denied: 'Access denied',
  config: 'Model or endpoint unusable',
  server: 'Server or network problem',
};

/** "#2 gemini some-model ••••c3d4": enough to tell identical entries apart. */
export function apiLabel({ provider, model, apiKey }, index) {
  const name = model || (provider === 'anthropic' ? DEFAULT_ANTHROPIC_MODEL : '');
  const tail = String(apiKey ?? '').length >= 8 ? `••••${String(apiKey).slice(-4)}` : '';
  return [`#${index + 1}`, provider, name, tail].filter(Boolean).join(' ');
}

const duration = (ms) => (ms < 90_000 ? `${Math.ceil(ms / 1000)}s` : `${Math.ceil(ms / 60_000)} min`);

/**
 * @param members [{ label, provider }] in priority order
 * @param onEvent receives { type: 'failed' | 'waiting' | 'using', ... }
 */
export function createPool(members, { onEvent = () => {}, now = Date.now, sleep = sleepAbortable } = {}) {
  const state = members.map(() => ({ dead: false, until: 0, strikes: 0, error: null }));
  let active = 0; // index that served the latest successful request

  function markFailed(i, error) {
    const s = state[i];
    s.error = error;
    let detail = `${REASON[error.kind]}. ${error.message}`;
    if (error.kind === 'auth' || error.kind === 'config') {
      s.dead = true;
      if (members.length > 1) detail += ' Not used again in this session.';
    } else {
      s.strikes += 1;
      const asked = error.retryAfterMs ?? 0;
      const ms = error.kind === 'rate'
        ? Math.max(1000, asked || Math.min(COOLDOWN.rate * 2 ** (s.strikes - 1), COOLDOWN.rateMax))
        : Math.max(COOLDOWN[error.kind], asked);
      s.until = now() + ms;
      if (members.length > 1) detail += ` Will be tried again after ${duration(ms)}.`;
    }
    onEvent({ type: 'failed', index: i, label: members[i].label, kind: error.kind, detail });
  }

  function exhausted() {
    if (members.length === 1) return state[0].error;
    const lines = members.map((m, i) => {
      const e = state[i].error;
      return `${m.label}: ${e ? `${REASON[e.kind]} (${trunc(e.message, 160)})` : 'unavailable'}`;
    });
    return new ProviderError(`No API in this profile can answer right now.\n${lines.join('\n')}`, { kind: 'quota' });
  }

  return {
    async generate(args) {
      const { signal } = args;
      const tried = new Set(); // each API gets one attempt per request, plus rate-limit waits
      let waits = 0;

      for (;;) {
        if (signal?.aborted) throw new Error('aborted');
        const untried = (s, i) => !s.dead && !tried.has(i);
        let i = state.findIndex((s, k) => untried(s, k) && s.until <= now());

        if (i < 0 && waits < MAX_WAITS) {
          // Nothing is free. A short rate limit is worth waiting for.
          const soonest = state
            .map((s, k) => ({ s, k }))
            .filter(({ s }) => !s.dead && s.error?.kind === 'rate' && s.until - now() <= MAX_WAIT_MS)
            .sort((a, b) => a.s.until - b.s.until)[0];
          if (soonest) {
            waits++;
            const ms = Math.max(0, soonest.s.until - now());
            if (ms > 0) {
              onEvent({ type: 'waiting', ms });
              if (!(await sleep(ms, signal))) throw new Error('aborted');
            }
            tried.delete(soonest.k);
            soonest.s.until = 0;
            continue;
          }
        }
        // Last resort: check APIs still cooling down (their quota may be back).
        if (i < 0) i = state.findIndex(untried);
        if (i < 0) throw exhausted();

        tried.add(i);
        try {
          const out = await members[i].provider.generate(args);
          Object.assign(state[i], { until: 0, strikes: 0, error: null });
          if (i !== active) {
            onEvent({ type: 'using', index: i, label: members[i].label, back: i < active });
            active = i;
          }
          return out;
        } catch (e) {
          if (signal?.aborted || !(e instanceof ProviderError)) throw e;
          if (e.kind === 'request') {
            if (members.length > 1) e.message = `${members[i].label}: ${e.message}`;
            throw e;
          }
          markFailed(i, e);
        }
      }
    },
  };
}
