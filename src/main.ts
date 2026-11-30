import "./style.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { activeProfile, watchProfiles, type Api, type Snapshot } from "./profiles";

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

const setupEl = $<HTMLElement>("setup");
const sessionEl = $<HTMLElement>("session");
const profileTitleEl = $<HTMLElement>("profile-title");
const profileWarningEl = $<HTMLElement>("profile-warning");
const apiListEl = $<HTMLElement>("api-list");
const apiEmptyEl = $<HTMLElement>("api-empty");
const addApiBtn = $<HTMLButtonElement>("btn-add-api");
const apiForm = $<HTMLFormElement>("api-form");
const apiFormTitleEl = $<HTMLElement>("api-form-title");
const apiErrorEl = $<HTMLElement>("api-error");
const saveApiBtn = $<HTMLButtonElement>("btn-save-api");
const cancelApiBtn = $<HTMLButtonElement>("btn-cancel-api");
const sessionForm = $<HTMLFormElement>("session-form");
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
// Session settings (remembered in this webview; API keys are not stored here)
// ---------------------------------------------------------------------------

const STORE = "agent-panel.settings.v1";
interface Saved {
  targetUrl: string; maxSteps: string; maxMinutes: string;
  // Written by versions without profiles; used to prefill the first API.
  provider?: string; model?: string; baseUrl?: string;
}

function readSettings(): Partial<Saved> {
  try {
    return (JSON.parse(localStorage.getItem(STORE) ?? "null") as Partial<Saved> | null) ?? {};
  } catch {
    return {}; // ignore corrupt storage
  }
}

function loadSettings(): void {
  const s = readSettings();
  targetUrlEl.value = s.targetUrl ?? "";
  if (s.maxSteps) maxStepsEl.value = s.maxSteps;
  if (s.maxMinutes) maxMinutesEl.value = s.maxMinutes;
}

function saveSettings(): void {
  const s: Saved = {
    ...readSettings(),
    targetUrl: targetUrlEl.value, maxSteps: maxStepsEl.value, maxMinutes: maxMinutesEl.value,
  };
  try { localStorage.setItem(STORE, JSON.stringify(s)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// The active profile's APIs (profiles themselves are managed in the bottom bar)
// ---------------------------------------------------------------------------

const PROVIDER_NAME: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", gemini: "Google Gemini" };
const DEFAULT_MODEL: Record<string, string> = { anthropic: "claude-sonnet-5-5", openai: "", gemini: "" };
const MODEL_HINT: Record<string, string> = {
  anthropic: "claude-sonnet-5-5",
  openai: "required: a tool-calling model id from your OpenAI account",
  gemini: "required: a function-calling model id from Google AI Studio",
};

let profiles: Snapshot | null = null;
/** The API open in the editor: null for a new one. */
let editedApi: Api | null = null;
/** What the editor was filled from; its model and base URL belong to its provider only. */
let template: { provider?: string; model?: string; baseUrl?: string } = {};
/** The API waiting for "Remove" to be confirmed. */
let removing: string | null = null;
let starting = false;

function showError(el: HTMLElement, err: unknown): void {
  el.textContent = String(err);
  el.hidden = false;
}

function iconButton(label: string, title: string, onClick: () => void, className = "icon"): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = className;
  el.textContent = label;
  el.title = title;
  el.setAttribute("aria-label", title);
  el.addEventListener("click", onClick);
  return el;
}

function span(className: string, text: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = text;
  return el;
}

async function changeApi(command: "move_api" | "delete_api", args: Record<string, unknown>): Promise<void> {
  setupErrorEl.hidden = true;
  try {
    await invoke(command, args);
  } catch (err) {
    showError(setupErrorEl, err);
  }
}

function apiRow(profileId: string, api: Api, index: number, total: number): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "api";
  const text = document.createElement("div");
  text.className = "api-text";
  text.append(
    span("api-name", PROVIDER_NAME[api.provider] ?? api.provider),
    span("api-meta mono", [api.model || DEFAULT_MODEL[api.provider], api.keyHint ? `••••${api.keyHint}` : "key saved"].join("  ")),
  );
  if (api.baseUrl) text.append(span("api-meta mono", api.baseUrl));
  const actions = document.createElement("div");
  actions.className = "api-actions";
  const args = { profileId, apiId: api.id };
  const n = `API ${index + 1}`;

  if (removing === api.id) {
    actions.append(
      iconButton("Remove", `Remove ${n} and its saved key`, () => {
        removing = null;
        void changeApi("delete_api", args);
      }, "btn danger small"),
      iconButton("Keep", `Keep ${n}`, () => { removing = null; renderProfile(); }, "btn ghost small"),
    );
  } else {
    const up = iconButton("↑", `Move ${n} up`, () => void changeApi("move_api", { ...args, offset: -1 }));
    const down = iconButton("↓", `Move ${n} down`, () => void changeApi("move_api", { ...args, offset: 1 }));
    up.disabled = index === 0;
    down.disabled = index === total - 1;
    actions.append(
      up,
      down,
      iconButton("✎", `Edit ${n}`, () => openEditor(api)),
      iconButton("×", `Remove ${n}`, () => { removing = api.id; closeEditor(); renderProfile(); }),
    );
  }
  li.append(span("api-rank", String(index + 1)), text, actions);
  return li;
}

function renderProfile(): void {
  const profile = profiles && activeProfile(profiles);
  if (!profiles || !profile) return;
  profileTitleEl.textContent = profile.name;
  profileWarningEl.textContent = profiles.warning ?? "";
  profileWarningEl.hidden = !profiles.warning;
  apiListEl.replaceChildren(...profile.apis.map((api, i) => apiRow(profile.id, api, i, profile.apis.length)));
  apiEmptyEl.hidden = profile.apis.length > 0;
  startBtn.disabled = starting || profile.apis.length === 0;
}

function openEditor(api: Api | null): void {
  const profile = profiles && activeProfile(profiles);
  if (!profile) return;
  editedApi = api;
  removing = null;
  // A new entry starts like the last one: usually only the key differs.
  const legacy = readSettings();
  const from = api ?? profile.apis.at(-1) ?? { provider: legacy.provider, model: legacy.model, baseUrl: legacy.baseUrl };
  template = { ...from, provider: from.provider || "anthropic" };
  providerEl.value = template.provider as string;
  fillFromProvider();
  apiKeyEl.value = "";
  apiFormTitleEl.textContent = api ? `Edit API ${profile.apis.findIndex((a) => a.id === api.id) + 1}` : "Add API";
  apiErrorEl.hidden = true;
  apiForm.hidden = false;
  addApiBtn.hidden = true;
  updateHints();
  renderProfile();
  apiKeyEl.focus();
  apiForm.scrollIntoView({ block: "nearest" });
}

function closeEditor(): void {
  editedApi = null;
  apiKeyEl.value = ""; // a typed key does not stay in the page
  apiForm.hidden = true;
  addApiBtn.hidden = false;
}

/** The saved key may be kept only while it still goes to the same service. */
function canKeepKey(): boolean {
  return editedApi !== null
    && editedApi.provider === providerEl.value
    && editedApi.baseUrl === baseUrlEl.value.trim();
}

function updateHints(): void {
  modelEl.placeholder = MODEL_HINT[providerEl.value] ?? "";
  apiKeyEl.required = !canKeepKey();
  apiKeyEl.placeholder = canKeepKey()
    ? `Leave empty to keep the saved key${editedApi?.keyHint ? ` ••••${editedApi.keyHint}` : ""}`
    : editedApi ? "Enter the key again" : "";
}

/**
 * Model and base URL for the chosen provider. Those of another provider are never
 * kept: a base URL left behind would receive the new provider's key.
 */
function fillFromProvider(): void {
  const same = template.provider === providerEl.value;
  modelEl.value = (same && template.model) || DEFAULT_MODEL[providerEl.value] || "";
  baseUrlEl.value = (same && template.baseUrl) || "";
}

providerEl.addEventListener("change", () => {
  fillFromProvider();
  updateHints();
});
baseUrlEl.addEventListener("input", updateHints);
addApiBtn.addEventListener("click", () => openEditor(null));
cancelApiBtn.addEventListener("click", closeEditor);
apiForm.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeEditor();
});

apiForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void saveApi();
});

async function saveApi(): Promise<void> {
  if (!profiles) return;
  apiErrorEl.hidden = true;
  saveApiBtn.disabled = true;
  const api = {
    id: editedApi?.id ?? null,
    provider: providerEl.value,
    model: modelEl.value.trim() || null,
    baseUrl: baseUrlEl.value.trim() || null,
    apiKey: apiKeyEl.value.trim() || null,
  };
  try {
    await invoke("save_api", { profileId: profiles.activeId, api });
    setupErrorEl.hidden = true;
    closeEditor();
  } catch (err) {
    showError(apiErrorEl, err);
  } finally {
    saveApiBtn.disabled = false;
  }
}

function onProfiles(next: Snapshot): void {
  if (profiles && profiles.activeId !== next.activeId) {
    closeEditor();
    removing = null;
    setupErrorEl.hidden = true;
  }
  // Only a reloaded page can start out with a session it knows nothing about.
  if (!profiles && next.locked) void invoke("end_session").catch((err) => showError(setupErrorEl, err));
  profiles = next;
  renderProfile();
}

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
  setupEl.hidden = inSession;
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

sessionForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void startSession();
});

async function startSession(): Promise<void> {
  const profile = profiles && activeProfile(profiles);
  if (!profile) return;
  setupErrorEl.hidden = true;
  if (!apiForm.hidden) {
    showError(setupErrorEl, "Save or cancel the API you are editing first.");
    return;
  }
  starting = true;
  startBtn.disabled = true;
  const config = {
    targetUrl: targetUrlEl.value.trim(),
    maxSteps: Number(maxStepsEl.value) || null,
    maxMinutes: Number(maxMinutesEl.value) || null,
  };
  try {
    await invoke("start_session", { config });
    saveSettings();
    chatEl.replaceChildren();
    logEl.replaceChildren();
    rows.clear();
    count = 0;
    logCountEl.textContent = "0";
    const apis = `${profile.apis.length} API${profile.apis.length === 1 ? "" : "s"}`;
    addChat("system", `Session started for ${config.targetUrl} with profile “${profile.name}” (${apis}). Describe what the agent should do.`);
    setState("connecting");
  } catch (err) {
    showError(setupErrorEl, err);
  } finally {
    starting = false;
    renderProfile();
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
watchProfiles(onProfiles).catch((err) => showError(setupErrorEl, err));
