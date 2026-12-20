//! Renderer-management commands for the native Computer Use authority.
//!
//! Model actions never cross this surface. They remain inside the sidecar's
//! provider harness and its native host port. These commands expose only the
//! settings/status operations a user can initiate from the main Studio window.

use serde_json::{json, Value};
use tauri::{State, WebviewWindow};

use super::authorities::computer_use::ComputerUseAuthorityState;
use super::validation::{exact_object, Refusal};
use super::ShellState;
use crate::host_bridge::authorize_studio_caller;

pub const COMPUTER_USE_COMMANDS: &[&str] = &[
    "computer_use_open_permission_settings",
    "computer_use_revoke_rule",
    "computer_use_status",
    "computer_use_stop",
    "computer_use_upsert_rule",
];

const REQUEST_INVALID: &str = "computer_use_settings_request_invalid";
const MAX_IDENTIFIER: usize = 256;

fn is_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_IDENTIFIER
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

/// The id of a rule the user asks to remove. It names an existing rule and is
/// matched exactly by the host, so it only has to be bounded, non-blank and
/// free of control characters. Older rules carry whatever id the model typed
/// (spaces included), and the strict identifier check above made exactly those
/// impossible to remove from Settings (CU-16).
fn is_rule_id(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_IDENTIFIER
        && !value.chars().any(char::is_control)
}

pub fn validate_request(action: &str, request: &Value) -> Result<(), Refusal> {
    match action {
        "status" | "stop" if request.is_null() => Ok(()),
        "open_permission_settings" => {
            let object = exact_object(request, &["permission"], &[], REQUEST_INVALID)?;
            match object.get("permission").and_then(Value::as_str) {
                Some("screen_recording" | "accessibility") => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        "upsert_rule" => {
            let object = exact_object(request, &["appId", "decision"], &[], REQUEST_INVALID)?;
            if object.get("decision").and_then(Value::as_str) != Some("deny") {
                return Err(Refusal(REQUEST_INVALID));
            }
            match object.get("appId").and_then(Value::as_str) {
                Some(app_id) if is_identifier(app_id) => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        "revoke_rule" => {
            let object = exact_object(request, &["grantId"], &[], REQUEST_INVALID)?;
            match object.get("grantId").and_then(Value::as_str) {
                Some(grant_id) if is_rule_id(grant_id) => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

fn run(
    window: &WebviewWindow,
    shell: &ShellState,
    authority: &ComputerUseAuthorityState,
    action: &'static str,
    request: Value,
) -> Value {
    if authorize_studio_caller(window, shell).is_err() {
        return json!({ "ok": false, "error": "unauthorized_sender" });
    }
    if let Err(refusal) = validate_request(action, &request) {
        return refusal.to_value();
    }
    authority.invoke(action, &request)
}

#[tauri::command]
pub async fn computer_use_status(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    authority: State<'_, ComputerUseAuthorityState>,
) -> Result<Value, ()> {
    Ok(run(&window, &shell, &authority, "status", Value::Null))
}

#[tauri::command]
pub async fn computer_use_open_permission_settings(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    authority: State<'_, ComputerUseAuthorityState>,
    request: Value,
) -> Result<Value, ()> {
    Ok(run(
        &window,
        &shell,
        &authority,
        "open_permission_settings",
        request,
    ))
}

#[tauri::command]
pub async fn computer_use_upsert_rule(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    authority: State<'_, ComputerUseAuthorityState>,
    request: Value,
) -> Result<Value, ()> {
    Ok(run(&window, &shell, &authority, "upsert_rule", request))
}

#[tauri::command]
pub async fn computer_use_revoke_rule(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    authority: State<'_, ComputerUseAuthorityState>,
    request: Value,
) -> Result<Value, ()> {
    Ok(run(&window, &shell, &authority, "revoke_rule", request))
}

#[tauri::command]
pub async fn computer_use_stop(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    authority: State<'_, ComputerUseAuthorityState>,
) -> Result<Value, ()> {
    Ok(run(&window, &shell, &authority, "stop", Value::Null))
}
