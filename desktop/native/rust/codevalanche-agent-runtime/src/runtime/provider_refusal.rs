//! 29 Dec 2026: what a provider's refusal means to the person, and what they can
//! do about it. The CLI kept the provider's words ("Credit balance is too low ·
//! HTTP 400"), but the conversation showed only words that end like a sentence,
//! so a spent credit, a wrong key and a refused request all read "The run ended
//! without producing an answer". The known refusals now read as the Studio's own
//! sentences (`studio.runStatus.failure*`, the same English bytes, so the reader
//! gets them in their language); any other keeps the provider's words, without
//! the names of an account, an organization, a request or a key.
use super::claude_failure::CredentialRoute;
use super::transcript::{CONTENT_DECLINED_SENTENCE, PROVIDER_RATE_LIMITED_SENTENCE, PROVIDER_UNAVAILABLE_SENTENCE};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// The provider did not accept the key of this connection. Not a Claude sign-in:
/// the person checks the key, not their Claude account.
pub const KEY_REJECTED_CODE: &str = "claude_cli_provider_key_rejected";
const KEY_REJECTED: &str = "The AI provider did not accept your API key. Check the key under Your AIs, then try again.";
const OPENAI_KEY_REJECTED: &str = "The OpenAI API key was not accepted. Check the key under Your AIs, then run this again.";
const NO_CREDIT: &str = "The AI provider's account has no credit left. Add credit with the provider, or choose another model.";
const CLAUDE_SIGN_IN: &str = "Claude isn't signed in, or its sign-in expired. Sign in again under Your AIs, then run this again.";
const CODEX_SIGN_IN: &str = "Codex isn't signed in, or its sign-in expired. Sign in again under Your AIs, then run this again.";
const MODEL_BINDING: &str = "This model is not set up correctly for this task. Choose the model again, or pick another one.";
const CONTEXT_WINDOW: &str =
    "The conversation no longer fits in this model's context window. Start a new task, or choose a model with a larger context window.";
const UNREACHABLE: &str = "Could not reach the service. Check your connection or local model server, then try again.";

type Pattern = LazyLock<Option<Regex>>;
static STATUS: Pattern = LazyLock::new(|| Regex::new(r"(?i)(?:\bapi error:?\s*|\bhttp\s*|\brejected \(|\bunexpected status\s*)([45]\d\d)\b").ok());
static FRAME: Pattern = LazyLock::new(|| Regex::new(r"(?i)^api error:?\s*(?:request rejected\s*)?(?:\(?\d{3}\)?)?\s*[·:]?\s*").ok());
static CREDIT: Pattern = LazyLock::new(|| {
    Regex::new(r"(?i)insufficient[\s_-]*(?:balance|quota|funds|credits?)|no resource package|out of credits?|no credits remaining|credit balance is too low|payment required|余额不足|餘額不足").ok()
});
static ACCOUNT: Pattern = LazyLock::new(|| {
    Regex::new(r#"(?i)[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b(?:org|acct|account|user|proj|project|cus|sub|req|request)[-_][A-Z0-9_-]{6,}|\beyJ[A-Z0-9_-]+\.[A-Z0-9_.-]+|//[^\s/@"'<>]+@|\?[A-Z0-9_.-]+=[^\s"'<>)]*|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|[A-Z0-9_-]+\*{3,}[A-Z0-9_-]+|[A-Z0-9_-]*\*{4,}[A-Z0-9_-]*"#).ok()
});

/// "user_messages" is a word of the request; the name of an account has a digit in it.
static NAMED: Pattern = LazyLock::new(|| Regex::new(r"(?i)^(?:org|acct|account|user|proj|project|cus|sub|req|request)[-_][^0-9@.*]*$").ok());

/// What the program answered, without what it wrote on its error stream: a
/// warning there may name another service's status or credit.
fn answered(message: &str) -> &str {
    message.split(super::claude_failure::TAIL_MARKER).next().unwrap_or_default()
}
fn found(pattern: &Pattern, words: &str) -> bool {
    pattern.as_ref().is_some_and(|pattern| pattern.is_match(words))
}
fn status(words: &str) -> Option<u16> {
    STATUS.as_ref()?.captures(words)?[1].parse().ok()
}
/// Names of an account, an organization, a request or a masked key say nothing
/// the person needs, and a conversation is shared and exported.
pub(super) fn without_account(words: &str) -> String {
    let left = |name: &regex::Captures<'_>| if found(&NAMED, &name[0]) { name[0].to_owned() } else { "…".to_owned() };
    ACCOUNT.as_ref().map_or_else(|| words.to_owned(), |pattern| pattern.replace_all(words, left).into_owned())
}

/// The code of a settled Claude Code turn whose provider refused the
/// connection's own key: it was filed as a Claude sign-in, or as a local server
/// that did not answer. `None`: keep the code.
pub(super) fn key_code(route: CredentialRoute, code: &str, message: &str) -> Option<&'static str> {
    let own_key = matches!(route, CredentialRoute::AnthropicApiKey | CredentialRoute::VendorApiGateway | CredentialRoute::LocalServer);
    let refused = code == "claude_cli_not_signed_in" || code == "claude_cli_local_server_unavailable" && status(answered(message)) == Some(401);
    (own_key && refused).then_some(KEY_REJECTED_CODE)
}

/// What the conversation says for a turn the provider refused. `None` when the
/// failure is not such a refusal: the caller keeps its own sentence.
pub(super) fn sentence(reason: &str, message: &str, unconfirmed_sign_in: bool) -> Option<String> {
    let message = answered(message);
    let failed = |why: &str| Some(format!("The run failed: {why}"));
    let claude = matches!(reason, "claude_cli_error_result" | "claude_cli_external_agent_failed" | "claude_cli_local_server_unavailable");
    match reason {
        KEY_REJECTED_CODE => return failed(KEY_REJECTED),
        "codex_cli_api_key_auth_failed" => return failed(OPENAI_KEY_REJECTED),
        "codex_cli_not_signed_in" => return failed(CODEX_SIGN_IN),
        // The sign-in service itself did not answer; the account may be fine.
        "claude_cli_not_signed_in" if unconfirmed_sign_in => return Some(PROVIDER_UNAVAILABLE_SENTENCE.into()),
        "claude_cli_not_signed_in" => return failed(CLAUDE_SIGN_IN),
        "codex_native_turn_failed" => {}
        _ if claude => {}
        _ => return None,
    }
    let status = status(message);
    if status == Some(402) || found(&CREDIT, message) {
        return failed(NO_CREDIT);
    }
    match status {
        // A Codex subscription has no key: only words about a key name one.
        Some(401) if claude || message.to_lowercase().contains("api key") => return failed(KEY_REJECTED),
        Some(429) => return Some(PROVIDER_RATE_LIMITED_SENTENCE.into()),
        Some(500..=599) => return Some(PROVIDER_UNAVAILABLE_SENTENCE.into()),
        _ => {}
    }
    if !claude {
        return None;
    }
    let lower = message.to_lowercase();
    if status == Some(404) || lower.contains("issue with the selected model") {
        return failed(MODEL_BINDING);
    }
    if lower.contains("prompt is too long") {
        return failed(CONTEXT_WINDOW);
    }
    if reason == "claude_cli_local_server_unavailable" {
        return failed(UNREACHABLE);
    }
    let code = status?;
    let own = message.trim();
    let own = own.strip_suffix(&format!(" · HTTP {code}")).unwrap_or(own);
    let own = FRAME.as_ref().map_or_else(|| own.into(), |frame| frame.replace(own, ""));
    let words = crate::provider_routes::codex_frame::refusal_words(&own, Some(code.into()))
        // A gateway's error page is not the provider's words.
        .filter(|words| !["<html", "<!doctype"].iter().any(|page| words.to_lowercase().contains(page)))
        .map(|words| without_account(&words));
    match (code, words) {
        (400 | 413 | 422, Some(words)) => Some(format!("{CONTENT_DECLINED_SENTENCE}\n\n{words}")),
        (400 | 413 | 422, None) => Some(CONTENT_DECLINED_SENTENCE.into()),
        (_, words) => failed(&words?),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const RESULT: &str = "claude_cli_error_result";

    /// The words are the ones Claude Code 2.x recorded on 29 Dec 2026 against a
    /// server that answered 400, 401, 402, 429 and a spent credit.
    #[test]
    fn a_refusal_says_why_and_what_to_do() {
        let says = |reason: &str, message: &str| sentence(reason, message, false).unwrap_or_default();
        for spent in ["Credit balance is too low · HTTP 400", "API Error: 402 Insufficient Balance", "API Error: 402"] {
            assert_eq!(says(RESULT, spent), format!("The run failed: {NO_CREDIT}"), "{spent}");
        }
        assert_eq!(says("codex_native_turn_failed", "You exceeded your quota: insufficient_quota (HTTP 429)."), format!("The run failed: {NO_CREDIT}"));
        let many = "API Error: Request rejected (429) · This request would exceed your organization (org-SECRET123, ana@example.com) rate limit.";
        assert_eq!(says(RESULT, many), PROVIDER_RATE_LIMITED_SENTENCE);
        assert_eq!(
            says(RESULT, "API Error: 400 messages.0.content: Input should be a valid list"),
            format!("{CONTENT_DECLINED_SENTENCE}\n\nMessages.0.content: Input should be a valid list (HTTP 400).")
        );
        assert_eq!(
            says(RESULT, r#"API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Account acct_1234567 of ana@example.com cannot use tools"}}"#),
            format!("{CONTENT_DECLINED_SENTENCE}\n\nAccount … of … cannot use tools (HTTP 400).")
        );
        assert_eq!(says("codex_native_turn_failed", "Incorrect API key provided: sk-ab****cdef (HTTP 401)."), format!("The run failed: {KEY_REJECTED}"));
        assert_eq!(says(RESULT, "API Error: 404 model not found"), format!("The run failed: {MODEL_BINDING}"));
        assert_eq!(says(RESULT, "API Error: 400 prompt is too long: 5000 tokens"), format!("The run failed: {CONTEXT_WINDOW}"));
        assert_eq!(says("claude_cli_local_server_unavailable", "API Error: Connection error. ECONNREFUSED 127.0.0.1:1234"), format!("The run failed: {UNREACHABLE}"));
        assert_eq!(says("claude_cli_not_signed_in", "Not logged in · Please run /login"), format!("The run failed: {CLAUDE_SIGN_IN}"));
        assert_eq!(sentence("claude_cli_not_signed_in", "API Error: 401", true).as_deref(), Some(PROVIDER_UNAVAILABLE_SENTENCE));
    }

    #[test]
    fn what_is_not_a_refusal_keeps_its_own_sentence() {
        for (reason, message) in [
            (RESULT, "exit 1"),
            (RESULT, "Error in line 503 of the file"),
            ("spawn_failed", "API Error: 401"),
            ("codex_native_turn_failed", "Expected a streaming prompt (HTTP 400)."),
            ("codex_native_turn_failed", "Your session has ended (HTTP 401)."),
        ] {
            assert_eq!(sentence(reason, message, false), None, "{reason}: {message}");
        }
    }

    #[test]
    fn a_refused_key_is_not_a_claude_sign_in_nor_a_silent_server() {
        let refused = "Invalid API key · Fix external API key · HTTP 401\n\nstderr tail:\nwarning";
        for route in [CredentialRoute::AnthropicApiKey, CredentialRoute::VendorApiGateway] {
            assert_eq!(key_code(route, "claude_cli_not_signed_in", refused), Some(KEY_REJECTED_CODE));
        }
        assert_eq!(key_code(CredentialRoute::LocalServer, "claude_cli_local_server_unavailable", refused), Some(KEY_REJECTED_CODE));
        assert_eq!(key_code(CredentialRoute::LocalServer, "claude_cli_local_server_unavailable", "API Error: 503"), None);
        assert_eq!(key_code(CredentialRoute::Subscription, "claude_cli_not_signed_in", refused), None);
        assert_eq!(key_code(CredentialRoute::LocalEngine, "claude_cli_not_signed_in", refused), None);
    }

    /// What the program wrote on its error stream is not the provider's answer.
    #[test]
    fn the_error_stream_says_nothing_about_the_provider() {
        for tail in ["warning: HTTP 404 from the update check", "my-tool: insufficient credits", "API Error: 401 from my-tool", "hook: prompt is too long"] {
            assert_eq!(sentence(RESULT, &format!("exit 1\n\nstderr tail:\n{tail}"), false), None, "{tail}");
        }
        let silent = "Connection error.\n\nstderr tail:\nmy-tool: HTTP 401";
        assert_eq!(key_code(CredentialRoute::LocalServer, "claude_cli_local_server_unavailable", silent), None);
    }

    #[test]
    fn only_names_and_keys_are_left_out() {
        for kept in ["user_messages must not be empty", "a user-defined tool in a sub-directory", "request-specific account_balance", "***bold*** words"] {
            assert_eq!(without_account(kept), kept);
        }
        for (told, left) in [
            ("org-SECRET123 and acct_1234567", "… and …"),
            ("key sk-ab****cdef or ****cdef", "key … or …"),
            ("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmN refused", "Bearer … refused"),
            ("http://10.1.2.3:8080/v1?key=abcdef123456 failed", "http://10.1.2.3:8080/v1… failed"),
            ("http://localhost/v1?api-version=1&api-key=abcdef failed", "http://localhost/v1… failed"),
            ("http://ana:secret@10.1.2.3/v1 failed", "http:…10.1.2.3/v1 failed"),
        ] {
            assert_eq!(without_account(told), left);
        }
    }

    #[test]
    fn an_error_page_is_not_the_providers_words() {
        for page in ["<html><head><title>400 Bad Request</title></head></html>", "<!DOCTYPE html> <p>Bad Request</p>"] {
            assert_eq!(sentence(RESULT, &format!("API Error: 400 {page}"), false).as_deref(), Some(CONTENT_DECLINED_SENTENCE), "{page}");
        }
    }
}
