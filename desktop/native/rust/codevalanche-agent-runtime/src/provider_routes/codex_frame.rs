//! L5f: `codexCliTransportErrorFrame.ts`. A native Codex `error` notification
//! read once, before the run reacts to it: the cause, the observed status and
//! code, whether the CLI will retry, whether the managed engine should be
//! probed (W4-F1, D9), the managed slot refusal, and the harness's transport
//! envelope line.
use serde_json::{json, Value};

/// `CodexCliCredentialRoute`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialRoute {
    Subscription,
    OpenAiApiKey,
    LocalEngine,
    LocalServer,
    VendorApiGateway,
}

/// `CODEX_LOCAL_ANSWER_INCOMPLETE`.
pub const ANSWER_INCOMPLETE: &str = "codevalanche_local_answer_incomplete";
/// `CODEVALANCHE_LOCAL_RESPONSE_STOP_CODES`.
pub const RESPONSE_STOP_CODES: [&str; 2] = ["codevalanche_local_response_repetition", "codevalanche_local_response_stalled"];

/// `CodexCliTransportErrorFrame`.
#[derive(Clone, Debug, PartialEq)]
pub struct Frame {
    pub message: String,
    pub redacted_message: String,
    pub observed_status: Option<u64>,
    pub observed_code: Option<String>,
    pub local_slot_queue_full: bool,
    pub will_retry: bool,
    pub probe_local_engine: bool,
    pub envelope: String,
}
impl Frame {
    pub fn to_json(&self) -> Value {
        json!({"message": self.message, "redactedMessage": self.redacted_message, "observedStatus": self.observed_status,
            "observedCode": self.observed_code, "localSlotQueueFull": self.local_slot_queue_full, "willRetry": self.will_retry,
            "probeLocalEngine": self.probe_local_engine, "envelope": self.envelope})
    }
}

fn safe_positive(value: &Value) -> Option<u64> {
    value.as_f64().filter(|n| n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0).map(|n| n as u64)
}
fn js_trim(text: &str) -> &str {
    codevalanche_ai_connections::trim_ecma(text)
}

/// `/^(?:codevalanche_[a-z0-9_]+|context_window_exceeded|slot_queue_full|slot_wait_timeout|local_engine_[a-z0-9_]+)$/`.
pub fn is_typed_verdict(code: &str) -> bool {
    let tail = |prefix: &str| code.strip_prefix(prefix).is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'));
    tail("codevalanche_") || tail("local_engine_") || ["context_window_exceeded", "slot_queue_full", "slot_wait_timeout"].contains(&code)
}

/// `readCodexCliErrorMessage`: the detailed cause ahead of the generic line.
pub fn error_message(value: &Value) -> Option<String> {
    let error = value["error"].as_object();
    if let Some(details) = error.and_then(|e| e.get("additionalDetails")).and_then(Value::as_str).filter(|s| !js_trim(s).is_empty()) {
        return Some(details.to_owned());
    }
    if let Some(message) = value["message"].as_str().filter(|s| !js_trim(s).is_empty()) {
        return Some(message.to_owned());
    }
    error.and_then(|e| e.get("message")).and_then(Value::as_str).map(str::to_owned)
}

/// `isCodexContextWindowExceeded`: the typed value, never the sentence.
pub fn context_window_exceeded(value: &Value) -> bool {
    value["error"]["codexErrorInfo"] == "contextWindowExceeded" || value["codexErrorInfo"] == "contextWindowExceeded"
}
/// `isCodexUsageLimitExceeded`.
pub fn usage_limit_exceeded(value: &Value) -> bool {
    value["error"]["codexErrorInfo"] == "usageLimitExceeded" || value["codexErrorInfo"] == "usageLimitExceeded"
}

/// The provider refused with 429 (too many requests), typed or by status.
/// A spent usage allowance is its own case (`usage_limit_exceeded`).
pub fn rate_limited(value: &Value) -> bool {
    !usage_limit_exceeded(value)
        && (error_info(value) == "rateLimitExceeded"
            || error_info_http_status(value) == Some(429)
            || error_status(value) == Some(429))
}

fn error_status(value: &Value) -> Option<u64> {
    [&value["status"], &value["statusCode"], &value["error"]["status"], &value["error"]["statusCode"]].into_iter().find_map(safe_positive)
}

/// The first `(?:^|[\s"'{])(codevalanche_[a-z0-9_]+|context_window_exceeded|slot_queue_full)` in a message.
fn embedded_code(message: &str) -> Option<String> {
    let bytes = message.as_bytes();
    let word = |at: usize| -> usize { bytes[at..].iter().take_while(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || **b == b'_').count() };
    for (at, _) in message.char_indices() {
        let boundary = at == 0 || {
            let before = message[..at].chars().next_back().unwrap_or(' ');
            // JS `\s`: the ECMAScript white space and line terminators.
            js_trim(&before.to_string()).is_empty() || matches!(before, '"' | '\'' | '{')
        };
        if !boundary {
            continue;
        }
        let rest = &message[at..];
        if rest.starts_with("codevalanche_") && word(at + "codevalanche_".len()) > 0 {
            return Some(message[at..at + "codevalanche_".len() + word(at + "codevalanche_".len())].to_owned());
        }
        for fixed in ["context_window_exceeded", "slot_queue_full"] {
            if rest.starts_with(fixed) {
                return Some(fixed.to_owned());
            }
        }
    }
    None
}

fn error_code(value: &Value, message: &str) -> Option<String> {
    if context_window_exceeded(value) {
        return Some("context_window_exceeded".into());
    }
    if let Some(code) = embedded_code(message) {
        return Some(code);
    }
    [&value["code"], &value["error"]["code"], &value["error"]["type"]].into_iter().find_map(|candidate| {
        let text = js_trim(candidate.as_str()?);
        (!text.is_empty() && text.encode_utf16().count() <= 120).then(|| text.to_owned())
    })
}

/// The pinned native spelling `Reconnecting... 2/5`.
fn retry_count(value: &Value) -> Option<(u64, u64)> {
    let text = js_trim(value["error"]["message"].as_str().unwrap_or(""));
    let rest = text.strip_prefix("Reconnecting... ")?;
    let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
    let a = digits(rest);
    if !(1..=3).contains(&a) || rest.as_bytes().get(a) != Some(&b'/') {
        return None;
    }
    let tail = &rest[a + 1..];
    let b = digits(tail);
    if !(1..=3).contains(&b) {
        return None;
    }
    let after = &tail[b..];
    if !(after.is_empty() || after.chars().next().is_some_and(|c| js_trim(&c.to_string()).is_empty())) {
        return None;
    }
    let (attempt, max) = (rest[..a].parse::<u64>().ok()?, tail[..b].parse::<u64>().ok()?);
    (attempt >= 1 && max >= attempt).then_some((attempt, max))
}

fn error_info(value: &Value) -> &Value {
    if value["error"].is_object() && !value["error"]["codexErrorInfo"].is_null() {
        &value["error"]["codexErrorInfo"]
    } else {
        &value["codexErrorInfo"]
    }
}
fn error_info_http_status(value: &Value) -> Option<u64> {
    error_info(value).as_object()?.values().find_map(|variant| safe_positive(&variant["httpStatusCode"]))
}
/// Only called on the managed local route. Some app-server versions put
/// the HTTP status inside the tagged error, others keep only the API text.
pub(crate) fn body_too_large(value: &Value) -> bool {
    if context_window_exceeded(value) || usage_limit_exceeded(value) || rate_limited(value) {
        return false;
    }
    let direct = error_status(value);
    let nested = error_info_http_status(value);
    if direct.is_some() || nested.is_some() {
        return direct.or(nested) == Some(413) && nested.is_none_or(|n| n == 413);
    }
    // Older versions only preserve the exact local facade diagnostic.
    error_message(value).is_some_and(|s| {
        s == "request_too_large: request body exceeds the 8MiB limit"
            || s.starts_with("unexpected status 413 ")
            || (s == "request body exceeds the 8MiB limit"
                && (value["code"] == "request_too_large" || value["error"]["code"] == "request_too_large"))
    })
}

fn retry_category(value: &Value) -> Option<String> {
    match error_info(value).as_str() {
        Some("rateLimitExceeded") => Some("rate_limited".into()),
        Some("serverOverloaded") => Some("overloaded".into()),
        _ => None,
    }
}

fn utf16_prefix(text: &str, units: usize) -> String {
    let encoded: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&encoded)
}
/// `readProviderLabel`: one line, bounded; anything else is "not said".
fn provider_label(value: &str) -> Option<String> {
    let collapsed = value.split(|c: char| js_trim(&c.to_string()).is_empty()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    (!collapsed.is_empty()).then(|| utf16_prefix(&collapsed, 60))
}

/// `buildCodevalancheHarnessTransportErrorEnvelope` for `codex_cli`.
#[allow(clippy::too_many_arguments)]
pub fn envelope(retryable: bool, attempt: Option<u64>, status: Option<u64>, code: Option<&str>, reason: &str, max_attempts: Option<u64>, provider: Option<&str>) -> String {
    json!({
        "format": "codevalanche.harness_transport_error.v1",
        "source": "codex_cli",
        "retryable": retryable,
        "attempt": attempt,
        "status": status,
        "code": code,
        "reason": utf16_prefix(reason, 400),
        "maxAttempts": max_attempts.filter(|n| *n > 0),
        "retryDelayMs": null,
        "provider": provider.and_then(provider_label),
    })
    .to_string()
}

/// `readCodexCliTransportErrorFrame`.
pub fn read(value: &Value, route: CredentialRoute, provider: &str, redact: &dyn Fn(&str) -> String) -> Frame {
    let local = matches!(route, CredentialRoute::LocalEngine | CredentialRoute::LocalServer);
    let message = error_message(value).unwrap_or_else(|| "Codex CLI reported an error.".into());
    let credits_exhausted = route == CredentialRoute::OpenAiApiKey && credits_exhausted(&message);
    let native_retry = value["willRetry"] == true && !credits_exhausted;
    let too_large = route == CredentialRoute::LocalEngine && body_too_large(value);
    let observed_status = error_status(value).or_else(|| too_large.then(|| error_info_http_status(value)).flatten());
    let observed_code = if too_large {
        Some(super::engine::BODY_LIMIT.into())
    } else if credits_exhausted {
        Some("codex_cli_api_credits_exhausted".into())
    } else {
        error_code(value, &message)
    };
    let slot = route == CredentialRoute::LocalEngine && observed_code.as_deref() == Some("slot_queue_full");
    let incomplete = route == CredentialRoute::LocalEngine
        && observed_code.as_deref().is_some_and(|code| code == ANSWER_INCOMPLETE || RESPONSE_STOP_CODES.contains(&code));
    let will_retry = native_retry && !slot && !incomplete && !too_large;
    let redacted_message = redact(&message);
    let retry = if local { None } else { retry_count(value) };
    let status = if local { observed_status } else { observed_status.or_else(|| error_info_http_status(value)) };
    let code = if local { observed_code.clone() } else { observed_code.clone().or_else(|| retry_category(value)) };
    Frame {
        envelope: envelope(
            will_retry,
            retry.map(|(attempt, _)| attempt),
            status,
            code.as_deref(),
            &redacted_message,
            if local { None } else { retry.map(|(_, max)| max) },
            (!local).then_some(provider),
        ),
        probe_local_engine: route == CredentialRoute::LocalEngine && (will_retry || observed_code.as_deref().is_none_or(|code| !is_typed_verdict(code))),
        message,
        redacted_message,
        observed_status,
        observed_code,
        local_slot_queue_full: slot,
        will_retry,
    }
}

/// `/\byou have no credits remaining\b/iu`.
fn credits_exhausted(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    let needle = "you have no credits remaining";
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    lower.match_indices(needle).any(|(at, _)| !word(lower[..at].chars().next_back()) && !word(lower[at + needle.len()..].chars().next()))
}

/// The code a failed Codex turn ends with: `codex_cli_rate_limited` when the
/// provider refused it with 429 (seen on the turn or on the non-retrying error
/// before it), so the user reads why instead of "ended without an answer".
pub fn turn_failure(rate_limited_error_seen: bool, turn: &Value) -> &'static str {
    if rate_limited_error_seen || rate_limited(turn) {
        "codex_cli_rate_limited"
    } else if turn["willRetry"] != true && error_info(turn) == "unauthorized" {
        "codex_cli_not_signed_in"
    } else {
        "codex_native_turn_failed"
    }
}

/// f105 (pas 2, lot 3, 20 Nov 2026): the provider's own words for why it
/// refused a turn, as one sentence the person can read ("Expected a streaming
/// prompt (HTTP 400)."), from the last non-retrying `error` Codex sent or the
/// failed turn's own error. Codex's framing ("unexpected status 400 Bad
/// Request: …, url: …, request id: …") and a JSON body's braces are left out.
/// No words (a status alone, a code, one word) give `None`: then the run keeps
/// its usual sentence rather than a guess.
pub fn refusal_sentence(error: Option<&Value>, turn: &Value) -> Option<String> {
    let turn_error = json!({"error": turn["error"]});
    let sentence = error.into_iter().chain([&turn_error]).find_map(|value| {
        let message = error_message(value)?;
        refusal_words(&message, error_info_http_status(value).or_else(|| error_status(value)))
    });
    sentence
}
pub(crate) fn refusal_words(message: &str, status: Option<u64>) -> Option<String> {
    let mut status = status;
    let mut text = js_trim(message).to_owned();
    if let Some(rest) = text.strip_prefix("unexpected status ") {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        status = status.or_else(|| rest[..digits].parse().ok());
        text = rest.find(": ").map_or_else(String::new, |at| rest[at + 2..].to_owned());
    }
    for marker in [", url: ", ", request id: ", ", cf-ray: "] {
        if let Some(at) = text.find(marker) {
            text.truncate(at);
        }
    }
    if let Some(start) = text.find('{') {
        if let Ok(body) = serde_json::from_str::<Value>(js_trim(&text[start..])) {
            if let Some(words) = [&body["error"]["message"], &body["message"], &body["error"], &body["detail"]].into_iter().find_map(Value::as_str) {
                text = words.to_owned();
            }
        }
    }
    let words: Vec<&str> = text.split(|c: char| js_trim(&c.to_string()).is_empty()).filter(|w| !w.is_empty()).collect();
    if words.len() < 2 {
        return None;
    }
    let mut text = words.join(" ");
    if text.encode_utf16().count() > 300 {
        text = format!("{}…", js_trim(&utf16_prefix(&text, 300)));
    }
    let text = text.trim_end_matches(['.', '!', '?', ':', ';', ',']);
    let mut chars = text.chars();
    let first = chars.next()?;
    let text = first.to_uppercase().collect::<String>() + chars.as_str();
    Some(match status {
        Some(status) => format!("{text} (HTTP {status})."),
        None => format!("{text}."),
    })
}

#[cfg(test)]
mod refusal_sentence_tests {
    use super::refusal_sentence;
    use serde_json::json;

    #[test]
    fn the_providers_words_without_codex_framing() {
        let error = json!({"error": {"message": "unexpected status 400 Bad Request: Expected a streaming F6 bench prompt, url: http://127.0.0.1:9/v1/responses"}, "willRetry": false});
        assert_eq!(refusal_sentence(Some(&error), &json!({})).as_deref(), Some("Expected a streaming F6 bench prompt (HTTP 400)."));
        // The failed turn's own error, its status typed by Codex.
        let turn = json!({"status": "failed", "error": {"message": "The model `x` does not exist.", "codexErrorInfo": {"badRequest": {"httpStatusCode": 404}}}});
        assert_eq!(refusal_sentence(None, &turn).as_deref(), Some("The model `x` does not exist (HTTP 404)."));
        assert_eq!(refusal_sentence(None, &json!({"error": {"message": "unexpected status 502 Bad Gateway"}})), None);
        assert_eq!(refusal_sentence(None, &json!({"error": {"message": "turn_failed"}})), None);
        assert_eq!(refusal_sentence(None, &json!({})), None);
    }
}

#[cfg(test)]
mod turn_failure_tests {
    use super::{rate_limited, turn_failure};
    use serde_json::json;
    #[test]
    fn subscription_checks_only_a_definitive_refusal_requires_sign_in() {
        let refused = json!({"status":"failed","error":{"codexErrorInfo":"unauthorized"}});
        assert_eq!(turn_failure(false, &refused), "codex_cli_not_signed_in");
        assert_eq!(turn_failure(true, &refused), "codex_cli_rate_limited");
        for event in [
            json!({"error":{"codexErrorInfo":"unauthorized"},"willRetry":true}),
            json!({"error":{"message":"unauthorized"}}),
            json!({"error":{"codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":401}}}}),
            json!({"error":{"codexErrorInfo":"usageLimitExceeded"}}),
        ] {
            assert_eq!(turn_failure(false, &event), "codex_native_turn_failed");
        }
    }


    #[test]
    fn a_turn_the_provider_refused_with_429_fails_as_rate_limited() {
        // The non-retrying error Codex sent on 10 Nov 2026 (ștacheta S6).
        let error = json!({"error":{"message":"exceeded retry limit, last status: 429 Too Many Requests","codexErrorInfo":{"responseTooManyFailedAttempts":{"httpStatusCode":429}}},"willRetry":false});
        assert!(rate_limited(&error));
        assert_eq!(turn_failure(true, &json!({"status":"failed"})), "codex_cli_rate_limited");
        assert_eq!(turn_failure(false, &json!({"status":"failed","error":{"codexErrorInfo":"rateLimitExceeded"}})), "codex_cli_rate_limited");
        assert_eq!(turn_failure(false, &json!({"status":"failed","error":{"codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":502}}}})), "codex_native_turn_failed");
        // A spent allowance keeps its own path (the subscription quota pause).
        assert!(!rate_limited(&json!({"error":{"codexErrorInfo":"usageLimitExceeded","status":429}})));
    }
}
