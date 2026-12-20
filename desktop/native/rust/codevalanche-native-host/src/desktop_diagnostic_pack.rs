//! Diagnostic export domain; session-token lifecycle remains shared by both backends.
use crate::desktop_diagnostic_redaction as redaction;
use crate::studio_app_ui_state::js_json::{self, JsValue as J, JsValueGuard};
use serde_json::{json, Value};
fn text(value: &J) -> Option<&[u16]> {
    if let J::String(value) = value {
        Some(value)
    } else {
        None
    }
}
fn valid_token(token: &[u16]) -> bool {
    token.len() == 48 && token.iter().all(|n| matches!(n,48..=57|97..=102))
}
fn validate(request: &Value) -> Value {
    let Ok(body) = js_json::parse(request["bodyJson"].as_str().unwrap_or("null")) else {
        return json!({"ok":false});
    };
    let body = JsValueGuard::new(body);
    let Some(action) = body.get("action").and_then(text) else {
        return json!({"ok":false});
    };
    if action == redaction::units("prepare") {
        let version = body
            .get("appVersion")
            .filter(|v| text(v).is_some_and(|s| s.len() <= 100))
            .map(|v| js_json::stringify(v, false));
        return json!({"ok":true,"action":"prepare","appVersionJson":version.or_else(||request["defaultAppVersionJson"].as_str().map(str::to_owned))});
    }
    let Some(token) = body.get("token").and_then(text).filter(|t| valid_token(t)) else {
        return json!({"ok":false});
    };
    if action == redaction::units("discard") {
        return json!({"ok":true,"action":"discard","token":String::from_utf16_lossy(token)});
    }
    let Some(selected) = body.get("selected") else {
        return json!({"ok":false});
    };
    if action != redaction::units("download")
        || !matches!(selected,J::Array(items) if items.len()<=7&&items.iter().all(|v|text(v).is_some_and(|s|s.len()<=60)))
    {
        return json!({"ok":false});
    }
    json!({"ok":true,"action":"download","token":String::from_utf16_lossy(token),"selectedJson":js_json::stringify(selected,false)})
}
pub fn execute(request: &Value) -> Value {
    if request["operation"] == "redactionContract" {
        let text: Vec<u16> = request["textUnits"]
            .as_array()
            .map(|v| v.iter().map(|n| n.as_u64().unwrap_or(0) as u16).collect())
            .unwrap_or_default();
        let value = js_json::parse(request["jsonText"].as_str().unwrap_or("null"))
            .unwrap_or(js_json::JsValue::Null);
        return json!({"textUnits":redaction::strict(&text),"scan":redaction::scan(&text),"redactedJson":redaction::pretty(&redaction::value(value,0))});
    }
    match request["operation"].as_str() {
        Some("validate") => validate(request),
        Some("collect") => match crate::desktop_diagnostic_collector::collect(request) {
            Ok(preview) => json!({"ok":true,"previewJson":js_json::stringify(&preview,false)}),
            Err(()) => json!({"ok":false}),
        },
        Some("zip") => {
            let preview = js_json::parse(request["previewJson"].as_str().unwrap_or("null"))
                .ok()
                .map(JsValueGuard::new);
            let selected = js_json::parse(request["selectedJson"].as_str().unwrap_or("null"))
                .ok()
                .map(JsValueGuard::new);
            match (preview, selected) {
                (Some(preview), Some(selected)) => match preview
                    .get("files")
                    .and_then(|files| crate::desktop_diagnostic_zip::build(files, &selected).ok())
                {
                    Some(zip) => {
                        json!({"ok":true,"bodyBase64":codevalanche_native_protocol::bulk::base64_encode(&zip)})
                    }
                    None => json!({"ok":false}),
                },
                _ => json!({"ok":false}),
            }
        }
        _ => json!({"ok":false}),
    }
}
