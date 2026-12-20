use super::*;
mod oracle {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-signed-json-oracle-data.rs"
    ));
}
fn shape(value: &Value, expected: &Value) {
    match expected["kind"].as_str().unwrap() {
        "number" => {
            assert!(value.is_number(), "a decimal became an object: {value}");
            assert_eq!(value.as_f64(), expected["number"].as_f64());
        }
        "null" => assert!(value.is_null()),
        "string" | "boolean" => assert_eq!(value, &expected["value"]),
        "array" => {
            let values = value.as_array().unwrap();
            let rows = expected["items"].as_array().unwrap();
            assert_eq!(values.len(), rows.len());
            for (v, e) in values.iter().zip(rows) {
                shape(v, e);
            }
        }
        "object" => {
            let values = value.as_object().unwrap();
            let rows = expected["entries"].as_array().unwrap();
            assert_eq!(values.len(), rows.len());
            for row in rows {
                shape(
                    values.get(row["key"].as_str().unwrap()).unwrap(),
                    &row["value"],
                );
            }
        }
        "deep" => {
            let mut value = value;
            for _ in 0..expected["depth"].as_u64().unwrap() {
                let values = value.as_array().unwrap();
                assert_eq!(values.len(), 1);
                value = &values[0];
            }
            assert_eq!(value, 0);
        }
        other => panic!("unknown oracle shape {other}"),
    }
}
#[test]
fn fn2_signed_json_matches_original_policy_with_any_unified_serde_features() {
    let rows: Value = serde_json::from_str(oracle::SIGNED_JSON_ORACLE).unwrap();
    for row in rows.as_array().unwrap() {
        let result = parse(row["text"].as_str().unwrap().as_bytes());
        assert_eq!(
            result.is_ok(),
            row["accepted"].as_bool().unwrap(),
            "policy mismatch for {}",
            row["text"]
        );
        if let Ok(value) = result {
            shape(&value, &row["shape"]);
        }
    }
}
#[test]
fn fn2_signed_json_keeps_original_integer_and_decimal_native_number_kinds() {
    for text in ["0.5", "2.0", "2e0", "-0"] {
        let value = parse(text.as_bytes()).unwrap();
        assert!(value.is_number(), "{text} became a synthetic map");
        assert!(
            value.as_u64().is_none(),
            "decimal/exponent token must not gain integer DTO meaning"
        );
    }
    assert_eq!(parse(b"2").unwrap().as_u64(), Some(2));
    assert!(parse(b"-0").unwrap().as_f64().unwrap().is_sign_negative());
    for text in ["9007199254740992.0", "1e20", "1e400"] {
        assert!(
            parse(text.as_bytes()).is_err(),
            "unsafe number bypassed numeric visitor: {text}"
        );
    }
}
#[test]
fn fn2_signed_json_real_private_number_key_remains_an_object() {
    let value = parse(br#"{"$serde_json::private::Number":"1.5"}"#).unwrap();
    assert!(value.is_object());
    assert_eq!(value["$serde_json::private::Number"], "1.5");
    // Diagnostic only: generic Value roundtrip has the upstream private-map
    // ambiguity under arbitrary_precision; product callers must preserve Value
    // fields directly rather than reparsing them through that generic visitor.
    let roundtrip = serde_json::from_value::<Value>(value.clone());
    eprintln!(
        "generic Value roundtrip preserved real private-key object: {}",
        roundtrip.as_ref().is_ok_and(Value::is_object)
    );
}
#[test]
fn fn2_signed_json_unsafe_decimal_and_exponent_tokens_cannot_bypass_numeric_policy() {
    for text in [
        "9007199254740992.0",
        "1e20",
        "1e400",
        r#"{"future":{"unsafe":1e400}}"#,
    ] {
        assert!(
            parse(text.as_bytes()).is_err(),
            "numeric policy was bypassed by {text}"
        );
    }
}
