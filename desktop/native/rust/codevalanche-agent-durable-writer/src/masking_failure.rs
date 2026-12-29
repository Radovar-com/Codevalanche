//! What a failure says can quote a line where only the name before a value
//! tells that it is a secret (`TOKEN=…`, `password: …`, `"client_secret":"…"`).
//! Only the words of a failure are masked by name: a conversation, a command's
//! output or code may say `token = next()` and must stay as it was written.
use super::{masked, pattern_limit, placeholder, tagger, APPENDS};
use fancy_regex::Captures;

/// 1 what stands before, 2 the name, 3 its closing quote, 4 the sign, 5 a
/// scheme that is no secret itself, 6 the value. No look-around, so the time
/// stays linear in the text and a long message cannot exceed a budget.
pub(super) const NAMED: &str = r#"(?i)(^|[^a-z0-9_.-])([a-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|passphrase))(\\?["']|)([ \t]*(?::=|=|:)[ \t]*)((?:bearer[ \t]+|basic[ \t]+)?)(\\"(?:[^"\\\r\n]|\\[^"\r\n])*\\"|"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|\\?["'][^\r\n]*|[^\s;'"`]+)"#;
const KEY_BLOCK: &str = "-----BEGIN";

pub(super) fn mask_named(text: &str, secret: &str) -> Result<String, String> {
    let tag = tagger(secret);
    let (mut out, mut copied) = (String::with_capacity(text.len()), 0);
    let last_end = text.rfind("-----END");
    for found in APPENDS.for_text(text.len()).named()?.captures_iter(text) {
        let found = pattern_limit(found)?;
        let Some(value) = found.get(6) else { continue };
        // A whole key block is masked as one by its own pattern; one that was
        // cut has no end to be known by, so all that is left of it goes.
        let cut_block = value.as_str().starts_with(KEY_BLOCK);
        if cut_block && last_end.is_some_and(|end| end >= value.start()) {
            continue;
        }
        let quote = opening_quote(value.as_str());
        let inside = &value.as_str()[quote.len()..];
        let inside = inside.strip_suffix(quote).unwrap_or(inside);
        if !cut_block && !is_secret(text, &found, inside, !quote.is_empty()) {
            continue;
        }
        out.push_str(&text[copied..value.start()]);
        out.push_str(quote);
        if cut_block {
            out.push_str(&tag(&text[value.start()..]));
            return Ok(out);
        }
        out.push_str(&tag(inside));
        let closed = value.as_str().len() > quote.len() + inside.len();
        out.push_str(if closed { quote } else { "" });
        copied = value.end();
    }
    out.push_str(&text[copied..]);
    Ok(out)
}
fn opening_quote(value: &str) -> &str {
    let end = usize::from(value.starts_with('\\')) + 1;
    value.get(..end).filter(|start| start.ends_with(['"', '\''])).unwrap_or("")
}
fn is_secret(text: &str, found: &Captures, value: &str, quoted: bool) -> bool {
    let part = |n| found.get(n).map_or("", |m| m.as_str());
    if value.is_empty() || masked(value) || value.starts_with("[REDACTED]") || placeholder(value) {
        return false;
    }
    let sign = part(4).trim();
    if sign != ":" {
        // `==`, `=>` and `=~` compare or map; they give nothing a value.
        return quoted || !value.starts_with(['=', '>', '~']);
    }
    // After a colon there can also be plain words ("Invalid token: expired").
    if !part(3).is_empty() && quoted {
        return true;
    }
    let (start, name) = found.get(2).map_or((0, ""), |m| (m.start(), m.as_str()));
    let before = &text[..start];
    // Only the last word is read: a long message can hold a name before every value.
    let said = before.trim_end().as_bytes();
    let of_a_parser = said.len().checked_sub(b"unexpected".len()).is_some_and(|at| said[at..].eq_ignore_ascii_case(b"unexpected"));
    if of_a_parser || value.starts_with(':') || value.contains("://") {
        return false;
    }
    let value = value.trim_end_matches(['.', ',', ')', '}', ']', '!', '?']);
    let is_password = name.to_ascii_lowercase().contains("pass");
    let has = |test: fn(char) -> bool| value.chars().skip(1).any(test);
    let shaped = value.bytes().any(|b| b.is_ascii_digit())
        || (has(char::is_uppercase) && value.chars().any(char::is_lowercase))
        || value.contains(['!', '@', '#', '$', '%', '^', '&', '*', '+', '=']);
    // `password: correcthorse` alone on its line is a setting, not a sentence.
    let own_line = is_password
        && (before.is_empty() || before.ends_with('\n'))
        && found.get(6).is_some_and(|m| matches!(text[m.end()..].bytes().next(), None | Some(b'\r' | b'\n')));
    own_line || (shaped && value.chars().count() >= if is_password { 3 } else { 6 })
}
