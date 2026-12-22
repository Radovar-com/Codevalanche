//! Endpoint crypto of the companion relay. Port of `cloudflare/companion/crypto.mjs`.
//!
//! Byte-exact with the WebCrypto reference: HKDF-SHA-256 over the ASCII hex
//! secret (never hex-decoded), salt = UTF-8 room id, AES-256-GCM with a 12-byte
//! nonce and 128-bit tag, AAD = compact JSON of the routing metadata, and the
//! routing credential = base64url(no padding) of 32 HKDF bytes.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const MAX_PACKET_BYTES: usize = 24 * 1024 * 1024;
pub const CHUNK_BYTES: usize = 192 * 1024;
const MAX_FRAME_PLAINTEXT: usize = 300 * 1024;
const MAX_CIPHERTEXT_CHARS: usize = 410 * 1024;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// `[A-Za-z0-9_-]{1,128}`.
pub fn is_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Canonical base64url without padding; refuses any other spelling.
pub fn unb64(value: &str) -> Result<Vec<u8>, CryptoError> {
    if !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') || value.len() % 4 == 1 {
        return Err(CryptoError::InvalidBase64);
    }
    let bytes = URL_SAFE_NO_PAD.decode(value).map_err(|_| CryptoError::InvalidBase64)?;
    if b64(&bytes) != value {
        return Err(CryptoError::InvalidBase64);
    }
    Ok(bytes)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub fn token_hash(token: &str) -> String {
    sha256_hex(token.as_bytes())
}

/// A fresh random UUIDv4 (frame ids, control ids, message ids).
pub fn random_uuid() -> String {
    let mut b = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Hash)]
#[serde(rename_all = "lowercase")]
pub enum KeyKind {
    Pair,
    Device,
}

impl KeyKind {
    pub fn as_str(self) -> &'static str {
        match self {
            KeyKind::Pair => "pair",
            KeyKind::Device => "device",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Direction {
    PhoneToDesktop,
    DesktopToPhone,
}

impl Direction {
    pub fn as_str(self) -> &'static str {
        match self {
            Direction::PhoneToDesktop => "phone_to_desktop",
            Direction::DesktopToPhone => "desktop_to_phone",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "phone_to_desktop" => Some(Direction::PhoneToDesktop),
            "desktop_to_phone" => Some(Direction::DesktopToPhone),
            _ => None,
        }
    }
}

/// One relay key descriptor: a paired device (`device`, its deviceSecret) or
/// the live QR (`pair`, its nonce). The secret never leaves this process.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayDescriptor {
    pub room_id: String,
    pub device_id: String,
    pub epoch: u64,
    pub key_kind: KeyKind,
    pub secret: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub expires_at_ms: Option<u64>,
}

impl std::fmt::Debug for RelayDescriptor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayDescriptor")
            .field("room_id", &self.room_id)
            .field("device_id", &self.device_id)
            .field("epoch", &self.epoch)
            .field("key_kind", &self.key_kind)
            .field("secret", &"<redacted>")
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CryptoError {
    InvalidBase64,
    InvalidKeyDescriptor,
    InvalidFrame,
    FrameTooLarge,
    FrameContextMismatch,
    DecryptFailed,
    PacketTooLarge,
    InvalidFragment,
    InvalidFragmentSize,
    FragmentConflict,
    AssemblyCapacity,
    FragmentDigest,
}

impl CryptoError {
    pub fn code(&self) -> &'static str {
        match self {
            CryptoError::InvalidBase64 => "invalid_base64",
            CryptoError::InvalidKeyDescriptor => "invalid_key_descriptor",
            CryptoError::InvalidFrame => "invalid_frame",
            CryptoError::FrameTooLarge => "frame_too_large",
            CryptoError::FrameContextMismatch => "frame_context_mismatch",
            CryptoError::DecryptFailed => "decrypt_failed",
            CryptoError::PacketTooLarge => "packet_too_large",
            CryptoError::InvalidFragment => "invalid_fragment",
            CryptoError::InvalidFragmentSize => "invalid_fragment_size",
            CryptoError::FragmentConflict => "fragment_conflict",
            CryptoError::AssemblyCapacity => "assembly_capacity",
            CryptoError::FragmentDigest => "fragment_digest",
        }
    }
}

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for CryptoError {}

pub fn validate_descriptor(d: &RelayDescriptor) -> Result<(), CryptoError> {
    if !is_id(&d.room_id) || !is_id(&d.device_id) || d.epoch < 1 || d.epoch > MAX_SAFE_INTEGER || !is_hex64(&d.secret) {
        return Err(CryptoError::InvalidKeyDescriptor);
    }
    Ok(())
}

/// Derived per-descriptor credentials. `key` is the AES-256-GCM key.
#[derive(Clone)]
pub struct Credentials {
    pub key: [u8; 32],
    pub route_token: String,
    pub route_token_hash: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Credentials(<redacted>)")
    }
}

type HmacSha256 = Hmac<Sha256>;

fn hmac(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("hmac accepts any key length");
    for part in parts {
        mac.update(part);
    }
    mac.finalize().into_bytes().into()
}

/// RFC 5869 HKDF-SHA-256 with a 32-byte output (one expand block), the same
/// bytes WebCrypto deriveKey(AES-GCM 256) / deriveBits(256) produce.
pub fn hkdf_sha256_32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let prk = hmac(salt, &[ikm]);
    hmac(&prk, &[info, &[1u8]])
}

pub fn derive_credentials(d: &RelayDescriptor) -> Result<Credentials, CryptoError> {
    validate_descriptor(d)?;
    let context = serde_json::to_string(&json!([d.room_id, d.device_id, d.epoch, d.key_kind.as_str()]))
        .map_err(|_| CryptoError::InvalidKeyDescriptor)?;
    let info = |purpose: &str| format!("Codevalanche companion {purpose} v1 {context}");
    let key = hkdf_sha256_32(d.secret.as_bytes(), d.room_id.as_bytes(), info("encryption").as_bytes());
    let routing = hkdf_sha256_32(d.secret.as_bytes(), d.room_id.as_bytes(), info("routing").as_bytes());
    let route_token = b64(&routing);
    let route_token_hash = token_hash(&route_token);
    Ok(Credentials { key, route_token, route_token_hash })
}

/// AAD over the frame's own JSON values (as received), compact JSON.
pub fn aad(frame: &Value) -> Vec<u8> {
    let field = |name: &str| frame.get(name).cloned().unwrap_or(Value::Null);
    let list = Value::Array(vec![
        Value::String("Codevalanche companion opaque relay v1".into()),
        field("roomId"),
        field("deviceId"),
        field("epoch"),
        field("direction"),
        field("sequence"),
        field("frameId"),
        field("requestId"),
    ]);
    crate::audit::ordered_json::js_stringify_value(&list).into_bytes()
}

/// Seal with fresh random nonce and frame id.
pub fn seal(d: &RelayDescriptor, sequence: u64, direction: Direction, request_id: &str, payload: &Value) -> Result<Value, CryptoError> {
    seal_peer(&super::peer::Peer::companion(d)?, sequence, direction, request_id, payload)
}

pub(super) fn seal_peer(d: &super::peer::Peer, sequence: u64, direction: Direction, request_id: &str, payload: &Value) -> Result<Value, CryptoError> {
    let mut nonce = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    seal_peer_with(d, sequence, direction, request_id, payload, &random_uuid(), nonce)
}

/// Seal with a caller-chosen frame id and nonce (public test vectors only).
pub fn seal_with(
    d: &RelayDescriptor,
    sequence: u64,
    direction: Direction,
    request_id: &str,
    payload: &Value,
    frame_id: &str,
    nonce: [u8; 12],
) -> Result<Value, CryptoError> {
    seal_peer_with(&super::peer::Peer::companion(d)?, sequence, direction, request_id, payload, frame_id, nonce)
}

fn seal_peer_with(
    d: &super::peer::Peer,
    sequence: u64,
    direction: Direction,
    request_id: &str,
    payload: &Value,
    frame_id: &str,
    nonce: [u8; 12],
) -> Result<Value, CryptoError> {
    if sequence < 1 || sequence > MAX_SAFE_INTEGER || !is_id(request_id) {
        return Err(CryptoError::InvalidFrame);
    }
    let mut frame = json!({
        "type": "opaque", "v": 1, "roomId": d.room_id, "deviceId": d.device_id, "epoch": d.epoch,
        "direction": direction.as_str(), "sequence": sequence, "frameId": frame_id, "requestId": request_id,
        "nonce": b64(&nonce),
    });
    let data = crate::audit::ordered_json::js_stringify_value(payload).into_bytes();
    if data.len() > MAX_FRAME_PLAINTEXT {
        return Err(CryptoError::FrameTooLarge);
    }
    let cipher = Aes256Gcm::new_from_slice(&d.key).map_err(|_| CryptoError::InvalidKeyDescriptor)?;
    let aad = aad(&frame);
    let sealed = cipher
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: &data, aad: &aad })
        .map_err(|_| CryptoError::InvalidFrame)?;
    frame["ciphertext"] = Value::String(b64(&sealed));
    Ok(frame)
}

fn safe_positive(value: Option<&Value>) -> Option<u64> {
    let n = value?.as_u64()?;
    (1..=MAX_SAFE_INTEGER).contains(&n).then_some(n)
}

/// Authenticate and decrypt one opaque frame for this exact descriptor.
pub fn open(d: &RelayDescriptor, frame: &Value) -> Result<Value, CryptoError> {
    open_peer(&super::peer::Peer::companion(d)?, frame)
}

pub(super) fn open_peer(d: &super::peer::Peer, frame: &Value) -> Result<Value, CryptoError> {
    let s = |name: &str| frame.get(name).and_then(Value::as_str);
    if s("roomId") != Some(d.room_id.as_str())
        || s("deviceId") != Some(d.device_id.as_str())
        || frame.get("epoch").and_then(Value::as_u64) != Some(d.epoch)
    {
        return Err(CryptoError::FrameContextMismatch);
    }
    let valid = s("type") == Some("opaque")
        && frame.get("v").and_then(Value::as_u64) == Some(1)
        && frame.get("v").map(|v| v.is_u64()).unwrap_or(false)
        && safe_positive(frame.get("sequence")).is_some()
        && s("requestId").map(is_id).unwrap_or(false)
        && s("direction").and_then(Direction::parse).is_some();
    // The checks above and these bindings are one gate: a frame that fails any of them is invalid.
    let (true, Some(Ok(nonce)), Some(ciphertext)) = (
        valid,
        s("nonce").map(unb64),
        s("ciphertext").filter(|c| c.len() <= MAX_CIPHERTEXT_CHARS),
    ) else {
        return Err(CryptoError::InvalidFrame);
    };
    if nonce.len() != 12 {
        return Err(CryptoError::InvalidFrame);
    }
    let ciphertext = unb64(ciphertext)?;
    let cipher = Aes256Gcm::new_from_slice(&d.key).map_err(|_| CryptoError::InvalidKeyDescriptor)?;
    let aad = aad(frame);
    let plain = cipher
        .decrypt(Nonce::from_slice(&nonce), Payload { msg: &ciphertext, aad: &aad })
        .map_err(|_| CryptoError::DecryptFailed)?;
    let text = std::str::from_utf8(&plain).map_err(|_| CryptoError::DecryptFailed)?;
    serde_json::from_str(text).map_err(|_| CryptoError::DecryptFailed)
}

/// Split one application packet into AEAD-ready fragment envelopes.
pub fn fragment(packet: &Value) -> Result<Vec<Value>, CryptoError> {
    let bytes = crate::audit::ordered_json::js_stringify_value(packet).into_bytes();
    if bytes.len() > MAX_PACKET_BYTES {
        return Err(CryptoError::PacketTooLarge);
    }
    let digest = sha256_hex(&bytes);
    let message_id = random_uuid();
    let count = bytes.len().div_ceil(CHUNK_BYTES).max(1);
    Ok((0..count)
        .map(|index| {
            let end = ((index + 1) * CHUNK_BYTES).min(bytes.len());
            json!({
                "kind": "fragment", "messageId": message_id, "index": index, "count": count,
                "totalBytes": bytes.len(), "digest": digest, "data": b64(&bytes[index * CHUNK_BYTES..end]),
            })
        })
        .collect())
}

struct Assembly {
    count: usize,
    total: usize,
    digest: String,
    parts: HashMap<usize, Vec<u8>>,
    bytes: usize,
    expires: Instant,
}

/// Bounded reassembly: 32 messages, `max_bytes` total, 60 s per message.
pub struct Reassembler {
    items: HashMap<(String, String), Assembly>,
    bytes: usize,
    max: usize,
}

impl Default for Reassembler {
    fn default() -> Self {
        Self::new(64 * 1024 * 1024)
    }
}

impl Reassembler {
    pub fn new(max_bytes: usize) -> Self {
        Self { items: HashMap::new(), bytes: 0, max: max_bytes }
    }
    pub fn bytes(&self) -> usize {
        self.bytes
    }
    pub fn clear(&mut self) {
        self.items.clear();
        self.bytes = 0;
    }
    fn drop_item(&mut self, key: &(String, String)) {
        if let Some(item) = self.items.remove(key) {
            self.bytes -= item.bytes;
        }
    }
    pub fn accept(&mut self, p: &Value, scope: &str) -> Result<Option<Value>, CryptoError> {
        let now = Instant::now();
        let expired: Vec<_> = self.items.iter().filter(|(_, i)| i.expires <= now).map(|(k, _)| k.clone()).collect();
        for key in expired {
            self.drop_item(&key);
        }
        let int = |name: &str| p.get(name).and_then(Value::as_u64).filter(|n| *n <= MAX_SAFE_INTEGER);
        let (Some(index), Some(count), Some(total)) = (int("index"), int("count"), int("totalBytes")) else {
            return Err(CryptoError::InvalidFragment);
        };
        let message_id = p.get("messageId").and_then(Value::as_str).unwrap_or("");
        let digest = p.get("digest").and_then(Value::as_str).unwrap_or("");
        let (index, count, total) = (index as usize, count as usize, total as usize);
        if p.get("kind").and_then(Value::as_str) != Some("fragment")
            || !is_id(message_id)
            || count < 1
            || count > 128
            || index >= count
            || total < 1
            || total > MAX_PACKET_BYTES
            || count != total.div_ceil(CHUNK_BYTES)
            || !is_hex64(digest)
        {
            return Err(CryptoError::InvalidFragment);
        }
        let data = unb64(p.get("data").and_then(Value::as_str).ok_or(CryptoError::InvalidBase64)?)?;
        let expected = if index == count - 1 { total - CHUNK_BYTES * (count - 1) } else { CHUNK_BYTES };
        if data.len() != expected {
            return Err(CryptoError::InvalidFragmentSize);
        }
        let key = (scope.to_string(), message_id.to_string());
        if !self.items.contains_key(&key) {
            if self.items.len() >= 32 {
                return Err(CryptoError::AssemblyCapacity);
            }
            self.items.insert(
                key.clone(),
                Assembly { count, total, digest: digest.to_string(), parts: HashMap::new(), bytes: 0, expires: now + Duration::from_secs(60) },
            );
        }
        let item = self.items.get(&key).unwrap();
        if item.count != count || item.total != total || item.digest != digest || item.parts.contains_key(&index) {
            self.drop_item(&key);
            return Err(CryptoError::FragmentConflict);
        }
        if self.bytes + data.len() > self.max {
            self.drop_item(&key);
            return Err(CryptoError::AssemblyCapacity);
        }
        let len = data.len();
        let item = self.items.get_mut(&key).unwrap();
        item.parts.insert(index, data);
        item.bytes += len;
        self.bytes += len;
        if item.parts.len() != item.count {
            return Ok(None);
        }
        let item = self.items.remove(&key).unwrap();
        self.bytes -= item.bytes;
        let mut joined = Vec::with_capacity(item.total);
        for i in 0..item.count {
            joined.extend_from_slice(&item.parts[&i]);
        }
        if sha256_hex(&joined) != item.digest {
            return Err(CryptoError::FragmentDigest);
        }
        let text = std::str::from_utf8(&joined).map_err(|_| CryptoError::FragmentDigest)?;
        serde_json::from_str(text).map(Some).map_err(|_| CryptoError::FragmentDigest)
    }
}
