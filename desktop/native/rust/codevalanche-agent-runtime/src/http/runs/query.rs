//! The retained URLSearchParams rules: cursors read the first value; page and
//! detail identity fields require exactly one value.
use serde_json::{json, Value};
pub type Pairs = [(String, String)];
fn all<'a>(pairs: &'a Pairs, key: &str) -> Vec<&'a str> {
    pairs
        .iter()
        .filter(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
        .collect()
}
fn whole(value: &str) -> Option<u64> {
    if value.is_empty()
        || value.len() > 16
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    value
        .parse::<u64>()
        .ok()
        .filter(|n| *n <= 9_007_199_254_740_991)
}
pub fn cursor(pairs: &Pairs) -> Value {
    match all(pairs, "afterSeq").first() {
        None => Value::Null,
        Some(s) => whole(s).map(|n| json!(n)).unwrap_or(json!("invalid")),
    }
}
pub fn projection(pairs: &Pairs) -> Value {
    match all(pairs, "projection").first() {
        None => Value::Null,
        Some(&"control") => json!("control"),
        _ => json!("invalid"),
    }
}
pub fn page(pairs: &Pairs) -> Value {
    let versions = all(pairs, "pageVersion");
    let sizes = all(pairs, "pageSize");
    if versions.is_empty() {
        return if sizes.is_empty() {
            Value::Null
        } else {
            json!("size_invalid")
        };
    }
    if versions.len() != 1 || versions[0] != "1" {
        return json!("version_unsupported");
    }
    if sizes.is_empty() {
        return json!({"v":1,"pageSize":128});
    }
    if sizes.len() != 1 {
        return json!("size_invalid");
    }
    match whole(sizes[0]).filter(|n| (1..=128).contains(n)) {
        Some(n) => json!({"v":1,"pageSize":n}),
        None => json!("size_invalid"),
    }
}
pub(super) const READ_ID_MAX_SCALARS: usize = 512;
pub fn read_id(value: &str) -> bool {
    !value.is_empty()
        && codevalanche_ai_connections::zod_len(value) <= READ_ID_MAX_SCALARS
        && !value.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}
pub fn detail(pairs: &Pairs) -> Value {
    let refuse = |error| json!({"ok":false,"error":error});
    let versions = all(pairs, "pageVersion");
    if versions.is_empty() {
        return refuse("page_version_required");
    }
    if versions.len() != 1 || versions[0] != "1" {
        return refuse("page_version_unsupported");
    }
    let one = |key| {
        let values = all(pairs, key);
        if values.len() == 1 {
            whole(values[0])
        } else {
            None
        }
    };
    let Some(seq) = one("seq").filter(|n| *n > 0) else {
        return refuse("detail_seq_invalid");
    };
    let Some(offset) = one("offset") else {
        return refuse("detail_offset_invalid");
    };
    let journals = all(pairs, "journalLogId");
    if journals.len() > 1 || journals.first().is_some_and(|id| !read_id(id)) {
        return refuse("detail_journal_log_id_invalid");
    }
    json!({"ok":true,"seq":seq,"offset":offset,"journalLogId":journals.first()})
}
/// `decodeURIComponent` of one already-matched dynamic segment. Decoding runs
/// once, after segment matching, so `%2F` stays inside the parameter. A
/// malformed escape or invalid UTF-8 is not a parameter (`None`).
pub fn decode_param(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let text = std::str::from_utf8(hex).ok()?;
            if !text.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u8::from_str_radix(text, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}
