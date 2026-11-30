import "./style.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// ---------------------------------------------------------------------------
// Types (mirror src-tauri/src/agent.rs)
// ---------------------------------------------------------------------------

type Status = "pending" | "success" | "failure" | "blocked" | "info";
type AgentState =
  | "setup" | "connecting" | "ready" | "running" | "idle" | "stopped" | "error" | "exited";

interface ActionEvent {
  id: string | null;
  timestamp: number;
  action: string;
  target: string;
  status: Status;
  detail: string | null;
}
interface ChatEvent { role: "user" | "assistant" | "system"; text: string; timestamp: number }
interface StateEvent { state: AgentState; message: string | null; timestamp: number }
interface ConfirmEvent { id: string; action: string; target: string; reason: string }

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
}

const setupForm = $<HTMLFormElement>("setup");
const sessionEl = $<HTMLElement>("session");
const providerEl = $<HTMLSelectElement>("provider");
const apiKeyEl = $<HTMLInputElement>("api-key");
const targetUrlEl = $<HTMLInputElement>("target-url");
const modelEl = $<HTMLInputElement>("model");
const baseUrlEl = $<HTMLInputElement>("base-url");
const maxStepsEl = $<HTMLInputElement>("max-steps");
const maxMinutesEl = $<HTMLInputElement>("max-minutes");
const setupErrorEl = $<HTMLElement>("setup-error");
const startBtn = $<HTMLButtonElement>("btn-start");
const stateEl = $<HTMLElement>("state");
const stopBtn = $<HTMLButtonElement>("btn-stop");
const settingsBtn = $<HTMLButtonElement>("btn-settings");
const chatEl = $<HTMLElement>("chat");
const logEl = $<HTMLElement>("log");
const logCountEl = $<HTMLElement>("log-count");
const clearLogBtn = $<HTMLButtonElement>("btn-clear-log");
const confirmEl = $<HTMLElement>("confirm");
const confirmWhatEl = $<HTMLElement>("confirm-what");
const confirmWhyEl = $<HTMLElement>("confirm-why");
const approveBtn = $<HTMLButtonElement>("btn-approve");
const denyBtn = $<HTMLButtonElement>("btn-deny");
const promptForm = $<HTMLFormElement>("prompt-form");
const promptEl = $<HTMLTextAreaElement>("prompt");
const sendBtn = $<HTMLButtonElement>("btn-send");

// Everything below renders with textContent only. Log targets and details contain
// text taken from arbitrary web pages and must never be parsed as HTML.

// ---------------------------------------------------------------------------
// Settings (non-secret fields are remembered; the API key never is)
// ---------------------------------------------------------------------------

const STORE = "agent-panel.settings.v1";
const DEFAULT_MODEL: Record<string, string> = { anthropic: "claude-sonnet-5-5", openai: "", gemini: "" };
const MODEL_HINT: Record<string, string> = {
  anthropic: "claude-sonnet-5-5",
  openai: "required: a tool-calling model id from your OpenAI account",
  gemini: "required: a function-calling model id from Google AI Studio",
};

interface Saved { provider: string; targetUrl: string; model: string; baseUrl: string; maxSteps: string; maxMinutes: string }

function loadSettings(): void {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? "null") as Partial<Saved> | null;
    if (s) {
      if (s.provider) providerEl.value = s.provider;
      targetUrlEl.value = s.targetUrl ?? "";
      modelEl.value = s.model ?? "";
      baseUrlEl.value = s.baseUrl ?? "";
      if (s.maxSteps) maxStepsEl.value = s.maxSteps;
      if (s.maxMinutes) maxMinutesEl.value = s.maxMinutes;
    }
  } catch { /* ignore corrupt storage */ }
  applyProviderDefaults();
}

function saveSettings(): void {
  const s: Saved = {
    provider: providerEl.value, targetUrl: targetUrlEl.value, model: modelEl.value,
    baseUrl: baseUrlEl.value, maxSteps: maxStepsEl.value, maxMinutes: maxMinutesEl.value,
  };
  try { localStorage.setItem(STORE, JSON.stringify(s)); } catch { /* ignore */ }
}

function applyProviderDefaults(): void {
  modelEl.placeholder = MODEL_HINT[providerEl.value] ?? "";
  if (!modelEl.value) modelEl.value = DEFAULT_MODEL[providerEl.value] ?? "";
}

providerEl.addEventListener("change", () => {
  // Swap the model only if it still holds another provider's default.
  if (Object.values(DEFAULT_MODEL).includes(modelEl.value)) modelEl.value = "";
  applyProviderDefaults();
});

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const LABEL: Record<AgentState, string> = {
  setup: "Setup", connecting: "Connecting…", ready: "Ready", running: "Running",
  idle: "Idle", stopped: "Stopped", error: "Error", exited: "Agent exited",
};

function setState(state: AgentState): void {
  stateEl.dataset.state = state;
  stateEl.textContent = LABEL[state] ?? state;
  const inSession = state !== "setup";
  const running = state === "running" || state === "connecting";
  const canSend = state === "ready" || state === "idle" || state === "stopped" || state === "error";
  setupForm.hidden = inSession;
  sessionEl.hidden = !inSession;
  stopBtn.hidden = !running;
  settingsBtn.hidden = !inSession;
  sendBtn.disabled = !canSend;
  promptEl.disabled = !canSend;
  if (!running) hideConfirm();
  if (canSend && !sessionEl.hidden) promptEl.focus();
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

function addChat(role: ChatEvent["role"], text: string): void {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  el.textContent = text;
  const stick = nearBottom(chatEl);
  chatEl.append(el);
  if (stick) chatEl.scrollTop = chatEl.scrollHeight;
}

function nearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 48;
}

// ---------------------------------------------------------------------------
// Action log (entries with the same id update in place: pending -> done)
// ---------------------------------------------------------------------------

interface Row { el: HTMLElement; time: HTMLElement; main: HTMLElement; action: HTMLElement; target: HTMLElement; detail: HTMLElement; dur: HTMLElement; started: number }
const rows = new Map<string, Row>();
const MAX_ROWS = 2000;
let anon = 0;
let count = 0;

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function makeRow(started: number): Row {
  const el = document.createElement("div");
  const time = document.createElement("span");
  const dot = document.createElement("span");
  const main = document.createElement("span");
  const action = document.createElement("span");
  const target = document.createElement("span");
  const dur = document.createElement("span");
  const detail = document.createElement("span");
  time.className = "time";
  dot.className = "dot";
  main.className = "main";
  action.className = "action";
  target.className = "target";
  dur.className = "dur";
  detail.className = "detail";
  detail.hidden = true;
  main.append(action, target, dur, detail);
  el.append(time, dot, main);
  time.textContent = clock.format(started);
  return { el, time, main, action, target, detail, dur, started };
}

function upsertLog(e: ActionEvent): void {
  const key = e.id ?? `anon-${anon++}`;
  let row = rows.get(key);
  const stick = nearBottom(logEl);
  if (!row) {
    row = makeRow(e.timestamp);
    rows.set(key, row);
    logEl.append(row.el);
    count++;
    logCountEl.textContent = String(count);
    if (rows.size > MAX_ROWS) {
      const [oldKey, oldRow] = rows.entries().next().value as [string, Row];
      oldRow.el.remove();
      rows.delete(oldKey);
    }
  }
  row.el.className = `entry ${e.status}`;
  row.action.textContent = e.action;
  row.target.textContent = e.target;
  if (e.status !== "pending" && e.id) {
    const secs = (e.timestamp - row.started) / 1000;
    row.dur.textContent = secs >= 0.05 ? `${secs.toFixed(1)}s` : "";
  }
  if (e.detail) {
    row.detail.textContent = e.detail;
    row.detail.hidden = false;
  }
  if (stick) logEl.scrollTop = logEl.scrollHeight;
}

clearLogBtn.addEventListener("click", () => {
  logEl.replaceChildren();
  rows.clear();
  count = 0;
  logCountEl.textContent = "0";
});

// ---------------------------------------------------------------------------
// Confirmation gate
// ---------------------------------------------------------------------------

let pendingConfirm: string | null = null;

function showConfirm(e: ConfirmEvent): void {
  pendingConfirm = e.id;
  confirmWhatEl.textContent = `${e.action}  ${e.target}`;
  confirmWhyEl.textContent = e.reason;
  confirmEl.hidden = false;
  approveBtn.focus();
  // The banner shrinks the log pane; keep the latest entries (the context for the
  // question) in view.
  logEl.scrollTop = logEl.scrollHeight;
}

function hideConfirm(): void {
  pendingConfirm = null;
  confirmEl.hidden = true;
}

async function answer(approved: boolean): Promise<void> {
  const id = pendingConfirm;
  if (!id) return;
  hideConfirm();
  try {
    await invoke("confirm_action", { id, approved });
  } catch (err) {
    addChat("system", `Could not send your answer: ${String(err)}`);
  }
}
approveBtn.addEventListener("click", () => void answer(true));
denyBtn.addEventListener("click", () => void answer(false));

// ---------------------------------------------------------------------------
// Backend events (delivered by emit_to("panel", ...) from Rust)
// ---------------------------------------------------------------------------

void listen<ActionEvent>("agent-action", (ev) => upsertLog(ev.payload));
void listen<ChatEvent>("agent-chat", (ev) => addChat(ev.payload.role, ev.payload.text));
void listen<ConfirmEvent>("agent-confirm", (ev) => showConfirm(ev.payload));
void listen<StateEvent>("agent-state", (ev) => {
  const { state, message } = ev.payload;
  if (state in LABEL) setState(state);
  if (message) addChat("system", message);
});

// ---------------------------------------------------------------------------
// User actions
// ---------------------------------------------------------------------------

setupForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void startSession();
});

async function startSession(): Promise<void> {
  setupErrorEl.hidden = true;
  startBtn.disabled = true;
  const config = {
    provider: providerEl.value,
    apiKey: apiKeyEl.value,
    targetUrl: targetUrlEl.value.trim(),
    model: modelEl.value.trim() || null,
    baseUrl: baseUrlEl.value.trim() || null,
    maxSteps: Number(maxStepsEl.value) || null,
    maxMinutes: Number(maxMinutesEl.value) || null,
  };
  try {
    await invoke("start_session", { config });
    saveSettings();
    apiKeyEl.value = ""; // the key is not kept in the page
    chatEl.replaceChildren();
    logEl.replaceChildren();
    rows.clear();
    count = 0;
    logCountEl.textContent = "0";
    addChat("system", `Session started for ${config.targetUrl}. Describe what the agent should do.`);
    setState("connecting");
  } catch (err) {
    setupErrorEl.textContent = String(err);
    setupErrorEl.hidden = false;
  } finally {
    startBtn.disabled = false;
  }
}

promptForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void sendPrompt();
});

promptEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void sendPrompt();
  }
});

async function sendPrompt(): Promise<void> {
  const text = promptEl.value.trim();
  if (!text || sendBtn.disabled) return;
  promptEl.value = "";
  addChat("user", text);
  setState("running");
  try {
    await invoke("send_prompt", { text });
  } catch (err) {
    addChat("system", String(err));
    setState("error");
  }
}

stopBtn.addEventListener("click", () => {
  stopBtn.disabled = true;
  invoke("stop_agent")
    .catch((err) => addChat("system", String(err)))
    .finally(() => { stopBtn.disabled = false; });
});

settingsBtn.addEventListener("click", () => {
  void invoke("end_session").catch(() => undefined);
  setState("setup");
});

// ---------------------------------------------------------------------------

loadSettings();
setState("setup");
