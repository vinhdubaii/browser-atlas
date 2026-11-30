// Hide the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod layout;
mod profiles;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // A fresh, random loopback port per launch for the browser webview's
            // DevTools endpoint (avoids clashing with a Chrome on 9222).
            let cdp_port = layout::pick_free_port()?;
            app.manage(agent::AgentState::new(cdp_port));
            app.manage(profiles::Profiles::load(app.path().app_config_dir()?));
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
            profiles::get_profiles,
            profiles::create_profile,
            profiles::rename_profile,
            profiles::select_profile,
            profiles::delete_profile,
            profiles::save_api,
            profiles::delete_api,
            profiles::move_api,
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
