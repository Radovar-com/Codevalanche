//! JavaScript string semantics the wire and the file depend on.
//!
//! The Node bridge measures names in UTF-16 code units and trims with
//! `String.prototype.trim`. A Rust `str` cannot hold a lone surrogate, so JSON
//! input that carries one (`"\uD83D"`) is rewritten to `\u0000` before parsing:
//! every place Node refuses a lone surrogate also refuses a NUL, so the verdict
//! is the same and the parse never fails as a whole (one poisoned record would
//! otherwise drop every paired device on load).

/// UTF-16 length, as JavaScript's `String.prototype.length` counts it.
pub fn utf16_len(value: &str) -> usize {
    value.chars().map(char::len_utf16).sum()
}

/// JavaScript `WhiteSpace` + `LineTerminator`: Rust's `White_Space` minus
/// U+0085 (JavaScript does not trim it) plus U+FEFF (JavaScript does).
pub fn is_js_whitespace(character: char) -> bool {
    (character.is_whitespace() && character != '\u{0085}') || character == '\u{FEFF}'
}

/// `String.prototype.trim`.
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

/// Replace every `\uXXXX` escape that is a lone surrogate with `\u0000`.
///
/// Valid surrogate pairs are kept. Backslashes outside strings are not valid
/// JSON anyway, so scanning escapes without tracking string state is exact.
pub fn sanitize_lone_surrogate_escapes(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\u") && !text.contains("\\U") {
        return std::borrow::Cow::Borrowed(text);
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    let mut copied = 0;
    let unit_at = |at: usize| -> Option<u16> {
        if at + 6 <= bytes.len() && bytes[at] == b'\\' && bytes[at + 1] == b'u' {
            u16::from_str_radix(std::str::from_utf8(&bytes[at + 2..at + 6]).ok()?, 16).ok()
        } else {
            None
        }
    };
    while index < bytes.len() {
        if bytes[index] != b'\\' || index + 1 >= bytes.len() {
            index += 1;
            continue;
        }
        if bytes[index + 1] != b'u' {
            // Any other escape: skip both characters so `\\u` is not read as `\u`.
            index += 2;
            continue;
        }
        let Some(unit) = unit_at(index) else {
            index += 2;
            continue;
        };
        if (0xD800..=0xDBFF).contains(&unit) {
            if unit_at(index + 6).is_some_and(|next| (0xDC00..=0xDFFF).contains(&next)) {
                index += 12;
                continue;
            }
        } else if !(0xDC00..=0xDFFF).contains(&unit) {
            index += 6;
            continue;
        }
        out.push_str(&text[copied..index]);
        out.push_str("\\u0000");
        index += 6;
        copied = index;
    }
    if copied == 0 {
        return std::borrow::Cow::Borrowed(text);
    }
    out.push_str(&text[copied..]);
    std::borrow::Cow::Owned(out)
}

/// `JSON.parse` over bytes Node would have decoded with `toString("utf8")`.
pub fn parse_js_json(bytes: &[u8]) -> Option<serde_json::Value> {
    let text = String::from_utf8_lossy(bytes);
    serde_json::from_str(&sanitize_lone_surrogate_escapes(&text)).ok()
}

/// Lower-case hex of `bytes`.
pub fn lower_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// `^[0-9a-f]{len}$`
pub fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Constant-time byte equality, length-guarded (the lengths are public).
pub fn constant_time_eq(expected: &[u8], actual: &[u8]) -> bool {
    if expected.len() != actual.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in expected.iter().zip(actual) {
        difference |= left ^ right;
    }
    std::hint::black_box(difference) == 0
}

/// A random v4 UUID in the `crypto.randomUUID()` text form.
pub fn random_uuid(entropy: &dyn super::hooks::Entropy) -> String {
    let mut bytes = [0u8; 16];
    entropy.fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = lower_hex(&bytes);
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lone_surrogates_become_nul_and_pairs_survive() {
        assert_eq!(sanitize_lone_surrogate_escapes(r#""\uD83D""#), r#""\u0000""#);
        assert_eq!(sanitize_lone_surrogate_escapes(r#""\uDE00x""#), r#""\u0000x""#);
        assert_eq!(sanitize_lone_surrogate_escapes(r#""😀""#), r#""😀""#);
        assert_eq!(sanitize_lone_surrogate_escapes(r#""\\uD83D""#), r#""\\uD83D""#);
        assert_eq!(sanitize_lone_surrogate_escapes(r#""aA\uD800\uD800""#), r#""aA\u0000\u0000""#);
        let parsed = parse_js_json(br#"{"name":"\ud83d"}"#).unwrap();
        assert_eq!(parsed["name"], "\0");
    }

    #[test]
    fn js_trim_matches_string_prototype_trim() {
        assert_eq!(js_trim("\u{FEFF} a \u{3000}"), "a");
        assert_eq!(js_trim("\u{0085}a"), "\u{0085}a");
        assert_eq!(utf16_len("a😀"), 3);
    }
}
