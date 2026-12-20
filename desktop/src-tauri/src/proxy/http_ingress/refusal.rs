//! Refusal copy and policies come from the shared Node authorities; the
//! generator check prevents their native representation drifting independently.
use super::{fetch_header, gate::trim, NativeAnswer};
use base64::Engine;
use http::{HeaderMap, HeaderValue, Method};
use rand::RngCore;
use serde_json::{json, Value};
use std::sync::OnceLock;

fn templates() -> &'static Value {
    static TEMPLATES: OnceLock<Value> = OnceLock::new();
    TEMPLATES.get_or_init(|| {
        serde_json::from_str(include_str!("refusal.generated.json"))
            .expect("generated refusal policies")
    })
}
fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
fn navigation(headers: &HeaderMap) -> bool {
    let destination = fetch_header(headers, "sec-fetch-dest")
        .map(|v| trim(&v).to_lowercase())
        .unwrap_or_default();
    if !destination.is_empty() {
        return destination == "document";
    }
    let accept = fetch_header(headers, "accept")
        .unwrap_or_default()
        .to_lowercase();
    accept.contains("text/html") && !accept.contains("application/json")
}
/// `resolveRequestId` (`requestId.ts`): the trimmed incoming id when it is
/// well formed, else a fresh one.
pub(super) fn request_id(headers: &HeaderMap) -> String {
    if let Some(id) = fetch_header(headers, "x-request-id")
        .as_deref()
        .map(trim)
        .filter(|v| {
            !v.is_empty()
                && v.len() <= 128
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        })
    {
        return id.into();
    }
    let mut bytes = [0u8; 6];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!(
        "req_{}",
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    )
}
/// The policy for an `/api` answer (`CODEVALANCHE_API_CONTENT_SECURITY_POLICY`).
pub(super) fn api_policy() -> &'static str {
    templates()["apiPolicy"].as_str().expect("API policy")
}
pub fn answer(method: &Method, incoming: &HeaderMap, reason: &str) -> NativeAnswer {
    let request_id = request_id(incoming);
    let templates = templates();
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-request-id",
        HeaderValue::from_str(&request_id).expect("valid request id"),
    );
    let body = if navigation(incoming) {
        headers.insert(
            "content-type",
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        headers.insert(
            "cache-control",
            HeaderValue::from_static("no-store, max-age=0"),
        );
        headers.insert(
            "x-content-type-options",
            HeaderValue::from_static("nosniff"),
        );
        let mut nonce = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut nonce);
        let policy = templates["documentPolicy"]
            .as_str()
            .expect("document policy")
            .replace(
                "@NONCE@",
                &base64::engine::general_purpose::STANDARD.encode(nonce),
            );
        headers.insert(
            "content-security-policy",
            HeaderValue::from_str(&policy).expect("generated document policy"),
        );
        templates["document"]
            .as_str()
            .expect("refusal document")
            .replace("@REASON@", &escape(reason))
            .replace("@REQUEST_ID@", &escape(&request_id))
    } else {
        headers.insert("content-type", HeaderValue::from_static("application/json"));
        headers.insert(
            "content-security-policy",
            HeaderValue::from_str(api_policy()).expect("generated API policy"),
        );
        // Preserve JSON.stringify field order from proxy.ts.
        format!("{{\"ok\":false,\"error\":\"Codevalanche request was rejected by the desktop request gate.\",\"reasons\":[{}]}}",json!(reason))
    };
    NativeAnswer {
        status: 403,
        headers,
        body: if method == Method::HEAD {
            Vec::new()
        } else {
            body.into_bytes()
        },
        credentialed: true,
        stream: None,
    }
}
