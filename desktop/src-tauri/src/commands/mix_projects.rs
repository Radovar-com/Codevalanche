//! Studio-only adapter. No renderer path is ever accepted as a filesystem root.
use super::ShellState;
use crate::host_bridge::authorize_studio_caller;
use serde_json::Value;
use tauri::{State, WebviewWindow};

mod store;

#[tauri::command]
pub async fn mix_projects(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    request: Value,
) -> Result<Value, &'static str> {
    authorize_studio_caller(&window, &shell)?;
    let profile = shell.user_data_path.clone();
    tauri::async_runtime::spawn_blocking(move || store::execute(&profile, request))
        .await
        .map_err(|_| "mix_project_unavailable")?
}
