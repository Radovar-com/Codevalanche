#![allow(dead_code)]
use base64::{engine::general_purpose::STANDARD, Engine};
use creator_native_updates::{
    FeedAuthority, HttpRequest, HttpResponse, HttpTransport, NativeUpdateService, UpdateConfig,
};
use creator_native_updates::{SIGNATURE_DOMAIN, SIGNATURE_SCHEMA};
use ed25519_dalek::{
    pkcs8::{spki::der::pem::LineEnding, EncodePublicKey},
    Signer, SigningKey,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256, Sha512};
use std::{
    collections::BTreeMap,
    fs,
    io::Cursor,
    path::PathBuf,
    sync::{Arc, Mutex},
};

pub const PAYLOAD: &[u8] = b"FN7 disposable installer bytes; never launched";
pub fn body() -> Value {
    json!({"version":"1.2.0","commit":"a".repeat(40),"channel":"stable","issuedAt":"2026-10-28T10:00:00Z","autoUpdateReady":true,"installer":{"fileName":"Creator Setup.exe","url":"https://cdn.example/Creator.exe","sizeBytes":PAYLOAD.len(),"sha512":STANDARD.encode(Sha512::digest(PAYLOAD))}})
}
pub fn sign(mut body: Value) -> (Value, String) {
    let key = SigningKey::from_bytes(&[17; 32]);
    let public = key.verifying_key();
    let pem = public.to_public_key_pem(LineEnding::LF).unwrap();
    let der = public.to_public_key_der().unwrap();
    let digest = format!("{:x}", Sha256::digest(der.as_bytes()));
    // Fixture bodies use ASCII keys and integer numbers, so sorted keys are all the
    // canonical form asks for. Sorted here: with `preserve_order` (any crate of the
    // same build may turn it on) serde writes keys as they were inserted.
    let signature = key.sign(
        format!(
            "{SIGNATURE_DOMAIN}{}",
            serde_json::to_string(&sorted(&body)).unwrap()
        )
        .as_bytes(),
    );
    body["feedSignature"] = json!({"schema":SIGNATURE_SCHEMA,"keyId":format!("ed25519-{}",&digest[..16]),"signature":STANDARD.encode(signature.to_bytes())});
    (body, pem)
}
fn sorted(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let keys: std::collections::BTreeMap<_, _> = map.iter().collect();
            Value::Object(keys.into_iter().map(|(k, v)| (k.clone(), sorted(v))).collect())
        }
        Value::Array(values) => Value::Array(values.iter().map(sorted).collect()),
        other => other.clone(),
    }
}
pub struct Root(pub PathBuf);
impl Root {
    pub fn new() -> Self {
        let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(".test-tmp")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub struct MemoryTransport {
    pub document: Mutex<Value>,
    pub requests: Mutex<Vec<HttpRequest>>,
    pub payload: Vec<u8>,
}
impl MemoryTransport {
    pub fn new(document: Value) -> Arc<Self> {
        Arc::new(Self {
            document: Mutex::new(document),
            requests: Mutex::new(vec![]),
            payload: PAYLOAD.to_vec(),
        })
    }
}
impl HttpTransport for MemoryTransport {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        self.requests.lock().unwrap().push(request.clone());
        if request.url.contains("feed") {
            return Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: Box::new(Cursor::new(
                    serde_json::to_vec(&*self.document.lock().unwrap()).unwrap(),
                )),
            });
        }
        let offset = request
            .headers
            .get("Range")
            .and_then(|s| s.strip_prefix("bytes="))
            .and_then(|s| s.strip_suffix('-'))
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        let mut headers = BTreeMap::new();
        headers.insert(
            "content-length".into(),
            (self.payload.len() - offset).to_string(),
        );
        if offset > 0 {
            headers.insert(
                "content-range".into(),
                format!(
                    "bytes {}-{}/{}",
                    offset,
                    self.payload.len() - 1,
                    self.payload.len()
                ),
            );
        }
        Ok(HttpResponse {
            status: if offset > 0 { 206 } else { 200 },
            headers,
            body: Box::new(Cursor::new(self.payload[offset..].to_vec())),
        })
    }
}
pub fn config(root: &Root) -> UpdateConfig {
    let mut config = UpdateConfig::new(root.0.join("updates"), "1.0.0");
    config.feed = Some(FeedAuthority::new(
        "https://updates.example/feed-stable.json",
        "stable",
        None,
    ));
    config
}
pub fn service(root: &Root, body: Value) -> (Arc<NativeUpdateService>, Arc<MemoryTransport>) {
    let (doc, key) = sign(body);
    let transport = MemoryTransport::new(doc);
    (
        NativeUpdateService::new_for_test(config(root), vec![key], transport.clone()),
        transport,
    )
}
