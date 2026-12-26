//! The few JavaScript behaviours a route's bytes depend on.
use serde_json::Value;

/// `String.prototype.trim`.
pub fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

#[derive(Debug, PartialEq, Eq)]
pub enum JsonFailure {
    Syntax,
    /// A number JavaScript reads as `Infinity`.
    Range,
}

/// Escapes that `JSON.parse` accepts and `serde_json` refuses: a lone UTF-16
/// surrogate. Written as U+FFFD, which is the closest string that still parses.
pub fn without_lone_surrogates(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\u") {
        return text.into();
    }
    let bytes = text.as_bytes();
    let unit = |at: usize| -> Option<u16> {
        let hex = bytes.get(at + 2..at + 6)?;
        if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let (mut index, mut copied) = (0, 0);
    while index < bytes.len() {
        if bytes[index] != b'\\' {
            index += 1;
            continue;
        }
        match unit(index) {
            Some(0xd800..=0xdbff) if matches!(unit(index + 6), Some(0xdc00..=0xdfff)) => index += 12,
            Some(0xd800..=0xdfff) => {
                out.push_str(&text[copied..index]);
                out.push_str("\\ufffd");
                index += 6;
                copied = index;
            }
            Some(_) => index += 6,
            None => index += 2,
        }
    }
    out.push_str(&text[copied..]);
    out.into()
}

/// `Request.text()` (UTF-8, a leading byte order mark dropped, bad bytes
/// replaced) then `JSON.parse`.
pub fn parse_body(body: &[u8]) -> Result<Value, JsonFailure> {
    let body = body.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(body);
    let text = String::from_utf8_lossy(body);
    serde_json::from_str(&without_lone_surrogates(&text)).map_err(|error| {
        if error.to_string().contains("number out of range") {
            JsonFailure::Range
        } else {
            JsonFailure::Syntax
        }
    })
}

#[cfg(test)]
mod surrogate_tests {
    use super::without_lone_surrogates;

    #[test]
    fn only_unpaired_unicode_escapes_are_replaced() {
        for (text, expected) in [
            (r"\ud801\udc01", r"\ud801\udc01"),
            (r"\uD800a\uDC00", r"\ufffda\ufffd"),
            (r"\\ud801", r"\\ud801"),
            (r"\UD800", r"\UD800"),
            (r"\u123", r"\u123"),
            (r"\uD800\uD800\uDC00", r"\ufffd\uD800\uDC00"),
        ] {
            assert_eq!(without_lone_surrogates(text), expected);
        }
    }
}
