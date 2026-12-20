//! Value-shape filtering shared by the shell's stderr and rotating file sink.
use regex::Regex;
use std::sync::LazyLock;

static RULES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"(?is)-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)", "[REDACTED]"),
        (r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", "[REDACTED]"),
        (r"(?i)(?:sk-ant-|sk-proj-)[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{12,}|glpat-[A-Za-z0-9_-]{12,}|(?:hf_|npm_)[A-Za-z0-9]{20,}|ya29\.[A-Za-z0-9_.-]{16,}|dop_v1_[a-f0-9]{32,}", "[REDACTED]"),
        (r#"(?i)([a-z][a-z0-9+.-]*://)[^\s/@:]+:[^\s/@]+@"#, "${1}[REDACTED]@"),
        (r#"(?i)([?&](?:access_token|refresh_token|id_token|api[_-]?key|token|code|secret|password|signature|key|auth|session|nonce|ticket|pairing[_-]?code|[a-z_]*capability)=)[^&\s\"'<>]+"#, "${1}[REDACTED]"),
        // Raw header lines (security review 1.1.17, finding 6): the shell's
        // own secret headers, cookies and any Authorization scheme.
        (r"(?i)\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:basic|bearer|digest|negotiate|token)\s+)?[^\s,;]+", "${1}${2}[REDACTED]"),
        (r"(?i)\b((?:set-)?cookie)(\s*:\s*)[^\s,;]+(?:;\s*[^\s,;=]+(?:=[^\s,;]*)?)*", "${1}${2}[REDACTED]"),
        (r"(?i)\b(x-codevalanche-[a-z-]*(?:token|admission|capability|secret|signature|nonce|proof|challenge)[a-z-]*)(\s*[:=]\s*)[^\s,;]+", "${1}${2}[REDACTED]"),
        (r"[\p{L}0-9._%+-]+@[\p{L}0-9.-]+\.[A-Za-z]{2,}", "[REDACTED]"),
        (r#"(?i)(?:[A-Za-z]:)?[\\/]+Users[\\/]+[^\\/\"<>\r\n]+"#, "<home>"),
        (r#"/(?:home|Users)/[^/\"<>\r\n]+"#, "<home>"),
        (r"(?i)[A-Za-z](?:%3A|%253A)(?:%5C|%255C|%2F|%252F)Users(?:%5C|%255C|%2F|%252F)[A-Za-z0-9%._~!'()*+-]+", "<home>"),
    ].into_iter().map(|(pattern, replacement)| (Regex::new(pattern).expect("fixed privacy pattern"), replacement)).collect()
});

pub(super) fn redact(text: &str) -> String {
    RULES
        .iter()
        .fold(text.to_owned(), |out, (rule, replacement)| {
            rule.replace_all(&out, *replacement).into_owned()
        })
}

pub(super) fn is_user_content(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['_', '-'], "");
    [
        "prompt",
        "content",
        "conversation",
        "transcript",
        "clipboard",
        "requestbody",
        "responsebody",
        "filebytes",
        "filetext",
    ]
    .iter()
    .any(|part| key.contains(part))
        || matches!(
            key.as_str(),
            "body" | "messages" | "input" | "output" | "completion" | "text" | "diff" | "patch"
        )
}
