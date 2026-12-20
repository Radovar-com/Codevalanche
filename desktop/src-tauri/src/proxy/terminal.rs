//! The terminal command uses the existing loopback proxy and launch token.
use http::{HeaderMap, Method};
use std::{collections::HashMap, sync::{Arc, Mutex, OnceLock}};
use serde_json::Value;
use super::cookies::SessionCookieJar;
use uuid::Uuid;

pub const PREFIX: &str = "/__codevalanche/terminal/";
type Open = Arc<dyn Fn(Value, Uuid) -> bool + Send + Sync>;
static OPENERS: OnceLock<Mutex<HashMap<String, Open>>> = OnceLock::new();
pub fn register(origin: &str, callback: Open) {
    if let Ok(mut entries) = OPENERS.get_or_init(Default::default).lock() { entries.insert(origin.to_owned(), callback); }
}
pub(crate) fn open(origin: &str, value: Value, epoch: Uuid) -> bool {
    OPENERS.get().and_then(|entries| entries.lock().ok()?.get(origin).cloned()).is_some_and(|callback| callback(value, epoch))
}
pub fn unregister(origin: &str) {
    if let Some(entries) = OPENERS.get() { if let Ok(mut entries) = entries.lock() { entries.remove(origin); } }
}

pub(crate) fn session_current(jar: &SessionCookieJar, epoch: Uuid) -> bool {
    jar.current_bound(super::cookies::now_ms()).is_some_and(|(_,current)|current.opaque_id()==epoch)
}

/// No browser credentials or metadata can use this native-only door.
pub fn admitted(headers: &HeaderMap, origin: &str, token: &str) -> bool {
    !token.is_empty()
        && ["origin", "cookie", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "upgrade"].iter().all(|key| !headers.contains_key(*key))
        && headers.get("host").and_then(|v| v.to_str().ok()) == origin.strip_prefix("http://")
        && headers.get("x-codevalanche-desktop-launch-token").and_then(|v| v.to_str().ok()).is_some_and(|candidate| super::secure_eq(token, candidate))
}
fn id(value: &str) -> bool { !value.is_empty() && value.len() <= 160 && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'_'|b'-'|b'.'|b':')) && value != "." && value != ".." }
pub fn forward_path(method: &Method, target: &str) -> Option<String> {
    let target = target.strip_prefix(PREFIX)?;
    if (target == "api/codevalanche/workspaces" && [Method::GET,Method::POST].contains(method))
        || (target == "api/codevalanche-desktop/agent/running" && method == Method::GET)
    { return Some(format!("/{target}")); }
    let rest = target.strip_prefix("api/codevalanche/workspaces/")?;
    let (workspace, suffix) = rest.split_once('/')?;
    if !id(workspace) { return None; }
    if (suffix.strip_prefix("conversations/").is_some_and(id) && method == Method::GET)
        || (suffix == "conversations" && [Method::GET,Method::POST].contains(method))
        || (suffix == "conversations?limit=20" && method == Method::GET)
    { Some(format!("/{target}")) } else { None }
}
pub fn valid_open(value: &Value) -> bool {
    let Some(object) = value.as_object() else { return false; };
    object.keys().all(|key| ["workspaceId","conversationId","text"].contains(&key.as_str()))
        && ["workspaceId","conversationId"].iter().all(|key| object.get(*key).and_then(Value::as_str).is_some_and(id))
        && object.get("text").is_none_or(|value| value.as_str().is_some_and(|text| !text.trim().is_empty() && text.chars().count() <= 100_000))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_queued_terminal_request_dies_with_its_session_epoch() {
        let jar=SessionCookieJar::new(super::super::cookies::SessionAuthority::Accounts);
        jar.adopt("synthetic-a",None);
        let epoch=jar.current_bound(1).unwrap().1.opaque_id();
        assert!(session_current(&jar,epoch));
        jar.clear();assert!(!session_current(&jar,epoch));
        jar.adopt("synthetic-a",None);assert!(!session_current(&jar,epoch));
    }
    #[test]
    fn admission_is_native_token_only_and_exact_host() {
        let mut headers=HeaderMap::new();
        headers.insert("host", "127.0.0.1:3000".parse().unwrap());
        headers.insert("x-codevalanche-desktop-launch-token", "abc".parse().unwrap());
        assert!(admitted(&headers,"http://127.0.0.1:3000","abc"));
        for name in ["origin","cookie","sec-fetch-site","sec-fetch-mode","upgrade"] {
            headers.insert(name, "null".parse().unwrap());
            assert!(!admitted(&headers,"http://127.0.0.1:3000","abc"),"{name}");
            headers.remove(name);
        }
        assert!(!admitted(&headers,"http://127.0.0.1:3001","abc"));
        assert!(!admitted(&headers,"http://127.0.0.1:3000","wrong"));
        headers.remove("x-codevalanche-desktop-launch-token");
        assert!(!admitted(&headers,"http://127.0.0.1:3000",""));
    }
    #[test]
    fn only_closed_read_and_creation_routes_are_forwarded() {
        for (method,path) in [(Method::GET,"api/codevalanche/workspaces"),(Method::POST,"api/codevalanche/workspaces"),(Method::GET,"api/codevalanche/workspaces/ws_1/conversations?limit=20"),(Method::POST,"api/codevalanche/workspaces/ws_1/conversations"),(Method::GET,"api/codevalanche-desktop/agent/running")] {
            assert!(forward_path(&method,&format!("{PREFIX}{path}")).is_some());
        }
        for path in ["api/codevalanche/workspaces/../secrets","api/codevalanche/workspaces/ws%2fsecret/conversations","api/codevalanche-desktop/settings","api/codevalanche-desktop/agent/run","api/codevalanche/workspaces/ws/conversations?limit=9999","api/codevalanche/workspaces?other=1"] {
            assert!(forward_path(&Method::GET,&format!("{PREFIX}{path}")).is_none(),"{path}");
        }
        assert!(forward_path(&Method::DELETE,&format!("{PREFIX}api/codevalanche/workspaces")).is_none());
    }
    #[test]
    fn open_payload_is_bounded_and_text_remains_data() {
        assert!(valid_open(&serde_json::json!({"workspaceId":"ws","conversationId":"cv","text":"Fă o pagină 🌨️ </script>"})));
        for value in [serde_json::json!({"workspaceId":"../","conversationId":"cv"}),serde_json::json!({"workspaceId":"ws","conversationId":"cv","text":" "}),serde_json::json!({"workspaceId":"ws","conversationId":"cv","extra":true})] { assert!(!valid_open(&value)); }
    }
}
