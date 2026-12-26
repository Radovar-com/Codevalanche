//! Settings-side authority for Computer Use.
//!
//! Runtime state belongs to the sidecar because the Codex/Claude harnesses and
//! their shared native host live there. The shell talks only to its authenticated
//! loopback proxy, so Settings and the model observe the same process and session.

use serde_json::{json, Value};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

use super::platform::ComputerUsePipController;
use super::sidecar_http::request_json;

pub const COMPUTER_USE_ROUTE: &str = "/api/codevalanche-desktop/computer-use";
pub const COMPUTER_USE_PIP_LABEL: &str = "computer-use-pip";

pub struct ComputerUseAuthorityState {
    proxy_origin: String,
}

pub fn native_observation_pip_controller(
    app: tauri::AppHandle,
    proxy_origin: String,
) -> ComputerUsePipController {
    std::sync::Arc::new(move |action, request| match action {
        "show" => {
            let session_id = request
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let preflight = request_json(
                &proxy_origin,
                COMPUTER_USE_ROUTE,
                Some(&json!({
                    "action": "preview",
                    "request": { "sessionId": session_id }
                })),
                None,
            );
            let ready = preflight
                .ok()
                .and_then(|response| response.body)
                .is_some_and(|body| body.get("ok").and_then(Value::as_bool) == Some(true));
            if !ready {
                return json!({ "ok": false, "error": "computer_use_pip_session_stale" });
            }
            if let Some(window) = app.get_webview_window(COMPUTER_USE_PIP_LABEL) {
                let _ = window.show();
                let _ = window.set_focus();
                return json!({ "ok": true, "visible": true, "source": "latest_native_observation" });
            }
            let Ok(url) = tauri::Url::parse(&format!("{proxy_origin}/studio/computer-use-pip"))
            else {
                return json!({ "ok": false, "error": "computer_use_pip_url_invalid" });
            };
            let Some(state) = app.try_state::<crate::commands::ShellState>() else {
                return json!({ "ok": false, "error": "computer_use_pip_open_failed" });
            };
            let builder = WebviewWindowBuilder::new(&app, COMPUTER_USE_PIP_LABEL, WebviewUrl::External(url.clone()));
            match crate::window::computer_use_presence::with_studio_browser_store(builder, &state.user_data_path, url)
                .initialization_script(crate::default_theme::initialization_script())
                .title("Codevalanche Computer Use")
                .inner_size(440.0, 320.0)
                .min_inner_size(320.0, 220.0)
                .always_on_top(true)
                .resizable(true)
                .build()
            {
                Ok(_) => {
                    json!({ "ok": true, "visible": true, "source": "latest_native_observation" })
                }
                Err(_) => json!({ "ok": false, "error": "computer_use_pip_open_failed" }),
            }
        }
        "hide" => {
            if let Some(window) = app.get_webview_window(COMPUTER_USE_PIP_LABEL) {
                let _ = window.hide();
            }
            json!({ "ok": true, "visible": false })
        }
        "focus" => match app.get_webview_window(COMPUTER_USE_PIP_LABEL) {
            Some(window) => match window.show().and_then(|()| window.set_focus()) {
                Ok(()) => json!({ "ok": true, "visible": true }),
                Err(_) => json!({ "ok": false, "error": "computer_use_pip_focus_failed" }),
            },
            None => json!({ "ok": false, "error": "computer_use_pip_session_stale" }),
        },
        _ => json!({ "ok": false, "error": "computer_use_pip_request_invalid" }),
    })
}

impl ComputerUseAuthorityState {
    pub fn new(proxy_origin: String) -> Self {
        Self { proxy_origin }
    }

    pub fn invoke(&self, action: &str, request: &Value) -> Value {
        if action == "open_permission_settings" {
            return open_permission_settings(
                request
                    .get("permission")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            );
        }
        let body = json!({ "action": action, "request": request });
        match request_json(&self.proxy_origin, COMPUTER_USE_ROUTE, Some(&body), None) {
            Ok(response) if (200..300).contains(&response.status) => response.body.unwrap_or_else(
                || json!({ "ok": false, "error": "computer_use_response_invalid" }),
            ),
            Ok(response) => response.body.unwrap_or_else(
                || json!({ "ok": false, "error": "computer_use_authority_unavailable" }),
            ),
            Err(_) => json!({ "ok": false, "error": "computer_use_authority_unavailable" }),
        }
    }
}

#[cfg(target_os = "macos")]
fn open_permission_settings(permission: &str) -> Value {
    let uri = match permission {
        "screen_recording" => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        }
        "accessibility" => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        }
        _ => return json!({ "ok": false, "error": "computer_use_permission_request_invalid" }),
    };
    match std::process::Command::new("open").arg(uri).spawn() {
        Ok(_) => json!({ "ok": true }),
        Err(_) => json!({ "ok": false, "error": "computer_use_permission_settings_open_failed" }),
    }
}

#[cfg(not(target_os = "macos"))]
fn open_permission_settings(_permission: &str) -> Value {
    json!({ "ok": false, "error": "computer_use_permission_settings_not_required" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_settings_never_take_a_renderer_url() {
        let answer = open_permission_settings("renderer-chosen-url");
        assert_eq!(answer["ok"], json!(false));
    }
}
