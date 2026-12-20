//! W6 item 10 (owner, 16 Oct 2026): ONE local answer may not run forever.
//!
//! Before this, the request budget gave a single local answer the whole rest of
//! the window, and one answer ran for 23 minutes. Three guards, all on ONE
//! response (one upstream generation), never on a task that keeps calling
//! tools — every tool round is a new request with a fresh guard:
//!
//! * a per-model cap on the tokens one response may generate. "Automatic" uses
//!   the window the model was really loaded with; the request budget accounts
//!   for the actual prompt before generation. The person can set a number per
//!   model in Local Models (`responseTokenCaps` in the runtime settings file,
//!   beside — never inside — `modelSettings`, so an older engine that reads
//!   the same file is not handed a key it would refuse). The cap travels as
//!   the request budget's existing optional `localRequestBudget`; a cut at it
//!   ends as the facade's existing honest `codevalanche_local_answer_incomplete`.
//! * an obvious repetition loop (`RepetitionDetector`): the tail of what the
//!   model wrote is one exact block repeated many times.
//! * a stall (`StreamGuard::on_idle`): generation started and then nothing
//!   new arrived from the engine for `STALL_AFTER`. Prefill (the time before
//!   the first token, which can be minutes on a CPU) never counts.
//!
//! A stopped answer is a FAILED response with its own code, never a success;
//! what was already streamed stays streamed.
//!
//! Remote kill switch: feature `localResponseCap`. Switched off, the facade
//! behaves exactly as before: no `localRequestBudget`, no stop.
use crate::catalog::CatalogEntry;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

pub(crate) const FEATURE_ID: &str = "localResponseCap";
/// The sidecar hands engine-control the path of `<user data>/remote-kill-switch.json`.
pub(crate) const KILL_SWITCH_PATH_ENV: &str = "CODEVALANCHE_REMOTE_KILL_SWITCH_PATH";
const KILL_SWITCH_SCHEMA: &str = "codevalanche.remote-kill-switch@1";
/// Top-level container of the runtime settings file: `"<modelId>@sha256:<digest>": tokens`.
pub(crate) const RESPONSE_CAPS_FIELD: &str = "responseTokenCaps";
pub(crate) const REPETITION_CODE: &str = "codevalanche_local_response_repetition";
pub(crate) const STALLED_CODE: &str = "codevalanche_local_response_stalled";

pub(crate) const MIN_USER_CAP: u64 = 256;
pub(crate) const MAX_USER_CAP: u64 = 1_048_576;
/// Generation started, then no byte from the engine for this long.
pub(crate) const STALL_AFTER: Duration = Duration::from_secs(300);

/// Bytes of the answer's tail the detector keeps.
const TAIL_BYTES: usize = 16 * 1024;
/// Longest repeated block that is recognised.
const MAX_PERIOD: usize = 2_048;
/// The repeated run must cover at least this many bytes...
const MIN_SPAN: usize = 4_096;
/// ...and at least this many copies of the block.
const MIN_REPEATS: usize = 8;
/// The tail is examined once per this many new bytes (O(tail) each time).
const CHECK_EVERY: usize = 256;

/// Automatic adds no separate output ceiling. The exact request budget still
/// limits generation to the part of the loaded window the prompt leaves free.
pub(crate) fn auto_response_cap(window_tokens: u64) -> u64 {
    window_tokens
}

/// Whether the signed remote kill switch has this item switched off. Same
/// reading as the desktop shell's `remote_features.rs` for a feature that is
/// not Computer Use: no file, an unreadable file or a damaged entry = on.
pub(crate) fn feature_enabled() -> bool {
    let Ok(path) = std::env::var(KILL_SWITCH_PATH_ENV) else { return true };
    if path.trim().is_empty() {
        return true;
    }
    std::fs::read(path.trim()).map_or(true, |bytes| !feature_disabled_in_state(&bytes))
}

pub(crate) fn feature_disabled_in_state(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else { return false };
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Ok(state) = serde_json::from_str::<Value>(text) else { return false };
    if state["schema"] != KILL_SWITCH_SCHEMA || !state["computerUseDisabled"].is_boolean() {
        return false;
    }
    state["features"][FEATURE_ID]["disabled"] == true
}

/// The person's own number for this exact artifact, when it is a valid one.
pub(crate) fn saved_response_cap(document: &Value, model_id: &str, digest: &str) -> Option<u64> {
    document
        .get(RESPONSE_CAPS_FIELD)?
        .get(format!("{model_id}@sha256:{digest}"))?
        .as_u64()
        .filter(|tokens| (MIN_USER_CAP..=MAX_USER_CAP).contains(tokens))
}

/// The cap for one response: the person's number, else Automatic from the
/// loaded window, else none (window unknown). None while switched off.
pub(crate) fn effective_response_cap(document: &Value, entry: &CatalogEntry, window_tokens: Option<u64>) -> Option<u64> {
    if !feature_enabled() {
        return None;
    }
    let saved = saved_response_cap(document, &entry.model_id, &entry.sha256);
    saved.or_else(|| window_tokens.filter(|w| *w > 0).map(auto_response_cap))
}

/// The legacy exact-count policy: its original margin, plus
/// `localRequestBudget` only when there is a cap.
pub(crate) fn request_budget_policy(cap: Option<u64>) -> Value {
    let mut policy = json!({"version":1,"margin":256});
    if let Some(cap) = cap {
        policy["localRequestBudget"] = json!(cap);
    }
    policy
}

/// Prefer the native full-context stop when the host proves that launch mode.
/// Older hosts still count exactly, with the explicitly requested zero margin.
pub(crate) fn native_request_budget_policy(cap: Option<u64>) -> Value {
    let mut policy = request_budget_policy(cap);
    policy["mode"] = json!("native_context");
    policy["margin"] = json!(0);
    policy
}

/// All stated output constraints intersect. Project a numeric bound as well
/// as the native policy, so an unsupported tokenizer cannot lose a manual cap.
pub(crate) fn project_request_budget(body: &mut Value, cap: Option<u64>) -> Result<(), &'static str> {
    let mut limit = cap;
    let mut original = None;
    for value in [&body["max_tokens"], &body["max_completion_tokens"], &body["options"]["num_predict"]] {
        if value.is_null() { continue; }
        original = Some(value.clone());
        if matches!(value.as_i64(), Some(-1 | -2)) { continue; }
        let count = value.as_u64().filter(|count| *count > 0).ok_or("chat_output_limit_invalid")?;
        limit = Some(limit.map_or(count, |known| known.min(count)));
    }
    if let Some(value) = limit.map(Value::from).or(original) {
        body["max_tokens"] = value.clone();
        if let Some(options) = body.get_mut("options").and_then(Value::as_object_mut) {
            if options.contains_key("num_predict") { options.insert("num_predict".to_owned(), value); }
        }
    }
    if let Some(object) = body.as_object_mut() { object.remove("max_completion_tokens"); }
    body["codevalanche_request_budget"] = native_request_budget_policy(cap);
    Ok(())
}

pub(crate) struct RequestSettings {
    pub(crate) window: Option<u64>,
    pub(crate) speed_profile: &'static str,
}

/// One preferences read per request across all four chat routes. Keep the
/// loaded window with the request through the final streamed or buffered chunk.
pub(crate) fn prepare_request(
    runtime: &crate::runtime::RuntimeSupervisor,
    entry: &CatalogEntry,
    body: &mut Value,
) -> Result<RequestSettings, crate::runtime::RuntimeRefusal> {
    let (window, supported) = runtime.request_context(entry);
    let document = crate::runtime_settings::read_document().unwrap_or_default();
    crate::runtime::local_thinking::apply_document(
        &document, &entry.model_id, &entry.sha256, supported, body,
    )?;
    let cap = effective_response_cap(&document, entry, window);
    project_request_budget(body, cap).map_err(|code| crate::runtime::RuntimeRefusal { http_status: 400, code,
        message: "The output token limit must be a positive integer, -1 or -2; zero is not supported by this runtime.".to_owned() })?;
    Ok(RequestSettings {
        window,
        speed_profile: crate::runtime_settings::speed_profile_from_document(&document),
    })
}

/// An obvious loop: the last bytes of the answer are one block repeated.
#[derive(Default)]
pub(crate) struct RepetitionDetector {
    tail: VecDeque<u8>,
    prefix: Vec<u16>,
    unchecked: usize,
}

impl RepetitionDetector {
    pub(crate) fn observe(&mut self, text: &str) -> bool {
        if text.is_empty() {
            return false;
        }
        // Keep only the last bytes even if a single frame is much larger.
        // Dropping the front of a deque does not move the retained suffix.
        let bytes = &text.as_bytes()[text.len().saturating_sub(TAIL_BYTES)..];
        let excess = (self.tail.len() + bytes.len()).saturating_sub(TAIL_BYTES);
        if excess != 0 {
            self.tail.drain(..excess);
        }
        self.tail.extend(bytes);
        self.unchecked += text.len();
        if self.unchecked < CHECK_EVERY {
            return false;
        }
        self.unchecked = 0;
        repetition_in(&self.tail, &mut self.prefix)
    }
}

#[cfg(test)]
fn tail_is_repetition_loop(tail: &[u8]) -> bool {
    repetition_in(&VecDeque::from(tail.to_vec()), &mut Vec::new())
}

/// Prefix function of the REVERSED tail: for every suffix length `L`, its
/// smallest period is `L - pi[L-1]`. A suffix of at least `MIN_SPAN` bytes and
/// `MIN_REPEATS` copies of a block no longer than `MAX_PERIOD` is a loop.
fn repetition_in(tail: &VecDeque<u8>, pi: &mut Vec<u16>) -> bool {
    const _: () = assert!(TAIL_BYTES <= u16::MAX as usize);
    let n = tail.len();
    debug_assert!(n <= TAIL_BYTES);
    if n < MIN_SPAN {
        return false;
    }
    // pi[0] stays zero. All other slots are written before they are read.
    if pi.is_empty() {
        pi.resize(TAIL_BYTES, 0);
    }
    for (i, &byte) in tail.iter().rev().enumerate().skip(1) {
        let mut k = usize::from(pi[i - 1]);
        while k > 0 && byte != tail[n - 1 - k] {
            k = usize::from(pi[k - 1]);
        }
        if byte == tail[n - 1 - k] {
            k += 1;
        }
        pi[i] = k as u16;
        let length = i + 1;
        let period = length - k;
        // A prefix match can grow by at most one per byte, so the minimum
        // period never decreases. No longer suffix can qualify after this.
        if period > MAX_PERIOD {
            return false;
        }
        if length >= MIN_SPAN && length >= period.saturating_mul(MIN_REPEATS) {
            return true;
        }
    }
    false
}

/// The per-response guard a streaming facade loop consults.
pub(crate) struct StreamGuard {
    enabled: bool,
    repetition: RepetitionDetector,
    last_progress: Option<Instant>,
    stall_after: Duration,
}

impl StreamGuard {
    pub(crate) fn new(enabled: bool) -> Self {
        Self::with_stall_after(enabled, STALL_AFTER)
    }
    pub(crate) fn with_stall_after(enabled: bool, stall_after: Duration) -> Self {
        Self { enabled, repetition: RepetitionDetector::default(), last_progress: None, stall_after }
    }
    /// One decoded upstream frame: its text (answer, reasoning, tool
    /// arguments). Any frame after the first token is progress.
    pub(crate) fn on_frame<'a>(&mut self, texts: impl IntoIterator<Item = Option<&'a str>>, now: Instant) -> Option<&'static str> {
        if !self.enabled {
            return None;
        }
        let mut looped = false;
        let mut wrote = false;
        for text in texts.into_iter().flatten().filter(|t| !t.is_empty()) {
            wrote = true;
            looped |= self.repetition.observe(text);
        }
        if wrote || self.last_progress.is_some() {
            self.last_progress = Some(now);
        }
        looped.then_some(REPETITION_CODE)
    }
    /// The engine said nothing this tick.
    pub(crate) fn on_idle(&self, now: Instant) -> Option<&'static str> {
        let last = self.last_progress.filter(|_| self.enabled)?;
        (now.saturating_duration_since(last) >= self.stall_after).then_some(STALLED_CODE)
    }
}

/// English for a client that shows the facade's own words (the Messages wire).
/// Codevalanche's own surfaces read the code and say it in the reader's language.
pub(crate) fn stop_message(code: &str) -> String {
    let sentence = if code == STALLED_CODE {
        "The local model stopped producing new text for a long time, so this answer was stopped."
    } else {
        "The local model kept repeating the same text, so this answer was stopped."
    };
    format!("{sentence} ({code})")
}

pub(crate) fn stream_failure(code: &'static str) -> crate::runtime::StreamFailure {
    crate::runtime::StreamFailure { code: code.into(), message: stop_message(code), retryable: false, retry_after_ms: None }
}

/// The Responses document of a stopped answer: failed, its code as the
/// facade's other honest local ending spells one, partial items kept.
pub(crate) fn settle_stopped(document: &mut Value, code: &str) {
    document["status"] = json!("failed");
    document["error"] = json!({"type":"invalid_request_error","code":code,"message":code});
    document["incomplete_details"] = json!({"reason": if code == STALLED_CODE { "stalled" } else { "repetition" }});
    if let Some(items) = document["output"].as_array_mut() {
        for item in items {
            item["status"] = json!("incomplete");
        }
    }
}

#[cfg(test)]
#[path = "local_response_guard_tests.rs"]
mod tests;

#[cfg(test)]
mod repetition_tests {
    use super::*;

    // Original reverse-prefix scan serves as an independent threshold oracle.
    fn reference(tail: &[u8]) -> bool {
        let reversed: Vec<_> = tail.iter().rev().copied().collect();
        let mut pi = vec![0usize; reversed.len()];
        for i in 1..reversed.len() {
            let mut k = pi[i - 1];
            while k > 0 && reversed[i] != reversed[k] {
                k = pi[k - 1];
            }
            k += usize::from(reversed[i] == reversed[k]);
            pi[i] = k;
            let period = i + 1 - k;
            if i + 1 >= MIN_SPAN && period <= MAX_PERIOD && i + 1 >= period * MIN_REPEATS {
                return true;
            }
        }
        false
    }

    #[test]
    fn rolling_guard_matches_each_original_check_across_wraps_and_large_frames() {
        let mut detector = RepetitionDetector::default();
        let mut tail = Vec::new();
        let mut unchecked = 0;
        let mut compare = |text: &str| {
            tail.extend_from_slice(text.as_bytes());
            tail.drain(..tail.len().saturating_sub(TAIL_BYTES));
            unchecked += text.len();
            let expected = if unchecked >= CHECK_EVERY {
                unchecked = 0;
                reference(&tail)
            } else {
                false
            };
            assert_eq!(detector.observe(text), expected);
            assert!(detector.tail.iter().eq(tail.iter()));
        };
        for i in 0..340 {
            compare(&format!("{i}:{}🙂", "șț".repeat(i % 55)));
        }
        for period in [1, 512, MAX_PERIOD, MAX_PERIOD + 1] {
            let block = "b".to_owned() + &"a".repeat(period - 1);
            for _ in 0..MIN_REPEATS + 1 { compare(&block); }
        }
        compare(&"🧠x".repeat(TAIL_BYTES));
        compare("");
        compare(&"x".repeat(CHECK_EVERY - 1));
        compare("x");
        assert_eq!(detector.tail.len(), TAIL_BYTES);
        assert_eq!(detector.prefix.len(), TAIL_BYTES);
    }
}
