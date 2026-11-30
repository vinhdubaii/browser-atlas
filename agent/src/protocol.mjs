// Newline-delimited JSON over stdio with the Rust backend.
// stdout is reserved for protocol messages; diagnostics go to stderr.
//
//   agent -> backend: log | chat | state | confirm
//   backend -> agent: start | prompt | confirm_response | stop   (handled in index.mjs)

const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

let seq = 0;
export const newId = (prefix = 'x') => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;

/**
 * One action-log entry. Re-sending the same `id` updates the entry in the panel
 * (pending -> success | failure | blocked).
 */
export function logAction(action, target, status, { id = newId('a'), detail } = {}) {
  write({ type: 'log', id, action, target: String(target ?? ''), status, detail });
  return id;
}

export const chat = (role, text) => write({ type: 'chat', role, text });
export const setState = (state, message) => write({ type: 'state', state, message });

const pending = new Map();

/** Ask the user to approve a risky action. Resolves false on deny, timeout or abort. */
export function askConfirm({ action, target, reason, signal, timeoutMs = 120_000 }) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const id = newId('c');
    const finish = (value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      pending.delete(id);
      resolve(value);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.set(id, finish);
    write({ type: 'confirm', id, action, target, reason });
  });
}

export function answerConfirm(id, approved) {
  pending.get(id)?.(approved === true);
}

export function denyAllConfirms() {
  for (const finish of [...pending.values()]) finish(false);
}
