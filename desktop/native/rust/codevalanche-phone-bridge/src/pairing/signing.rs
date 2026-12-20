//! Per-device request signing. Port of `buildSignaturePayload`, `signRequest`,
//! `preverifySignedRequest`, `verifySignedRequest` (pairing.mjs) and the
//! single-use write signature and refusal answer of server.mjs.
//!
//! The canonical string both sides sign, byte for byte:
//!
//! ```text
//! METHOD \n path-with-query \n timestamp-ms \n sha256-hex(body)
//! ```
//!
//! The HMAC key is the device secret's UTF-8 bytes (the 64 hex characters,
//! not the 32 bytes they spell), exactly as Node's `createHmac` uses it.
//! `path-with-query` is WHATWG `URL.pathname + URL.search` of the request
//! target, and `body` is the received bytes decoded as UTF-8 with replacement
//! (Node's `Buffer#toString("utf8")`): the listener must pass both that way.
use std::collections::HashMap;
use std::sync::Mutex;

use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::registry::live::lock;
use crate::registry::text::{constant_time_eq, js_trim, lower_hex};
use crate::registry::{DeviceRecord, Registry};

pub const DEVICE_ID_HEADER: &str = "x-codevalanche-device-id";
pub const DEVICE_TIMESTAMP_HEADER: &str = "x-codevalanche-device-timestamp";
pub const DEVICE_SIGNATURE_HEADER: &str = "x-codevalanche-device-signature";

/// Accepted clock skew between the phone and this machine, either direction.
pub const SIGNATURE_SKEW_TOLERANCE_MS: i64 = 120 * 1000;

/// How long a spent write signature is remembered: longer than the skew
/// window, so every write is single-use.
pub const WRITE_SIGNATURE_MEMORY_MS: i64 = 10 * 60 * 1000;

/// `buildSignaturePayload`. `body: None` signs like an empty body.
pub fn build_signature_payload(method: &str, path: &str, timestamp: &str, body: Option<&str>) -> String {
    let body_hash = lower_hex(&Sha256::digest(body.unwrap_or("").as_bytes()));
    format!("{}\n{}\n{}\n{}", method.to_uppercase(), path, timestamp, body_hash)
}

/// `signRequest`: HMAC-SHA256(secret as UTF-8, payload), lower hex.
pub fn sign_request(secret: &str, payload: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(payload.as_bytes());
    lower_hex(&mac.finalize().into_bytes())
}

/// Why a signed request was refused. The phone only hears `unauthorized`
/// (or `timestamp_out_of_tolerance`); these are for the operator's counter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthRefusal {
    MissingDeviceHeaders,
    UnknownDevice,
    TimestampMalformed,
    TimestampOutOfTolerance,
    SignatureMismatch,
}

impl AuthRefusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MissingDeviceHeaders => "missing_device_headers",
            Self::UnknownDevice => "unknown_device",
            Self::TimestampMalformed => "timestamp_malformed",
            Self::TimestampOutOfTolerance => "timestamp_out_of_tolerance",
            Self::SignatureMismatch => "signature_mismatch",
        }
    }
}

/// `deviceAuthenticationFailure`: the 401 body. Only the clock-window refusal
/// is named (the phone can recover from it without unpairing).
pub fn device_authentication_failure(reason: &str) -> Value {
    let error = if reason == "timestamp_out_of_tolerance" { "timestamp_out_of_tolerance" } else { "unauthorized" };
    json!({ "ok": false, "error": error })
}

/// The three device headers as received (values, untrimmed).
#[derive(Clone, Copy, Debug, Default)]
pub struct DeviceHeaders<'a> {
    pub device_id: Option<&'a str>,
    pub timestamp: Option<&'a str>,
    pub signature: Option<&'a str>,
}

impl<'a> DeviceHeaders<'a> {
    /// Build from a lookup by lower-case header name.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<&'a str>) -> Self {
        Self {
            device_id: lookup(DEVICE_ID_HEADER),
            timestamp: lookup(DEVICE_TIMESTAMP_HEADER),
            signature: lookup(DEVICE_SIGNATURE_HEADER),
        }
    }
}

/// What passed the body-less checks.
#[derive(Clone, Debug)]
pub struct Preverified<'r> {
    pub device: &'r DeviceRecord,
    pub timestamp: String,
    pub signature: String,
}

/// `preverifySignedRequest`: headers present, device paired, timestamp
/// well-formed and inside the skew window. Run BEFORE a write's body is read.
pub fn preverify_signed_request<'r>(registry: &'r Registry, headers: &DeviceHeaders<'_>, now: i64) -> Result<Preverified<'r>, AuthRefusal> {
    let device_id = js_trim(headers.device_id.unwrap_or(""));
    let timestamp = js_trim(headers.timestamp.unwrap_or(""));
    let signature = js_trim(headers.signature.unwrap_or(""));
    if device_id.is_empty() || timestamp.is_empty() || signature.is_empty() {
        return Err(AuthRefusal::MissingDeviceHeaders);
    }
    let device = registry.find(device_id).ok_or(AuthRefusal::UnknownDevice)?;
    if !timestamp.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(AuthRefusal::TimestampMalformed);
    }
    // `Number(timestamp)`: digits only, so the f64 parse is JavaScript's value
    // (an absurdly long one is Infinity, which is out of tolerance).
    let stamp: f64 = timestamp.parse().unwrap_or(f64::INFINITY);
    if (now as f64 - stamp).abs() > SIGNATURE_SKEW_TOLERANCE_MS as f64 {
        return Err(AuthRefusal::TimestampOutOfTolerance);
    }
    Ok(Preverified { device, timestamp: timestamp.to_owned(), signature: signature.to_owned() })
}

/// `verifySignedRequest`: the body-less checks again, then the HMAC over the
/// exact canonical string, compared in constant time.
pub fn verify_signed_request<'r>(
    registry: &'r Registry,
    method: &str,
    path: &str,
    body: &str,
    headers: &DeviceHeaders<'_>,
    now: i64,
) -> Result<&'r DeviceRecord, AuthRefusal> {
    let early = preverify_signed_request(registry, headers, now)?;
    let expected = sign_request(&early.device.secret, &build_signature_payload(method, path, &early.timestamp, Some(body)));
    if !constant_time_eq(expected.as_bytes(), early.signature.as_bytes()) {
        return Err(AuthRefusal::SignatureMismatch);
    }
    Ok(early.device)
}

/// Spent write signatures: a captured write cannot be replayed inside the
/// skew window. Reads are deliberately not covered. Claim BEFORE the side
/// effect; a replay answers 409 `signature_already_used`.
#[derive(Default)]
pub struct WriteSignatureLedger {
    spent: Mutex<HashMap<String, i64>>,
}

impl WriteSignatureLedger {
    pub fn new() -> Self {
        Self::default()
    }

    /// `true` the first time `signature` (the raw header value) is seen.
    pub fn claim(&self, signature: &str, now: i64) -> bool {
        let mut spent = lock(&self.spent);
        spent.retain(|_, accepted_at| now - *accepted_at <= WRITE_SIGNATURE_MEMORY_MS);
        if spent.contains_key(signature) {
            return false;
        }
        spent.insert(signature.to_owned(), now);
        true
    }

    pub fn len(&self) -> usize {
        lock(&self.spent).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// The 409 body for a replayed write.
pub fn signature_already_used() -> Value {
    json!({ "ok": false, "error": "signature_already_used" })
}
