# AI Browser Panel

A Tauri v2 desktop app (Windows 10/11) with two webviews in one window:

```
┌───────────────────────────────────────┬──────────────────┐
│  "browser" webview  (~75%)            │  "panel" (~25%)  │
│  the target site, driven by the AI    │  chat            │
│  agent over the Chrome DevTools       │  live action log │
│  Protocol (WebView2 is Chromium)      │  approvals       │
└───────────────────────────────────────┴──────────────────┘
```

On launch the panel asks for an AI provider, API key and target URL. You then type a
request such as *"automatically browse this entire site and click every new link you
find"*. The agent plans, acts on the left webview, and streams each step to the panel
with a timestamp and a pending / success / failure / blocked status.

## Prerequisites

- Windows 10 or 11 with the **WebView2 Runtime** (preinstalled on Windows 11)
- **Rust** (stable) with the MSVC toolchain (Visual Studio Build Tools, "Desktop development with C++")
- **Node.js 20+** on `PATH` for development (`npm run setup`, `tauri dev`). Installed builds
  ship their own Node.js and need nothing else.

## Run it

```powershell
npm run setup        # installs the panel and the agent dependencies
npm run tauri dev
```

Then enter the provider, key and URL, press **Start session**, and send a prompt.

- **Anthropic** has a default model (`claude-sonnet-5-5`).
- **OpenAI** and **Gemini** require you to type a model id under *Advanced*. Pick any
  tool-calling model your account has. Nothing is hard-coded because model ids change.
- *Base URL* lets you point the OpenAI adapter at an OpenAI-compatible endpoint
  (https only, or http for localhost).
- The API key is asked for on every launch and is never saved. Provider, URL, model and
  limits are remembered.

## How it works

| Piece | Where | Job |
|---|---|---|
| Layout | `src-tauri/src/layout.rs` | One window, two webviews via `Window::add_child` (unstable API, isolated in this file). 75/25 split with a 320 px minimum panel, kept on resize. |
| Event router | `src-tauri/src/agent.rs` | Spawns the agent, speaks JSON lines over stdio, forwards everything to the panel only with `emit_to("panel", …)`. |
| Panel UI | `src/`, `index.html` | Setup form, chat, action log, approval banner. Listens for `agent-action`, `agent-chat`, `agent-state`, `agent-confirm`. |
| Agent | `agent/` | Node process. Attaches to the browser webview with `playwright-core` over CDP and runs the ReAct loop. |

Agent tools: `navigate`, `click`, `type`, `scroll`, `read_dom`, `get_links`, `go_back`,
`wait`, `done`. `read_dom` and `get_links` hand out numeric **refs** to elements;
`click` and `type` take refs, not CSS selectors, and a ref is rejected if the page has
changed since it was issued. `get_links` marks links as new or visited, which is what
makes "click every new link" work.

### What `read_dom` can see

Plenty of sites build their buttons from `div`/`span` and attach the click handler with
`addEventListener`, which leaves no attribute to select on. `read_dom` therefore finds
interactive elements in layers:

1. Standard controls: `a[href]`, `button`, inputs, `[role=…]`, `[onclick]`, `[tabindex]`.
2. **Custom controls** (`role "clickable"`): elements whose computed `cursor` is `pointer`,
   keeping only the outermost one. A pointer container whose children are short peers
   (`Đ` / `S`, tabs, a segmented control) is treated as a group and the children are listed.
3. **Listener probe** (`read_dom` with `deep=true`, or automatically when fewer than 3
   controls are in view): asks Chromium over CDP (`DOMDebugger.getEventListeners`) which
   nearby elements have click-type listeners. It cannot see handlers delegated to a parent
   (React); layer 2 covers those.

Output is ordered for usefulness: controls in view, links in view, then the same two groups
off screen (nearest first). Repeated links are collapsed (`+N identical`). Names that are
tiny or repeated (`Đ`, `S`, `Edit`) get an `in:` hint with the text they belong to, so forty
identical buttons can be told apart. The text excerpt is taken from the current viewport on
long pages.

`click` reports what visibly changed on the element (class, colour, `aria-*`, `checked`) or
on the page, so the model can confirm a choice registered. If a floating widget covers the
target, the click falls back to a click event dispatched on the element itself.

Not covered yet: content inside `<iframe>` (read_dom only reports that one exists) and
`<canvas>`-drawn UIs.

Stdio protocol (newline-delimited JSON):

- Rust → agent: `start` (carries the key), `prompt`, `confirm_response`, `stop`
- agent → Rust: `log` (same `id` updates an entry in place), `chat`, `state`, `confirm`

`log_agent_action` (action, target, status → timestamp → `emit_to("panel", "agent-action", …)`)
is also exposed as a command. The agent's own entries go through the same emit function.

## Safety

- **Per-webview isolation.** The browser webview has its own WebView2 profile, wiped on
  every launch (set `AGENT_KEEP_PROFILE=1` to keep it). Only it exposes a DevTools
  port, on loopback with a random port each launch, so the agent cannot reach the panel
  (which holds the key).
- **Tauri ACL.** Commands are declared in `build.rs`; `capabilities/panel.json` grants
  them to the `panel` webview only. Pages loaded in the browser webview can call nothing.
- **Approval gate.** The agent pauses and the panel asks before: clicking or submitting
  something whose label or URL looks like buy / pay / delete / submit / send / log out /
  cancel … (also the Vietnamese equivalents: nộp bài, thanh toán, xóa, gửi, đăng xuất …), submitting a login or payment form, following a link off the target site,
  or navigating off-site. No answer in 2 minutes counts as deny.
- **Hard blocks.** Only `http(s)` navigation. `file:`, `javascript:`, `data:` etc. are
  refused without asking.
- **Limits.** Step cap (default 40 tool calls per request) and time cap (default 10 min),
  both adjustable under *Advanced*. **Stop** aborts the current request.
- **Prompt injection.** Page content is labelled untrusted in the prompt, and old
  snapshots are dropped from the context. This reduces the risk, it does not remove it.
  The approval gate is the backstop.

The gate looks at element text supplied by the page itself, so a hostile page can word a
dangerous button innocently. Treat it as a guard rail, not a sandbox. Use test accounts
for anything that matters.

The API key travels only: panel → Rust (IPC) → agent (stdin) → provider. It is never put
in argv, environment variables, logs or the panel DOM after submit.

## Tests

```powershell
npm --prefix agent test
```

- `agent/test/safety.mjs`: approval-gate wording rules, English and Vietnamese.
- `agent/test/providers.mjs`: request/response shaping of the three adapters against
  local fake endpoints.
- `agent/test/run.mjs`: starts a Chromium with a debugging port and a local test site,
  plays the Rust side of the protocol with a scripted model, and checks crawling,
  `_blank` links, the approval gate (deny and approve), off-site and `file:` navigation,
  stale refs, typing, Stop, the step limit, and that the key never appears in output.
  Set `CHROME` to a browser path if it isn't found automatically.

## Release build

```powershell
npm run tauri:release
```

This first runs `scripts/stage-release.mjs`, which builds `./staging`:

```
staging/
  agent/     index.mjs, src/, package.json, node_modules/ (production deps only)
  runtime/   node.exe  (the Node.js that ran the script)
```

then runs `tauri build` with `src-tauri/tauri.release.conf.json`, which ships the whole
`staging` folder as **one directory resource**. The installed app runs the agent with
`runtime\node.exe` (falling back to `node` on PATH when there is no bundled runtime) and
shows a clear message if `agent\node_modules` is missing. The installer is written to
`src-tauri/target/release/bundle/nsis/`. Run the script with the Node version you want to
ship; the installer grows by roughly 30-40 MB for it.

Do not replace the directory entry with a glob such as `agent/node_modules/**/*`: Tauri
copies glob matches flat into the target folder, which breaks Node's module resolution.

`AGENT_ENTRY=<path to index.mjs>` overrides where the app looks for the agent.

## Version pinning

`tauri = "=2.13.0"` and `tauri-build = "=2.8.0"` are pinned exactly and `Cargo.lock` is
committed, because `add_child` is behind Tauri's `unstable` feature. `@tauri-apps/api`
and `@tauri-apps/cli` are pinned to 2.13.0 to match. Upgrade deliberately and re-test
`layout.rs`. The `devtools` feature is enabled so the WebView2 debugging surface exists
in release builds.

## Known limitations

- Windows only (CDP via WebView2). macOS/Linux would need a different driver.
- Iframes are not traversed; elements inside cross-origin frames are invisible to the agent.
- `get_links` and `read_dom` cap their output; very large pages are truncated with a note.
- "Browse the whole site" is bounded by the step and time caps, so large sites need
  several requests (say "continue").
- Token-by-token streaming of model output is not implemented. Each model turn arrives
  as one chat message (Tauri channels would be the upgrade path).
