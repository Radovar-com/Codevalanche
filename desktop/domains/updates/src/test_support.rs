//! A publisher for the tests of the crates that install what this service
//! prepares: it signs its feed with a throwaway key and answers from memory.
//! Compiled only with `test-support`; the application never carries it.
use crate::{canonicalize, HttpRequest, HttpResponse, HttpTransport, SIGNATURE_DOMAIN, SIGNATURE_SCHEMA};
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{
    pkcs8::{spki::der::pem::LineEnding, EncodePublicKey},
    Signer, SigningKey,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::Cursor,
    sync::{Arc, Mutex, PoisonError},
};

pub const TEST_FEED_URL: &str = "https://updates.example.test/feed.json";

/// Serves one installer at every address except the feed's.
pub struct TestPublisher {
    feed: Mutex<Option<Value>>,
    installer: Vec<u8>,
}

impl TestPublisher {
    /// Nothing is published yet: the feed cannot be reached.
    pub fn new(installer: Vec<u8>) -> Arc<Self> {
        Arc::new(Self { feed: Mutex::new(None), installer })
    }
    pub fn public_key() -> Result<String, String> {
        signing_key()
            .verifying_key()
            .to_public_key_pem(LineEnding::LF)
            .map_err(|error| error.to_string())
    }
    pub fn publish(&self, body: Value) -> Result<(), String> {
        let signed = sign(body)?;
        *self.feed.lock().unwrap_or_else(PoisonError::into_inner) = Some(signed);
        Ok(())
    }
    pub fn go_offline(&self) {
        *self.feed.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }
}

impl HttpTransport for TestPublisher {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        let bytes = if request.url == TEST_FEED_URL {
            let feed = self.feed.lock().unwrap_or_else(PoisonError::into_inner);
            let feed = feed.as_ref().ok_or("offline")?;
            serde_json::to_vec(feed).map_err(|error| error.to_string())?
        } else {
            self.installer.clone()
        };
        Ok(HttpResponse {
            status: 200,
            headers: BTreeMap::from([("content-length".into(), bytes.len().to_string())]),
            body: Box::new(Cursor::new(bytes)),
        })
    }
}

fn signing_key() -> SigningKey {
    SigningKey::from_bytes(&[23; 32])
}

fn sign(mut body: Value) -> Result<Value, String> {
    let key = signing_key();
    let der = key.verifying_key().to_public_key_der().map_err(|error| error.to_string())?;
    let digest = format!("{:x}", Sha256::digest(der.as_bytes()));
    let signature = key.sign(format!("{SIGNATURE_DOMAIN}{}", canonicalize(&body)).as_bytes());
    body["feedSignature"] = json!({
        "schema": SIGNATURE_SCHEMA,
        "keyId": format!("ed25519-{}", &digest[..16]),
        "signature": STANDARD.encode(signature.to_bytes()),
    });
    Ok(body)
}
