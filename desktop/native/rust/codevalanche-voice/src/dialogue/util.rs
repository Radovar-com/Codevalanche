//! JavaScript-compatible scalar and identifier helpers.
use super::Error;
use crate::js_space;
use serde_json::Value;
pub(super) fn fail(message: &str, status: u16) -> Error {
    Error::new(message, status)
}
pub(super) fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}
pub(super) fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}
pub(super) fn trimmed(value: &str) -> &str {
    value.trim_matches(js_space)
}
pub(super) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value
            .as_f64()
            .is_some_and(|value| value != 0. && !value.is_nan()),
        _ => true,
    }
}
pub(super) fn has(value: &Value, key: &str) -> bool {
    value.get(key).is_some_and(truthy)
}
pub(super) fn drop_field(value: &mut Value, key: &str) {
    if let Some(object) = value.as_object_mut() {
        object.remove(key);
    }
}
pub(super) fn integer(value: &Value) -> Option<i64> {
    value
        .as_f64()
        .filter(|value| {
            value.is_finite() && value.fract() == 0. && value.abs() <= 9_007_199_254_740_991.
        })
        .map(|value| value as i64)
}
pub(super) fn units(value: &str, count: usize) -> String {
    String::from_utf16_lossy(&value.encode_utf16().take(count).collect::<Vec<_>>())
}
pub(super) const JS_WS: &str = r"[\x09-\x0D\x20\u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]";
pub(super) fn re(pattern: &str) -> std::sync::Arc<regex::Regex> {
    // Most patterns are fixed policy literals. Fence terminators also use this
    // helper, so keep the cache bounded when Markdown supplies many lengths.
    static CACHE: std::sync::OnceLock<
        std::sync::RwLock<std::collections::HashMap<String, std::sync::Arc<regex::Regex>>>,
    > = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(compiled) = cache.read().unwrap().get(pattern) {
        return compiled.clone();
    }
    let compiled = std::sync::Arc::new(
        regex::Regex::new(&format!(
            "(?i){}",
            pattern
                .replace(r"\s", JS_WS)
                .replace(r"\b", r"(?-u:\b)")
                .replace(r"\d", r"[0-9]")
        ))
        .unwrap(),
    );
    let mut cache = cache.write().unwrap();
    if cache.len() < 64 {
        cache
            .entry(pattern.to_owned())
            .or_insert_with(|| compiled.clone());
    }
    compiled
}
pub(super) fn folded(value: &str) -> String {
    value.replace('ſ', "s").replace('K', "k")
}
pub(super) fn uuid(value: &str) -> bool {
    re(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").is_match(value)
}
pub(super) fn id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(super) fn js_string(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value
            .as_f64()
            .map(|value| {
                if value == 0. {
                    "0".into()
                } else if value == f64::INFINITY {
                    "Infinity".into()
                } else if value == f64::NEG_INFINITY {
                    "-Infinity".into()
                } else {
                    ryu_js::Buffer::new().format_finite(value).to_owned()
                }
            })
            .unwrap_or_else(|| "Infinity".into()),
        Value::Array(values) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    js_string(value)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => "[object Object]".into(),
    }
}
