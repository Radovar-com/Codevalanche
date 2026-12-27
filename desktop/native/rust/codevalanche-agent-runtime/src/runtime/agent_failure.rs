//! 26 Dec 2026: why an agent's turn ended, in the agent's own words, and the
//! one place that recognises a spent usage limit in them.
//!
//! Every actor that receives an error hands it to `tell`; the run owner files
//! it through `settle`. An agent that gives no reason leaves none: the run
//! then says exactly that, it never guesses.
use crate::actors::ActorEventSink;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

/// The code of a turn whose agent said its usage limit is spent (class `Limit`).
pub const USAGE_LIMIT_CODE: &str = "agent_usage_limit_reached";

/// Codes that only say "the agent answered with an error": the reason is in the agent's words.
const REPORTED: [&str; 9] = [
    "acp_rpc_error",
    "acp_request_refused",
    "gemini_cli_nonzero_exit",
    "gemini_cli_turn_failed",
    "msp_rpc_error",
    "muse_turn_failed",
    "opencode_native_error",
    "pi_turn_failed",
    // The DeepSeek harness.
    "rpc_error",
];
const ZCODE_TURN: &str = "zcode_native_turn_failed";
const MAX_WORDS: usize = 1000;

pub fn is_reported(code: &str) -> bool {
    REPORTED.contains(&code) || code.split(':').next() == Some(ZCODE_TURN)
}

fn said(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// The words of an error object: its `message` and what `data` adds to it
/// (JSON-RPC agents keep the reason there under a bare "Internal error").
pub fn words(error: &Value) -> Option<String> {
    let data = &error["data"];
    let detail = said(data).or_else(|| {
        ["details", "message", "error"]
            .iter()
            .find_map(|field| said(&data[*field]))
    });
    let message = said(error).or_else(|| said(&error["message"]));
    let all = match (message, detail) {
        (Some(message), Some(detail))
            if detail.contains(message) || message.eq_ignore_ascii_case("internal error") =>
        {
            detail.to_owned()
        }
        (Some(message), Some(detail)) if !message.contains(detail) => {
            format!("{message}: {detail}")
        }
        (Some(message), _) => message.to_owned(),
        (None, Some(detail)) => detail.to_owned(),
        (None, None) => return None,
    };
    Some(codevalanche_agent_process::redaction::diagnostic(&all))
}

/// Cut only once everything is masked: a cut key would no longer be recognised.
fn cut(shown: String) -> String {
    match shown.char_indices().nth(MAX_WORDS) {
        Some((end, _)) => format!("{}…", shown[..end].trim_end()),
        None => shown,
    }
}

/// Hands the agent's own reason, whole, to the run owner, which masks the
/// person's own values in it. An error without words says nothing.
pub(crate) fn tell(sink: &dyn ActorEventSink, error: &Value) {
    if let Some(message) = words(error) {
        let _ = sink.commit(json!({"kind":"failure_message","message":message}));
    }
}

/// The words a failed run is filed with. Words left by an error that is not
/// how the run ended (a Stop, a closed process) are dropped; a reported error
/// that names a spent usage limit gets the limit's code.
pub(crate) fn settle(failure: &mut Option<String>, words: Option<String>) -> Option<String> {
    let code = failure.as_deref()?;
    if !is_reported(code) {
        return words.filter(|_| code.starts_with("zcode_"));
    }
    if words.as_deref().is_some_and(names_a_usage_limit) {
        *failure = Some(USAGE_LIMIT_CODE.into());
    }
    words.map(cut)
}

/// Whether the words name a usage limit that resets with time, not within a minute
/// (Kimi, Z.ai, Google and Claude spell it differently). A request rate, an
/// overloaded model, missing credit or an unpaid plan is not one: waiting for
/// a reset would not help, so those keep the agent's words alone.
pub fn names_a_usage_limit(message: &str) -> bool {
    static SECONDS: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"resets? (?:after|in) (?:about )?[0-5]?\d(?:\.\d+)? ?s(?:ec|\b)").ok());
    static REACHED: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"(?:reached|hit|exceeded) your [^.]{0,40}usage limit").ok());
    let found =
        |pattern: &Option<Regex>, text: &str| pattern.as_ref().is_some_and(|p| p.is_match(text));
    let lower = message.to_lowercase();
    let any = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    if any(&["rate limit", "too many requests"]) || found(&SECONDS, &lower) {
        return false;
    }
    if any(&["will reset", "resets at", "resets in", "resets after", "reset at"]) && any(&["limit", "quota"]) {
        return true;
    }
    if any(&[
        "credit",
        "balance",
        "billing details",
        "insufficient_quota",
        "payment",
    ]) {
        return false;
    }
    super::transcript::claude_usage_limit_line(message)
        || found(&REACHED, &lower)
        || any(&[
            "exhausted your quota",
            "exhausted your daily quota",
            "quota_exhausted",
            "usage limit exceeded",
            "usage limit has been reached",
        ])
}

#[cfg(test)]
#[path = "agent_failure_tests.rs"]
mod tests;
