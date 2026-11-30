export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Sleep that ends early (resolving false) when the signal aborts. */
export function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true); }, ms);
    const onAbort = () => { clearTimeout(t); resolve(false); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Resolve with the promise, or reject as soon as the signal aborts. The underlying
 * work is not cancelled (Playwright calls have no signal) but the loop stops waiting.
 */
export function raceAbort(promise, signal) {
  promise.catch(() => {}); // avoid an unhandled rejection if we stop waiting
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Stopped'));
    const onAbort = () => reject(new Error('Stopped'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

export function trunc(s, n) {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export function safeJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

/** Remove a secret from text before it is logged or shown. */
export function redact(text, secret) {
  let s = String(text ?? '');
  if (secret && secret.length >= 6) s = s.split(secret).join('***');
  return s;
}

export function errMessage(e) {
  const m = e && typeof e === 'object' && 'message' in e ? e.message : e;
  // Playwright errors carry multi-line call logs; keep the first lines.
  return String(m ?? 'unknown error').split('\n').slice(0, 3).join(' ').trim();
}
