//! PC resources for the Studio: watch, unwatch, the last snapshot. Each new
//! snapshot arrives as the `codevalanche-desktop:host-load` event while the
//! Studio watches (`crate::host_load`).
//!
//! `host_load_watch { watcherId? }` starts or renews a 30 s lease and answers
//! `{ ok, watcherId, snapshot }`; `host_load_unwatch { watcherId }` ends it;
//! `host_load_snapshot null` answers `{ ok, snapshot }` without measuring.

use super::shell_reply::{Ack, Flag, Refused, Sample, Snapshot, Unwatch, Watch, Watching};
use serde_json::Value;
use tauri::{Manager, State, WebviewWindow};

use super::validation::{exact_object, Refusal};
use super::ShellState;
use crate::host_bridge::authorize_studio_caller;

pub const HOST_LOAD_COMMANDS: &[&str] = &["host_load_snapshot", "host_load_unwatch", "host_load_watch"];
/// The bridge methods these commands serve (`desktop-host-contract.snapshot.json`);
/// `hostLoad.onSnapshot` is the `codevalanche-desktop:host-load` event.
pub const PATHS: &[&str] = &["hostLoad.onSnapshot", "hostLoad.snapshot", "hostLoad.unwatch", "hostLoad.watch"];

const REQUEST_INVALID: &str = "host_load_request_invalid";
const UNAUTHORIZED: &str = "unauthorized_sender";
/// The Studio's watcher keys are its own; the bridge's key is not one of them.
const STUDIO_PREFIX: &str = "studio:";
const MAX_WATCHER_ID: usize = 64;

fn watcher_id(value: Option<&Value>) -> Result<Option<String>, Refusal> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id))
            if !id.is_empty()
                && id.len() <= MAX_WATCHER_ID
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) =>
        {
            Ok(Some(id.clone()))
        }
        Some(_) => Err(Refusal(REQUEST_INVALID)),
    }
}

/// `{ watcherId? }` for watch (none: a new id), `{ watcherId }` for unwatch.
pub fn validate_request(action: &str, request: &Value) -> Result<Option<String>, Refusal> {
    match action {
        "snapshot" if request.is_null() => Ok(None),
        "watch" if request.is_null() => Ok(None),
        "watch" => watcher_id(exact_object(request, &[], &["watcherId"], REQUEST_INVALID)?.get("watcherId")),
        "unwatch" => match watcher_id(exact_object(request, &["watcherId"], &[], REQUEST_INVALID)?.get("watcherId"))? {
            Some(id) => Ok(Some(id)),
            None => Err(Refusal(REQUEST_INVALID)),
        },
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

fn new_watcher_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// The commands' behaviour, apart from the window check.
pub fn answer(action: &str, request: &Value) -> Value {
    let id = match validate_request(action, request) {
        Ok(id) => id,
        Err(refusal) => {
            let denied = Refused::new(refusal.code());
            return match action {
                "watch" => Watch::send(denied),
                "unwatch" => Unwatch::send(denied),
                _ => Snapshot::send(denied),
            };
        }
    };
    let service = crate::host_load::service();
    match action {
        "watch" => {
            let id = id.unwrap_or_else(new_watcher_id);
            service.watch(&format!("{STUDIO_PREFIX}{id}"), crate::host_load::STUDIO_LEASE);
            Watch::send(Watching { ok: Flag, watcher_id: id, snapshot: service.latest() })
        }
        "unwatch" => {
            if let Some(id) = id {
                service.unwatch(&format!("{STUDIO_PREFIX}{id}"));
            }
            Unwatch::send(Ack { ok: Flag })
        }
        _ => Snapshot::send(Sample { ok: Flag, snapshot: service.latest() }),
    }
}

#[tauri::command]
pub async fn host_load_watch(window: WebviewWindow, shell: State<'_, ShellState>, request: Value) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &shell).is_err() {
        return Ok(Watch::send(Refused::new(UNAUTHORIZED)));
    }
    crate::host_load::install_studio_emitter(window.app_handle());
    Ok(answer("watch", &request))
}

#[tauri::command]
pub async fn host_load_unwatch(window: WebviewWindow, shell: State<'_, ShellState>, request: Value) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &shell).is_err() {
        return Ok(Unwatch::send(Refused::new(UNAUTHORIZED)));
    }
    Ok(answer("unwatch", &request))
}

#[tauri::command]
pub async fn host_load_snapshot(window: WebviewWindow, shell: State<'_, ShellState>, request: Value) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &shell).is_err() {
        return Ok(Snapshot::send(Refused::new(UNAUTHORIZED)));
    }
    Ok(answer("snapshot", &request))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requests_are_closed_shapes() {
        assert_eq!(validate_request("watch", &Value::Null), Ok(None));
        assert_eq!(validate_request("watch", &json!({ "watcherId": "abc_1" })), Ok(Some("abc_1".into())));
        assert!(validate_request("watch", &json!({ "watcherId": "a b" })).is_err());
        assert!(validate_request("watch", &json!({ "watcherId": "x".repeat(65) })).is_err());
        assert!(validate_request("watch", &json!({ "other": 1 })).is_err());
        assert!(validate_request("unwatch", &json!({})).is_err());
        assert!(validate_request("unwatch", &Value::Null).is_err());
        assert_eq!(validate_request("unwatch", &json!({ "watcherId": "abc" })), Ok(Some("abc".into())));
        assert_eq!(validate_request("snapshot", &Value::Null), Ok(None));
        assert!(validate_request("snapshot", &json!({})).is_err());
    }

    #[test]
    fn the_studio_watches_then_unwatches_and_sampling_stops() {
        let _shared = crate::host_load::shared_sampler_test_guard();
        let service = crate::host_load::service();
        let watched = answer("watch", &Value::Null);
        assert_eq!(watched["ok"], true);
        let id = watched["watcherId"].as_str().unwrap().to_owned();
        assert!(service.sampling());
        assert!(service.latest_within(std::time::Duration::from_secs(10)).is_some());
        let renewed = answer("watch", &json!({ "watcherId": id }));
        assert_eq!(renewed["watcherId"], id.as_str());
        assert_eq!(renewed["snapshot"]["v"], 1);
        assert_eq!(answer("unwatch", &json!({ "watcherId": id })), json!({ "ok": true }));
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while service.sampling() && std::time::Instant::now() < end {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(!service.sampling(), "no watcher left, no sampling");
        assert_eq!(answer("snapshot", &Value::Null)["snapshot"]["v"], 1, "the last snapshot stays readable");
    }
}
