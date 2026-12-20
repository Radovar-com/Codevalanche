//! In-process AI connection domains. HTTP admission belongs to the shell ingress.
//! Callers provide the admitted profile, native custody and governed transport.
use serde_json::Value;
pub use serde_json as json;
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

pub mod antigravity_policy;
pub mod cancellation;
pub mod compatible_cloud;
pub mod text_models;
pub mod codex_metadata;
pub mod connection_state_vector;
pub mod connections_runtime;
pub mod defaults;
#[cfg(any(feature = "models", feature = "local-ai"))]
mod settings_document;
/// The harness registry and driver tables (`codevalanche-harness-registry`).
pub use codevalanche_harness_registry as harness;
pub mod image_proxy;
pub mod json_compat;
pub mod locale;
pub mod native_custody;
pub mod next_methods;
pub mod plugin_mcp_health;
pub mod routes;
pub mod secrets;
pub mod release_asset;
pub mod storage;
pub mod transport;
pub mod wire;
pub use cancellation::Cancellation;
#[cfg(feature = "connections")]
pub mod domain;
#[cfg(feature = "gemini")]
pub mod gemini;
#[cfg(feature = "usage")]
pub mod usage;

/// A string's length as zod 4 checks `.min`/`.max`/`.length`: in code points
/// (`[...value].length`), never UTF-16 units. An astral character counts once.
pub fn zod_len(value: &str) -> usize {
    value.chars().count()
}

/// ECMAScript String.trim whitespace, including BOM and excluding Unicode NEL.
pub fn trim_ecma(value: &str) -> &str {
    value.trim_matches(|character: char| {
        character == '\u{feff}' || (character.is_whitespace() && character != '\u{85}')
    })
}
#[cfg(feature = "accounts")]
pub mod accounts;
#[cfg(feature = "accounts")]
pub mod configured;
#[cfg(feature = "connections")]
pub mod feed;
#[cfg(feature = "local-ai")]
pub mod flows;
#[cfg(feature = "local-ai")]
pub mod local_ai;
#[cfg(feature = "models")]
pub mod models;
#[cfg(feature = "qualification")]
pub mod qualification;
#[cfg(feature = "services")]
pub mod services;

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

/// Secret values have no Debug/Serialize implementation and never enter a Node adapter.
pub trait SecretCustody: Send + Sync {
    fn available(&self) -> bool;
    fn encrypt(&self, plaintext: &str) -> Result<Vec<u8>, String>;
    fn decrypt(&self, ciphertext: &[u8]) -> Result<String, String>;
}

pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
    pub timeout_ms: u64,
    pub max_bytes: usize,
    pub purpose: &'static str,
}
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
pub trait HttpTransport: Send + Sync {
    /// The transport must validate all DNS answers, pin the socket and refuse redirects.
    /// Domains follow redirects only after re-admitting the next request.
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError>;
    fn stream(&self, request: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
        let response = self.execute(request)?;
        Ok(HttpStreamResponse {
            status: response.status,
            headers: response.headers,
            reader: Box::new(std::io::Cursor::new(response.body)),
        })
    }
    fn stream_cancellable(
        &self,
        request: HttpRequest,
        cancel: Cancellation,
    ) -> Result<HttpStreamResponse, TransportError> {
        if cancel.is_cancelled() {
            return Err(TransportError::Cancelled);
        }
        let response = self.stream(request)?;
        if cancel.is_cancelled() {
            return Err(TransportError::Cancelled);
        }
        Ok(response)
    }
}

#[derive(Clone)]
pub struct Context {
    pub user_data: PathBuf,
    pub env: BTreeMap<String, String>,
    pub now_ms: i64,
    pub transport: Arc<dyn HttpTransport>,
    pub custody: Arc<dyn SecretCustody>,
}
impl Context {
    pub fn new(
        user_data: PathBuf,
        env: BTreeMap<String, String>,
        now_ms: i64,
        transport: Arc<dyn HttpTransport>,
        custody: Arc<dyn SecretCustody>,
    ) -> Result<Self, String> {
        if !user_data.is_absolute() {
            return Err("profile_path_invalid".into());
        }
        Ok(Self {
            user_data,
            env,
            now_ms,
            transport,
            custody,
        })
    }
    pub fn env(&self, key: &str) -> Option<&str> {
        self.env.get(key).map(String::as_str)
    }
    pub fn secret_authority_current(&self) -> bool {
        let expected = self
            .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH")
            .map(trim_ecma)
            .filter(|value| !value.is_empty());
        let path = self
            .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH")
            .map(trim_ecma)
            .filter(|value| !value.is_empty());
        match (expected, path) {
            (None, None) => true,
            (Some(epoch), Some(path)) if !epoch.is_empty() && !path.is_empty() => {
                std::fs::read(path)
                    .ok()
                    .and_then(|bytes| crate::json_compat::from_slice(&bytes).ok())
                    .is_some_and(|value| {
                        value["version"] == 1 && value["epoch"].as_str() == Some(epoch)
                    })
            }
            _ => false,
        }
    }
}
