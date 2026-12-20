//! Text deltas for the conversation catalog (`GET /companion/options`), agent
//! D's `webRemoteTextDelta.mjs` on opus/text-delta-17d.
//!
//! While an agent streams, the only thing that changes between two catalog
//! reads is the tail of one assistant message body, yet every read used to
//! carry the whole catalog again.
//!
//! Negotiation, versioned and opt-in: a client that understands deltas asks
//! `?textDelta=1` (and `&base=<fingerprint>` once it holds a snapshot). Any
//! other client sends no such query and keeps the unchanged full catalog.
//!
//! Wire format v1, for a client that asked:
//! - snapshot: the upstream catalog plus `textDelta: { v: 1, fingerprint }`
//! - delta: `{ ok: true, textDelta: { v: 1, base, fingerprint, deltas } }` with
//!   deltas `[{ conversationId, messageId, partId: "body", offset, text }]`.
//!
//! `offset` counts UTF-16 code units (JavaScript string length). Anything that
//! is not a pure append is answered with a full snapshot.

use crate::policy::contracts::is_sha256_hex;
use crate::policy::js::{parse_json, to_json, utf16_len, Query};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const TEXT_DELTA_VERSION: u32 = 1;
pub const TEXT_DELTA_COALESCE: Duration = Duration::from_millis(50);
const TEXT_DELTA_SESSIONS: usize = 8;

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// What a client that asked for deltas holds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextDeltaRequest {
    pub base: Option<String>,
}

/// The capability a request announces, or `None` for a full-update client.
pub fn read_text_delta_request(query: &Query) -> Option<TextDeltaRequest> {
    if query.get("textDelta") != Some("1") || query.get_all("textDelta") != 1 {
        return None;
    }
    let base = query.get("base").filter(|base| is_sha256_hex(base) && query.get_all("base") == 1).map(str::to_owned);
    Some(TextDeltaRequest { base })
}

/// The phone's catalog read (`readPhoneTextDeltaQuery`): `Ok(None)` when it
/// carries no delta key (answered byte for byte as before), `Ok(Some)` for
/// `textDelta=1` once with at most one 64-hex `base`, `Err` (400
/// `text_delta_query_invalid`, on which the phone stops asking) otherwise.
pub fn read_phone_text_delta_query(query: &Query) -> Result<Option<TextDeltaRequest>, ()> {
    let (versions, bases) = (query.get_all("textDelta"), query.get_all("base"));
    if versions == 0 && bases == 0 {
        return Ok(None);
    }
    if versions != 1 || query.get("textDelta") != Some("1") || bases > 1 || query.get("base").is_some_and(|base| !is_sha256_hex(base)) {
        return Err(());
    }
    Ok(Some(TextDeltaRequest { base: query.get("base").map(str::to_owned) }))
}

/// `stripTextDeltaQuery`: the path without the delta keys, as
/// `url.pathname + url.search` after `searchParams.delete` (the PC route and
/// its checks never see them).
pub fn strip_text_delta_query(path: &str) -> Option<String> {
    let base = url::Url::parse("https://web-remote.invalid/").ok()?;
    let url = base.join(path).ok()?;
    let kept: Vec<(String, String)> = url.query_pairs().filter(|(key, _)| key != "textDelta" && key != "base").map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    let search = if kept.is_empty() { String::new() } else { format!("?{}", url::form_urlencoded::Serializer::new(String::new()).extend_pairs(kept).finish()) };
    Some(format!("{}{search}", url.path()))
}

fn without<'a>(value: &'a Map<String, Value>, key: &str) -> impl Iterator<Item = (&'a String, &'a Value)> + 'a {
    let key = key.to_owned();
    value.iter().filter(move |(k, _)| **k != key)
}

fn same_without(a: &Map<String, Value>, b: &Map<String, Value>, key: &str) -> bool {
    without(a, key).eq(without(b, key))
}

/// Appended text per message body, or `None` when anything else changed.
pub fn diff_catalog_text(previous: &Value, next: &Value) -> Option<Vec<Value>> {
    let (previous, next) = (previous.as_object()?, next.as_object()?);
    let (before_list, after_list) = (previous.get("conversations")?.as_array()?, next.get("conversations")?.as_array()?);
    if before_list.len() != after_list.len() || !same_without(previous, next, "conversations") {
        return None;
    }
    let mut deltas = Vec::new();
    for (before, after) in before_list.iter().zip(after_list) {
        let (before, after) = (before.as_object()?, after.as_object()?);
        let (old_messages, new_messages) = (before.get("messages")?.as_array()?, after.get("messages")?.as_array()?);
        if old_messages.len() != new_messages.len() || !same_without(before, after, "messages") {
            return None;
        }
        for (old, message) in old_messages.iter().zip(new_messages) {
            let (old, message) = (old.as_object()?, message.as_object()?);
            if !same_without(old, message, "body") {
                return None;
            }
            if old.get("body") == message.get("body") {
                continue;
            }
            let old_body = old.get("body")?.as_str()?;
            let new_body = message.get("body")?.as_str()?;
            let appended = new_body.strip_prefix(old_body)?;
            let conversation_id = after.get("id")?.as_str()?;
            let message_id = message.get("id")?.as_str()?;
            deltas.push(json!({
                "conversationId": conversation_id,
                "messageId": message_id,
                "partId": "body",
                "offset": utf16_len(old_body),
                "text": appended,
            }));
        }
    }
    Some(deltas)
}

struct Session {
    client: String,
    fingerprint: String,
    catalog: Value,
    answered_at: Instant,
}

/// One remote client's last delivered catalog. Bounded: the oldest client is
/// forgotten first and simply receives a snapshot on its next read.
pub struct TextDeltaProducer {
    sessions: Mutex<VecDeque<Session>>,
    coalesce: Duration,
}

impl Default for TextDeltaProducer {
    fn default() -> Self {
        Self::new(TEXT_DELTA_COALESCE)
    }
}

impl TextDeltaProducer {
    pub fn new(coalesce: Duration) -> Self {
        TextDeltaProducer { sessions: Mutex::new(VecDeque::new()), coalesce }
    }

    fn sessions(&self) -> std::sync::MutexGuard<'_, VecDeque<Session>> {
        self.sessions.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Appends arriving closer together than the coalesce window are answered together.
    pub async fn pace(&self, client: &str) {
        let wait = self.sessions().iter().find(|s| s.client == client).and_then(|s| (s.answered_at + self.coalesce).checked_duration_since(Instant::now()));
        if let Some(wait) = wait.filter(|w| !w.is_zero()) {
            tokio::time::sleep(wait).await;
        }
    }

    /// The response text for a capable client; non-200 and non-catalog answers pass through.
    pub fn encode(&self, client: &str, request: &TextDeltaRequest, status: u16, text: String) -> String {
        if status != 200 {
            return text;
        }
        let Some(catalog) = parse_json(text.as_bytes()) else { return text };
        let is_catalog = catalog.as_object().is_some_and(|c| c.get("ok") != Some(&Value::Bool(false)) && c.get("conversations").is_some_and(Value::is_array));
        if !is_catalog {
            return text;
        }
        let fingerprint = sha256_hex(text.as_bytes());
        let previous = {
            let mut sessions = self.sessions();
            let previous = sessions.iter().position(|s| s.client == client).and_then(|index| sessions.remove(index));
            sessions.push_back(Session { client: client.to_owned(), fingerprint: fingerprint.clone(), catalog: catalog.clone(), answered_at: Instant::now() });
            while sessions.len() > TEXT_DELTA_SESSIONS {
                sessions.pop_front();
            }
            previous
        };
        if let Some(previous) = previous.filter(|p| request.base.as_deref() == Some(p.fingerprint.as_str())) {
            let deltas = if previous.fingerprint == fingerprint { Some(Vec::new()) } else { diff_catalog_text(&previous.catalog, &catalog) };
            if let Some(deltas) = deltas {
                return to_json(&json!({
                    "ok": true,
                    "textDelta": { "v": TEXT_DELTA_VERSION, "base": previous.fingerprint, "fingerprint": fingerprint, "deltas": deltas },
                }));
            }
        }
        let mut snapshot = catalog;
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("textDelta".into(), json!({ "v": TEXT_DELTA_VERSION, "fingerprint": fingerprint }));
        }
        to_json(&snapshot)
    }

    pub fn forget(&self, client: &str) {
        self.sessions().retain(|s| s.client != client);
    }
}

/// The client side (agent D's `web-remote/textDelta.mjs`), used by the tests
/// and the measurement: it appends each delta only when its offset equals the
/// body's current length; a mismatch asks for a snapshot again.
#[derive(Default)]
pub struct TextDeltaReader {
    catalog: Option<Value>,
    fingerprint: Option<String>,
    mismatches: u32,
    disabled: bool,
}

pub enum ReaderOutcome {
    Catalog(Value),
    Resnapshot,
}

impl TextDeltaReader {
    pub fn path(&self, base: &str) -> String {
        if self.disabled {
            return base.to_owned();
        }
        match &self.fingerprint {
            Some(fingerprint) => format!("{base}?textDelta=1&base={fingerprint}"),
            None => format!("{base}?textDelta=1"),
        }
    }

    fn mismatch(&mut self) -> ReaderOutcome {
        self.catalog = None;
        self.fingerprint = None;
        self.mismatches += 1;
        if self.mismatches >= 2 {
            self.disabled = true;
        }
        ReaderOutcome::Resnapshot
    }

    pub fn read(&mut self, body: Value) -> ReaderOutcome {
        let Some(marker) = body.get("textDelta").cloned().filter(|_| !self.disabled) else {
            self.catalog = None;
            self.fingerprint = None;
            return ReaderOutcome::Catalog(body);
        };
        let fingerprint = marker.get("fingerprint").and_then(Value::as_str).filter(|f| is_sha256_hex(f)).map(str::to_owned);
        let (Some(fingerprint), true) = (fingerprint, marker.get("v") == Some(&json!(1))) else { return self.mismatch() };
        let Some(deltas) = marker.get("deltas") else {
            let mut full = body;
            if let Some(object) = full.as_object_mut() {
                object.remove("textDelta");
            }
            if !full.get("conversations").is_some_and(Value::is_array) {
                return self.mismatch();
            }
            self.catalog = Some(full.clone());
            self.fingerprint = Some(fingerprint);
            return ReaderOutcome::Catalog(full);
        };
        let (Some(catalog), Some(deltas)) = (self.catalog.clone(), deltas.as_array()) else { return self.mismatch() };
        if marker.get("base").and_then(Value::as_str) != self.fingerprint.as_deref() {
            return self.mismatch();
        }
        let mut next = catalog;
        for delta in deltas {
            let applied = (|| {
                let conversations = next.get_mut("conversations")?.as_array_mut()?;
                let conversation = conversations.iter_mut().find(|c| c.get("id") == delta.get("conversationId"))?;
                let message = conversation.get_mut("messages")?.as_array_mut()?.iter_mut().find(|m| m.get("id") == delta.get("messageId"))?;
                let body = message.get("body")?.as_str()?;
                if Some(utf16_len(body) as u64) != delta.get("offset").and_then(Value::as_u64) {
                    return None;
                }
                let joined = format!("{body}{}", delta.get("text")?.as_str()?);
                *message.get_mut("body")? = Value::String(joined);
                Some(())
            })();
            if applied.is_none() {
                return self.mismatch();
            }
        }
        self.catalog = Some(next.clone());
        self.fingerprint = Some(fingerprint);
        self.mismatches = 0;
        ReaderOutcome::Catalog(next)
    }
}
