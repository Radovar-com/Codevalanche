use codevalanche_redaction::{
    AGENT_ASSIGNMENT as ASSIGNMENT, AGENT_OWNER_VENDOR_PREFIX_LENGTHS, AGENT_VENDOR_PATTERNS,
};
use serde_json::Value;
use std::sync::LazyLock;
mod containers;
use containers::{json_container_end, json_container_end_past};
static TRIGGER: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)api[_-]?key|apikey|token|secret|password|credential|sk-|ghp_|AIza|ya29\.|GOCSPX-|1//|authorization").unwrap()
});
/// The Node trigger, plus every vendor prefix of the shared list
/// (`codevalanche-redaction`), so a bare `github_pat_...` is never skipped.
fn trigger(value: &str) -> bool {
    TRIGGER.is_match(value) || codevalanche_redaction::has_trigger(value)
}
/// A search spends about three steps on each character it only passes over. The
/// default million ended near 300 KB, and the whole of a longer text that named
/// a token was then hidden, with no key in it. This reaches about 5 MB.
const ASSIGNMENT_STEPS: usize = 16_000_000;
fn assignment(source: &str) -> Result<fancy_regex::Regex, fancy_regex::Error> {
    fancy_regex::RegexBuilder::new(source).backtrack_limit(ASSIGNMENT_STEPS).build()
}
static ASSIGN: LazyLock<Option<fancy_regex::Regex>> = LazyLock::new(|| assignment(ASSIGNMENT).ok());
static KEY: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?i)^[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|password|credential)$",
    )
    .unwrap()
});
/// The whole JSON field name must match. This does not inspect its value.
pub fn is_secret_key(key: &str) -> bool {
    KEY.is_match(key)
}

static TOKENS: LazyLock<Option<Vec<regex::Regex>>> = LazyLock::new(|| {
    AGENT_VENDOR_PATTERNS
        .iter()
        .map(|pattern| regex::Regex::new(pattern))
        .collect::<Result<Vec<_>, _>>()
        .ok()
});
// Compiled once: an answer being written asks for them at every chunk. One that
// cannot be read fits nothing, so the value counts as a secret and stays hidden.
type Shape = LazyLock<Option<regex::Regex>>;
static VARIABLE: Shape = LazyLock::new(|| {
    regex::Regex::new(r"^(?:\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\}|%[A-Za-z_]\w*%)$").ok()
});
static CALL: Shape =
    LazyLock::new(|| regex::Regex::new(r"^&?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*[(\[]").ok());
static BARE: Shape =
    LazyLock::new(|| regex::Regex::new(r"^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$").ok());
static OPERATOR: Shape = LazyLock::new(|| regex::Regex::new(r"^[ \t]*[?+\-*/%|&^<>=!.(\[]").ok());
fn fits(shape: &Shape, text: &str) -> bool {
    shape.as_ref().is_some_and(|shape| shape.is_match(text))
}
const ASSIGNMENT_KEYWORDS: &[&str] = &[
    "await",
    "new",
    "null",
    "nil",
    "none",
    "true",
    "false",
    "undefined",
    "this",
    "self",
    "os",
    "process",
    "env",
    "getenv",
    "function",
    "lambda",
    "async",
    "yield",
    "typeof",
    "not",
    "input",
    "require",
    "import",
];
fn literal(value: &str, name: &str, following: &str) -> bool {
    if value.starts_with(['\'', '"']) || value.starts_with("\\\"") || value.starts_with("\\'") {
        return true;
    }
    if value.starts_with(['(', '{', '[', '<']) || value.starts_with("$(") || value.starts_with("${")
    {
        return false;
    }
    let lower = value.to_lowercase();
    if ASSIGNMENT_KEYWORDS.contains(&lower.as_str()) {
        return false;
    }
    if fits(&VARIABLE, value) || fits(&CALL, value) {
        return false;
    }
    if let Some((receiver, _)) = value.trim_start_matches('&').split_once('.') {
        if [
            "self",
            "this",
            "cls",
            "os",
            "process",
            "env",
            "environ",
            "config",
            "conf",
            "cfg",
            "settings",
            "options",
            "opts",
            "args",
            "argv",
            "params",
            "props",
            "ctx",
            "context",
            "request",
            "req",
            "res",
            "response",
            "app",
            "state",
            "store",
            "secrets",
            "credentials",
            "creds",
            "auth",
            "session",
            "vars",
            "inputs",
            "input",
            "window",
            "global",
            "globalthis",
            "data",
            "payload",
            "body",
            "result",
            "user",
            "account",
            "client",
            "import",
        ]
        .contains(&receiver.to_lowercase().as_str())
        {
            return false;
        }
    }
    if fits(&BARE, value) {
        let fold = |s: &str| s.to_lowercase().replace(['_', '$'], "");
        if fold(name.trim().trim_end_matches('=').trim()) == fold(value)
            || fits(&OPERATOR, following)
        {
            return false;
        }
    }
    true
}
/// What a policy adds to the shared rules: the run's own secrets, and whether a
/// JSON key that names a secret redacts its value (`keyRule`). `keep_code`
/// leaves an assignment whose value is plainly code (`answer`).
#[derive(Clone, Copy)]
struct Rules<'a> {
    known: &'a [String],
    key_rule: bool,
    keep_code: bool,
}
const STANDARD: Rules<'static> = Rules { known: &[], key_rule: true, keep_code: false };

// Cache only fixed patterns. Known values and input text stay local to each call.
struct PlainPatterns {
    refresh: regex::Regex,
    authorization: regex::Regex,
    field: regex::Regex,
}
static PLAIN: LazyLock<Option<PlainPatterns>> = LazyLock::new(|| {
    Some(PlainPatterns {
        refresh: regex::Regex::new(r"1//[A-Za-z0-9_-]{20,}").ok()?,
        authorization: regex::Regex::new(r#"(?i)(?-u:\b)Authorization\s*:\s*(?:Bearer|Basic)\s+[^\s'"]+"#).ok()?,
        field: regex::Regex::new(r#"(?i)("[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|password|credential)"\s*:\s*)"(?:[^"\\]|\\.)*""#).ok()?,
    })
});
struct DiagnosticPatterns {
    private_key: regex::Regex,
    assignment: fancy_regex::Regex,
    api_key: regex::Regex,
    labels: regex::Regex,
}
static DIAGNOSTIC: LazyLock<Option<DiagnosticPatterns>> = LazyLock::new(|| {
    Some(DiagnosticPatterns {
        private_key: regex::Regex::new(r"(?is)-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)").ok()?,
        assignment: assignment(
            &ASSIGNMENT.replace("(?![=>~])", "").replace("\\s*", "[ \\t]*"),
        ).ok()?,
        api_key: regex::Regex::new(r"(?-u:\b)AIza[A-Za-z0-9_-]{6,}").ok()?,
        labels: regex::Regex::new(r"(?i)(?-u:\b)((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)[ \t]*=[ \t]*)").ok()?,
    })
});
fn plain_with(value: &str, diagnostic: bool, rules: Rules<'_>) -> String {
    let replaced;
    let value = if rules.known.iter().any(|secret| !secret.is_empty() && value.contains(secret.as_str())) {
        replaced = rules.known.iter().filter(|secret| !secret.is_empty()).fold(value.to_owned(), |text, secret| text.replace(secret.as_str(), "[REDACTED]"));
        replaced.as_str()
    } else {
        value
    };
    if !trigger(value) && !diagnostic {
        return value.into();
    }
    let Some(patterns) = PLAIN.as_ref() else { return "[REDACTED]".into() };
    let (source, regex, api_key) = if diagnostic {
        let Some(d) = DIAGNOSTIC.as_ref() else { return "[REDACTED]".into() };
        (d.private_key.replace_all(value, "[REDACTED]"), &d.assignment, Some(&d.api_key))
    } else {
        let Some(assign) = ASSIGN.as_ref() else { return "[REDACTED]".into() };
        (std::borrow::Cow::Borrowed(value), assign, None)
    };
    let mut out = String::new();
    let mut cursor = 0;
    for capture in regex.captures_iter(&source) {
        // A backtracking budget refusal is never permission to publish the input.
        let capture = match capture {
            Ok(capture) => capture,
            Err(_) => return "[REDACTED]".into(),
        };
        let whole = capture.get(0).unwrap();
        let prefix = capture.get(1).unwrap().as_str();
        let val = capture.get(2).unwrap().as_str();
        if !diagnostic && !literal(val, prefix, &source[whole.end()..]) {
            continue;
        }
        if rules.keep_code && answer::is_code(&source[..whole.start()], prefix, &source[whole.start() + prefix.len()..]) {
            continue;
        }
        let quote = if val.starts_with("\\\"") || val.starts_with("\\'") {
            &val[..2]
        } else if val.starts_with(['\'', '"']) {
            &val[..1]
        } else {
            ""
        };
        let end = if !quote.is_empty() && val.len() > 1 && val.ends_with(quote) {
            quote
        } else {
            ""
        };
        out.push_str(&source[cursor..whole.start()]);
        out.push_str(prefix);
        out.push_str(quote);
        out.push_str("[REDACTED]");
        out.push_str(end);
        cursor = whole.end();
    }
    out.push_str(&source[cursor..]);
    let Some(tokens) = TOKENS.as_deref() else {
        return "[REDACTED]".into();
    };
    for regex in tokens.iter() {
        out = regex.replace_all(&out, "[REDACTED]").into_owned()
    }
    out = codevalanche_redaction::mask(&out);
    if let Some(api_key) = api_key {
        out = api_key.replace_all(&out, "[REDACTED]").into_owned()
    }
    let mut masked = String::new();
    let mut copied = 0;
    for found in patterns.refresh.find_iter(&out) {
        let before = out[..found.start()].chars().next_back();
        if before.is_some_and(|c| c.is_ascii_alphanumeric() || "_./-".contains(c)) {
            continue;
        }
        masked.push_str(&out[copied..found.start()]);
        masked.push_str("[REDACTED]");
        copied = found.end();
    }
    masked.push_str(&out[copied..]);
    let authorized = patterns.authorization.replace_all(&masked, |found: &regex::Captures<'_>| {
        if rules.keep_code && (answer::names_a_variable(&found[0]) || answer::next_line_word(&found[0])) { found[0].to_owned() } else { "Authorization: [REDACTED]".into() }
    });
    patterns.field.replace_all(&authorized, |found: &regex::Captures<'_>| {
        let value = &found[0][found[1].len()..];
        let shown = if rules.keep_code { &value[answer::field_end(value)..] } else { "" };
        format!("{}\"[REDACTED]{}", &found[1], if shown.is_empty() { "\"" } else { shown })
    }).into_owned()
}
fn json_line(line: &str, diagnostic: bool) -> String {
    json_line_with(line, diagnostic, STANDARD)
}
fn json_line_with(line: &str, diagnostic: bool, rules: Rules<'_>) -> String {
    if !serde_json::from_str::<Value>(line).is_ok_and(|v| v.is_array() || v.is_object()) {
        return plain_with(line, diagnostic, rules);
    }
    let bytes = line.as_bytes();
    let (mut cursor, mut i) = (0, 0);
    let mut previous_key: Option<(String, usize)> = None;
    let mut out = String::new();
    while i < bytes.len() {
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                i += 2
            } else if bytes[i] == b'"' {
                i += 1;
                break;
            } else {
                i += 1
            }
        }
        if i > bytes.len() {
            break;
        }
        let Ok(decoded) = serde_json::from_str::<String>(&line[start..i]) else {
            continue;
        };
        let next = line[i..].trim_start();
        if next.starts_with(':') {
            previous_key = Some((decoded, i));
            continue;
        }
        let secret = rules.key_rule
            && previous_key
                .as_ref()
                .is_some_and(|(key, end)| is_secret_key(key) && line[*end..start].trim() == ":");
        previous_key = None;
        let changed = if secret {
            "[REDACTED]".into()
        } else {
            if decoded.contains('\n') {
                decoded
                    .split('\n')
                    .map(|s| json_line_with(s, diagnostic, rules))
                    .collect::<Vec<_>>()
                    .join("\n")
            } else if diagnostic {
                crate::redaction::diagnostic(&decoded)
            } else {
                json_line_with(&decoded, false, rules)
            }
        };
        if changed != decoded {
            out.push_str(&line[cursor..start]);
            out.push_str(&serde_json::to_string(&changed).unwrap());
            cursor = i
        }
    }
    out.push_str(&line[cursor..]);
    out
}
pub fn provider(value: &str) -> String {
    if !trigger(value) && !value.contains("\\u") {
        return value.into();
    }
    value
        .split('\n')
        .map(|line| json_line(line, false))
        .collect::<Vec<_>>()
        .join("\n")
}
/// `redactSecretLikeJsonLines(value, { policy: "provider", knownSecrets })`: no
/// key rule, so a value is redacted by what it says, never by the name it sits under.
pub fn provider_lines(value: &str, known: &[String]) -> String {
    let rules = Rules { known, key_rule: false, keep_code: false };
    let named = |secret: &String| !secret.is_empty() && (value.contains(secret.as_str()) || value.contains(&json_escaped(secret)));
    if !trigger(value) && !value.contains("\\u") && !known.iter().any(named) {
        return value.into();
    }
    value.split('\n').map(|line| json_line_with(line, false, rules)).collect::<Vec<_>>().join("\n")
}
/// `redactSecretLikePlainText(value, { policy: "provider", knownSecrets })`.
pub fn provider_plain(value: &str, known: &[String]) -> String {
    plain_with(value, false, Rules { known, key_rule: false, keep_code: false })
}
fn json_escaped(secret: &str) -> String {
    let quoted = serde_json::to_string(secret).unwrap_or_default();
    quoted.get(1..quoted.len().saturating_sub(1)).unwrap_or_default().to_owned()
}
pub fn diagnostic(value: &str) -> String {
    if serde_json::from_str::<Value>(value).is_ok() {
        json_line(value, true)
    } else {
        diagnostic_fragments(value, STANDARD)
    }
}

/// A pattern compiled once: compiling one takes longer than using it, and these
/// run for every name and value of a text.
macro_rules! once {
    ($made:expr) => {{
        static PATTERN: LazyLock<regex::Regex> = LazyLock::new(|| $made);
        &*PATTERN
    }};
}
fn diagnostic_span(text: &str, start: usize, prefix_end: usize) -> Option<(usize, String)> {
    let bytes = text.as_bytes();
    let mut value_start = prefix_end;
    let sgr = once!(regex::Regex::new(r"^\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m").unwrap());
    while let Some(style) = sgr.find(&text[value_start..]) {
        value_start += style.end()
    }
    let prefix = &text[start..value_start];
    if text[value_start..].starts_with("-----BEGIN") {
        if let Some(key)=once!(regex::Regex::new(r"(?is)^-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)").unwrap()).find(&text[value_start..]){return Some((value_start+key.end(),format!("{prefix}[REDACTED]")))}
    }
    let quote = if text[value_start..].starts_with("\\\"") {
        b"\\\"".as_slice()
    } else if text[value_start..].starts_with("\\'") {
        b"\\'".as_slice()
    } else if bytes
        .get(value_start)
        .is_some_and(|c| [b'"', b'\'', b'`'].contains(c))
    {
        &bytes[value_start..value_start + 1]
    } else {
        b"".as_slice()
    };
    let mut end = value_start;
    let mut closed = false;
    let mut kept_trailing = false;
    if !quote.is_empty() {
        end += quote.len();
        while end < bytes.len() {
            if bytes[end..].starts_with(quote) {
                end += quote.len();
                closed = true;
                break;
            }
            if bytes[end] == b'\\' {
                end += 1
            }
            end += 1
        }
        end = end.min(bytes.len());
    } else {
        let mut stack = Vec::new();
        let mut inner_quote = None;
        let mut trailing_style = None;
        end = json_container_end(text, value_start).unwrap_or(value_start);
        while end < bytes.len() {
            let c = bytes[end];
            if c == b'\r'
                || c == b'\n'
                || (inner_quote.is_none()
                    && stack.is_empty()
                    && (c.is_ascii_whitespace() || c == b';'))
            {
                break;
            }
            if c == 27 {
                if let Some(style) = once!(regex::Regex::new(r"^\x1b\[[0-?]*[ -/]*[@-~]").unwrap())
                    .find(&text[end..])
                {
                    if sgr.is_match(style.as_str()) {
                        trailing_style.get_or_insert(end);
                    } else {
                        trailing_style = None
                    }
                    end += style.end();
                    continue;
                }
            }
            trailing_style = None;
            if c == b'\\' {
                end += 1;
                if bytes.get(end) == Some(&b'\r') {
                    end += 1;
                    if bytes.get(end) == Some(&b'\n') {
                        end += 1
                    }
                } else if end < bytes.len() {
                    end += 1
                }
                continue;
            }
            if let Some(q) = inner_quote {
                if c == q {
                    inner_quote = None
                }
                end += 1;
                continue;
            }
            if [b'"', b'\'', b'`'].contains(&c) {
                if stack.is_empty() {
                    break;
                }
                inner_quote = Some(c)
            } else if [b'{', b'[', b'('].contains(&c) {
                stack.push(c)
            } else if [b'}', b']', b')'].contains(&c) {
                stack.pop();
            }
            end += 1;
        }
        if let Some(style) = trailing_style {
            end = style;
            kept_trailing = true
        }
    }
    if end == value_start {
        return None;
    }
    let quote = if quote == b"`" {
        ""
    } else {
        std::str::from_utf8(quote).unwrap_or("")
    };
    let styles = if !quote.is_empty() || kept_trailing {
        String::new()
    } else {
        once!(regex::Regex::new(r"\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m").unwrap())
            .find_iter(&text[value_start..end])
            .map(|m| m.as_str())
            .collect::<String>()
    };
    Some((
        end,
        format!(
            "{prefix}{quote}[REDACTED]{}{styles}",
            if closed { quote } else { "" }
        ),
    ))
}
fn diagnostic_fragments(text: &str, rules: Rules<'_>) -> String {
    let Some(patterns) = DIAGNOSTIC.as_ref() else { return "[REDACTED]".into() };
    let mut out = String::new();
    let (mut index, mut copied) = (0, 0);
    let mut open = Default::default();
    // The next label is searched for once, not again at every character.
    let mut next = patterns.labels.find(text);
    while index < text.len() {
        if !text.is_char_boundary(index) {
            index += 1;
            continue;
        }
        if next.is_some_and(|label| label.start() < index) {
            next = patterns.labels.find_at(text, index);
        }
        if let Some(label) = next.filter(|m| m.start() == index)
            .filter(|m| !rules.keep_code || !answer::is_code(&text[..index], m.as_str(), &text[m.end()..]))
        {
            // In an answer a stray quote must not hide the lines after its own.
            let limit = if rules.keep_code { label.end() + answer::value_end(&text[label.end()..]) } else { text.len() };
            if let Some((end, replacement)) = diagnostic_span(&text[..limit], index, label.end()) {
                out.push_str(&plain_with(&text[copied..index], true, rules));
                out.push_str(&replacement);
                let end = if rules.keep_code { answer::glued_end(text, label.end(), end) } else { end };
                index = end;
                copied = end;
                continue;
            }
        }
        if [b'{', b'['].contains(&text.as_bytes()[index]) {
            if let Some(end) = json_container_end_past(text, index, &mut open) {
                out.push_str(&plain_with(&text[copied..index], true, rules));
                out.push_str(&json_line(&text[index..end], true));
                index = end;
                copied = end;
                continue;
            }
        }
        index += 1;
    }
    out.push_str(&plain_with(&text[copied..], true, rules));
    out
}

/// The forms known by what stands before them (a signed token, `Bearer`, a
/// password's name, a URL's password), masked as the journal masks them.
pub fn known_forms(text: &str) -> String {
    answer::journal_forms(text.to_owned())
}

mod answer;
mod answer_stream;
mod forms_stream;
mod tail;
pub use answer::answer;
pub(crate) use answer::is_no_key;
pub use answer_stream::AnswerStream;
pub use forms_stream::FormsStream;
pub use tail::{trim_ecma, DiagnosticTail};

/// Offsets use UTF-16 code units, matching the original streaming recognizer.
#[derive(Debug, Clone)]
pub struct OwnerAssignment {
    pub end: usize,
    pub prefix_length: usize,
    pub value: String,
    pub quote: String,
    pub end_quote: String,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonChange {
    pub start: usize,
    pub end: usize,
}
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}
fn utf16_head(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}
fn quote_of(value: &str) -> &str {
    if value.starts_with("\\\"") || value.starts_with("\\'") {
        &value[..2]
    } else if value.starts_with(['\'', '"']) {
        &value[..1]
    } else {
        ""
    }
}
pub fn is_assignment_literal(value: &str) -> bool {
    if value.starts_with(['\'', '"']) || value.starts_with("\\\"") || value.starts_with("\\'") {
        return true;
    }
    if value.starts_with(['(', '{', '[', '<']) || value.starts_with("$(") || value.starts_with("${")
    {
        return false;
    }
    if fits(&VARIABLE, value) || fits(&CALL, value) {
        return false;
    }
    if ASSIGNMENT_KEYWORDS.contains(&value.to_lowercase().as_str()) {
        return false;
    }
    let chain =
        once!(regex::Regex::new(r"^&?([A-Za-z_$][\w$]{0,23})(?:\.[A-Za-z_$][\w$]{0,23})+$").unwrap());
    if let Some(capture) = chain.captures(value) {
        let receiver = capture.get(1).unwrap().as_str().to_lowercase();
        return ![
            "self",
            "this",
            "cls",
            "os",
            "process",
            "env",
            "environ",
            "config",
            "conf",
            "cfg",
            "settings",
            "options",
            "opts",
            "args",
            "argv",
            "params",
            "props",
            "ctx",
            "context",
            "request",
            "req",
            "res",
            "response",
            "app",
            "state",
            "store",
            "secrets",
            "credentials",
            "creds",
            "auth",
            "session",
            "vars",
            "inputs",
            "input",
            "window",
            "global",
            "globalthis",
            "data",
            "payload",
            "body",
            "result",
            "user",
            "account",
            "client",
            "import",
        ]
        .contains(&receiver.as_str());
    }
    true
}
pub fn is_assignment_code_in_context(name: &str, value: &str, following: &str) -> bool {
    if !fits(&BARE, value) {
        return false;
    }
    let fold = |s: &str| s.to_lowercase().replace(['_', '$'], "");
    fold(value) == fold(name) || fits(&OPERATOR, following)
}
pub fn read_owner_assignment(text: &str) -> Option<OwnerAssignment> {
    let Some(Ok(captures)) = ASSIGN.as_ref().map(|assign| assign.captures(text)) else {
        return conservative_assignment(text);
    };
    let captures = captures?;
    let whole = captures.get(0)?;
    if whole.start() != 0 {
        return None;
    }
    let value = captures.get(2)?.as_str();
    if !is_assignment_literal(value) {
        return None;
    }
    let quote = quote_of(value);
    let end_quote = if !quote.is_empty() && value.len() > 1 && value.ends_with(quote) {
        quote
    } else {
        ""
    };
    Some(OwnerAssignment {
        end: utf16_len(whole.as_str()),
        prefix_length: utf16_len(captures.get(1)?.as_str()),
        value: value.into(),
        quote: quote.into(),
        end_quote: end_quote.into(),
    })
}
/// `API_ASSIGNMENT`: the owner's assignment rule, except that a bare value also
/// stops at a comma (the "api" policy of `redactSecretLikeStructure`).
static API_ASSIGN: LazyLock<Option<fancy_regex::Regex>> = LazyLock::new(|| {
    let source = ASSIGNMENT
        .replacen("[^\\s;'\"`]+?)(?=\\s|;|['\"`]|$)", "[^\\s;'\"`,]+?)(?=\\s|;|['\"`,]|$)", 1);
    let styled =
        r"(?:\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m)*\[REDACTED\](?:\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m)*";
    assignment(&source.replacen(r"\s*)(", &format!(r"\s*)({styled}|"), 1)).ok()
});
static OWNER_ASSIGN: LazyLock<Option<fancy_regex::Regex>> = LazyLock::new(|| {
    let styled =
        r"(?:\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m)*\[REDACTED\](?:\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m)*";
    assignment(&ASSIGNMENT.replacen(r"\s*)(", &format!(r"\s*)({styled}|"), 1)).ok()
});
pub fn owner_plain(value: &str, known: &[String]) -> String {
    owner_plain_with(value, known, false)
}
fn owner_plain_with(value: &str, known: &[String], api: bool) -> String {
    let mut source = value.to_string();
    for secret in known.iter().filter(|s| !s.is_empty()) {
        source = source.replace(secret, "[REDACTED]");
    }
    if !trigger(&source) {
        return source;
    }
    let Some(assign) = (if api { &API_ASSIGN } else { &OWNER_ASSIGN }).as_ref() else {
        return "[REDACTED]".into();
    };
    let mut out = String::new();
    let mut copied = 0;
    for capture in assign.captures_iter(&source) {
        let capture = match capture {
            Ok(capture) => capture,
            Err(_) => return "[REDACTED]".into(),
        };
        let whole = capture.get(0).unwrap();
        let prefix = capture.get(1).unwrap().as_str();
        let val = capture.get(2).unwrap().as_str();
        let no_style = once!(regex::Regex::new(r"\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m").unwrap())
            .replace_all(val, "");
        if val.contains("[REDACTED]") && no_style == "[REDACTED]" {
            continue;
        }
        let name = once!(regex::Regex::new(r"\s*=\s*$").unwrap()).replace(prefix, "");
        if !is_assignment_literal(val)
            || is_assignment_code_in_context(&name, val, &utf16_head(&source[whole.end()..], 64))
        {
            continue;
        }
        let quote = quote_of(val);
        let close = if !quote.is_empty() && val.len() > 1 && val.ends_with(quote) {
            quote
        } else {
            ""
        };
        out.push_str(&source[copied..whole.start()]);
        out.push_str(prefix);
        out.push_str(quote);
        out.push_str("[REDACTED]");
        out.push_str(close);
        copied = whole.end();
    }
    out.push_str(&source[copied..]);
    let Some(tokens) = TOKENS.as_deref() else {
        return "[REDACTED]".into();
    };
    for pattern in tokens.iter().take(AGENT_OWNER_VENDOR_PREFIX_LENGTHS.len()) {
        out = pattern.replace_all(&out, "[REDACTED]").into_owned();
    }
    out = codevalanche_redaction::mask(&out);
    if api {
        static KEY: LazyLock<Option<regex::Regex>> = LazyLock::new(|| regex::Regex::new(r"(?-u:\b)AIza[A-Za-z0-9_-]{35}").ok());
        let Some(key) = KEY.as_ref() else {
            return "[REDACTED]".into();
        };
        out = key.replace_all(&out, "[REDACTED]").into_owned();
    }
    out
}
fn valid_container(line: &str) -> bool {
    use serde::Deserialize;
    if !line.trim_start().starts_with(['{', '[']) {
        return false;
    }
    let mut parser = serde_json::Deserializer::from_str(line);
    serde::de::IgnoredAny::deserialize(&mut parser).is_ok() && parser.end().is_ok()
}
fn owner_json_line(line: &str, known: &[String], changes: &mut Vec<JsonChange>) -> String {
    owner_json_line_with(line, known, changes, false)
}
fn owner_json_line_with(line: &str, known: &[String], changes: &mut Vec<JsonChange>, api: bool) -> String {
    if !valid_container(line) {
        return owner_plain_with(line, known, api);
    }
    let bytes = line.as_bytes();
    let (mut index, mut copied) = (0, 0);
    let mut out = String::new();
    while index < bytes.len() {
        if bytes[index] != b'"' {
            index += 1;
            continue;
        }
        let start = index;
        index += 1;
        while index < bytes.len() {
            if bytes[index] == b'\\' {
                index += 2;
            } else if bytes[index] == b'"' {
                index += 1;
                break;
            } else {
                index += 1;
            }
        }
        if index > bytes.len() {
            break;
        }
        let Ok(decoded) = serde_json::from_str::<String>(&line[start..index]) else {
            continue;
        };
        if line[index..].trim_start().starts_with(':') {
            continue;
        }
        let projected = redact_with(&decoded, known, api);
        if projected == decoded {
            continue;
        }
        changes.push(JsonChange {
            start: utf16_len(&line[..start]),
            end: utf16_len(&line[..index]),
        });
        out.push_str(&line[copied..start]);
        out.push_str(&serde_json::to_string(&projected).unwrap());
        copied = index;
    }
    if copied == 0 {
        return line.into();
    }
    out.push_str(&line[copied..]);
    out
}
pub fn owner_json_changes(line: &str, known: &[String]) -> (String, Vec<JsonChange>) {
    let mut changes = Vec::new();
    let text = owner_json_line(line, known, &mut changes);
    (text, changes)
}
pub fn owner(value: &str, known: &[String]) -> String {
    redact_with(value, known, false)
}
/// `redactSecretLikeStructure` with `policy: "api"` and these known secrets.
pub fn api_structure(value: &Value, known: &[String]) -> Value {
    match value {
        Value::String(text) => Value::String(redact_with(text, known, true)),
        Value::Array(items) => Value::Array(items.iter().map(|v| api_structure(v, known)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), api_structure(v, known))).collect()),
        other => other.clone(),
    }
}
pub fn api_text(value: &str, known: &[String]) -> String {
    redact_with(value, known, true)
}
fn redact_with(value: &str, known: &[String], api: bool) -> String {
    if !trigger(value)
        && !value.contains("\\u")
        && !known.iter().filter(|s| !s.is_empty()).any(|s| {
            value.contains(s)
                || value.contains(
                    &serde_json::to_string(s).unwrap()
                        [1..serde_json::to_string(s).unwrap().len() - 1],
                )
        })
    {
        return value.into();
    }
    value
        .split('\n')
        .map(|line| owner_json_line_with(line, known, &mut Vec::new(), api))
        .collect::<Vec<_>>()
        .join("\n")
}
pub fn owner_frame_boundaries(text: &str) -> Vec<usize> {
    if owner(text, &[]) == text {
        return Vec::new();
    }
    let mut out = Vec::new();
    let Some(assign) = ASSIGN.as_ref() else {
        return Vec::new();
    };
    for capture in assign.captures_iter(text) {
        let Ok(capture) = capture else {
            return Vec::new();
        };
        let whole = capture.get(0).unwrap();
        let prefix = capture.get(1).unwrap().as_str();
        let value = capture.get(2).unwrap().as_str();
        let name = once!(regex::Regex::new(r"\s*=\s*$").unwrap()).replace(prefix, "");
        if is_assignment_literal(value)
            && !is_assignment_code_in_context(&name, value, &utf16_head(&text[whole.end()..], 64))
        {
            out.push(utf16_len(&text[..whole.start()]) + utf16_len(prefix));
        }
    }
    if let Some(tokens) = TOKENS.as_deref() {
        for (pattern, &prefix) in tokens.iter().zip(AGENT_OWNER_VENDOR_PREFIX_LENGTHS) {
            for found in pattern.find_iter(text) {
                out.push(utf16_len(&text[..found.start()]) + prefix);
            }
        }
    }
    for found in codevalanche_redaction::find(text) {
        out.push(utf16_len(&text[..found.start]) + found.prefix_len);
    }
    out.sort_unstable();
    out.dedup();
    out
}

fn conservative_assignment(text: &str) -> Option<OwnerAssignment> {
    let prefix =
        once!(regex::Regex::new(r"(?i)^((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)").unwrap())
            .captures(text)?;
    let prefix = prefix.get(1)?.as_str();
    let value = &text[prefix.len()..];
    if value.is_empty() || value.starts_with(['=', '>', '~']) {
        return None;
    }
    let quote = quote_of(value);
    let end_quote = if !quote.is_empty() && value.len() > quote.len() && value.ends_with(quote) {
        quote
    } else {
        ""
    };
    Some(OwnerAssignment {
        end: utf16_len(text),
        prefix_length: utf16_len(prefix),
        value: value.into(),
        quote: quote.into(),
        end_quote: end_quote.into(),
    })
}

#[cfg(test)]
mod assignment_regression {
    use super::{owner_plain, provider_plain};

    #[test]
    fn quoted_values_keep_their_delimiters_and_code_is_unchanged() {
        for name in ["API_KEY", "DEMO_TOKEN", "secret", "LAB_PASSWORD"] {
            let input = format!("{name} = 'sample value'; ok");
            let expected = format!("{name} = '[REDACTED]'; ok");
            assert_eq!(provider_plain(&input, &[]), expected);
            assert_eq!(owner_plain(&input, &[]), expected);
            let expression = format!("{name} == other");
            assert_eq!(provider_plain(&expression, &[]), expression);
            assert_eq!(owner_plain(&expression, &[]), expression);
        }
    }
}
