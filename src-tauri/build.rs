fn main() {
    // Declaring the app commands here turns on per-command ACL: a webview can only
    // call them if a capability grants `allow-<command>`. Only the "panel" and "bar"
    // webviews get such grants (see capabilities/); the browser webview gets none.
    let attrs =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "start_session",
            "send_prompt",
            "confirm_action",
            "stop_agent",
            "end_session",
            "log_agent_action",
            "get_profiles",
            "create_profile",
            "rename_profile",
            "select_profile",
            "delete_profile",
            "save_api",
            "delete_api",
            "move_api",
        ]));
    tauri_build::try_build(attrs).expect("failed to run tauri-build");
}
