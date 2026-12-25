#![allow(dead_code)]
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_ai_connections::{
    Context, HttpRequest, HttpResponse, HttpTransport, Response, SecretCustody, TransportError,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
pub const TINY_PNG_BASE64:&str="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
pub fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn crc32(bytes: &[u8]) -> u32 {
    let mut table = [0u32; 256];
    for (i, v) in table.iter_mut().enumerate() {
        let mut n = i as u32;
        for _ in 0..8 {
            n = if n & 1 == 1 {
                (n >> 1) ^ 0xedb88320
            } else {
                n >> 1
            };
        }
        *v = n;
    }
    let mut n = 0xffff_ffff;
    for b in bytes {
        n = (n >> 8) ^ table[((n ^ u32::from(*b)) & 255) as usize];
    }
    n ^ 0xffff_ffff
}
pub fn png(size: Option<usize>) -> Vec<u8> {
    let tiny = STANDARD.decode(TINY_PNG_BASE64).unwrap();
    let size = size.unwrap_or(tiny.len());
    if size == tiny.len() {
        return tiny;
    }
    assert!(size >= tiny.len() + 12);
    let payload = size - tiny.len() - 12;
    let mut chunk = Vec::with_capacity(payload + 4);
    chunk.extend(b"npAD");
    chunk.resize(payload + 4, 0x5a);
    let mut bytes = Vec::with_capacity(size);
    bytes.extend(&tiny[..tiny.len() - 12]);
    bytes.extend((payload as u32).to_be_bytes());
    bytes.extend(&chunk);
    bytes.extend(crc32(&chunk).to_be_bytes());
    bytes.extend(&tiny[tiny.len() - 12..]);
    bytes
}
pub fn body_for(spec: &Value) -> Vec<u8> {
    if let Some(size) = spec["pngSize"].as_u64() {
        return png(Some(size as usize));
    }
    if let Some(b) = spec["base64"].as_str() {
        return STANDARD.decode(b).unwrap();
    }
    if let Some(size) = spec["repeat"].as_u64() {
        let mut v = vec![0x5a; size as usize];
        if spec["signature"] == "png" {
            let tiny = png(None);
            v[..tiny.len()].copy_from_slice(&tiny);
        }
        return v;
    }
    spec["text"].as_str().unwrap_or("").as_bytes().to_vec()
}
pub struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}
pub fn context(transport: Arc<dyn HttpTransport>) -> (tempfile::TempDir, Context) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test-results/fn2/tmp");
    std::fs::create_dir_all(&base).unwrap();
    let root = tempfile::tempdir_in(app_folder(base)).unwrap();
    let ctx = Context::new(
        root.path().to_path_buf(),
        BTreeMap::new(),
        1000,
        transport,
        Arc::new(NoSecrets),
    )
    .unwrap();
    (root, ctx)
}
pub struct FixtureTransport {
    pub item: Value,
    pub calls: AtomicUsize,
}
impl FixtureTransport {
    pub fn new(item: Value) -> Self {
        Self {
            item,
            calls: AtomicUsize::new(0),
        }
    }
}
impl HttpTransport for FixtureTransport {
    fn execute(&self, r: HttpRequest) -> Result<HttpResponse, TransportError> {
        assert_eq!(r.purpose, "artifact_download");
        assert_eq!(r.method, "GET");
        for header in [
            "authorization",
            "cookie",
            "referer",
            "origin",
            "proxy-authorization",
        ] {
            assert!(!r.headers.keys().any(|k| k.eq_ignore_ascii_case(header)));
        }
        let url = url::Url::parse(&r.url).unwrap();
        if url.host_str() == Some("private.example.test") {
            return Err(TransportError::AddressForbidden);
        }
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        let default = json!({"status":200,"headers":{"content-type":"image/png"},"body":{"pngSize":png(None).len()}});
        let step = self.item["steps"]
            .as_array()
            .and_then(|a| a.get(call.min(a.len().saturating_sub(1))))
            .unwrap_or(&default);
        if let Some(error) = step["error"].as_str() {
            return Err(match error {
                "address_forbidden" => TransportError::AddressForbidden,
                "response_total_timeout" | "response_headers_timeout" | "dns_timeout" => {
                    TransportError::Timeout
                }
                "queue_full" | "queue_timeout" => TransportError::Busy,
                "response_body_too_large" => TransportError::TooLarge,
                _ => TransportError::Upstream,
            });
        }
        let status = step["status"].as_u64().unwrap_or(200) as u16;
        let headers: BTreeMap<String, String> = step["headers"]
            .as_object()
            .map(|h| {
                h.iter()
                    .map(|(k, v)| (k.to_ascii_lowercase(), v.as_str().unwrap().into()))
                    .collect::<BTreeMap<_, _>>()
            })
            .unwrap_or_default();
        // Transport budget semantics are part of the injected seam. Encoding is
        // deliberately passed through so the owner refusal ordering is compared.
        if !(matches!(status, 301 | 302 | 303 | 307 | 308) && headers.contains_key("location"))
            && headers
                .get("content-length")
                .and_then(|n| n.parse::<usize>().ok())
                .is_some_and(|n| n > r.max_bytes)
        {
            return Err(TransportError::TooLarge);
        }
        let body = if (300..400).contains(&status) || [204, 205].contains(&status) {
            Vec::new()
        } else {
            body_for(&step["body"])
        };
        if body.len() > r.max_bytes {
            return Err(TransportError::TooLarge);
        }
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}
pub fn snapshot(response: Response) -> Value {
    let mut value = json!({"status":response.status,"headers":response.headers});
    if response.status == 200 {
        value["length"] = response.body.len().into();
        value["sha256"] = sha256(&response.body).into()
    } else {
        value["json"] = serde_json::from_slice(&response.body).unwrap()
    }
    value
}
