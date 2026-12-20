//! `redactCodevalancheAgentStudioProjectionText`: the projection's text policy
//! (`redactSecretLikeJsonLines(text, {policy: "provider", keyRule: true})`
//! followed by the bare `AIza` rule), ported from
//! `codevalancheSecretLikeRedaction.ts`.
//!
//! The Node rules are ECMAScript regular expressions with look-around and
//! ASCII-only case folding (`/i` without `/u`). The `regex` crate has neither,
//! so the assignment rule is a hand-written matcher with the same alternation
//! order and backtracking result, and every case-insensitive literal is
//! spelled out per ASCII letter.
use super::history_verification::{js_space, JS_WS};
use regex::Regex;
use std::sync::LazyLock;

/// `[xX]` per ASCII letter: ECMAScript `/i` without `/u` folds ASCII only.
fn ci(literal: &str) -> String {
    literal
        .chars()
        .map(|c| {
            if c.is_ascii_alphabetic() {
                format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase())
            } else {
                regex::escape(&c.to_string())
            }
        })
        .collect()
}

static SK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"sk-[A-Za-z0-9_-]{6,}").unwrap());
static GHP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"ghp_[A-Za-z0-9_-]{6,}").unwrap());
static AIZA_PROVIDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"AIza[A-Za-z0-9_-]{20,}").unwrap());
static AIZA_PROJECTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"AIza[0-9A-Za-z_-]{6,}").unwrap());
static YA29: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"ya29\.[A-Za-z0-9._-]{10,}").unwrap());
static GOCSPX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"GOCSPX-[A-Za-z0-9_-]{6,}").unwrap());
static REFRESH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"1//[A-Za-z0-9_-]{20,}").unwrap());
static AUTHORIZATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"{}[{JS_WS}]*:[{JS_WS}]*(?:{}|{})[{JS_WS}]+[^{JS_WS}'"]+"#,
        ci("Authorization"),
        ci("Bearer"),
        ci("Basic")
    ))
    .unwrap()
});
static JSON_FRAGMENT: LazyLock<Regex> = LazyLock::new(|| {
    let keys = ["api_key", "api-key", "apikey", "token", "secret", "password", "credential"]
        .map(ci)
        .join("|");
    Regex::new(&format!(
        r#"("[A-Za-z0-9_.-]*(?:{keys})"[{JS_WS}]*:[{JS_WS}]*)"(?:[^"\\]|\\[^\n\r\u{{2028}}\u{{2029}}])*""#
    ))
    .unwrap()
});
static SGR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m").unwrap());
static REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|%[A-Za-z_][A-Za-z0-9_]*%)$")
        .unwrap()
});
static CALL_OR_INDEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^&?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*[(\[]").unwrap()
});
static ATTRIBUTE_CHAIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^&?([A-Za-z_$][A-Za-z0-9_$]{0,23})(?:\.[A-Za-z_$][A-Za-z0-9_$]{0,23})+$").unwrap()
});
static BARE_REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$").unwrap()
});
static EXPRESSION_CONTINUES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \t]*[?+\-*/%|&^<>=!.(\[]").unwrap());

const CODE_WORDS: [&str; 23] = [
    "await", "new", "null", "nil", "none", "true", "false", "undefined", "this", "self", "os",
    "process", "env", "getenv", "function", "lambda", "async", "yield", "typeof", "not", "input",
    "require", "import",
];
const CODE_RECEIVERS: [&str; 49] = [
    "self", "this", "cls", "os", "process", "env", "environ", "config", "conf", "cfg", "settings",
    "options", "opts", "args", "argv", "params", "props", "ctx", "context", "request", "req", "res",
    "response", "app", "state", "store", "secrets", "credentials", "creds", "auth", "session",
    "vars", "inputs", "input", "window", "global", "globalthis", "data", "payload", "body",
    "result", "user", "account", "client", "import", "", "", "", "",
];
const KEYWORDS: [&str; 4] = ["API_KEY", "TOKEN", "SECRET", "PASSWORD"];
const SECRET_KEY_SUFFIXES: [&str; 7] = [
    "apikey", "api_key", "api-key", "token", "secret", "password", "credential",
];
const TRIGGERS: [&str; 14] = [
    "api_key", "api-key", "apikey", "token", "secret", "password", "credential", "sk-", "ghp_",
    "aiza", "ya29.", "gocspx-", "1//", "authorization",
];

fn trigger(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    TRIGGERS.iter().any(|t| lower.contains(t)) || codevalanche_redaction::has_trigger(text)
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `projection text`: the exact Node redaction of one projected string.
pub fn projection_text(text: &str) -> String {
    let lines = json_lines(text);
    replace_at_word_start(&lines, &AIZA_PROJECTION, |_| "[REDACTED]".into())
}

/// `redactSecretLikeJsonLines(chunk, {policy:"provider", keyRule:true})`.
fn json_lines(chunk: &str) -> String {
    if !trigger(chunk) && !chunk.contains("\\u") {
        return chunk.to_owned();
    }
    chunk.split('\n').map(json_line).collect::<Vec<_>>().join("\n")
}

fn secret_json_key(key: &str) -> bool {
    key.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
        && {
            let lower = key.to_ascii_lowercase();
            SECRET_KEY_SUFFIXES.iter().any(|s| lower.ends_with(s))
        }
}

/// `redactJsonLine`: JSON string values in place, keys and syntax untouched.
fn json_line(line: &str) -> String {
    if !trigger(line) && !line.contains("\\u") {
        return line.to_owned();
    }
    let chars: Vec<char> = line.chars().collect();
    let Some(start) = chars.iter().position(|c| !js_space(*c)) else {
        return plain(line);
    };
    if chars[start] != '{' && chars[start] != '[' {
        return plain(line);
    }
    if serde_json::from_str::<serde_json::Value>(line).is_err() {
        return plain(line);
    }
    let slice = |a: usize, b: usize| chars[a..b.min(chars.len())].iter().collect::<String>();
    let mut out = String::new();
    let mut copied = 0;
    let mut previous: Option<(String, usize)> = None;
    let mut index = start;
    while index < chars.len() {
        if chars[index] != '"' {
            index += 1;
            continue;
        }
        let opening = index;
        index += 1;
        while index < chars.len() {
            if chars[index] == '\\' {
                index += 1;
            } else if chars[index] == '"' {
                break;
            }
            index += 1;
        }
        let end = index + 1;
        let Ok(decoded) = serde_json::from_str::<String>(&slice(opening, end)) else {
            // A string a valid line contains always decodes.
            return plain(line);
        };
        let mut next = end;
        while next < chars.len() && js_space(chars[next]) {
            next += 1;
        }
        if chars.get(next) == Some(&':') {
            previous = Some((decoded, end));
            index += 1;
            continue;
        }
        let secret_key = previous.as_ref().is_some_and(|(key, key_end)| {
            secret_json_key(key)
                && slice(*key_end, opening)
                    .chars()
                    .filter(|c| !js_space(*c))
                    .eq([':'])
        });
        let redacted = if secret_key {
            "[REDACTED]".to_owned()
        } else {
            json_lines(&decoded)
        };
        previous = None;
        if redacted != decoded {
            out.push_str(&slice(copied, opening));
            out.push_str(&codevalanche_projects::fs::json_stringify(
                &serde_json::Value::String(redacted),
                false,
            ));
            copied = end;
        }
        index += 1;
    }
    if out.is_empty() && copied == 0 {
        return line.to_owned();
    }
    out.push_str(&slice(copied, chars.len()));
    out
}

/// `redactSecretLikePlainText(text, {policy:"provider", keyRule:true})`.
fn plain(text: &str) -> String {
    if !trigger(text) {
        return text.to_owned();
    }
    let mut result = assignments(text);
    let redacted = |_: &regex::Captures| "[REDACTED]".to_owned();
    result = replace_at_word_start(&result, &SK, redacted);
    result = replace_at_word_start(&result, &GHP, redacted);
    result = replace_at_word_start(&result, &AIZA_PROVIDER, redacted);
    result = replace_at_word_start(&result, &YA29, redacted);
    result = replace_at_word_start(&result, &GOCSPX, redacted);
    // Every vendor shape of the shared list (`github_pat_`, `gho_`, Slack,
    // AWS, GitLab, ...), which the Node original did not know.
    result = codevalanche_redaction::mask(&result);
    result = replace_where(&result, &REFRESH, redacted, |prev| {
        !prev.is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-'))
    });
    result = replace_at_word_start(&result, &AUTHORIZATION, |_| {
        "Authorization: [REDACTED]".to_owned()
    });
    JSON_FRAGMENT
        .replace_all(&result, |c: &regex::Captures| format!("{}\"[REDACTED]\"", &c[1]))
        .into_owned()
}

/// A global replace whose ECMAScript pattern starts with `\b` before a word
/// character: the preceding character must not be an ASCII word character.
fn replace_at_word_start(
    text: &str,
    pattern: &Regex,
    replacement: impl Fn(&regex::Captures) -> String,
) -> String {
    replace_where(text, pattern, replacement, |prev| !prev.is_some_and(is_word))
}

/// A global replace with a one-character look-behind, retried one character
/// later when the look-behind refuses (the ECMAScript scan order).
fn replace_where(
    text: &str,
    pattern: &Regex,
    replacement: impl Fn(&regex::Captures) -> String,
    allowed: impl Fn(Option<char>) -> bool,
) -> String {
    let mut out = String::new();
    let mut copied = 0;
    let mut at = 0;
    while at <= text.len() {
        let Some(caps) = pattern.captures_at(text, at) else {
            break;
        };
        let whole = caps.get(0).unwrap();
        if !allowed(text[..whole.start()].chars().next_back()) {
            at = whole.start() + text[whole.start()..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        out.push_str(&text[copied..whole.start()]);
        out.push_str(&replacement(&caps));
        copied = whole.end();
        at = whole.end().max(whole.start() + 1);
    }
    out.push_str(&text[copied..]);
    out
}

fn sgr_at(c: &[char], k: usize) -> Option<usize> {
    if c.get(k) != Some(&'\u{1b}') || c.get(k + 1) != Some(&'[') {
        return None;
    }
    let mut i = k + 2;
    loop {
        let digits = c[i.min(c.len())..].iter().take_while(|d| d.is_ascii_digit()).count();
        if digits == 0 || digits > 3 {
            return None;
        }
        i += digits;
        match c.get(i) {
            Some('m') => return Some(i + 1 - k),
            Some(';') => i += 1,
            _ => return None,
        }
    }
}

fn after_value(c: &[char], e: usize) -> bool {
    e == c.len() || js_space(c[e]) || matches!(c[e], ';' | '\'' | '"' | '`')
}

fn line_terminator(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// The styled marker alternative.
fn styled(c: &[char], v: usize) -> Option<usize> {
    let mut k = v;
    while let Some(n) = sgr_at(c, k) {
        k += n;
    }
    let marker: Vec<char> = "[REDACTED]".chars().collect();
    if c.get(k..k + marker.len()) != Some(&marker[..]) {
        return None;
    }
    k += marker.len();
    while let Some(n) = sgr_at(c, k) {
        k += n;
    }
    after_value(c, k).then_some(k)
}

/// `\\"(?:[^\\\r\n]|\\(?!")[^\r\n])*\\"` (and its single-quote twin).
fn escaped_quoted(c: &[char], v: usize, q: char) -> Option<usize> {
    if c.get(v) != Some(&'\\') || c.get(v + 1) != Some(&q) {
        return None;
    }
    let mut k = v + 2;
    loop {
        match c.get(k) {
            None | Some('\r') | Some('\n') => return None,
            Some('\\') => match c.get(k + 1) {
                Some(n) if *n == q => {
                    let e = k + 2;
                    return after_value(c, e).then_some(e);
                }
                Some(n) if *n != '\r' && *n != '\n' => k += 2,
                _ => return None,
            },
            Some(_) => k += 1,
        }
    }
}

/// `"(?:[^"\\\r\n]|\\.)*"` (and its single-quote twin).
fn quoted(c: &[char], v: usize, q: char) -> Option<usize> {
    if c.get(v) != Some(&q) {
        return None;
    }
    let mut k = v + 1;
    loop {
        match c.get(k) {
            None | Some('\r') | Some('\n') => return None,
            Some(ch) if *ch == q => {
                let e = k + 1;
                return after_value(c, e).then_some(e);
            }
            Some('\\') => match c.get(k + 1) {
                Some(n) if !line_terminator(*n) => k += 2,
                _ => return None,
            },
            Some(_) => k += 1,
        }
    }
}

/// `OPEN(?:[^Q\s\\]|\\EXTRA[^\s])+` followed by the value look-ahead: the
/// longest token boundary the look-ahead accepts (greedy, then backtracking).
fn unterminated(c: &[char], v: usize, open: &[char], q: char, escape_excludes_quote: bool) -> Option<usize> {
    if c.get(v..v + open.len()) != Some(open) {
        return None;
    }
    let mut k = v + open.len();
    let mut boundaries = vec![];
    loop {
        match c.get(k) {
            Some(ch) if *ch != q && *ch != '\\' && !js_space(*ch) => k += 1,
            Some('\\') => match c.get(k + 1) {
                Some(n) if !js_space(*n) && !(escape_excludes_quote && *n == q) => k += 2,
                _ => break,
            },
            _ => break,
        }
        boundaries.push(k);
    }
    boundaries.into_iter().rev().find(|e| after_value(c, *e))
}

fn bare(c: &[char], v: usize) -> Option<usize> {
    let e = v + c[v.min(c.len())..]
        .iter()
        .take_while(|ch| !js_space(**ch) && !matches!(ch, ';' | '\'' | '"' | '`'))
        .count();
    (e > v).then_some(e)
}

fn value_end(c: &[char], v: usize) -> Option<usize> {
    styled(c, v)
        .or_else(|| escaped_quoted(c, v, '"'))
        .or_else(|| escaped_quoted(c, v, '\''))
        .or_else(|| quoted(c, v, '"'))
        .or_else(|| quoted(c, v, '\''))
        .or_else(|| unterminated(c, v, &['\\', '"'], '"', true))
        .or_else(|| unterminated(c, v, &['\\', '\''], '\'', true))
        .or_else(|| unterminated(c, v, &['"'], '"', false))
        .or_else(|| unterminated(c, v, &['\''], '\'', false))
        .or_else(|| bare(c, v))
}

/// `isSecretAssignmentLiteral`.
fn literal(value: &str) -> bool {
    if value.starts_with('"') || value.starts_with('\'') || value.starts_with("\\\"") || value.starts_with("\\'") {
        return true;
    }
    if value.starts_with(['(', '{', '[', '<']) || value.starts_with("$(") || value.starts_with("${") {
        return false;
    }
    if REFERENCE.is_match(value) || CALL_OR_INDEX.is_match(value) {
        return false;
    }
    if CODE_WORDS.contains(&value.to_lowercase().as_str()) {
        return false;
    }
    !ATTRIBUTE_CHAIN
        .captures(value)
        .is_some_and(|c| CODE_RECEIVERS.contains(&c[1].to_lowercase().as_str()))
}

fn fold_name(name: &str) -> String {
    name.to_lowercase().replace(['_', '$'], "")
}

/// `isSecretAssignmentCodeInContext`.
fn code_in_context(name: &str, value: &str, following: &str) -> bool {
    BARE_REFERENCE.is_match(value)
        && (fold_name(value) == fold_name(name) || EXPRESSION_CONTINUES.is_match(following))
}

/// The global `ASSIGNMENT_WITH_STYLED_MARKER` replace and its callback.
fn assignments(text: &str) -> String {
    let c: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut copied = 0;
    let mut p = 0;
    while p < c.len() {
        if !is_word(c[p]) || (p > 0 && is_word(c[p - 1])) {
            p += 1;
            continue;
        }
        let run_end = p + c[p..].iter().take_while(|ch| is_word(**ch)).count();
        let run: String = c[p..run_end].iter().collect::<String>().to_ascii_uppercase();
        let identifier = KEYWORDS.iter().any(|kw| {
            run.strip_suffix(kw).is_some_and(|x| {
                x.is_empty() || (x.as_bytes()[0].is_ascii_alphabetic() && x.ends_with('_'))
            })
        });
        let matched = identifier
            .then(|| {
                let mut j = run_end;
                while j < c.len() && js_space(c[j]) {
                    j += 1;
                }
                if c.get(j) != Some(&'=') || matches!(c.get(j + 1), Some('=' | '>' | '~')) {
                    return None;
                }
                let mut v = j + 1;
                while v < c.len() && js_space(c[v]) {
                    v += 1;
                }
                value_end(&c, v).map(|e| (v, e))
            })
            .flatten();
        let Some((v, e)) = matched else {
            p = run_end;
            continue;
        };
        let prefix: String = c[p..v].iter().collect();
        let value: String = c[v..e].iter().collect();
        out.push_str(&c[copied..p].iter().collect::<String>());
        out.push_str(&assignment_replacement(&c, p, v, e, &prefix, &value));
        copied = e;
        p = e;
    }
    out.push_str(&c[copied..].iter().collect::<String>());
    out
}

fn assignment_replacement(c: &[char], p: usize, v: usize, e: usize, prefix: &str, value: &str) -> String {
    let whole: String = c[p..e].iter().collect();
    if value.contains("[REDACTED]") && SGR.replace_all(value, "") == "[REDACTED]" {
        return whole;
    }
    if !literal(value) {
        return whole;
    }
    // `source.slice(end, end + 64)`: 64 UTF-16 code units.
    let mut units = 0;
    let following: String = c[e..]
        .iter()
        .take_while(|ch| {
            units += ch.len_utf16();
            units <= 64
        })
        .collect();
    let name: String = c[p..v]
        .iter()
        .take_while(|ch| is_word(**ch))
        .collect();
    if code_in_context(&name, value, &following) {
        return whole;
    }
    let quote = if value.starts_with("\\\"") || value.starts_with("\\'") {
        &value[..2]
    } else if value.starts_with('"') || value.starts_with('\'') {
        &value[..1]
    } else {
        ""
    };
    let end_quote = if !quote.is_empty() && value.encode_utf16().count() > 1 && value.ends_with(quote) {
        quote
    } else {
        ""
    };
    format!("{prefix}{quote}[REDACTED]{end_quote}")
}
