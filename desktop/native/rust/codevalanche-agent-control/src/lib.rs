#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

//! Common adapter control policies, preserving incumbent TS JSON records.
//!
//! Queue payload validation, authenticated run evidence, journal append and
//! durable receipt I/O remain explicit caller ports. No process or provider is
//! started by this crate. See README for each trust boundary.
pub mod questions;
pub mod queue;
mod replay;
pub mod steer;
pub mod stop;
pub use replay::replay;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub type ControlResult<T> = Result<T, String>;

pub(crate) fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
pub(crate) fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}
pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}
pub(crate) fn ascii_id(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
pub(crate) fn fail(error: impl Into<String>) -> Value {
    json!({"ok":false,"error":error.into()})
}
pub(crate) fn iso_add(now: &str, millis: i64) -> Option<String> {
    let parsed = chrono::DateTime::parse_from_rfc3339(now).ok()?;
    let next = parsed.checked_add_signed(chrono::Duration::milliseconds(millis))?;
    Some(
        next.with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    )
}
/// Canonical JSON uses UTF-16 code-unit ordering, exactly as the TS wire helper.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(map) => {
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            format!(
                "{{{}}}",
                entries
                    .iter()
                    .map(|(k, v)| format!(
                        "{}:{}",
                        Value::String(k.to_string()),
                        canonical_json(v)
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        _ => value.to_string(),
    }
}
pub fn sha256_text(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
