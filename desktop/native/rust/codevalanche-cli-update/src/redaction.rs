//! Redacting paths and credentials from a failed step's stderr before it is reported.

use super::*;

/// One failed step, as it leaves the host: which step, how it exited, and the
/// last few stderr lines with every host-known path replaced by a placeholder,
/// any other absolute path and anything credential-shaped removed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StepDiagnostic {
    pub(super) step: &'static str,
    pub(super) exit_code: Option<i32>,
    pub(super) stderr_tail: String,
}

/// Every path this host knows it handed the step, and the placeholder that
/// replaces it in a stderr tail.
pub(super) fn plan_redactions(plan: &PreparedUpdate) -> Vec<(PathBuf, &'static str)> {
    vec![(plan.home_dir.clone(), "<home>")]
}

/// Bounded, sanitized stderr tail. Order matters: known paths become named
/// placeholders first, then any remaining absolute path is dropped whole, then
/// credential-shaped text, then the tail is cut to the last few lines.
pub(super) fn sanitize_stderr_tail(raw: &[u8], redactions: &[(PathBuf, &'static str)]) -> String {
    let mut text = String::from_utf8_lossy(raw)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut ordered = redactions.to_vec();
    // The most specific path first, so a nested path is never half-replaced
    // by its parent's placeholder.
    ordered.sort_by_key(|(path, _)| std::cmp::Reverse(path.as_os_str().len()));
    for (path, placeholder) in &ordered {
        let native = path.to_string_lossy();
        let native = native
            .strip_prefix(r"\\?\")
            .unwrap_or(&native)
            .trim_end_matches(['\\', '/']);
        if native.len() < 3 {
            continue;
        }
        for variant in [
            native.replace('/', "\\").replace('\\', r"\\"),
            native.replace('/', "\\"),
            native.replace('\\', "/"),
        ] {
            text = replace_ascii_case_insensitive(&text, &variant, placeholder);
        }
    }
    let text = redact_credentials(&redact_absolute_paths(&text));
    let lines = text
        .lines()
        .map(|line| {
            line.chars()
                .filter(|character| !character.is_control())
                .collect::<String>()
                .trim_end()
                .to_string()
        })
        .filter(|line| {
            !line.trim().is_empty() && !line.contains("A complete log of this run can be found in")
        })
        .collect::<Vec<_>>();
    let tail = lines[lines.len().saturating_sub(MAX_STDERR_TAIL_LINES)..].join("\n");
    let count = tail.chars().count();
    if count > MAX_STDERR_TAIL_CHARS {
        tail.chars().skip(count - MAX_STDERR_TAIL_CHARS).collect()
    } else {
        tail
    }
}

/// ASCII case folding keeps byte offsets identical, so a match found in the
/// folded copy is a valid slice of the original.
fn replace_ascii_case_insensitive(haystack: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return haystack.to_string();
    }
    let folded_haystack = haystack.to_ascii_lowercase();
    let folded_needle = needle.to_ascii_lowercase();
    let mut output = String::with_capacity(haystack.len());
    let mut copied = 0;
    while let Some(found) = folded_haystack[copied..].find(&folded_needle) {
        let start = copied + found;
        output.push_str(&haystack[copied..start]);
        output.push_str(replacement);
        copied = start + needle.len();
    }
    output.push_str(&haystack[copied..]);
    output
}

fn is_path_terminator(byte: u8) -> bool {
    byte.is_ascii_whitespace()
        || matches!(
            byte,
            b'\'' | b'"' | b'`' | b',' | b';' | b'(' | b')' | b'<' | b'>' | b'|'
        )
}

/// Any absolute path the host did not name (`C:\...`, `C:/...`, `\\server\...`)
/// is replaced whole: it can only be a user path the owner did not ask to share.
fn redact_absolute_paths(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut output = String::with_capacity(text.len());
    let mut index = 0;
    while index < bytes.len() {
        let at_boundary =
            index == 0 || !(bytes[index - 1].is_ascii_alphanumeric() || bytes[index - 1] == b'_');
        let drive = at_boundary
            && index + 2 < bytes.len()
            && bytes[index].is_ascii_alphabetic()
            && bytes[index + 1] == b':'
            && matches!(bytes[index + 2], b'\\' | b'/');
        let drive_only = at_boundary
            && index + 1 < bytes.len()
            && bytes[index].is_ascii_alphabetic()
            && bytes[index + 1] == b':'
            && (index + 2 == bytes.len() || is_path_terminator(bytes[index + 2]));
        // A UNC path starts a token. `<prefix>\\gemini.cmd` (a JSON-escaped
        // path whose root was just named) is not one.
        let at_token_start = index == 0
            || bytes[index - 1].is_ascii_whitespace()
            || matches!(bytes[index - 1], b'"' | b'\'' | b'`' | b'(' | b'=' | b',');
        let unc = at_token_start
            && index + 2 < bytes.len()
            && bytes[index] == b'\\'
            && bytes[index + 1] == b'\\'
            && (bytes[index + 2].is_ascii_alphanumeric() || bytes[index + 2] == b'?');
        if drive || drive_only || unc {
            let mut end = index;
            while end < bytes.len() && !is_path_terminator(bytes[end]) {
                end += 1;
            }
            output.push_str("<path>");
            index = end;
            continue;
        }
        let character = text[index..].chars().next().unwrap_or_default();
        output.push(character);
        index += character.len_utf8().max(1);
    }
    output
}

/// Removes the credential shapes an updater error can carry: URL user info (a
/// proxy URL with a password), `key=value` auth settings, bearer headers, and
/// the published token prefixes. The value is replaced; the shape stays, so a
/// reader can still see that authentication was involved.
fn redact_credentials(text: &str) -> String {
    let mut output = text.to_string();
    // scheme://user:secret@host -> scheme://<redacted>@host
    let mut search_from = 0;
    while let Some(found) = output[search_from..].find("://") {
        let userinfo_start = search_from + found + 3;
        let authority_end = output[userinfo_start..]
            .find(|character: char| character == '/' || character.is_whitespace())
            .map_or(output.len(), |offset| userinfo_start + offset);
        match output[userinfo_start..authority_end].rfind('@') {
            Some(at) => {
                output.replace_range(userinfo_start..userinfo_start + at, "<redacted>");
                search_from = userinfo_start + "<redacted>".len() + 1;
            }
            None => search_from = authority_end.max(userinfo_start),
        }
        if search_from >= output.len() {
            break;
        }
    }
    // `bearer `/`basic ` before `authorization: `, or the header marker would consume
    // the word "Bearer" and leave the token after it in place.
    for marker in [
        "_authtoken=",
        "_auth=",
        "_password=",
        "token=",
        "bearer ",
        // 1.1.70 Astra #8: `Authorization: Basic <base64>` lost only "Basic".
        "basic ",
        "authorization: ",
    ] {
        output = redact_after_marker(&output, marker);
    }
    for prefix in [
        "npm_",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "glpat-",
    ] {
        output = redact_token_with_prefix(&output, prefix);
    }
    // Every other vendor shape (xox*, AKIA, hf_, sk_live_, ...) from the one
    // shared list, in this surface's marker.
    codevalanche_redaction::mask_with(&output, "<redacted>")
}

fn is_secret_value_byte(byte: u8) -> bool {
    !(byte.is_ascii_whitespace() || matches!(byte, b'"' | b'\'' | b'`' | b',' | b';'))
}

fn redact_after_marker(text: &str, marker: &str) -> String {
    let folded = text.to_ascii_lowercase();
    let bytes = text.as_bytes();
    let mut output = String::with_capacity(text.len());
    let mut copied = 0;
    while let Some(found) = folded[copied..].find(marker) {
        let value_start = copied + found + marker.len();
        let mut value_end = value_start;
        while value_end < bytes.len() && is_secret_value_byte(bytes[value_end]) {
            value_end += 1;
        }
        output.push_str(&text[copied..value_start]);
        if value_end > value_start {
            output.push_str("<redacted>");
        }
        copied = value_end;
    }
    output.push_str(&text[copied..]);
    output
}

/// A published token is its prefix plus a long run of token characters. npm's
/// own names (`npm_config_update_notifier`) break the run at the first `_`,
/// so they are never mistaken for one.
fn redact_token_with_prefix(text: &str, prefix: &str) -> String {
    let bytes = text.as_bytes();
    let separators_allowed = matches!(prefix, "github_pat_" | "glpat-");
    let mut output = String::with_capacity(text.len());
    let mut copied = 0;
    let mut search_from = 0;
    while let Some(found) = text[search_from..].find(prefix) {
        let start = search_from + found;
        let mut end = start + prefix.len();
        while end < bytes.len()
            && (bytes[end].is_ascii_alphanumeric()
                || (separators_allowed && matches!(bytes[end], b'_' | b'-')))
        {
            end += 1;
        }
        let at_boundary = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        if at_boundary && end - start - prefix.len() >= 20 {
            output.push_str(&text[copied..start]);
            output.push_str("<redacted>");
            copied = end;
        }
        search_from = end.max(start + 1);
    }
    output.push_str(&text[copied..]);
    output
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
    fn every_shared_shape_is_masked_in_an_updater_error() {
        for token in tokens() {
            let out = sanitize_stderr_tail(format!("push {token} now").as_bytes(), &[]);
            assert!(!out.contains(&token[6..]), "{out}");
            assert!(out.contains("<redacted>"), "{out}");
        }
    }
}

/// 1.1.70 Astra #8: a Basic credential in an updater error is removed whole.
#[cfg(test)]
mod basic_auth {
    use super::*;
    #[test]
    fn n10_r9_08_basic_authorization_is_redacted_whole() {
        let credential = format!("{}{}", "dXNlcjpw", "YXNzd29yZA==");
        let out = sanitize_stderr_tail(format!("GET failed\nAuthorization: Basic {credential}").as_bytes(), &[]);
        assert!(!out.contains(&credential), "{out}");
        assert!(out.ends_with("<redacted>"), "{out}");
    }
}
