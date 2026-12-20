//! `codevalancheAgentRunStepText.ts` and the terminal redaction it composes
//! (`codevalancheDesktopTerminalRedaction.ts`).
use super::js::{self, LT, WS};
use crate::http::runs::redaction::projection_text;
use regex::Regex;
use std::sync::LazyLock;

/// `[xX]` per ASCII letter (`/i` without `/u` folds ASCII only).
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
fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap()
}

pub(crate) static ANSI: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\x5C-_]")
});
pub(crate) static CONTROL: LazyLock<Regex> = LazyLock::new(|| re(r"[\x00-\x08\x0b-\x1f\x7f]"));

pub(crate) fn strip_ansi(text: &str) -> String {
    ANSI.replace_all(text, "").into_owned()
}
pub(crate) fn strip_control(text: &str) -> String {
    CONTROL.replace_all(text, "").into_owned()
}
pub(crate) fn crlf(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

// ── terminal redaction ──────────────────────────────────────────────────

static BEARER: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r"((?-u:\b){}[ \t]*:[ \t]*{}[ \t]+)[A-Za-z0-9\-._~+/]+=*",
        ci("Authorization"),
        ci("Bearer")
    ))
});
static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    let suffixes = ["_KEY", "_TOKEN", "_SECRET", "_API_KEY", "_API_TOKEN", "_PASSWORD", "_PASS", "_PWD"]
        .map(ci)
        .join("|");
    re(&format!(
        r#"(?-u:\b)([A-Za-z][A-Za-z0-9_]*(?:{suffixes})[{WS}]*=)[{WS}]*(?:'[^']*'|"[^"]*"|[^{WS}]+)"#
    ))
});
static DIRECT_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?-u:\b)(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35,})")
});
static POWERSHELL_ENV: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r#"(\$[eE][nN][vV]:[A-Za-z][A-Za-z0-9_]{{4,}}[{WS}]*=)[{WS}]*(?:'[^']*'|"[^"]*"|[^{WS}]+)"#
    ))
});
static EXPORT: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r#"((?-u:\b){}[{WS}]+[A-Za-z][A-Za-z0-9_]{{4,}}[{WS}]*=)[{WS}]*(?:'[^']*'|"[^"]*"|[^{WS}]+)"#,
        ci("export")
    ))
});

/// `redactCodevalancheDesktopTerminalText`.
pub(crate) fn terminal(text: &str) -> String {
    let mut out = BEARER.replace_all(text, "${1}<redacted>").into_owned();
    out = ASSIGNMENT.replace_all(&out, "${1}<redacted>").into_owned();
    out = DIRECT_TOKEN.replace_all(&out, "<redacted>").into_owned();
    out = POWERSHELL_ENV.replace_all(&out, "${1}<redacted>").into_owned();
    let out = EXPORT.replace_all(&out, "${1}<redacted>");
    // Every other vendor shape from the one shared list, in this surface's marker.
    codevalanche_redaction::mask_with(&out, "<redacted>")
}

// ── step text ───────────────────────────────────────────────────────────

static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(r#""(?:[^"\\]|\\[^{LT}])*"|'(?:[^'\\]|\\[^{LT}])*'"#))
});
static EMPTY_ASSIGNMENT: LazyLock<Regex> =
    LazyLock::new(|| re(&format!(r"^[A-Za-z][A-Za-z0-9_]*[{WS}]*=$")));

/// Apply the Studio and terminal masks around quoted empty assignment searches.
pub(crate) fn redact(text: &str) -> String {
    let protected = QUOTED.find_iter(text).filter(|m| {
        let s = m.as_str();
        // The match opens and closes with the same quote.
        if s.len() < 2 || !EMPTY_ASSIGNMENT.is_match(&s[1..s.len() - 1]) {
            return false;
        }
        let before = text[..m.start()].trim_end_matches(js::is_ws);
        !before.ends_with('=')
    });
    let spans = protected
        .map(|m| m.range())
        .chain(std::iter::once(text.len()..text.len()));
    let mut result = String::new();
    let mut copied = 0;
    for span in spans {
        result.push_str(&terminal(&projection_text(&text[copied..span.start])));
        result.push_str(&text[span.start..span.end]);
        copied = span.end;
    }
    result
}

/// `presentNarrationText`.
pub(crate) fn narration(text: &str, limit: usize) -> String {
    let clean = strip_control(&strip_ansi(&crlf(text)));
    bound_prose(&redact(js::trim(&clean)), limit)
}

/// `presentStepProse`.
pub(crate) fn prose(text: Option<&str>, root: Option<&RootPattern>, limit: usize) -> Option<String> {
    let text = text.filter(|t| !t.is_empty())?;
    let clean = strip_control(&strip_ansi(&strip_root(&crlf(text), root)));
    let clean = js::trim(&clean);
    (!clean.is_empty()).then(|| bound_prose(&redact(clean), limit))
}

fn bound_prose(text: &str, limit: usize) -> String {
    js::bound_ellipsis(text, limit)
}

/// `sanitizeLabel`.
pub(crate) fn label(text: &str, root: Option<&RootPattern>, limit: usize) -> String {
    let single = js::collapse_ws(&strip_ansi(&strip_root(text, root)));
    js::bound_ellipsis(&redact(js::trim(&single)), limit)
}

/// `buildRootPattern`: the project root inside free text, either separator,
/// case-insensitive (`giu`), followed by a separator or by a quote, space,
/// `)` or the end.
pub(crate) struct RootPattern {
    regex: Regex,
}
pub(crate) fn root_pattern(root: Option<&str>) -> Option<RootPattern> {
    let root = root?;
    let parts: Vec<&str> = root.split('/').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }
    let sep = r"[\\/]+";
    let body = parts
        .iter()
        .map(|p| regex::escape(p))
        .collect::<Vec<_>>()
        .join(sep);
    let leading = if root.starts_with('/') { sep } else { "" };
    Some(RootPattern {
        regex: re(&format!(r"(?i){leading}{body}([\\/]+)?")),
    })
}
fn root_boundary(c: Option<char>) -> bool {
    match c {
        None => true,
        Some(c) => matches!(c, '"' | '\'' | '`' | ')') || js::is_ws(c),
    }
}
/// `stripRoot`.
pub(crate) fn strip_root(text: &str, root: Option<&RootPattern>) -> String {
    let Some(root) = root else {
        return text.to_string();
    };
    if text.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut at = 0;
    while at <= text.len() {
        let Some(c) = root.regex.captures_at(text, at) else {
            break;
        };
        let m = c.get(0).unwrap();
        let separated = c.get(1).is_some();
        if separated || root_boundary(text[m.end()..].chars().next()) {
            out.push_str(&text[copied..m.start()]);
            if !separated {
                out.push('.');
            }
            copied = m.end();
            at = m.end();
        } else {
            at = m.start() + text[m.start()..].chars().next().map_or(1, char::len_utf8);
        }
    }
    out.push_str(&text[copied..]);
    out
}
/// `normalizeWorkspaceRoot`.
pub(crate) fn normalize_root(root: Option<&str>) -> Option<String> {
    let trimmed = js::trim(root?);
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    (!normalized.is_empty()).then(|| normalized.to_string())
}
/// `toProjectRelativePath`.
pub(crate) fn relative_path(path: &str, root: Option<&str>) -> String {
    let value = js::trim(path);
    if value.is_empty() {
        return String::new();
    }
    let normalized = value.replace('\\', "/");
    let Some(base) = normalize_root(root) else {
        return normalized;
    };
    let lower_path = normalized.to_lowercase();
    let lower_root = base.to_lowercase();
    if lower_path == lower_root {
        return ".".into();
    }
    if lower_path.starts_with(&format!("{lower_root}/")) {
        let len = js::ulen(&normalized);
        return js::uslice(&normalized, js::ulen(&base) + 1, len);
    }
    normalized
}
/// `normalizeKey`.
pub(crate) fn normalize_key(value: &str) -> String {
    value
        .chars()
        .filter(|c| *c != '_' && *c != '-' && !js::is_ws(*c))
        .collect::<String>()
        .to_lowercase()
}
/// `uniqueStrings`.
pub(crate) fn unique(values: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for v in values {
        if !v.is_empty() && !out.contains(&v) {
            out.push(v)
        }
    }
    out
}
/// `readCodexContextTokens`.
pub(crate) fn codex_context_tokens(content: &str) -> Option<f64> {
    let parsed = js::parse_record(content)?;
    let usage = &parsed["raw"];
    let last = &usage["tokenUsage"]["last"];
    if !last.is_object() {
        return None;
    }
    let total = if last.get("totalTokens").is_some_and(|v| !v.is_null()) {
        &last["totalTokens"]
    } else {
        &last["total_tokens"]
    };
    js::safe_integer(total).filter(|n| *n > 0.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redaction_and_root() {
        let search = r#""API_KEY=" înghețat 'TOKEN='"#;
        assert_eq!(redact(search), search);
        assert_eq!(terminal("export OPENAI_API_KEY=abc"), "export OPENAI_API_KEY=<redacted>");
        assert_eq!(redact(r#"grep "API_KEY=" .env"#), r#"grep "API_KEY=" .env"#);
        let r = root_pattern(Some("/home/u/proj"));
        assert_eq!(strip_root("cd /home/u/proj/src && ls /home/u/proj", r.as_ref()), "cd src && ls .");
        assert_eq!(strip_root("/home/u/projX", r.as_ref()), "/home/u/projX");
        assert_eq!(relative_path("C:\\P\\a.txt", Some("c:/p")), "a.txt");
    }
}

/// Vendor shapes from the shared list (`codevalanche-redaction`). Fake tokens
/// are assembled at run time so no scanner stops at this file.
#[cfg(test)]
mod vendor_tokens {
    use super::*;
    fn tokens() -> [String; 4] {
        [
            format!("{}{}", "github_pat_", "A1b2".repeat(10)),
            format!("{}{}", "AKIA", "ABCD1234EFGH5678"),
            format!("{}{}", "glpat-", "x1Y2".repeat(6)),
            format!("{}{}", "xoxb-", "1234567890ab"),
        ]
    }
    #[test]
    fn every_shared_shape_is_masked_in_terminal_and_step_text() {
        for token in tokens() {
            assert_eq!(terminal(&format!("push {token} now")), "push <redacted> now");
            assert!(!redact(&format!("git push {token}")).contains(&token[6..]));
        }
    }
}
