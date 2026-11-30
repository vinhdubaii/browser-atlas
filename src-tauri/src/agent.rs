//! Agent process manager and event router.
//!
//! The planner (LLM loop) runs in a Node child process (`agent/index.mjs`) that
//! drives the browser webview over CDP. This module:
//!   * spawns/stops that process,
//!   * talks to it with newline-delimited JSON over stdin/stdout,
//!   * forwards everything it reports to the panel webview ONLY, via
//!     `emit_to("panel", ...)`. The browser webview never receives these events.
//!
//! Rust -> agent (stdin):  start | prompt | confirm_response | stop
//! agent -> Rust (stdout): log | chat | state | confirm
//! Rust -> panel (events): agent-action | agent-chat | agent-state | agent-confirm

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Url};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot, Mutex},
};

use crate::layout::PANEL;

const MAX_FIELD: usize = 2000;
const MAX_PROMPT: usize = 8000;
const STATUSES: [&str; 5] = ["pending", "success", "failure", "blocked", "info"];

pub struct AgentState {
    cdp_port: u16,
    generation: AtomicU64,
    session: Mutex<Option<Session>>,
}

/// Dropping a `Session` ends it: the stdin channel closes (the agent exits when
/// stdin closes) and the kill signal fires.
struct Session {
    tx: mpsc::UnboundedSender<String>,
    _kill: oneshot::Sender<()>,
}

impl AgentState {
    pub fn new(cdp_port: u16) -> Self {
        Self {
            cdp_port,
            generation: AtomicU64::new(0),
            session: Mutex::new(None),
        }
    }
}

/// Deliberately no `Debug` derive: this struct holds the API key.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfig {
    provider: String,
    api_key: String,
    target_url: String,
    model: Option<String>,
    base_url: Option<String>,
    max_steps: Option<u32>,
    max_minutes: Option<u32>,
}

// ---------------------------------------------------------------------------
// Emitting to the panel
// ---------------------------------------------------------------------------

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn clip(s: &str) -> String {
    if s.chars().count() <= MAX_FIELD {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(MAX_FIELD).collect();
        out.push('…');
        out
    }
}

/// Emit one action-log entry to the panel. Entries with the same `id` update in
/// place (pending -> success/failure).
fn emit_action(
    app: &AppHandle,
    id: Option<String>,
    action: &str,
    target: &str,
    status: &str,
    detail: Option<String>,
) {
    let status = if STATUSES.contains(&status) {
        status
    } else {
        "info"
    };
    let payload = json!({
        "id": id,
        "timestamp": now_ms(),
        "action": clip(action),
        "target": clip(target),
        "status": status,
        "detail": detail.map(|d| clip(&d)),
    });
    let _ = app.emit_to(PANEL, "agent-action", payload);
}

fn emit_state(app: &AppHandle, state: &str, message: Option<&str>) {
    let _ = app.emit_to(
        PANEL,
        "agent-state",
        json!({ "state": state, "message": message, "timestamp": now_ms() }),
    );
}

fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn handle_agent_line(app: &AppHandle, line: &str) {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        if !line.trim().is_empty() {
            emit_action(app, None, "agent", line, "info", None);
        }
        return;
    };
    match field(&v, "type") {
        "log" => emit_action(
            app,
            v.get("id").and_then(Value::as_str).map(String::from),
            field(&v, "action"),
            field(&v, "target"),
            field(&v, "status"),
            v.get("detail").and_then(Value::as_str).map(String::from),
        ),
        "chat" => {
            let role = match field(&v, "role") {
                "assistant" | "user" | "system" => field(&v, "role"),
                _ => "system",
            };
            let _ = app.emit_to(
                PANEL,
                "agent-chat",
                json!({ "role": role, "text": clip(field(&v, "text")), "timestamp": now_ms() }),
            );
        }
        "state" => emit_state(
            app,
            field(&v, "state"),
            v.get("message").and_then(Value::as_str),
        ),
        "confirm" => {
            let _ = app.emit_to(
                PANEL,
                "agent-confirm",
                json!({
                    "id": field(&v, "id"),
                    "action": clip(field(&v, "action")),
                    "target": clip(field(&v, "target")),
                    "reason": clip(field(&v, "reason")),
                }),
            );
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Spawning the agent
// ---------------------------------------------------------------------------

/// Remove the Windows verbatim prefix: `\\?\C:\x` -> `C:\x`, `\\?\UNC\srv\share` -> `\\srv\share`.
fn strip_verbatim(s: &str) -> String {
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.to_string()
    }
}

/// Tauri returns Windows resource paths in verbatim form (`\\?\C:\...`). Node.js cannot cope
/// with them: used as the working directory they make its startup path resolution fail with
/// `EISDIR: illegal operation on a directory, lstat 'C:'`, and as the script path they break
/// module resolution. Every path handed to the Node process goes through here. No-op elsewhere.
fn plain(p: PathBuf) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(strip_verbatim(&p.to_string_lossy()))
    } else {
        p
    }
}

fn agent_entry(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("AGENT_ENTRY") {
        return Ok(plain(PathBuf::from(p)));
    }
    // Installed build: bundled resource.
    if let Ok(res) = app.path().resource_dir() {
        let p = res.join("agent").join("index.mjs");
        if p.exists() {
            return Ok(plain(p));
        }
    }
    // `tauri dev`: the repo checkout.
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("agent")
        .join("index.mjs");
    if dev.exists() {
        return Ok(plain(dev));
    }
    Err(
        "Agent entry point not found. Run `npm run setup` in the project root, or set AGENT_ENTRY."
            .into(),
    )
}

/// The Node.js that runs the agent: the copy bundled with the app
/// (`<resources>/runtime/node.exe`) if present, otherwise `node` from PATH
/// (`tauri dev`, or a build made without the bundled runtime).
fn node_program(app: &AppHandle) -> (PathBuf, bool) {
    if let Ok(res) = app.path().resource_dir() {
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        let bundled = res.join("runtime").join(name);
        if bundled.exists() {
            return (plain(bundled), true);
        }
    }
    (PathBuf::from("node"), false)
}

fn validate(cfg: &SessionConfig) -> Result<(), String> {
    if !["openai", "anthropic", "gemini"].contains(&cfg.provider.as_str()) {
        return Err("Unknown provider.".into());
    }
    let key = cfg.api_key.trim();
    if key.is_empty() || key.len() > 512 {
        return Err("Enter an API key.".into());
    }
    let url = Url::parse(cfg.target_url.trim()).map_err(|_| "Target URL is not a valid URL.")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Target URL must start with http:// or https://".into());
    }
    if cfg.provider != "anthropic" && cfg.model.as_deref().map_or(true, |m| m.trim().is_empty()) {
        return Err("Enter a model id for this provider.".into());
    }
    if let Some(base) = cfg.base_url.as_deref().filter(|b| !b.trim().is_empty()) {
        let u = Url::parse(base.trim()).map_err(|_| "Base URL is not a valid URL.")?;
        let local = matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(u.scheme() == "https" || (u.scheme() == "http" && local)) {
            return Err("Base URL must be https (http is allowed only for localhost).".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn start_session(
    app: AppHandle,
    state: State<'_, AgentState>,
    config: SessionConfig,
) -> Result<(), String> {
    validate(&config)?;
    let entry = agent_entry(&app)?;
    let agent_dir = entry
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    // Fail with a readable message instead of a Node stack trace in the log.
    if !agent_dir
        .join("node_modules")
        .join("playwright-core")
        .join("package.json")
        .exists()
    {
        return Err(format!(
            "The agent's dependencies are missing ({}). Run `npm run setup`, or reinstall the app.",
            agent_dir.join("node_modules").display()
        ));
    }
    let (node, node_is_bundled) = node_program(&app);

    let mut guard = state.session.lock().await;
    // Replacing a session drops the old one, which stops its process.
    *guard = None;
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;

    let mut cmd = Command::new(&node);
    cmd.arg(&entry)
        .current_dir(&agent_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound && !node_is_bundled {
            "Node.js was not found on PATH. Install Node.js 20 or newer and restart the app."
                .to_string()
        } else if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "The bundled Node.js could not be started ({}).",
                node.display()
            )
        } else {
            format!("Could not start the agent: {e}")
        }
    })?;

    let mut stdin = child.stdin.take().ok_or("agent stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("agent stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("agent stderr unavailable")?;

    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let (kill_tx, kill_rx) = oneshot::channel::<()>();

    // Writer: serialises everything sent to the agent's stdin.
    tauri::async_runtime::spawn(async move {
        while let Some(line) = rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                break;
            }
        }
        // `stdin` drops here; the agent exits when its stdin closes.
    });

    // stdout: structured messages -> panel.
    let app_out = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if is_current(&app_out, generation) {
                handle_agent_line(&app_out, &line);
            }
        }
    });

    // stderr: diagnostics -> panel as info entries.
    let app_err = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if !line.trim().is_empty() && is_current(&app_err, generation) {
                emit_action(&app_err, None, "agent", &line, "info", None);
            }
        }
    });

    // Supervisor: reports unexpected exits, kills the process when the session is dropped.
    let app_sup = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            status = child.wait() => {
                if is_current(&app_sup, generation) {
                    let msg = match status {
                        Ok(s) => format!("Agent process exited ({s})."),
                        Err(e) => format!("Agent process error: {e}"),
                    };
                    emit_state(&app_sup, "exited", Some(&msg));
                }
            }
            _ = kill_rx => {
                let _ = child.kill().await;
            }
        }
    });

    // API key goes over stdin, never argv or the environment.
    let start = json!({
        "type": "start",
        "config": {
            "provider": config.provider,
            "apiKey": config.api_key.trim(),
            "model": config.model.as_deref().map(str::trim).filter(|m| !m.is_empty()),
            "baseUrl": config.base_url.as_deref().map(str::trim).filter(|b| !b.is_empty()),
            "targetUrl": config.target_url.trim(),
            "cdpPort": state.cdp_port,
            "maxSteps": config.max_steps.unwrap_or(40).clamp(1, 500),
            "maxMinutes": config.max_minutes.unwrap_or(10).clamp(1, 120),
        }
    });
    emit_state(&app, "connecting", None);
    tx.send(format!("{start}\n"))
        .map_err(|_| "agent process ended immediately")?;

    *guard = Some(Session { tx, _kill: kill_tx });
    Ok(())
}

fn is_current(app: &AppHandle, generation: u64) -> bool {
    app.state::<AgentState>().generation.load(Ordering::SeqCst) == generation
}

async fn send_to_agent(state: &AgentState, message: Value) -> Result<(), String> {
    let guard = state.session.lock().await;
    let session = guard
        .as_ref()
        .ok_or("No active session. Start one first.")?;
    session
        .tx
        .send(format!("{message}\n"))
        .map_err(|_| "The agent process is not running.".to_string())
}

#[tauri::command]
pub async fn send_prompt(state: State<'_, AgentState>, text: String) -> Result<(), String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("Prompt is empty.".into());
    }
    if text.chars().count() > MAX_PROMPT {
        return Err(format!("Prompt is too long (max {MAX_PROMPT} characters)."));
    }
    send_to_agent(&state, json!({ "type": "prompt", "text": text })).await
}

/// The user's answer to an `agent-confirm` request.
#[tauri::command]
pub async fn confirm_action(
    state: State<'_, AgentState>,
    id: String,
    approved: bool,
) -> Result<(), String> {
    send_to_agent(
        &state,
        json!({ "type": "confirm_response", "id": id, "approved": approved }),
    )
    .await
}

/// Abort the current run; the session stays open.
#[tauri::command]
pub async fn stop_agent(state: State<'_, AgentState>) -> Result<(), String> {
    send_to_agent(&state, json!({ "type": "stop" })).await
}

/// Close the session and kill the agent process.
#[tauri::command]
pub async fn end_session(state: State<'_, AgentState>) -> Result<(), String> {
    state.generation.fetch_add(1, Ordering::SeqCst);
    *state.session.lock().await = None;
    Ok(())
}

/// Emit an action-log entry to the panel (timestamp is added here). The agent's
/// own entries arrive over stdio and go through the same `emit_action`.
#[tauri::command]
pub async fn log_agent_action(
    app: AppHandle,
    action: String,
    target: String,
    status: String,
    id: Option<String>,
    detail: Option<String>,
) -> Result<(), String> {
    emit_action(&app, id, &action, &target, &status, detail);
    Ok(())
}

/// Called on app exit.
pub fn shutdown(app: &AppHandle) {
    let state = app.state::<AgentState>();
    state.generation.fetch_add(1, Ordering::SeqCst);
    tauri::async_runtime::block_on(async {
        *state.session.lock().await = None;
    });
}

#[cfg(test)]
mod tests {
    use super::strip_verbatim;

    #[test]
    fn strips_verbatim_drive_paths() {
        assert_eq!(
            strip_verbatim(r"\\?\C:\Program Files\AI Browser Panel\agent\index.mjs"),
            r"C:\Program Files\AI Browser Panel\agent\index.mjs"
        );
    }

    #[test]
    fn strips_verbatim_unc_paths() {
        assert_eq!(
            strip_verbatim(r"\\?\UNC\server\share\agent"),
            r"\\server\share\agent"
        );
    }

    #[test]
    fn leaves_ordinary_paths_alone() {
        for p in [r"C:\Users\me\agent", r"\\server\share", "/usr/lib/agent", "agent/index.mjs"] {
            assert_eq!(strip_verbatim(p), p);
        }
    }
}
