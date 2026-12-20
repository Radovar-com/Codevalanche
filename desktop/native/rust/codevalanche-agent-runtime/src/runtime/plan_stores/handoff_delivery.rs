//! `normalizeCodevalancheConversationHandoffDelivery`
//! (lib/agent/codevalancheConversationHandoffDelivery.ts): the server/native
//! delivery receipt stored beside a run's engine binding. Only the exact v1/v2
//! shapes pass; anything else names no session.
use serde_json::{Map, Value};
use std::collections::HashSet;

/// `CONVERSATION_HANDOFF_MAX_COVERED_MESSAGE_IDS`.
pub const MAX_COVERED_MESSAGE_IDS: usize = 16_384;
pub const DELIVERY_FORMAT_V1: &str = "codevalanche.conversation_handoff_delivery.v1";
pub const DELIVERY_FORMAT_V2: &str = "codevalanche.conversation_handoff_delivery.v2";

/// Owner incident 12 Nov 2026 ("Fonctionnaient"): a completed run's receipt
/// was computed and dropped, so every later turn re-sent the whole
/// conversation to the same Codex thread (53K characters by the end). The run
/// records it as this artifact evidence (`tool` is the call's identity), as
/// Node's `recordEvidence` did; `handoff_history` reads it from there.
pub fn evidence(mut tool: Value, delivery: &Value) -> Value {
    tool["kind"] = Value::from("artifact");
    tool["content"] = Value::from(codevalanche_projects::fs::json_stringify(delivery, false));
    tool
}

/// `normalizeCodevalancheConversationHandoffDelivery`: the receipt itself when
/// it is exactly a v1 or v2 delivery, otherwise `None`.
pub fn normalize_delivery(value: &Value) -> Option<Value> {
    let record = value.as_object()?;
    let v2 = record.get("format").and_then(Value::as_str) == Some(DELIVERY_FORMAT_V2);
    let keys: &[&str] = if v2 {
        &["coveredMessageIds", "format", "nativeSessionId", "through"]
    } else {
        &["format", "nativeSessionId", "through"]
    };
    if !has_exact_keys(record, keys)
        || (!v2 && record.get("format").and_then(Value::as_str) != Some(DELIVERY_FORMAT_V1))
        || !record
            .get("nativeSessionId")
            .and_then(Value::as_str)
            .is_some_and(is_session_key)
    {
        return None;
    }
    if v2 {
        let ids = record.get("coveredMessageIds")?.as_array()?;
        if ids.len() > MAX_COVERED_MESSAGE_IDS || !ids.iter().all(|id| bounded(id, 160)) {
            return None;
        }
        let mut seen = HashSet::with_capacity(ids.len());
        if !ids.iter().all(|id| seen.insert(id.as_str())) {
            return None;
        }
    }
    match record.get("through") {
        Some(Value::Null) => {}
        Some(Value::Object(through)) => {
            if !has_exact_keys(through, &["createdAt", "id"])
                || !bounded(&through["id"], 160)
                || !through["createdAt"].as_str().is_some_and(is_iso_timestamp)
            {
                return None;
            }
        }
        _ => return None,
    }
    Some(value.clone())
}

/// `isCodevalancheConversationHandoffSessionKey`: `/^[a-f0-9]{64}$/`.
pub fn is_session_key(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9'))
}

/// `Object.keys(value).sort().join(",") === keys` for a sorted `keys`.
fn has_exact_keys(record: &Map<String, Value>, keys: &[&str]) -> bool {
    record.len() == keys.len() && keys.iter().all(|key| record.contains_key(*key))
}

/// `bounded(value, max)`: a string of 1..=max UTF-16 units whose every code
/// point starts with a unit >= 32 and != 127 (a supplementary code point's
/// high surrogate always passes).
fn bounded(value: &Value, max: usize) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let units = text.encode_utf16().count();
    units > 0 && units <= max && text.chars().all(|c| c >= ' ' && c != '\u{7f}')
}

/// `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/` and `Date.parse` finite:
/// month 1-12, day 1-31 (any month, as V8 accepts), hour 0-24 (24 only at
/// exactly 24:00:00.000), minute and second 0-59.
fn is_iso_timestamp(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() != 24 {
        return false;
    }
    let digits = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18, 20, 21, 22];
    let literal = [
        (4, b'-'),
        (7, b'-'),
        (10, b'T'),
        (13, b':'),
        (16, b':'),
        (19, b'.'),
        (23, b'Z'),
    ];
    if !digits.iter().all(|&i| b[i].is_ascii_digit()) || !literal.iter().all(|&(i, c)| b[i] == c) {
        return false;
    }
    let num = |from: usize, to: usize| value[from..to].parse::<u32>().unwrap_or(u32::MAX);
    let (month, day, hour, minute, second, millis) = (
        num(5, 7),
        num(8, 10),
        num(11, 13),
        num(14, 16),
        num(17, 19),
        num(20, 23),
    );
    (1..=12).contains(&month)
        && (1..=31).contains(&day)
        && minute <= 59
        && second <= 59
        && (hour <= 23 || (hour == 24 && minute == 0 && second == 0 && millis == 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn accepts_exact_v1_and_v2() {
        let v1 = json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY, "through": null});
        assert_eq!(normalize_delivery(&v1), Some(v1.clone()));
        let v2 = json!({"format": DELIVERY_FORMAT_V2, "nativeSessionId": KEY, "coveredMessageIds": ["m1", "m😀"],
            "through": {"createdAt": "2026-02-31T24:00:00.000Z", "id": "m2"}});
        assert_eq!(normalize_delivery(&v2), Some(v2.clone()));
    }

    #[test]
    fn rejects_off_shape_receipts() {
        let bad = [
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY}),
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY, "through": null, "extra": 1}),
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY.to_uppercase(), "through": null}),
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY, "coveredMessageIds": [], "through": null}),
            json!({"format": "x", "nativeSessionId": KEY, "through": null}),
            json!({"format": DELIVERY_FORMAT_V2, "nativeSessionId": KEY, "coveredMessageIds": ["a", "a"], "through": null}),
            json!({"format": DELIVERY_FORMAT_V2, "nativeSessionId": KEY, "coveredMessageIds": [""], "through": null}),
            json!({"format": DELIVERY_FORMAT_V2, "nativeSessionId": KEY, "coveredMessageIds": ["a\u{7f}"], "through": null}),
            json!({"format": DELIVERY_FORMAT_V2, "nativeSessionId": KEY, "coveredMessageIds": ["x".repeat(161)], "through": null}),
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY, "through": {"createdAt": "2026-13-01T00:00:00.000Z", "id": "m"}}),
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY, "through": {"createdAt": "2026-01-01T24:00:01.000Z", "id": "m"}}),
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY, "through": {"createdAt": "2026-01-01T00:00:00Z", "id": "m"}}),
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY, "through": {"createdAt": "2026-01-01T00:00:00.000Z"}}),
            json!({"format": DELIVERY_FORMAT_V1, "nativeSessionId": KEY, "through": "x"}),
            json!([1]),
        ];
        for value in bad {
            assert_eq!(normalize_delivery(&value), None, "{value}");
        }
        let long = "x".repeat(160);
        let edge = json!({"format": DELIVERY_FORMAT_V2, "nativeSessionId": KEY, "coveredMessageIds": [long], "through": null});
        assert!(normalize_delivery(&edge).is_some());
    }
}
