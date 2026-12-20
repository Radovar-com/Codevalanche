//! JSON over the managed engine's loopback transport. Identity probes also
//! need the response headers. A missing JSON body is distinct from a transport error.
use super::TOKEN_HEADER;
use codevalanche_ai_connections::{HttpRequest, HttpTransport, TransportError};
use serde_json::Value;
use std::collections::BTreeMap;

/// `Response.json()`: UTF-8 with the BOM dropped, then JSON.
fn json_body(bytes: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(bytes);
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()
}

pub(super) fn get(transport: &dyn HttpTransport, url: &str, headers: BTreeMap<String, String>, timeout_ms: u64) -> Result<(u16, Option<Value>), TransportError> {
    get_with_headers(transport, url, headers, timeout_ms).map(|(status, body, _)| (status, body))
}
pub(super) fn post(transport: &dyn HttpTransport, url: &str, mut headers: BTreeMap<String, String>, body: &Value, timeout_ms: u64) -> Result<(u16, Option<Value>, bool), TransportError> {
    headers.insert("content-type".into(), "application/json".into());
    let response = transport.execute(HttpRequest {
        method: "POST".into(),
        url: url.into(),
        headers,
        body: serde_json::to_vec(body).expect("a json value serializes"),
        timeout_ms,
        max_bytes: 8 * 1024 * 1024,
        purpose: "loopback_runtime",
    })?;
    let parsed = json_body(&response.body);
    let valid = parsed.is_some();
    Ok((response.status, parsed, valid))
}
/// `get`, with the response headers (the identity proof rides in one).
pub(super) fn get_with_headers(
    transport: &dyn HttpTransport,
    url: &str,
    headers: BTreeMap<String, String>,
    timeout_ms: u64,
) -> Result<(u16, Option<Value>, BTreeMap<String, String>), TransportError> {
    let response = transport.execute(HttpRequest {
        method: "GET".into(),
        url: url.into(),
        headers,
        body: Vec::new(),
        timeout_ms,
        max_bytes: 8 * 1024 * 1024,
        purpose: "loopback_runtime",
    })?;
    Ok((response.status, json_body(&response.body), response.headers))
}
pub(super) fn auth(token: &str) -> BTreeMap<String, String> {
    [(TOKEN_HEADER.to_owned(), token.to_owned())].into_iter().collect()
}
