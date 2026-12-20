//! Complete local feature-flags route domain. The verified remote authority
//! stays with the existing feed observer; the caller supplies its live decision.

use crate::studio_app_ui_state::js_json::{self, JsValue as J, JsValueGuard};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

const SCHEMA: &str = "codevalanche.feature-flags@1";
const PHONE: &str = "phoneCompanion";
const DEFAULTS: &str =
    include_str!("../../../../../lib/desktop/codevalancheFeatureFlagDefaults.json");
static MUTATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// Filesystem location and live remote state arrive only after route auth.
/// Both success variants come from the same native snapshot. The adapter can
/// select the current verified remote decision after asynchronous native I/O.
pub fn handle(
    flags_path: Option<&Path>,
    environment_override: Option<&str>,
    remotely_disabled: bool,
    method: &str,
    body: &str,
) -> Value {
    if method == "GET" {
        return snapshot(flags_path, environment_override, remotely_disabled);
    }
    let Ok(raw) = js_json::parse(body) else {
        return error(400, "feature_flags_request_invalid");
    };
    let raw = JsValueGuard::new(raw);
    let Some(entries) = raw.as_object() else {
        return error(400, "feature_flags_request_invalid");
    };
    let Some(J::Bool(choice)) = raw.get(PHONE) else {
        return error(400, "feature_flags_request_invalid");
    };
    if entries.len() != 1 {
        return error(400, "feature_flags_request_invalid");
    }
    let Some(path) = flags_path else {
        return error(409, "feature_flags_unavailable");
    };
    let _guard = MUTATION_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if publish(path, *choice).is_err() {
        return error(500, "feature_flags_persist_failed");
    }
    // The retained writer rereads its committed file for the success snapshot.
    snapshot(flags_path, environment_override, remotely_disabled)
}

fn read_document(path: Option<&Path>) -> J {
    let Some(path) = path else {
        return J::Object(Vec::new());
    };
    let Ok(bytes) = fs::read(path) else {
        return J::Object(Vec::new());
    };
    // Node's UTF-8 read replaces invalid byte sequences, and strips one BOM.
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let Ok(value) = js_json::parse(text) else {
        return J::Object(Vec::new());
    };
    if value.as_object().is_some()
        && value.get("schema") == Some(&J::String(js_json::utf16(SCHEMA)))
    {
        value
    } else {
        js_json::discard(value);
        J::Object(Vec::new())
    }
}

fn snapshot(path: Option<&Path>, environment: Option<&str>, remote: bool) -> Value {
    let document = JsValueGuard::new(read_document(path));
    let choice = match document.get("flags").and_then(|flags| flags.get(PHONE)) {
        Some(J::Bool(choice)) => Some(*choice),
        _ => None,
    };
    let enabled_body = body(choice, environment, false);
    let disabled_body = body(choice, environment, true);
    json!({
        "status":200,
        "noStore":true,
        "bodyJson": if remote { &disabled_body } else { &enabled_body },
        "remoteEnabledBodyJson":enabled_body,
        "remoteDisabledBodyJson":disabled_body,
    })
}

fn body(choice: Option<bool>, environment: Option<&str>, remote: bool) -> String {
    let default_enabled = serde_json::from_str::<Value>(DEFAULTS)
        .ok()
        .and_then(|defaults| defaults.get(PHONE).and_then(Value::as_bool))
        == Some(true);
    let (enabled, source) = if remote {
        (false, "remote")
    } else if let Some(environment) = parse_override(environment) {
        (environment, "environment")
    } else if choice == Some(false) && default_enabled {
        (false, "local")
    } else {
        (default_enabled, "default")
    };
    // Build the public key order explicitly, matching the retained route.
    let choice = choice.map_or("null", |choice| if choice { "true" } else { "false" });
    format!(
        "{{\"ok\":true,\"flags\":{{\"phoneCompanion\":{{\"enabled\":{enabled},\"localChoice\":{choice},\"defaultEnabled\":{default_enabled},\"remotelyDisabled\":{remote},\"source\":\"{source}\"}}}}}}"
    )
}

fn parse_override(value: Option<&str>) -> Option<bool> {
    match value?
        .trim_matches(js_whitespace)
        .to_ascii_lowercase()
        .as_str()
    {
        "1" | "on" | "true" => Some(true),
        "0" | "off" | "false" => Some(false),
        _ => None,
    }
}

fn js_whitespace(ch: char) -> bool {
    matches!(ch, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
        | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn set(object: &mut J, name: &str, next: J) {
    let J::Object(entries) = object else {
        unreachable!("object normalized before mutation")
    };
    let name = js_json::utf16(name);
    if let Some((_, value)) = entries.iter_mut().find(|(key, _)| key == &name) {
        js_json::discard(std::mem::replace(value, next));
    } else {
        entries.push((name, next));
    }
}

fn publish(path: &Path, choice: bool) -> std::io::Result<()> {
    let mut document = read_document(Some(path));
    if document.get("flags").and_then(J::as_object).is_none() {
        set(&mut document, "flags", J::Object(Vec::new()));
    }
    let J::Object(entries) = &mut document else {
        unreachable!()
    };
    let flags = entries
        .iter_mut()
        .find(|(name, _)| name == &js_json::utf16("flags"))
        .unwrap();
    set(&mut flags.1, PHONE, J::Bool(choice));
    // Unknown top-level keys survive, including __proto__ and UTF-16 strings.
    // A fresh document uses the legacy schema,flags order.
    if document.get("schema").is_none() {
        let J::Object(entries) = &mut document else {
            unreachable!()
        };
        entries.insert(
            0,
            (js_json::utf16("schema"), J::String(js_json::utf16(SCHEMA))),
        );
    }
    let serialized = format!("{}\n", js_json::stringify(&document, true));
    js_json::discard(document);
    // P12: the canonical writer stages, syncs and publishes in one rename.
    codevalanche_fs_journal::atomic::replace_file(path, serialized.as_bytes()).map_err(std::io::Error::other)
}

fn error(status: u16, message: &str) -> Value {
    json!({"status":status,"noStore":true,"bodyJson":format!("{{\"ok\":false,\"error\":\"{message}\"}}")})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> std::path::PathBuf {
        let id = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "astra124-feature-flags-{}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn refuses_closed_body_and_missing_path_before_filesystem_work() {
        for body in [
            "",
            "null",
            "[]",
            "{}",
            r#"{"phoneCompanion":1}"#,
            r#"{"phoneCompanion":true,"extra":1}"#,
        ] {
            assert_eq!(handle(None, None, false, "PUT", body)["status"], 400);
        }
        assert_eq!(
            handle(None, None, false, "PUT", r#"{"phoneCompanion":true}"#)["status"],
            409
        );
    }

    #[test]
    fn computes_both_remote_variants_from_one_local_snapshot() {
        let root = profile();
        let path = root.join("feature-flags.json");
        let result = handle(
            Some(&path),
            Some(" \u{feff}ON\u{feff} "),
            false,
            "PUT",
            r#"{"phoneCompanion":true}"#,
        );
        assert_eq!(result["status"], 200);
        let enabled: Value =
            serde_json::from_str(result["remoteEnabledBodyJson"].as_str().unwrap()).unwrap();
        let disabled: Value =
            serde_json::from_str(result["remoteDisabledBodyJson"].as_str().unwrap()).unwrap();
        // The build default is whatever the shared defaults file says (on since
        // 17 Dec 2026); the remote kill switch still wins over it.
        let build_default = serde_json::from_str::<Value>(DEFAULTS).unwrap()[PHONE] == json!(true);
        assert_eq!(
            enabled["flags"][PHONE],
            json!({"enabled":true,"localChoice":true,"defaultEnabled":build_default,"remotelyDisabled":false,"source":"environment"})
        );
        assert_eq!(
            disabled["flags"][PHONE],
            json!({"enabled":false,"localChoice":true,"defaultEnabled":build_default,"remotelyDisabled":true,"source":"remote"})
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_publish_replaces_the_file_whole_and_leaves_no_staging_file() {
        let _guard = MUTATION_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let root = profile();
        let path = root.join("feature-flags.json");
        fs::write(&path, b"{\"schema\":\"codevalanche.feature-flags@1\",\"flags\":{},\"kept\":1}
").unwrap();
        publish(&path, true).unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["flags"][PHONE], true);
        assert_eq!(saved["kept"], 1, "unknown keys survive");
        let names: Vec<_> = fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("feature-flags.json")], "no staging file is left");
        fs::remove_dir_all(root).unwrap();
    }
}
