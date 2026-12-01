# AI Browser Panel

A Tauri v2 desktop app (Windows 10/11) with three webviews in one window:

```
┌───────────────────────────────────────┬──────────────────┐
│  "browser" webview  (~75%)            │  "panel" (~25%)  │
│  the target site, driven by the AI    │  profile's APIs  │
│  agent over the Chrome DevTools       │  chat            │
│  Protocol (WebView2 is Chromium)      │  live action log │
│                                       │  approvals       │
├───────────────────────────────────────┴──────────────────┤
│  "bar": profiles                                         │
└──────────────────────────────────────────────────────────┘
```

Pick a profile in the bottom bar, give it one or more AI APIs and a target URL, and start
a session. You then type a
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

Then add an API (provider, key, model) to the profile, enter the target URL, press
**Start session**, and send a prompt.

- **Anthropic** has a default model (`claude-sonnet-5-5`).
- **OpenAI** and **Gemini** require a model id. Pick any
  tool-calling model your account has. Nothing is hard-coded because model ids change.
- *Base URL* lets you point the OpenAI adapter at an OpenAI-compatible endpoint
  (https only, or http for localhost).
- Profiles, their APIs and keys are saved. The target URL and limits are remembered.

## Profiles and failover

The bottom bar holds the profiles (no limit on how many). Click one to use it,
double-click to rename it (or F2, or **edit**), **+ New** to add one, **del** to delete
the active one. A profile holds any number of APIs, and the same provider and model may
appear several times with different keys. Switching profiles and editing APIs is locked
while a session runs; press **Settings** in the panel first.

APIs are used in list order (**up** / **down** to change it). Every model request starts at the top, so
an API that has recovered takes over again by itself.

| What went wrong | What happens |
|---|---|
| Rate limit (429) | Next API. The first rests for the delay the provider asked for, otherwise 20 s doubling to 60 s. |
| Quota, credit or spend limit used up | Next API. Checked again after 15 minutes, or later if the provider says so. |
| Access denied (403) | Next API. Checked again after 15 minutes. |
| Key rejected (401), unknown model | Next API. Not used again in this session. |
| 5xx, network error, no answer in 120 s | Next API after the retries (none after a timeout). Back after 30 s. |
| Any other rejected request (400) | No switch: the error is shown. |
| Everything rate limited | Waits for the first to recover (at most 65 s, three times). |
| Nothing available | The run stops and lists each API with its reason. |

The conversation is held by the agent, not by an API, so a failed request is simply sent
to the next one and no browser action is repeated. Switches appear in the chat and the
action log. Handing a task to a Gemini model part-way uses Google's placeholder thought
signature for the earlier steps.

Provider limits are usually per account or project, not per key. **Gemini counts them per
project**, so several keys of one project run out together.

## Look

The panel, the bar and the idle page are styled as a pixel terminal on pure black
(`src/style.css`). The font is [VT323](https://fonts.google.com/specimen/VT323), which
covers Vietnamese; it ships in `public/fonts/` under the SIL Open Font License, so
nothing is loaded from the network. Sites opened by the agent are not restyled.

## How it works

| Piece | Where | Job |
|---|---|---|
| Layout | `src-tauri/src/layout.rs` | One window, three webviews via `Window::add_child` (unstable API, isolated in this file). 75/25 split with a 320 px minimum panel above a 44 px bar, kept on resize. |
| Profiles | `src-tauri/src/profiles.rs` | `profiles.json` in the app config folder, keys in Windows Credential Manager. Emits `profiles-changed` to the panel and the bar. |
| Event router | `src-tauri/src/agent.rs` | Spawns the agent, speaks JSON lines over stdio, forwards everything to the panel only with `emit_to("panel", …)`. |
| Panel UI | `src/main.ts`, `index.html` | The profile's APIs, session form, chat, action log, approval banner. Listens for `agent-action`, `agent-chat`, `agent-state`, `agent-confirm`. |
| Profile bar | `src/bar.ts`, `bar.html` | Select, add, rename, delete profiles. |
| Agent | `agent/` | Node process. Attaches to the browser webview with `playwright-core` over CDP and runs the ReAct loop. Failover is in `agent/src/pool.mjs`. |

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

- Rust → agent: `start` (carries the profile's APIs and keys), `prompt`, `confirm_response`, `stop`
- agent → Rust: `log` (same `id` updates an entry in place), `chat`, `state`, `confirm`

`log_agent_action` (action, target, status → timestamp → `emit_to("panel", "agent-action", …)`)
is also exposed as a command. The agent's own entries go through the same emit function.

## Safety

- **Per-webview isolation.** The browser webview has its own WebView2 profile, wiped on
  every launch (set `AGENT_KEEP_PROFILE=1` to keep it). Only it exposes a DevTools
  port, on loopback with a random port each launch, so the agent cannot reach the panel
  or the bar (which manage the keys).
- **Tauri ACL.** Commands are declared in `build.rs`; `capabilities/` grants them to the
  `panel` and `bar` webviews only (the bar can only manage profiles). Pages loaded in the
  browser webview can call nothing.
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

A key is typed in the panel, passed to Rust once and saved in Windows Credential Manager
(entries ending in `.AI Browser Panel`). It is never sent back to a webview, which sees
only the last four characters. For a session it travels Rust → agent (stdin) → its own
provider, and is never put in argv, environment variables or logs. Changing an API's
provider or base URL requires typing the key again. Other programs running as your
Windows user can read Credential Manager entries.

## Tests

```powershell
npm --prefix agent test
cd src-tauri; cargo test                  # profile storage
cargo test -- --include-ignored           # also writes to Windows Credential Manager
```

`cargo test` needs the UI built once (`npm run build`).

- `agent/test/safety.mjs`: approval-gate wording rules, English and Vietnamese.
- `agent/test/providers.mjs`: request/response shaping of the three adapters against
  local fake endpoints, and how their errors are classified.
- `agent/test/pool.mjs`: the failover rules, with a fake clock.
- `agent/test/run.mjs`: starts a Chromium with a debugging port and a local test site,
  plays the Rust side of the protocol with a scripted model, and checks crawling,
  `_blank` links, the approval gate (deny and approve), off-site and `file:` navigation,
  stale refs, typing, Stop, the step limit, failover in the middle of a task, and that
  no key appears in output.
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
