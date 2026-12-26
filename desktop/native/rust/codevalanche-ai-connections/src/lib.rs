//! Connection contracts shared by the provider routes and the local engine.
//! Built once by codevalanche-ai-transport. The provider crate starts in connections.rs.
#[cfg(feature = "local-ai")]
use crate::CodexTrialFailure;
use crate::{json_compat, HttpTransport, SecretCustody};
use serde_json::Value;
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

pub struct Request {
    pub method: String,
    pub path: String,
    pub query: BTreeMap<String, String>,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}
impl Clone for Request {
    fn clone(&self) -> Self {
        Self {
            method: self.method.clone(),
            path: self.path.clone(),
            query: self.query.clone(),
            headers: self.headers.clone(),
            body: json_compat::clone_iterative(&self.body),
        }
    }
}
impl Drop for Request {
    fn drop(&mut self) {
        json_compat::drop_iterative(std::mem::replace(&mut self.body, Value::Null));
    }
}
impl Request {
    pub fn new(method: &str, path: &str, body: Value) -> Self {
        Self {
            method: method.into(),
            path: path.into(),
            query: BTreeMap::new(),
            headers: BTreeMap::new(),
            body,
        }
    }
}

#[derive(Clone)]
pub struct Response {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}
impl Response {
    pub fn json(status: u16, value: Value) -> Self {
        let body = json_compat::to_vec(&value);
        json_compat::drop_iterative(value);
        Self {
            status,
            headers: BTreeMap::from([
                ("content-type".into(), "application/json".into()),
                ("cache-control".into(), "no-store".into()),
            ]),
            body: body.expect("serializable JSON value"),
        }
    }
    pub fn error(status: u16, code: &str) -> Self {
        Self::json(status, serde_json::json!({"ok":false,"error":code}))
    }
}

/// Outbound request with the caller's deadline, size limit and transport policy.
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
    pub timeout_ms: u64,
    pub max_bytes: usize,
    pub purpose: &'static str,
}

/// Buffered upstream reply. Its headers and bytes come from the remote service.
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

pub struct HttpStreamResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub reader: Box<dyn std::io::Read + Send>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportError {
    AddressForbidden,
    Timeout,
    TooLarge,
    Busy,
    Upstream,
    Cancelled,
}

/// Per-profile dependencies shared by the provider routes and local engine.
#[derive(Clone)]
pub struct Context {
    pub user_data: PathBuf,
    pub env: BTreeMap<String, String>,
    pub now_ms: i64,
    pub transport: Arc<dyn HttpTransport>,
    pub custody: Arc<dyn SecretCustody>,
    /// Called after each plan reading stored through this context.
    pub on_plan_reading: Option<fn()>,
    /// Told where a new Codex failed its trial start; the shell writes it in its log.
    #[cfg(feature = "local-ai")]
    pub on_codex_trial_failed: Option<fn(&CodexTrialFailure)>,
}
