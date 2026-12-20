//! Node's door to the shell's online-account custody, on the backend
//! lifecycle callback this generation signed (`kind: "accountCustody"`).
//!
//! While the shell holds the custody (`CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY=shell`
//! in the sidecar environment), Node keeps no token and no entry: every
//! function of `supabaseDesktopAccount.ts` that read or changed its store asks
//! here instead, so the shell is the single writer and the single token holder.
//! Answers are token-free. Wire format: the relay tests in `custody_tests.rs` and
//! tests/contracts/fn7-account-custody-relay.test.mts.
//!
//! * `verify`, `admitIdentity` (by `sha256(idToken)`), `admitRefresh`,
//!   `forget` (with the subject: a sign-out), `endRevoked`: the custody
//!   operation itself; `verify` also answers the web-remote owner.
//! * `entry`: the token-free view of a held entry (its confirmed user, the
//!   access token's expiry and the entry's identity).
//! * `fetch`: one account-function call Node composes, made here with the
//!   entry's token (see [`SupabaseCustody::authorized_fetch`]).
//!
//! A domain refusal is `200 {"ok":false,"error":code}` with the code Node
//! throws; a malformed message is 400, no custody 503, too many calls to the
//! account service at once 503 (a slow service never holds more than
//! [`MAX_IN_FLIGHT`] of the callback's eight shared workers; `verify`,
//! `entry` and `forget` take no slot: `entry` and `forget` answer from memory,
//! and a `verify` that waits joins the entry's single recheck. Node's custody
//! lane sends at most six messages at once, so the callback always keeps
//! workers for the other kinds).
use super::custody::{AccountCall, SupabaseCustody};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

pub const KIND: &str = "accountCustody";
/// Messages that may call the account service (`admitIdentity`,
/// `admitRefresh`, `endRevoked`, `fetch`) served at once.
pub const MAX_IN_FLIGHT: usize = 3;

/// One of the custody's relay slots, held while a message is served.
struct Slot<'a>(&'a AtomicUsize);
impl<'a> Slot<'a> {
    fn take(slots: &'a AtomicUsize) -> Option<Self> {
        let mut held = slots.load(Ordering::SeqCst);
        loop {
            if held >= MAX_IN_FLIGHT {
                return None;
            }
            match slots.compare_exchange(held, held + 1, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => return Some(Self(slots)),
                Err(now) => held = now,
            }
        }
    }
}
impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn refused(status: u16, error: &str) -> (u16, Value) {
    (status, json!({"ok": false, "error": error}))
}

fn domain(error: &str) -> (u16, Value) {
    (200, json!({"ok": false, "error": error}))
}

/// The answer to `body` when it is a custody message, else `None` (another
/// handler's). `generation` is the one whose key signed it.
pub fn handle(body: &[u8], generation: &str) -> Option<(u16, Value)> {
    let message: Value = serde_json::from_slice(body).ok()?;
    if message.get("kind").and_then(Value::as_str) != Some(KIND) {
        return None;
    }
    let custody = super::installed().and_then(|authority| authority.custody.clone());
    Some(answer(custody.as_ref(), &message, generation))
}

/// [`handle`] against an explicit custody (tests build their own).
pub fn answer(custody: Option<&Arc<SupabaseCustody>>, message: &Value, generation: &str) -> (u16, Value) {
    let Some(object) = message.as_object() else {
        return refused(400, "account_custody_request_invalid");
    };
    if object.get("protocolVersion") != Some(&json!(1)) {
        return refused(400, "account_custody_request_invalid");
    }
    if object.get("generation").and_then(Value::as_str) != Some(generation) {
        return refused(403, "backend_generation_stale");
    }
    let Some(custody) = custody else {
        return refused(503, "account_custody_unavailable");
    };
    let text = |key: &str| object.get(key).and_then(Value::as_str);
    let bounded = |key: &str| text(key).filter(|value| value.len() <= 4096);
    let op = text("op").unwrap_or("");
    // Exactly the fields each operation names.
    let fields: &[&str] = match op {
        "verify" | "entry" => &["reference", "subject"],
        "admitIdentity" => &["idTokenKey", "subject"],
        "admitRefresh" => &["reference", "subject"],
        // `forgetSupabaseDesktopSession` names the subject (its `logout`
        // event); a withdrawal after the service ended the session does not.
        "forget" if object.contains_key("subject") => &["reference", "subject"],
        "forget" => &["reference"],
        "endRevoked" => &["reference", "subject", "sessionId"],
        "fetch" => &["reference", "subject", "entryGeneration", "method", "url", "apikey", "contentType", "body"],
        _ => return refused(400, "account_custody_request_invalid"),
    };
    let expected = |key: &&str| matches!(*key, "kind" | "protocolVersion" | "generation" | "op") || fields.iter().any(|f| f == key);
    if !object.keys().all(|key| expected(&key.as_str())) || !fields.iter().all(|key| object.contains_key(*key)) {
        return refused(400, "account_custody_request_invalid");
    }
    let reference = match object.get("reference") {
        None if op == "admitIdentity" => None,
        Some(Value::Null) if matches!(op, "verify" | "endRevoked") => None,
        Some(Value::String(reference)) if reference.len() <= 4096 => Some(reference.as_str()),
        _ => return refused(400, "account_custody_request_invalid"),
    };
    let subject = if op == "forget" && !object.contains_key("subject") { Some("") } else { bounded("subject") };
    let Some(subject) = subject else {
        return refused(400, "account_custody_request_invalid");
    };
    let calls_service = matches!(op, "admitIdentity" | "admitRefresh" | "endRevoked" | "fetch");
    let _slot = match calls_service.then(|| Slot::take(&custody.relay_slots)) {
        Some(None) => return refused(503, "account_custody_busy"),
        slot => slot.flatten(),
    };
    let admitted = |result: Result<super::custody::Admitted, &'static str>| match result {
        Ok(admitted) => {
            let expires = custody.entry(&admitted.reference, subject).map(|held| held.expires);
            (200, json!({"ok": true, "user": admitted.user, "reference": admitted.reference, "expires": expires}))
        }
        Err(code) => domain(code),
    };
    match op {
        // The access token's expiry rides along so Node's token-free presence
        // mirror can be refilled after a sidecar restart.
        // So does the web-remote owner, which a Node that started after the
        // admission (the shell's own, or another process's) does not hold.
        "verify" => match custody.verify(reference, subject) {
            Ok(user) => {
                let expires = reference.and_then(|reference| custody.entry(reference, subject)).map(|held| held.expires);
                (200, json!({"ok": true, "user": user, "expires": expires, "owner": custody.web_remote_owner()}))
            }
            Err(code) => domain(code),
        },
        "entry" => {
            let held = custody.entry(reference.unwrap_or(""), subject);
            (200, json!({"ok": true, "entry": held.map(|held| json!({"user": held.user, "expires": held.expires, "generation": held.generation}))}))
        }
        "admitIdentity" => {
            let key = text("idTokenKey").filter(|key| key.len() == 64 && key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
            match key {
                Some(key) => admitted(custody.admit_identity_key(key, subject)),
                None => refused(400, "account_custody_request_invalid"),
            }
        }
        "admitRefresh" => admitted(custody.admit_refresh(reference.unwrap_or(""), subject)),
        "forget" => {
            match object.contains_key("subject") {
                true => custody.sign_out(reference.unwrap_or(""), subject),
                false => custody.forget(reference.unwrap_or("")),
            }
            (200, json!({"ok": true}))
        }
        "endRevoked" => match bounded("sessionId") {
            Some(session_id) => (200, json!({"ok": true, "outcome": custody.end_revoked(reference, subject, session_id)})),
            None => refused(400, "account_custody_request_invalid"),
        },
        "fetch" => fetch(custody, object, reference.unwrap_or(""), subject),
        _ => refused(400, "account_custody_request_invalid"),
    }
}

fn fetch(custody: &SupabaseCustody, object: &serde_json::Map<String, Value>, reference: &str, subject: &str) -> (u16, Value) {
    let method = match object.get("method").and_then(Value::as_str) {
        Some("GET") => "GET",
        Some("POST") => "POST",
        _ => return refused(400, "account_custody_request_invalid"),
    };
    let content_type = match object.get("contentType") {
        Some(Value::Null) => None,
        Some(Value::String(kind)) if kind == "application/json" => Some("application/json"),
        _ => return refused(400, "account_custody_request_invalid"),
    };
    let body = match object.get("body") {
        Some(Value::Null) => String::new(),
        Some(Value::String(body)) => body.clone(),
        _ => return refused(400, "account_custody_request_invalid"),
    };
    let (Some(generation), Some(url), Some(apikey)) = (
        object.get("entryGeneration").and_then(Value::as_u64),
        object.get("url").and_then(Value::as_str),
        object.get("apikey").and_then(Value::as_str),
    ) else {
        return refused(400, "account_custody_request_invalid");
    };
    let call = AccountCall { method, url, apikey, content_type, body: body.as_bytes() };
    match custody.authorized_fetch(reference, subject, generation, &call) {
        Ok(reply) => (
            200,
            json!({
                "ok": true,
                "status": reply.response.status,
                "contentType": reply.response.content_type,
                "retryAfter": reply.response.retry_after,
                "bodyBase64": STANDARD.encode(&reply.response.body),
                "current": reply.current,
            }),
        ),
        Err(code) => domain(code),
    }
}
