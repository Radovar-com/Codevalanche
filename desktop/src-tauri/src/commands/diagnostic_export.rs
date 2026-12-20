use super::{
    diagnostic_export_file::{write_new_zip, MAX_ZIP_BYTES},
    ShellState,
};
use crate::host_bridge::authorize_studio_caller;
use base64::Engine as _;
use serde_json::{json, Value};
use tauri::{Manager, State, WebviewWindow};

pub const DIAGNOSTIC_EXPORT_COMMANDS: &[&str] = &["diagnostic_export_save"];

/// Local export with a native destination picker; no arbitrary path from IPC.
#[tauri::command]
pub async fn diagnostic_export_save(
    window: WebviewWindow,
    state: State<'_, ShellState>,
    zip: String,
    title: String,
) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &state).is_err() {
        return Ok(json!({ "ok": false, "error": "unauthorized_sender" }));
    }
    if zip.len() > MAX_ZIP_BYTES.div_ceil(3) * 4
        || title.len() > 240
        || title.chars().any(char::is_control)
    {
        return Ok(json!({ "ok": false, "error": "diagnostic_zip_invalid" }));
    }
    let bytes = match base64::engine::general_purpose::STANDARD.decode(zip) {
        Ok(bytes)
            if bytes.len() <= MAX_ZIP_BYTES
                && bytes.len() >= 22
                && bytes.starts_with(b"PK\x03\x04") =>
        {
            bytes
        }
        _ => return Ok(json!({ "ok": false, "error": "diagnostic_zip_invalid" })),
    };
    let app = window.app_handle().clone();
    let now = time::OffsetDateTime::now_utc();
    let file_name = format!(
        "codevalanche-diagnostics-{:04}{:02}{:02}-{:02}{:02}{:02}.zip",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    );
    let result = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let selected = {
            let owner =
                crate::window::studio_dialog::studio_dialog_owner(&app, "diagnostic_export");
            crate::window::dialog_centring::show_owned_dialog(owner, move |owner| {
                let dialog = rfd::FileDialog::new()
                    .set_title(&title)
                    .set_file_name(&file_name)
                    .add_filter("ZIP", &["zip"]);
                let dialog = dialog.set_parent(owner);
                dialog.save_file()
            })
            .ok_or("diagnostic_save_failed")?
        };
        #[cfg(not(windows))]
        let selected = {
            use tauri_plugin_dialog::DialogExt;
            let dialog = app
                .dialog()
                .file()
                .set_title(&title)
                .set_file_name(&file_name)
                .add_filter("ZIP", &["zip"]);
            let dialog =
                match crate::window::studio_dialog::studio_dialog_window(&app, "diagnostic_export")
                {
                    Some(studio) => dialog.set_parent(&studio),
                    None => dialog,
                };
            match dialog.blocking_save_file() {
                Some(file) => Some(file.into_path().map_err(|_| "diagnostic_save_failed")?),
                None => None,
            }
        };
        let Some(target) = selected else {
            return Ok(json!({ "ok": true, "cancelled": true }));
        };
        write_new_zip(&target, &bytes).map_err(|_| "diagnostic_save_failed")?;
        Ok::<Value, &str>(json!({ "ok": true, "cancelled": false }))
    })
    .await;
    Ok(match result {
        Ok(Ok(value)) => value,
        _ => json!({ "ok": false, "error": "diagnostic_save_failed" }),
    })
}
