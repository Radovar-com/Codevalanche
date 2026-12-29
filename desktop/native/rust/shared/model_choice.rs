//! Stored model choice only. Both native owners use this exact projection
//! on their own JSON types. Keep string units, trimming and keys native so
//! Settings never round-trips unpaired UTF-16 units through a Rust string.
use super::{
    is_driver_id, is_harness_id, only_keys, option_name, reference, string_between,
    ChoiceMap, Value,
};

/// `decodeCodevalancheAgentDefaultChoice`.
pub(crate) fn decode_agent_default(value: &Value) -> Option<Value> {
    let m = value.as_object()?;
    if m.get("kind").and_then(Value::as_str) != Some("agent_default") {
        return None;
    }
    if !only_keys(
        m,
        &[
            "kind",
            "connectionId",
            "driverId",
            "harnessId",
            "harnessConnectionId",
            "nativeDefaultRef",
            "configurationRevision",
            "options",
        ],
    ) {
        return None;
    }
    let connection = m.get("connectionId");
    let driver = m.get("driverId").and_then(Value::as_str);
    let harness = m.get("harnessId").and_then(Value::as_str);
    if !reference(connection)
        || !driver.is_some_and(|d| is_driver_id(d))
        || !harness.is_some_and(|h| is_harness_id(h))
        || (m.get("nativeDefaultRef").is_some() && !reference(m.get("nativeDefaultRef")))
        || m.get("configurationRevision").is_some_and(|v| {
            !v.as_f64()
                .is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9007199254740991.0 && n > 0.0)
        })
        || m.get("harnessConnectionId")
            .is_some_and(|v| Some(v) != connection)
        || m.get("options").is_some_and(|v| !v.is_object())
    {
        return None;
    }
    let mut out = ChoiceMap::new();
    out.insert("kind".into(), Value::String("agent_default".into()));
    out.insert("connectionId".into(), connection?.clone());
    out.insert("driverId".into(), m.get("driverId")?.clone());
    out.insert("harnessId".into(), m.get("harnessId")?.clone());
    if let Some(options) = m.get("options").and_then(Value::as_object) {
        out.insert(
            "options".into(),
            Value::Object(
                options
                    .iter()
                    .filter(|(k, _)| option_name(k) != "__proto__")
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ),
        );
    }
    Some(Value::Object(out))
}

/// `CodevalancheModelChoiceSchema` (exact, strict).
pub(super) fn parse_exact_choice(value: &Value) -> Option<Value> {
    let m = value.as_object()?;
    let keys = [
        "connectionId",
        "driverId",
        "modelId",
        "harnessId",
        "harnessConnectionId",
        "options",
    ];
    if !only_keys(m, &keys) {
        return None;
    }
    if !string_between(m.get("connectionId")?, 1, 128)
        || !m
            .get("driverId")?
            .as_str()
            .is_some_and(|d| is_driver_id(d))
        || !string_between(m.get("modelId")?, 1, 256)
        || m.get("harnessId")
            .is_some_and(|v| !v.as_str().is_some_and(|h| is_harness_id(h)))
        || m.get("harnessConnectionId")
            .is_some_and(|v| !string_between(v, 1, 128))
        || m.get("options").is_some_and(|v| !v.is_object())
    {
        return None;
    }
    let mut out = ChoiceMap::new();
    for k in keys {
        if let Some(v) = m.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    Some(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stored_agent_choice_checks_references_and_discards_transient_fields() {
        let mut raw = json!({
            "kind": "agent_default", "connectionId": "c", "driverId": "codex",
            "harnessId": "codex", "harnessConnectionId": "c", "nativeDefaultRef": "r",
            "configurationRevision": 1, "options": {"__proto__": true, "ordinary": false}
        });
        let saved = decode_agent_default(&Value::from(raw.clone())).unwrap();
        let expected = json!({
            "kind": "agent_default", "connectionId": "c", "driverId": "codex",
            "harnessId": "codex", "options": {"ordinary": false}
        });
        assert_eq!(saved, Value::from(expected));
        for (field, invalid) in [
            ("harnessConnectionId", json!("different")),
            ("nativeDefaultRef", json!(" leading")),
            ("configurationRevision", json!(1.5)),
            ("configurationRevision", json!(9007199254740992_u64)),
            ("options", json!([])),
            ("unknown", json!(null)),
        ] {
            let previous = raw[field].clone();
            raw[field] = invalid;
            assert!(decode_agent_default(&Value::from(raw.clone())).is_none(), "{field}");
            raw[field] = previous;
        }
    }

    #[test]
    fn exact_choice_counts_utf16_units_and_preserves_its_options() {
        let mut raw = json!({
            "connectionId": "c", "driverId": "codex",
            "modelId": "🧪".repeat(128), "options": {"__proto__": "literal"}
        });
        let valid = Value::from(raw.clone());
        assert_eq!(parse_exact_choice(&valid), Some(valid));
        raw["modelId"] = json!("🧪".repeat(129));
        assert!(parse_exact_choice(&Value::from(raw)).is_none());
    }

    #[test]
    fn exact_choice_keeps_the_model_name_and_carries_nothing_about_the_account() {
        let plain = json!({"connectionId": "c", "driverId": "creator-local", "modelId": "Qwen2.5:0.5B"});
        let read = |value: &serde_json::Value| parse_exact_choice(&Value::from(value.clone()));
        assert_eq!(read(&plain), Some(Value::from(plain.clone())), "no options key is added");
        let mut with_options = plain.clone();
        with_options["options"] = json!({"reasoningEffort": "high", "sandbox": true});
        assert_eq!(read(&with_options), Some(Value::from(with_options.clone())));
        for (field, value) in [
            ("accountRef", json!("acct_alpha")), ("credentialScope", json!("scope-1")), ("token", json!("t")),
            ("providerInstance", json!({})), ("binding", json!({})),
            ("connectionId", json!("")), ("modelId", json!("")), ("driverId", json!("acme")), ("options", json!([])),
        ] {
            let mut changed = plain.clone();
            changed[field] = value;
            assert!(read(&changed).is_none(), "{field}");
        }
    }
}
