//! The boundary vocabulary every DesktopHost command adapter validates with.
//!
//! This is the Rust half of `lib/desktop/codevalancheDesktopHostContract.ts`. The
//! TypeScript guards describe what a payload must look like; these helpers are
//! how a Tauri command enforces that BEFORE any authority runs, which is the
//! whole point of the cutover: the Electron handlers coerce (trim, clamp,
//! default, drop unknown keys) and the adapter refuses instead.
//!
//! Every helper is exact by construction:
//!   * `exact_object` refuses an unknown key rather than ignoring it;
//!   * `bounded_string` refuses a NUL rather than truncating at one;
//!   * `integer_in` refuses a float rather than rounding it.

use serde_json::{Map, Value};

/// A typed refusal. The `&'static str` is the wire code the renderer already
/// knows, so a refused call reads the same on either shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refusal(pub &'static str);

impl Refusal {
    pub fn code(self) -> &'static str {
        self.0
    }

    /// The refusal as the renderer receives it.
    pub fn to_value(self) -> Value {
        serde_json::json!({ "ok": false, "error": self.0 })
    }
}

pub type Checked<T> = Result<T, Refusal>;

/// Reads an object whose key set is EXACTLY `required` plus a subset of
/// `optional`. An unknown key is a refusal: a payload carrying a field this
/// contract never declared is a payload somebody widened.
pub fn exact_object<'a>(
    value: &'a Value,
    required: &[&str],
    optional: &[&str],
    refusal: &'static str,
) -> Checked<&'a Map<String, Value>> {
    let object = value.as_object().ok_or(Refusal(refusal))?;
    for key in object.keys() {
        if !required.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
            return Err(Refusal(refusal));
        }
    }
    for key in required {
        if !object.contains_key(*key) {
            return Err(Refusal(refusal));
        }
    }
    Ok(object)
}

/// The zero-argument request. `undefined` on the wire arrives as absent or
/// `null`; anything else means a caller sent a payload to a channel that has
/// never carried one.
pub fn empty_request(value: &Value, refusal: &'static str) -> Checked<()> {
    if value.is_null() {
        Ok(())
    } else {
        Err(Refusal(refusal))
    }
}

pub fn bool_field(object: &Map<String, Value>, key: &str, refusal: &'static str) -> Checked<bool> {
    object
        .get(key)
        .and_then(Value::as_bool)
        .ok_or(Refusal(refusal))
}

/// A non-empty string with a hard ceiling and no NUL. Length is counted in
/// UTF-16 code units so the bound means the same thing here as in the renderer.
pub fn bounded_string<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    maximum: usize,
    refusal: &'static str,
) -> Checked<&'a str> {
    let text = object
        .get(key)
        .and_then(Value::as_str)
        .ok_or(Refusal(refusal))?;
    if text.is_empty() || text.contains('\0') || text.encode_utf16().count() > maximum {
        return Err(Refusal(refusal));
    }
    Ok(text)
}

/// Same, but the empty string is a real observed value (a workspace name the
/// caller deliberately left blank).
pub fn bounded_optional_text<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    maximum: usize,
    refusal: &'static str,
) -> Checked<&'a str> {
    let text = object
        .get(key)
        .and_then(Value::as_str)
        .ok_or(Refusal(refusal))?;
    if text.contains('\0') || text.encode_utf16().count() > maximum {
        return Err(Refusal(refusal));
    }
    Ok(text)
}

/// A string the producer would have trimmed. The contract wants the trimmed
/// form itself: an identity that only becomes valid after the host edits it is
/// an identity the caller did not actually send.
pub fn trimmed_identity<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    maximum: usize,
    refusal: &'static str,
) -> Checked<&'a str> {
    let text = bounded_string(object, key, maximum, refusal)?;
    if text.trim() != text || text.chars().any(|c| c.is_control()) {
        return Err(Refusal(refusal));
    }
    Ok(text)
}

pub fn enum_field<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    allowed: &[&str],
    refusal: &'static str,
) -> Checked<&'a str> {
    let text = object
        .get(key)
        .and_then(Value::as_str)
        .ok_or(Refusal(refusal))?;
    if allowed.contains(&text) {
        Ok(text)
    } else {
        Err(Refusal(refusal))
    }
}

pub fn integer_in(
    object: &Map<String, Value>,
    key: &str,
    minimum: i64,
    maximum: i64,
    refusal: &'static str,
) -> Checked<i64> {
    let number = object.get(key).ok_or(Refusal(refusal))?;
    // `as_i64` is deliberate: a JSON float is refused rather than truncated,
    // because a viewport of 80.5 is a caller bug the host used to hide.
    let value = number.as_i64().ok_or(Refusal(refusal))?;
    if value < minimum || value > maximum {
        return Err(Refusal(refusal));
    }
    Ok(value)
}

pub fn array_field<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    maximum: usize,
    refusal: &'static str,
) -> Checked<&'a Vec<Value>> {
    let entries = object
        .get(key)
        .and_then(Value::as_array)
        .ok_or(Refusal(refusal))?;
    if entries.len() > maximum {
        return Err(Refusal(refusal));
    }
    Ok(entries)
}

/// A session id as `pty-ipc.cjs` normalizes it, and as the transcript store
/// re-checks it before building a path from it.
pub fn is_pty_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// A canonical absolute path: what `path.resolve` produces and nothing else.
/// A surviving `.` or `..` segment means the value never went through it.
pub fn is_canonical_absolute_path(value: &str) -> bool {
    if value.is_empty() || value.len() > 32_767 || value.contains('\0') || value.trim() != value {
        return false;
    }
    let windows_absolute = {
        let bytes = value.as_bytes();
        (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'))
            || value.starts_with("\\\\")
    };
    if !(value.starts_with('/') || windows_absolute) {
        return false;
    }
    !value
        .split(['\\', '/'])
        .any(|segment| segment == "." || segment == "..")
}

/// An RFC 3339 UTC timestamp in the exact form `Date#toISOString` emits.
pub fn is_exact_utc_timestamp(value: &str) -> bool {
    if value.len() != 24 || !value.ends_with('Z') {
        return false;
    }
    let bytes = value.as_bytes();
    let digits = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18, 20, 21, 22];
    let separators = [
        (4, b'-'),
        (7, b'-'),
        (10, b'T'),
        (13, b':'),
        (16, b':'),
        (19, b'.'),
    ];
    let exact_shape = digits.iter().all(|index| bytes[*index].is_ascii_digit())
        && separators
            .iter()
            .all(|(index, expected)| bytes[*index] == *expected);
    if !exact_shape {
        return false;
    }
    let number = |start: usize, end: usize| -> u16 {
        bytes[start..end]
            .iter()
            .fold(0, |value, digit| value * 10 + u16::from(digit - b'0'))
    };
    let year = number(0, 4);
    let month = number(5, 7);
    let day = number(8, 10);
    let days_in_month = match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return false,
    };
    (1..=days_in_month).contains(&day)
        && number(11, 13) < 24
        && number(14, 16) < 60
        && number(17, 19) < 60
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn timestamps_reject_impossible_calendar_dates_and_clock_fields() {
        for value in [
            "2026-02-30T00:00:00.000Z",
            "2025-02-29T00:00:00.000Z",
            "1900-02-29T00:00:00.000Z",
            "2026-04-31T00:00:00.000Z",
            "2026-00-01T00:00:00.000Z",
            "2026-13-01T00:00:00.000Z",
            "2026-01-00T00:00:00.000Z",
            "2026-01-32T00:00:00.000Z",
            "2026-01-01T24:00:00.000Z",
            "2026-01-01T00:60:00.000Z",
            "2026-01-01T00:00:60.000Z",
        ] {
            assert!(!is_exact_utc_timestamp(value), "accepted {value}");
        }
        for value in [
            "2024-02-29T23:59:59.999Z",
            "2000-02-29T00:00:00.000Z",
            "2026-02-28T00:00:00.000Z",
            "2026-04-30T00:00:00.000Z",
            "0000-01-01T00:00:00.000Z",
            "9999-12-31T23:59:59.999Z",
        ] {
            assert!(is_exact_utc_timestamp(value), "refused {value}");
        }
    }

    #[test]
    fn exact_object_refuses_an_undeclared_key() {
        let widened = json!({ "enabled": true, "force": true });
        assert!(exact_object(&widened, &["enabled"], &[], "invalid").is_err());
        let exact = json!({ "enabled": true });
        assert!(exact_object(&exact, &["enabled"], &[], "invalid").is_ok());
        let missing = json!({});
        assert!(exact_object(&missing, &["enabled"], &[], "invalid").is_err());
        let optional = json!({ "enabled": true, "name": "x" });
        assert!(exact_object(&optional, &["enabled"], &["name"], "invalid").is_ok());
        assert!(exact_object(&json!([1]), &[], &[], "invalid").is_err());
    }

    #[test]
    fn bounded_string_refuses_nul_and_overlength() {
        let object = json!({ "a": "ok", "b": "with\u{0}nul", "c": "toolong" });
        let map = object.as_object().unwrap();
        assert_eq!(bounded_string(map, "a", 8, "invalid").unwrap(), "ok");
        assert!(bounded_string(map, "b", 64, "invalid").is_err());
        assert!(bounded_string(map, "c", 3, "invalid").is_err());
        assert!(bounded_string(map, "missing", 8, "invalid").is_err());
    }

    #[test]
    fn trimmed_identity_refuses_what_the_host_would_have_edited() {
        let object = json!({ "id": " evt_1 ", "clean": "evt_1" });
        let map = object.as_object().unwrap();
        assert!(trimmed_identity(map, "id", 64, "invalid").is_err());
        assert_eq!(
            trimmed_identity(map, "clean", 64, "invalid").unwrap(),
            "evt_1"
        );
    }

    #[test]
    fn integer_in_refuses_a_float_instead_of_rounding_it() {
        let object = json!({ "cols": 80.5, "rows": 24, "big": 4000 });
        let map = object.as_object().unwrap();
        assert!(integer_in(map, "cols", 0, 1000, "invalid").is_err());
        assert_eq!(integer_in(map, "rows", 0, 1000, "invalid").unwrap(), 24);
        assert!(integer_in(map, "big", 0, 1000, "invalid").is_err());
    }

    #[test]
    fn session_ids_and_paths_match_the_producer_rules() {
        assert!(is_pty_session_id("pty_abc-1"));
        assert!(!is_pty_session_id(""));
        assert!(!is_pty_session_id("pty abc"));
        assert!(!is_pty_session_id(&"x".repeat(65)));

        assert!(is_canonical_absolute_path("C:\\work\\repo"));
        assert!(is_canonical_absolute_path("/home/owner/repo"));
        assert!(!is_canonical_absolute_path("C:\\work\\..\\Windows"));
        assert!(!is_canonical_absolute_path("work\\repo"));
        assert!(!is_canonical_absolute_path(" C:\\work "));
    }

    #[test]
    fn timestamps_match_to_iso_string_exactly() {
        assert!(is_exact_utc_timestamp("2026-08-30T09:00:00.000Z"));
        assert!(!is_exact_utc_timestamp("2026-08-30 09:00:00.000Z"));
        assert!(!is_exact_utc_timestamp("2026-08-30T09:00:00Z"));
        assert!(!is_exact_utc_timestamp(""));
    }

    #[test]
    fn empty_request_refuses_a_payload_on_a_zero_argument_channel() {
        assert!(empty_request(&Value::Null, "invalid").is_ok());
        assert!(empty_request(&json!({}), "invalid").is_err());
        assert!(empty_request(&json!(0), "invalid").is_err());
    }
}
