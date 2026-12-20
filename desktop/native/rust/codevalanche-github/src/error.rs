use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubError {
    pub code: String,
    pub detail: String,
}
pub type Result<T> = std::result::Result<T, GithubError>;
/// ECMAScript String.trim whitespace, shared by the retained TypeScript gates.
/// Rust additionally trims U+0085 and does not trim U+FEFF.
pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(js_whitespace)
}
pub(crate) fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
pub(crate) const JS_WHITESPACE_REGEX_BODY: &str = r"\x{0009}-\x{000d}\x{0020}\x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
impl GithubError {
    pub fn new(code: &str, detail: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            detail: detail.into(),
        }
    }
    pub fn payload(detail: impl Into<String>) -> Self {
        Self::new("payload_invalid", detail)
    }
    pub fn request(detail: impl Into<String>) -> Self {
        Self::new("request_invalid", detail)
    }
}
impl std::fmt::Display for GithubError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "codevalanche_pull_request_{}: {}",
            self.code, self.detail
        )
    }
}
impl std::error::Error for GithubError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}
pub fn classify_failure(result: &CommandResult) -> GithubError {
    let message = format!("{}\n{}", result.stderr, result.stdout)
        .trim()
        .to_owned();
    let lower = message.to_lowercase();
    let code = if [
        "gh auth login",
        "authentication token",
        "not logged in",
        "token is invalid",
        "bad credentials",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        "provider_unauthenticated"
    } else if [
        "no pull requests found",
        "could not resolve to a pullrequest",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        "pull_request_not_found"
    } else if [
        "not a git repository",
        "no git remotes found",
        "none of the git remotes configured",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        "repository_not_on_forge"
    } else {
        "provider_failed"
    };
    GithubError::new(
        code,
        if code == "provider_failed" {
            format!(
                "gh exited {}: {}",
                result.exit_code,
                if message.is_empty() {
                    "no output"
                } else {
                    &message
                }
            )
        } else {
            message
        },
    )
}
pub fn classify_spawn(code: &str, message: &str, timeout_ms: u64) -> GithubError {
    let detail = if code == "WORKSPACE_COMMAND_TIMEOUT"
        || message.to_lowercase().contains("timed out after")
    {
        format!(
            "The GitHub CLI did not answer within {timeout_ms}ms. Pull request data was not read."
        )
    } else if code == "ENOENT" || message.contains("ENOENT") {
        "The GitHub CLI (gh) was not found. Install it, or open pull requests on the web instead."
            .into()
    } else if code == "EACCES" || code == "EPERM" {
        "The GitHub CLI (gh) is present but not executable by Codevalanche.".into()
    } else if message.is_empty() {
        "gh could not be started".into()
    } else {
        message.into()
    };
    GithubError::new("provider_unavailable", detail)
}
pub(crate) fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(a) => a
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => v.to_string(),
    }
}
pub(crate) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}
pub(crate) fn utf16_prefix(s: &str, max: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(max).collect::<Vec<_>>())
}
