//! `outboundRelay.mjs` (`CompanionRelayAdapter`): the relay is transport only.
//! It validates the ORIGINAL signed phone request and hands it, unchanged, to
//! the local bridge, which keeps every decision (pairing, HMAC, single-use
//! writes, routes, revocation). The relay cannot choose a target, inject a
//! header or rewrite the path.
//!
//! In Node the adapter spoke HTTPS to 127.0.0.1 with the per-install SPKI pin.
//! In Rust the bridge is in-process, so the integrator implements
//! `BridgeRequestHandler` by calling the listener's request handler directly
//! with exactly these method/path/headers/body (same auth path as HTTP).

use super::{AbortSignal, BoxFuture, RelayDispatcher};
use crate::registry::live::lock;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const DEVICE_ID_HEADER: &str = "x-codevalanche-device-id";
pub const DEVICE_TIMESTAMP_HEADER: &str = "x-codevalanche-device-timestamp";
pub const DEVICE_SIGNATURE_HEADER: &str = "x-codevalanche-device-signature";
pub const DEVICE_HEADERS: [&str; 3] = [DEVICE_ID_HEADER, DEVICE_TIMESTAMP_HEADER, DEVICE_SIGNATURE_HEADER];
/// Closed set of bridge response headers mirrored to the phone.
pub const RESPONSE_HEADERS: [&str; 3] = ["x-codevalanche-fingerprint", "x-codevalanche-long-poll", "x-codevalanche-latest-seq"];
pub const BODY_MAX: usize = 14 * 1024 * 1024;
pub const COMPANION_RELAY_RESPONSE_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_TIMEOUT_MS: u64 = 300_000;

/// One validated request for the local bridge.
#[derive(Clone, PartialEq, Eq)]
pub struct RelayHttpRequest {
    pub method: String,
    pub path: String,
    /// The three device headers (or none for `/pair`), plus content-type and
    /// content-length on POST, as the Node adapter sent them.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl std::fmt::Debug for RelayHttpRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayHttpRequest").field("method", &self.method).field("path", &self.path).field("body_len", &self.body.len()).finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayHttpResponse {
    pub status: u16,
    pub content_type: Option<String>,
    /// Every header the bridge produced; only `RESPONSE_HEADERS` leave.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// Fired by the relay runtime once the sealed reply frame was sent.
    pub after_sent: Option<crate::listener::after_sent::AfterSent>,
}

/// The in-process bridge (part a/b/c) as the relay sees it. Must settle when
/// `signal` aborts (return any error) and apply the same authentication as
/// the HTTPS listener.
pub trait BridgeRequestHandler: Send + Sync {
    fn handle(&self, request: RelayHttpRequest, signal: AbortSignal) -> BoxFuture<Result<RelayHttpResponse, String>>;
}

fn exact(value: &Map<String, Value>, fields: &[&str]) -> bool {
    value.len() == fields.len() && fields.iter().all(|f| value.contains_key(*f))
}

fn base64_shape(value: &str) -> bool {
    if value.len() % 4 != 0 {
        return false;
    }
    let trimmed = value.strip_suffix("==").or_else(|| value.strip_suffix('=')).unwrap_or(value);
    trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

const INVALID: &str = "companion_relay_request_invalid";

/// Validate a relay request packet exactly as the Node adapter did. Returns
/// the bridge request and the caller deadline.
pub fn validate_relay_request(packet: &Value) -> Result<(String, RelayHttpRequest, u64), &'static str> {
    let Some(obj) = packet.as_object() else { return Err(INVALID) };
    let fields = ["requestId", "method", "path", "deviceHeaders", "bodyBase64"];
    let with_timeout = ["requestId", "method", "path", "deviceHeaders", "bodyBase64", "timeoutMs"];
    if !exact(obj, &fields) && !exact(obj, &with_timeout) {
        return Err(INVALID);
    }
    let timeout = match obj.get("timeoutMs") {
        None => DEFAULT_TIMEOUT_MS,
        Some(v) => match v.as_u64() {
            Some(n) if v.is_u64() && (1..=300_000).contains(&n) => n,
            _ => return Err(INVALID),
        },
    };
    let request_id = obj["requestId"].as_str().filter(|s| super::crypto::is_id(s)).ok_or(INVALID)?;
    let method = obj["method"].as_str().filter(|m| *m == "GET" || *m == "POST").ok_or(INVALID)?;
    let path = obj["path"].as_str().ok_or(INVALID)?;
    if path.len() > 8192 || !path.starts_with('/') || path.starts_with("//") || path.contains(['\\', '\r', '\n', '#']) {
        return Err(INVALID);
    }
    let body64 = obj["bodyBase64"].as_str().ok_or(INVALID)?;
    if body64.len() > BODY_MAX.div_ceil(3) * 4 || !base64_shape(body64) {
        return Err(INVALID);
    }
    let headers = obj["deviceHeaders"].as_object().ok_or(INVALID)?;
    if !headers.is_empty() && !exact(headers, &DEVICE_HEADERS) {
        return Err(INVALID);
    }
    let mut out_headers = Vec::new();
    for name in DEVICE_HEADERS {
        if let Some(v) = headers.get(name) {
            let v = v.as_str().filter(|v| v.len() <= 256 && !v.contains(['\r', '\n'])).ok_or(INVALID)?;
            out_headers.push((name.to_string(), v.to_string()));
        }
    }
    let body = STANDARD.decode(body64).map_err(|_| INVALID)?;
    if body.len() > BODY_MAX || STANDARD.encode(&body) != body64 || (method == "GET" && !body.is_empty()) {
        return Err(INVALID);
    }
    if method == "POST" {
        out_headers.push(("content-type".into(), "application/json".into()));
        out_headers.push(("content-length".into(), body.len().to_string()));
    }
    Ok((request_id.to_string(), RelayHttpRequest { method: method.into(), path: path.into(), headers: out_headers, body }, timeout))
}

/// `RelayDispatcher` over an in-process bridge handler.
pub struct CompanionRelayAdapter {
    handler: Arc<dyn BridgeRequestHandler>,
    closed: AtomicBool,
    pending: Mutex<Vec<AbortSignal>>,
}

impl CompanionRelayAdapter {
    pub fn new(handler: Arc<dyn BridgeRequestHandler>) -> Self {
        Self { handler, closed: AtomicBool::new(false), pending: Mutex::new(Vec::new()) }
    }
}

impl RelayDispatcher for CompanionRelayAdapter {
    fn dispatch(&self, packet: Value, signal: AbortSignal) -> BoxFuture<Result<Value, String>> {
        let answer = self.dispatch_then(packet, signal);
        Box::pin(async move { answer.await.map(|(value, _)| value) })
    }

    fn dispatch_then(&self, packet: Value, signal: AbortSignal) -> BoxFuture<Result<(Value, Option<crate::listener::after_sent::AfterSent>), String>> {
        if self.closed.load(Ordering::SeqCst) {
            return Box::pin(async { Err("companion_relay_closed".to_string()) });
        }
        let validated = validate_relay_request(&packet);
        let handler = self.handler.clone();
        let own = AbortSignal::new();
        lock(&self.pending).push(own.clone());
        Box::pin(async move {
            let (request_id, request, timeout_ms) = validated.map_err(str::to_string)?;
            if signal.is_aborted() || own.is_aborted() {
                return Err("companion_relay_closed".into());
            }
            let inner = AbortSignal::new();
            let work = handler.handle(request, inner.clone());
            let result = tokio::select! {
                r = work => r.map_err(|_| "companion_relay_bridge_unavailable".to_string()),
                _ = signal.aborted() => Err("companion_relay_closed".to_string()),
                _ = own.aborted() => Err("companion_relay_closed".to_string()),
                _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => Err("companion_relay_request_timeout".to_string()),
            };
            inner.abort();
            let response = result?;
            if signal.is_aborted() || own.is_aborted() {
                return Err("companion_relay_closed".into());
            }
            if response.body.len() > COMPANION_RELAY_RESPONSE_MAX_BYTES {
                return Err("companion_relay_response_too_large".into());
            }
            let mut mirrored = Map::new();
            for name in RESPONSE_HEADERS {
                if let Some((_, v)) = response.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)) {
                    mirrored.insert(name.to_string(), Value::String(v.clone()));
                }
            }
            Ok((
                json!({
                    "requestId": request_id,
                    "status": response.status,
                    "contentType": response.content_type.unwrap_or_else(|| "application/octet-stream".into()),
                    "responseHeaders": mirrored,
                    "bodyBase64": STANDARD.encode(&response.body),
                }),
                response.after_sent,
            ))
        })
    }

    fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        for signal in self.pending.lock().unwrap().drain(..) {
            signal.abort();
        }
    }
}
