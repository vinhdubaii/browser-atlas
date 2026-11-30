// Hide the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod layout;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // A fresh, random loopback port per launch for the browser webview's
            // DevTools endpoint (avoids clashing with a Chrome on 9222).
            let cdp_port = layout::pick_free_port()?;
            app.manage(agent::AgentState::new(cdp_port));
            layout::build(app, cdp_port)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            agent::start_session,
            agent::send_prompt,
            agent::confirm_action,
            agent::stop_agent,
            agent::end_session,
            agent::log_agent_action,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the application")
        .run(|app, event| {
            // Make sure the agent process never outlives the app.
            if let tauri::RunEvent::Exit = event {
                agent::shutdown(app);
            }
        });
}
