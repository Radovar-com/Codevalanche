//! Small shared pieces: errors, base64url, SHA-256 hex, ids, JSON shape checks,
//! cancellation signals and the clock. Ports of `cloudflare/companion/crypto.mjs`
//! (`b64`, `unb64`, `hash`, `id`) as far as Web remote uses them.
use base64::Engine as _;
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};

/// A boxed future, so the traits other parts implement stay object safe.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A refusal with Node's code (`web_remote_off`, `web_remote_not_approved`, ...).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fail(pub String);

impl Fail {
    /// `fail('off')` in Node: the code gets the `web_remote_` prefix.
    pub fn web(reason: &str) -> Self {
        Self(format!("web_remote_{reason}"))
    }
    pub fn code(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Fail {}

pub type Result<T, E = Fail> = std::result::Result<T, E>;

pub fn fail<T>(reason: &str) -> Result<T> {
    Err(Fail::web(reason))
}

/// `b64`: base64url without padding.
pub fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// `unb64`: only the canonical base64url spelling of some bytes is accepted.
pub fn unb64(value: &str) -> Option<Vec<u8>> {
    if !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') || value.len() % 4 == 1 {
        return None;
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(value).ok()?;
    (b64(&bytes) == value).then_some(bytes)
}

/// Standard base64 with padding (the relay packet's `bodyBase64`).
pub fn std_b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// `Buffer.from(text, 'base64')` that must round-trip to the same text.
pub fn std_unb64_canonical(value: &str) -> Option<Vec<u8>> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(value).ok()?;
    (std_b64(&bytes) == value).then_some(bytes)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `hash`: SHA-256 as lowercase hex.
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, bytes).as_ref())
}

/// `id`: `^[A-Za-z0-9_-]{1,128}$`.
pub fn is_id(value: &str) -> bool {
    (1..=128).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn is_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// JavaScript `string.length` (UTF-16 code units).
pub fn js_len(value: &str) -> usize {
    value.encode_utf16().count()
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    use rand::RngCore as _;
    let mut out = [0u8; N];
    rand::rngs::OsRng.fill_bytes(&mut out);
    out
}

/// `crypto.randomUUID()`.
pub fn random_uuid() -> String {
    let mut b = random_bytes::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// JSON text of a value where key order does not matter (replies, sizes).
/// Proof and fingerprint bytes use [`super::ordered::Ordered`] instead.
pub fn js_json(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

pub fn record(value: &Value) -> bool {
    value.is_object()
}

/// `exact`: an object whose keys are exactly these.
pub fn exact(value: &Value, fields: &[&str]) -> bool {
    let Some(object) = value.as_object() else { return false };
    object.len() == fields.len() && fields.iter().all(|field| object.contains_key(*field))
}

pub fn is_safe_integer(value: &Value) -> Option<i64> {
    const MAX: i64 = 9_007_199_254_740_991;
    if let Some(n) = value.as_i64() {
        return (-MAX..=MAX).contains(&n).then_some(n);
    }
    let f = value.as_f64()?;
    if f.fract() == 0.0 && f.abs() <= MAX as f64 {
        #[allow(clippy::cast_possible_truncation)]
        return Some(f as i64);
    }
    None
}

/// Milliseconds since the epoch, injectable for tests (`now = Date.now`).
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> i64;
}

pub struct SystemClock;
impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
            .unwrap_or(-1)
    }
}

/// An `AbortController`/`AbortSignal` pair in one: aborting a signal aborts
/// every signal derived from it (`AbortSignal.any`).
#[derive(Clone)]
pub struct Signal(Arc<SignalInner>);

struct SignalInner {
    sender: tokio::sync::watch::Sender<bool>,
    children: Mutex<Vec<Weak<SignalInner>>>,
}

impl Default for Signal {
    fn default() -> Self {
        Self::new()
    }
}

impl Signal {
    pub fn new() -> Self {
        let (sender, _) = tokio::sync::watch::channel(false);
        Self(Arc::new(SignalInner { sender, children: Mutex::new(Vec::new()) }))
    }
    /// A signal aborted as soon as any of `parents` is.
    pub fn any(parents: &[&Signal]) -> Self {
        let child = Self::new();
        for parent in parents {
            if parent.is_aborted() {
                child.abort();
            }
            if let Ok(mut children) = parent.0.children.lock() {
                children.retain(|weak| weak.strong_count() > 0);
                children.push(Arc::downgrade(&child.0));
            }
        }
        child
    }
    pub fn abort(&self) {
        abort_inner(&self.0);
    }
    pub fn is_aborted(&self) -> bool {
        *self.0.sender.borrow()
    }
    /// Resolves once the signal is aborted.
    pub async fn cancelled(&self) {
        let mut receiver = self.0.sender.subscribe();
        let _ = receiver.wait_for(|aborted| *aborted).await;
    }
    pub fn same(&self, other: &Signal) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

fn abort_inner(inner: &Arc<SignalInner>) {
    if inner.sender.send_replace(true) {
        return;
    }
    let children: Vec<_> = inner.children.lock().map(|c| c.iter().filter_map(Weak::upgrade).collect()).unwrap_or_default();
    for child in children {
        abort_inner(&child);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unb64_accepts_only_the_canonical_spelling() {
        assert_eq!(unb64(&b64(b"hello")).as_deref(), Some(&b"hello"[..]));
        assert!(unb64("aGVsbG8=").is_none());
        assert!(unb64("aGVsbG9").is_none() || b64(&unb64("aGVsbG9").unwrap_or_default()) == "aGVsbG9");
        assert!(unb64("a").is_none());
    }

    #[test]
    fn aborting_a_parent_aborts_derived_signals() {
        let parent = Signal::new();
        let other = Signal::new();
        let child = Signal::any(&[&parent, &other]);
        assert!(!child.is_aborted());
        other.abort();
        assert!(child.is_aborted());
        assert!(!parent.is_aborted());
    }
}
