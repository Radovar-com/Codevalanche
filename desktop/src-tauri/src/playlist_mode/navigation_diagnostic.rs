//! Bounded playlist-only document timing receipts. No URLs or arbitrary text.
use serde_json::Value;

pub(super) fn admit(value: Value) -> Option<Value> {
    let object = value.as_object()?;
    if object.len() > 16 {
        return None;
    }
    for required in [
        "stage",
        "kind",
        "timeOriginMs",
        "atMs",
        "visible",
        "focused",
    ] {
        if !object.contains_key(required) {
            return None;
        }
    }
    for (key, field) in object {
        let valid = match key.as_str() {
            "stage" => matches!(
                field.as_str(),
                Some(
                    "bootstrap.script"
                        | "bootstrap.frame1"
                        | "bootstrap.frame2"
                        | "bootstrap.navigate"
                        | "bootstrap.waiting"
                        | "document.ready"
                )
            ),
            "kind" => matches!(field.as_str(), Some("bootstrap" | "studio" | "other")),
            "visible" | "focused" => field.is_boolean(),
            "timeOriginMs" => field
                .as_f64()
                .is_some_and(|n| n.is_finite() && (0.0..=10_000_000_000_000.0).contains(&n)),
            "frameCount" => field.as_u64().is_some_and(|n| n <= 2),
            "atMs" | "requestStartMs" | "responseStartMs" | "responseEndMs"
            | "domInteractiveMs" | "domContentLoadedMs" | "loadEndMs" => field
                .as_f64()
                .is_some_and(|n| n.is_finite() && (0.0..=86_400_000.0).contains(&n)),
            _ => false,
        };
        if !valid {
            return None;
        }
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::admit;
    use serde_json::json;
    fn receipt() -> serde_json::Value {
        json!({"stage":"bootstrap.waiting","kind":"bootstrap","timeOriginMs":1793991903107.8,"atMs":1000,"frameCount":0,"visible":false,"focused":false})
    }
    #[test]
    fn accepts_only_bounded_projection() {
        assert_eq!(admit(receipt()), Some(receipt()));
    }
    #[test]
    fn refuses_unknown_fields_text_and_invalid_numbers() {
        for (key, value) in [
            ("url", json!("private")),
            ("stage", json!("private")),
            ("kind", json!("private")),
            ("atMs", json!(-1)),
            ("responseEndMs", json!(86400001)),
            ("frameCount", json!(3)),
            ("visible", json!("true")),
            ("timeOriginMs", json!(10000000000001.0)),
        ] {
            let mut input = receipt();
            input[key] = value;
            assert!(admit(input).is_none(), "{key}");
        }
        let mut missing = receipt();
        missing.as_object_mut().unwrap().remove("stage");
        assert!(admit(missing).is_none());
    }
}
