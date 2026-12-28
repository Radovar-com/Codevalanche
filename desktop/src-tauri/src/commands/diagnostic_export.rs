use super::{
    shell_reply::{DiagnosticDialog, DialogFailed, DialogSaved, Flag},
    diagnostic_export_file::{write_new_zip, MAX_ZIP_BYTES, MIN_ZIP_BYTES},
    ShellState,
};
use crate::host_bridge::authorize_studio_caller;
use base64::Engine as _;
use tauri::{Manager, State, WebviewWindow};

pub const DIAGNOSTIC_EXPORT_COMMANDS: &[&str] = &["diagnostic_export_save"];

const MAX_TITLE_BYTES: usize = 240;

#[derive(Debug, serde::Serialize)]
pub(crate) enum DiagnosticSaveError {
    #[serde(rename = "unauthorized_sender")]
    Unauthorized,
    #[serde(rename = "diagnostic_zip_invalid")]
    Invalid,
    #[serde(rename = "diagnostic_save_failed")]
    Failed,
}

#[derive(Debug, serde::Serialize)]
#[serde(transparent)]
pub struct DiagnosticSaveResult(serde_json::Value);

impl DiagnosticSaveResult {
    fn complete(cancelled: bool) -> Self {
        Self(DiagnosticDialog::send(DialogSaved { ok: Flag, cancelled }))
    }

    fn refused(error: DiagnosticSaveError) -> Self {
        Self(DiagnosticDialog::send(DialogFailed { ok: Flag, error }))
    }
}

/// Local export with a native destination picker; no arbitrary path from IPC.
#[tauri::command]
pub async fn diagnostic_export_save(
    window: WebviewWindow,
    state: State<'_, ShellState>,
    zip: String,
    title: String,
) -> Result<DiagnosticSaveResult, ()> {
    if authorize_studio_caller(&window, &state).is_err() {
        return Ok(DiagnosticSaveResult::refused(DiagnosticSaveError::Unauthorized));
    }
    if zip.len() > MAX_ZIP_BYTES.div_ceil(3) * 4
        || title.len() > MAX_TITLE_BYTES
        || title.chars().any(char::is_control)
    {
        return Ok(DiagnosticSaveResult::refused(DiagnosticSaveError::Invalid));
    }
    let bytes = match base64::engine::general_purpose::STANDARD.decode(zip) {
        Ok(bytes)
            if bytes.len() <= MAX_ZIP_BYTES
                && bytes.len() >= MIN_ZIP_BYTES
                && bytes.starts_with(b"PK\x03\x04") =>
        {
            bytes
        }
        _ => return Ok(DiagnosticSaveResult::refused(DiagnosticSaveError::Invalid)),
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
            .ok_or(DiagnosticSaveError::Failed)?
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
                Some(file) => Some(file.into_path().map_err(|_| DiagnosticSaveError::Failed)?),
                None => None,
            }
        };
        let Some(target) = selected else {
            return Ok(DiagnosticSaveResult::complete(true));
        };
        write_new_zip(&target, &bytes).map_err(|_| DiagnosticSaveError::Failed)?;
        Ok::<DiagnosticSaveResult, DiagnosticSaveError>(DiagnosticSaveResult::complete(false))
    })
    .await;
    Ok(match result {
        Ok(Ok(value)) => value,
        _ => DiagnosticSaveResult::refused(DiagnosticSaveError::Failed),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, to_value};

    #[test]
    fn diagnostic_save_wire_preserves_the_three_dialog_outcomes() {
        for cancelled in [false, true] {
            let answer = DiagnosticSaveResult::complete(cancelled);
            assert_eq!(to_value(answer).unwrap(), json!({"ok":true,"cancelled":cancelled}));
        }
        for (error, code) in [
            (DiagnosticSaveError::Unauthorized, "unauthorized_sender"),
            (DiagnosticSaveError::Invalid, "diagnostic_zip_invalid"),
            (DiagnosticSaveError::Failed, "diagnostic_save_failed"),
        ] {
            let answer = DiagnosticSaveResult::refused(error);
            assert_eq!(to_value(answer).unwrap(), json!({"ok":false,"error":code}));
        }
    }
}
