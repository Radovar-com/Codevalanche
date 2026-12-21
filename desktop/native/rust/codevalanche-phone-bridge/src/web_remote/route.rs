//! `resolveWebRemoteRoute` (webRemoteAuthority.mjs): a stricter subset of the
//! phone's route table. A browser may read what a phone reads and send only
//! the five run writes (start, steer, stop, answer a question, recovery). The
//! native approvals, deletes, permission modes and command expansion stay on
//! the PC, and so does any request naming a native permission.
use super::codec::{fail, js_json, Result};
use serde_json::{Map, Value};

/// A route of the phone's closed table (`resolveRoute` in policy.mjs).
#[derive(Clone, Debug, PartialEq)]
pub struct PhoneRoute {
    pub id: String,
    /// `route.auth === 'device-signature'`.
    pub device_signature: bool,
    /// `route.kind === 'upstream'`.
    pub upstream: bool,
    pub params: Map<String, Value>,
    pub upstream_path: String,
}

/// What Web remote needs from the phone policy (part c owns it). The run-start
/// validators are those `webRemoteRunBinding.mjs` imports from policy.mjs.
pub trait PhonePolicy: Send + Sync {
    /// `resolveRoute(method, path)`, `None` where Node answers `ok: false`.
    fn resolve(&self, method: &str, path: &str) -> Option<PhoneRoute>;
    /// `isUpstreamRequestAllowed`.
    fn upstream_request_allowed(&self, method: &str, upstream_path: &str) -> bool;
    /// `isUpstreamWriteAllowed`.
    fn upstream_write_allowed(&self, method: &str, upstream_path: &str) -> bool;
    /// `route.body(body, params)`: the phone validator's rebuilt body, if valid.
    fn rebuild_body(&self, route_id: &str, body: Option<&Value>, params: &Map<String, Value>) -> Option<Value>;
    /// `buildCompanionRunStartBody`: the validated body, if valid.
    fn run_start_body(&self, body: &Value) -> Option<Value>;
    /// `buildCompanionModelChoice`: `None` when not ok, `Some(None)` when ok
    /// without a choice, `Some(Some(choice))` otherwise.
    fn model_choice(&self, choice: &Value) -> Option<Option<Value>>;
    /// `validateCompanionWorkspaceId`.
    fn workspace_id_valid(&self, value: &Value) -> bool;
}

/// The writes a browser may send.
pub const WRITES: [&str; 5] =
    ["companion-run-start", "companion-run-steer", "companion-run-cancel", "companion-question", "companion-run-recover"];

#[derive(Clone, Debug, PartialEq)]
pub struct WebRoute {
    pub route_id: String,
    pub method: String,
    pub path: String,
    pub upstream_path: String,
    pub params: Map<String, Value>,
    /// The rebuilt body (POST only).
    pub body: Option<Value>,
    // Remains outside the engine body. Only a validated browser action can set it.
    pub(crate) command_id: Option<String>,
}

fn refused<T>() -> Result<T> {
    fail("route_refused")
}

/// The path must already be what a URL parser would make of it.
fn canonical(path: &str) -> bool {
    let Ok(base) = url::Url::parse("https://web-remote.invalid") else { return false };
    let Ok(parsed) = base.join(path) else { return false };
    let search = match parsed.query() {
        Some(query) if !query.is_empty() => format!("?{query}"),
        _ => String::new(),
    };
    format!("{}{search}", parsed.path()) == path
}

pub fn resolve(policy: &dyn PhonePolicy, method: &str, path: &str, body: Option<&Value>) -> Result<WebRoute> {
    if !matches!(method, "GET" | "POST")
        || super::codec::js_len(path) > 4096
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.chars().any(|c| c == '\\' || c == ' ' || c == '#' || c.is_control())
        || !canonical(path)
    {
        return refused();
    }
    let Some(route) = policy.resolve(method, path) else { return refused() };
    if !route.device_signature {
        return refused();
    }
    if method == "GET" {
        if body.is_some() || !route.upstream || !policy.upstream_request_allowed("GET", &route.upstream_path) {
            return refused();
        }
        return Ok(WebRoute {
            route_id: route.id,
            method: method.into(),
            path: path.into(),
            upstream_path: route.upstream_path,
            params: route.params,
            body: None,
            command_id: None,
        });
    }
    if !WRITES.contains(&route.id.as_str()) || !policy.upstream_write_allowed("POST", &route.upstream_path) {
        return refused();
    }
    if body.and_then(Value::as_object).is_some_and(|object| object.contains_key("nativePermission")) {
        return refused();
    }
    // JSON.stringify(undefined) is not a string.
    let Some(present) = body else { return fail("body_invalid") };
    if js_json(present).len() > 256 * 1024 {
        return fail("body_invalid");
    }
    let command_id = crate::policy::dispatch::read_command_id(&route.id, present).map_err(|_| super::codec::Fail::web("body_invalid"))?;
    let Some(rebuilt) = policy.rebuild_body(&route.id, body, &route.params) else { return fail("body_invalid") };
    Ok(WebRoute {
        route_id: route.id,
        method: method.into(),
        path: path.into(),
        upstream_path: route.upstream_path,
        params: route.params,
        body: Some(rebuilt),
        command_id,
    })
}
