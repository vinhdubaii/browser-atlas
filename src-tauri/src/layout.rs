//! Window layout: ONE window, THREE webviews.
//!
//! All use of the unstable multi-webview API (`Window::add_child`) is confined to
//! this file so a future Tauri change only has to be fixed here.
//!
//!   ┌──────────────────────────────┬───────────────┐
//!   │ "browser" webview (~75%)     │ "panel" (~25%)│
//!   │ target site, driven by the   │ chat + live   │
//!   │ agent over CDP               │ action log    │
//!   ├──────────────────────────────┴───────────────┤
//!   │ "bar": profiles (fixed height)               │
//!   └──────────────────────────────────────────────┘
//!
//! The browser webview deliberately uses a DIFFERENT WebView2 user-data folder from
//! the other two. That has three effects:
//!   1. only the browser webview exposes a DevTools port, so the agent (or a prompt
//!      injected into it) can never drive the panel or the bar, which manage the API keys;
//!   2. the browser profile is isolated: its cookies and sessions are separate from
//!      the app's own and are wiped on every launch;
//!   3. WebView2 requires webviews that share a user-data folder to share identical
//!      browser args; separate folders avoid that constraint.

use std::{net::TcpListener, path::PathBuf};

use tauri::{
    utils::config::Color, webview::WebviewBuilder, App, AppHandle, LogicalPosition, LogicalSize,
    Manager, Theme, WebviewUrl, WindowEvent,
};

pub const WINDOW: &str = "main";
pub const BROWSER: &str = "browser";
pub const PANEL: &str = "panel";
pub const BAR: &str = "bar";

/// The panel gets a quarter of the width...
const SIDEBAR_RATIO: f64 = 0.25;
/// ...but never less than this (logical px), so the chat stays usable on small windows.
const MIN_SIDEBAR: f64 = 320.0;
/// Height of the profile bar along the bottom (logical px).
const BAR_HEIGHT: f64 = 44.0;
/// The app's own background, so nothing flashes white before a page has loaded.
const BLACK: Color = Color(0, 0, 0, 255);

/// Ask the OS for a free loopback port for the browser webview's DevTools endpoint.
pub fn pick_free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

/// Returns (browser_width, panel_width) for a window of the given logical width.
fn split(width: f64) -> (f64, f64) {
    let panel = (width * SIDEBAR_RATIO).max(MIN_SIDEBAR).min(width * 0.5);
    ((width - panel).max(0.0), panel)
}

fn browser_profile_dir(app: &App) -> tauri::Result<PathBuf> {
    let dir = app.path().app_local_data_dir()?.join("browser-profile");
    // Fresh profile every launch unless explicitly kept (debugging only).
    if std::env::var_os("AGENT_KEEP_PROFILE").is_none() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    Ok(dir)
}

/// Height left for the browser and the panel above the bar.
fn content_height(height: f64) -> f64 {
    (height - BAR_HEIGHT).max(0.0)
}

/// Create the window and its webviews. Must run from the setup hook or an async
/// command, never from a synchronous command or event handler: on Windows,
/// creating a webview there can deadlock (tauri-apps/wry#583).
pub fn build(app: &App, cdp_port: u16) -> tauri::Result<()> {
    let window = tauri::Window::builder(app, WINDOW)
        .title("AI Browser Panel")
        .inner_size(1440.0, 900.0)
        .min_inner_size(960.0, 600.0)
        .center()
        .theme(Some(Theme::Dark))
        .background_color(BLACK)
        .build()?;

    let scale = window.scale_factor()?;
    let size = window.inner_size()?.to_logical::<f64>(scale);
    let (browser_w, panel_w) = split(size.width);
    let content_h = content_height(size.height);

    // Left: the execution surface. Starts on a local idle page; the agent navigates
    // it over CDP. `additional_browser_args` replaces wry's defaults, so the
    // default --disable-features list is repeated here.
    let browser_args = format!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
         --remote-debugging-port={cdp_port}"
    );
    let browser = WebviewBuilder::new(BROWSER, WebviewUrl::App("idle.html".into()))
        .data_directory(browser_profile_dir(app)?)
        .additional_browser_args(&browser_args)
        .auto_resize();
    window.add_child(
        browser,
        LogicalPosition::new(0.0, 0.0),
        LogicalSize::new(browser_w, content_h),
    )?;

    // Right: the observability surface (chat + action log). Default profile, no
    // debugging port.
    let panel = WebviewBuilder::new(PANEL, WebviewUrl::App("index.html".into()))
        .background_color(BLACK)
        .auto_resize();
    window.add_child(
        panel,
        LogicalPosition::new(browser_w, 0.0),
        LogicalSize::new(panel_w, content_h),
    )?;

    // Bottom: the profile bar. No auto_resize, which would scale its height; the
    // resize handler below places it. Same profile and rules as the panel.
    let bar = WebviewBuilder::new(BAR, WebviewUrl::App("bar.html".into())).background_color(BLACK);
    window.add_child(
        bar,
        LogicalPosition::new(0.0, content_h),
        LogicalSize::new(size.width, BAR_HEIGHT),
    )?;

    // auto_resize keeps the proportions while dragging; this handler re-asserts the
    // exact split (and the minimum panel width) after every resize.
    let handle = app.handle().clone();
    let w = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::Resized(physical) = event {
            let Ok(scale) = w.scale_factor() else { return };
            let logical = physical.to_logical::<f64>(scale);
            // Minimizing reports a 0x0 size; ignore it.
            if logical.width < 1.0 || logical.height < 1.0 {
                return;
            }
            relayout(&handle, logical.width, logical.height);
        }
    });

    Ok(())
}

fn relayout(app: &AppHandle, width: f64, height: f64) {
    let (browser_w, panel_w) = split(width);
    let content_h = content_height(height);
    if let Some(browser) = app.get_webview(BROWSER) {
        let _ = browser.set_position(LogicalPosition::new(0.0, 0.0));
        let _ = browser.set_size(LogicalSize::new(browser_w, content_h));
    }
    if let Some(panel) = app.get_webview(PANEL) {
        let _ = panel.set_position(LogicalPosition::new(browser_w, 0.0));
        let _ = panel.set_size(LogicalSize::new(panel_w, content_h));
    }
    if let Some(bar) = app.get_webview(BAR) {
        let _ = bar.set_position(LogicalPosition::new(0.0, content_h));
        let _ = bar.set_size(LogicalSize::new(width, BAR_HEIGHT));
    }
}
