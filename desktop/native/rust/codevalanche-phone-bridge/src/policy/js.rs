//! The JavaScript semantics the Node bridge relied on, written down once so
//! every validator reads text the way `policy.mjs` did: `String.prototype.trim`,
//! `\s`, `.length` in UTF-16 units, `URLSearchParams`, `JSON.parse` and
//! `JSON.stringify` (including lone UTF-16 surrogates a phone may send in a
//! prompt, which `serde_json` alone would refuse).

use serde_json::{Map, Value};
use url::Url;

/// `\s` in a JavaScript regular expression (WhiteSpace + LineTerminator).
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// `String.prototype.trim`.
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

/// `[\u0000-\u001f\u007f]`.
pub fn is_control(c: char) -> bool {
    (c as u32) <= 0x1f || c == '\u{7f}'
}

/// A lone UTF-16 surrogate from the wire is carried inside Rust strings as one
/// code point of the last 2048 of plane 16 (U+10F800 + (unit - 0xD800)), and
/// written back as the same `\udXXX` escape `JSON.stringify` writes.
const LONE_SURROGATE_BASE: u32 = 0x10_F800;

pub fn is_lone_surrogate_marker(c: char) -> bool {
    (c as u32) >= LONE_SURROGATE_BASE
}

/// `.length` of a JavaScript string: UTF-16 code units.
pub fn utf16_len(value: &str) -> usize {
    value.chars().map(|c| if is_lone_surrogate_marker(c) { 1 } else { c.len_utf16() }).sum()
}

/// `[...value].length`: code points (a lone surrogate counts once, as in JS).
pub fn code_points(value: &str) -> usize {
    value.chars().count()
}

/// Every character of `value` satisfies `allowed` and its UTF-16 length is in `min..=max`.
pub fn charset(value: &str, min: usize, max: usize, allowed: impl Fn(char) -> bool) -> bool {
    let len = utf16_len(value);
    len >= min && len <= max && value.chars().all(allowed)
}

pub fn is_ascii_alnum(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

/// `JSON.parse(text)` for a body the phone sent. Bytes that are not UTF-8 are
/// replaced as Node's `toString("utf8")` replaces them.
pub fn parse_json(bytes: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(bytes);
    let mapped = map_lone_surrogate_escapes(&text);
    serde_json::from_str(&mapped).ok()
}

/// `JSON.parse(text)` that yields an object, or `None` (`parseJsonObject`).
pub fn parse_json_object(text: &str) -> Option<Map<String, Value>> {
    match parse_json(text.as_bytes()) {
        Some(Value::Object(map)) => Some(map),
        _ => None,
    }
}

/// `JSON.stringify(value)`.
pub fn to_json(value: &Value) -> String {
    let text = serde_json::to_string(value).unwrap_or_else(|_| "null".to_owned());
    if !text.chars().any(is_lone_surrogate_marker) {
        return text;
    }
    let mut out = String::with_capacity(text.len() + 8);
    for c in text.chars() {
        if is_lone_surrogate_marker(c) {
            let unit = (c as u32) - LONE_SURROGATE_BASE + 0xD800;
            out.push_str(&format!("\\u{unit:04x}"));
        } else {
            out.push(c);
        }
    }
    out
}

/// `Buffer.byteLength(JSON.stringify(value), "utf8")`.
pub fn json_byte_len(value: &Value) -> usize {
    to_json(value).len()
}

fn hex4(bytes: &[u8]) -> Option<u32> {
    if bytes.len() != 4 {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    u32::from_str_radix(text, 16).ok()
}

/// Rewrite every `\uD800`–`\uDFFF` escape that is not half of a valid pair into
/// the marker character, so `serde_json` accepts what `JSON.parse` accepts.
fn map_lone_surrogate_escapes(text: &str) -> std::borrow::Cow<'_, str> {
    let bytes = text.as_bytes();
    if !text.contains("\\u") {
        return std::borrow::Cow::Borrowed(text);
    }
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut in_string = false;
    let mut i = 0;
    let mut changed = false;
    while i < bytes.len() {
        let b = bytes[i];
        if !in_string {
            if b == b'"' {
                in_string = true;
            }
            out.push(b);
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = false;
            out.push(b);
            i += 1;
            continue;
        }
        if b != b'\\' {
            out.push(b);
            i += 1;
            continue;
        }
        // An escape: `\u` with four hex digits is the only one that matters.
        if bytes.get(i + 1) == Some(&b'u') {
            if let Some(unit) = bytes.get(i + 2..i + 6).and_then(hex4) {
                if (0xD800..=0xDBFF).contains(&unit) {
                    let low = if bytes.get(i + 6) == Some(&b'\\') && bytes.get(i + 7) == Some(&b'u') {
                        bytes.get(i + 8..i + 12).and_then(hex4).filter(|low| (0xDC00..=0xDFFF).contains(low))
                    } else {
                        None
                    };
                    if low.is_some() {
                        out.extend_from_slice(&bytes[i..i + 12]);
                        i += 12;
                        continue;
                    }
                }
                if (0xD800..=0xDFFF).contains(&unit) {
                    if let Some(marker) = char::from_u32(LONE_SURROGATE_BASE + unit - 0xD800) {
                        let mut buffer = [0u8; 4];
                        out.extend_from_slice(marker.encode_utf8(&mut buffer).as_bytes());
                        changed = true;
                        i += 6;
                        continue;
                    }
                }
                out.extend_from_slice(&bytes[i..i + 6]);
                i += 6;
                continue;
            }
        }
        // Any other escape: copy it whole so an escaped quote never ends the string.
        out.push(b);
        if let Some(next) = bytes.get(i + 1) {
            out.push(*next);
        }
        i += 2;
    }
    if !changed {
        return std::borrow::Cow::Borrowed(text);
    }
    match String::from_utf8(out) {
        Ok(mapped) => std::borrow::Cow::Owned(mapped),
        Err(_) => std::borrow::Cow::Borrowed(text),
    }
}

/// `Number.isSafeInteger(value)`.
pub fn is_safe_integer(value: &Value) -> bool {
    safe_integer(value).is_some()
}

/// The value of a safe integer (`Number.isSafeInteger`), possibly negative.
pub fn safe_integer(value: &Value) -> Option<i64> {
    const MAX: f64 = 9_007_199_254_740_991.0;
    let number = value.as_number()?;
    if let Some(i) = number.as_i64() {
        return (i.unsigned_abs() <= MAX as u64).then_some(i);
    }
    if let Some(u) = number.as_u64() {
        return (u <= MAX as u64).then_some(u as i64);
    }
    let f = number.as_f64()?;
    (f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX).then_some(f as i64)
}

/// `Number(value)` for the values an event list carries.
pub fn js_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => {
            let text = js_trim(text);
            if text.is_empty() {
                return 0.0;
            }
            match text {
                "Infinity" | "+Infinity" => return f64::INFINITY,
                "-Infinity" => return f64::NEG_INFINITY,
                _ => {}
            }
            if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
                return u64::from_str_radix(hex, 16).map(|n| n as f64).unwrap_or(f64::NAN);
            }
            if text.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) {
                text.parse::<f64>().unwrap_or(f64::NAN)
            } else {
                f64::NAN
            }
        }
        Value::Array(_) | Value::Object(_) => f64::NAN,
    }
}

/// A JSON number as `JSON.stringify` writes it: integral values without `.0`.
pub fn number_value(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
        Value::from(value as i64)
    } else {
        serde_json::Number::from_f64(value).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// A non-negative safe integer (`isCount`).
pub fn count(value: &Value, min: i64) -> Option<i64> {
    safe_integer(value).filter(|n| *n >= min)
}

/// `Number.isInteger(value)` for a JSON number.
pub fn is_integer(value: &Value) -> bool {
    value.as_f64().is_some_and(|f| f.is_finite() && f.fract() == 0.0)
}

/// `value && typeof value === "object" && !Array.isArray(value)`.
pub fn as_object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

/// `typeof raw.key === "string" ? raw.key.trim() : ""`.
pub fn trimmed<'a>(object: &'a Map<String, Value>, key: &str) -> &'a str {
    object.get(key).and_then(Value::as_str).map(js_trim).unwrap_or("")
}

/// `raw[key] !== undefined`.
pub fn present(object: &Map<String, Value>, key: &str) -> bool {
    object.contains_key(key)
}

/// `raw[key] !== undefined && raw[key] !== null`.
pub fn given(object: &Map<String, Value>, key: &str) -> bool {
    object.get(key).is_some_and(|value| !value.is_null())
}

/// A parsed query string, in order, as `URLSearchParams` holds it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Query(pub Vec<(String, String)>);

impl Query {
    pub fn parse(search: &str) -> Self {
        let search = search.strip_prefix('?').unwrap_or(search);
        Query(url::form_urlencoded::parse(search.as_bytes()).into_owned().collect())
    }
    /// `searchParams.get(name)`: the first value.
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }
    pub fn get_all(&self, name: &str) -> usize {
        self.0.iter().filter(|(key, _)| key == name).count()
    }
    pub fn has(&self, name: &str) -> bool {
        self.0.iter().any(|(key, _)| key == name)
    }
    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|(key, _)| key.as_str())
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// `new URLSearchParams(pairs).toString()`.
pub fn encode_query<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in pairs {
        serializer.append_pair(key, value);
    }
    serializer.finish()
}

/// `encodeURIComponent` for an id that has already passed its own pattern.
pub fn encode_component(value: &str) -> String {
    const KEEP: &[u8] = b"-_.!~*'()";
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || KEEP.contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// What `new URL(raw, "http://bridge.invalid")` yields: the WHATWG-normalised
/// pathname (dot segments resolved, `%2e` included), and the query.
#[derive(Clone, Debug)]
pub struct ParsedPath {
    pub pathname: String,
    /// `url.search`: `""` or `"?..."`.
    pub search: String,
    pub query: Query,
}

pub fn parse_path(raw: &str) -> Option<ParsedPath> {
    let base = Url::parse("http://bridge.invalid/").ok()?;
    let url = base.join(raw).ok()?;
    let search = match url.query() {
        Some(query) if !query.is_empty() => format!("?{query}"),
        _ => String::new(),
    };
    Some(ParsedPath { pathname: url.path().to_owned(), query: Query::parse(url.query().unwrap_or("")), search })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lone_surrogates_survive_a_round_trip_like_json_parse_and_stringify() {
        let text = r#"{"prompt":" \ud800literal\udfff 😀 \ud83d\ude00"}"#;
        let value = parse_json(text.as_bytes()).expect("JSON.parse accepts lone surrogates");
        let prompt = value["prompt"].as_str().unwrap_or_default();
        assert_eq!(utf16_len(prompt), " ".len() + 1 + "literal".len() + 1 + 1 + 2 + 1 + 2);
        assert_eq!(to_json(&value), r#"{"prompt":" \ud800literal\udfff 😀 😀"}"#);
    }

    #[test]
    fn whatwg_paths_resolve_dot_segments_and_keep_percent_encoding() {
        assert_eq!(parse_path("/mirror/runs/%2e%2e/%2e%2e/config").map(|p| p.pathname), Some("/config".to_owned()));
        assert_eq!(parse_path("/mirror/runs/a b/events").map(|p| p.pathname), Some("/mirror/runs/a%20b/events".to_owned()));
        assert_eq!(parse_path("/x?a=1&b=%2F").map(|p| p.search), Some("?a=1&b=%2F".to_owned()));
        assert_eq!(encode_query([("workspaceRoot", "C:/ws"), ("m", "a b")]), "workspaceRoot=C%3A%2Fws&m=a+b");
    }
}
