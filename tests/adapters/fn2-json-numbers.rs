#[test]
fn javascript_nonfinite_values_stay_numeric_until_serialization() {
    let value: serde_json::Value =
        serde_json::from_str("{\"positive\":1e400,\"negative\":-1e400,\"nil\":null}").unwrap();
    assert!(value["positive"].is_number());
    assert!(value["positive"].as_f64().is_none());
    assert_eq!(
        super::for_serialization(value),
        serde_json::json!({"positive":null,"negative":null,"nil":null})
    );
}
#[test]
fn finite_input_rounds_like_ieee754_before_runtime_inspection() {
    let mut value: serde_json::Value = serde_json::from_str("[9007199254740993,300.0,-0]").unwrap();
    super::round_finite(&mut value);
    assert_eq!(value, serde_json::json!([9007199254740992i64, 300, 0]));
}

#[test]
fn ai_numeric_features_do_not_change_host_json_or_private_looking_object_keys() {
    // Host JSON's feature set is not FN-2's to choose: `cargo test --workspace
    // --all-features` and the shipped Tauri shell unify `arbitrary_precision`,
    // `preserve_order`, `float_roundtrip` and `raw_value` into it (FN-4 enables
    // them). What the product needs is that FN-2 sees and returns the same
    // values under either set, so this test asserts the boundary result and
    // runs meaningfully in both builds (see host_json_feature_set_is_reported).
    for (literal, expected) in [
        ("100", "100"),
        ("-5", "-5"),
        ("1e2", "100.0"),
        ("1E+2", "100.0"),
        ("1.50", "1.5"),
        ("0.1", "0.1"),
        ("-0", "-0.0"),
        ("18446744073709551615", "18446744073709551615"),
        ("18446744073709551616", "1.8446744073709552e+19"),
    ] {
        let host: host_json::Value = host_json::from_str(literal).unwrap();
        let copied = super::from_host(&host);
        assert_eq!(super::stringify(&copied), expected, "{literal} into FN-2");
        assert_eq!(
            host_json::to_string(&super::to_host(&copied)).unwrap(),
            expected,
            "{literal} back to the host"
        );
    }
    // A plain host rejects 1e400; an arbitrary_precision host keeps it. Either
    // way FN-2 sees JavaScript's Infinity: a number that serializes as null.
    if let Ok(host) = host_json::from_str::<host_json::Value>("[1e400,-1e400]") {
        let copied = super::from_host(&host);
        assert!(copied[0].is_number() && copied[0].as_f64().is_none());
        assert_eq!(super::stringify(&copied), "[null,null]");
        assert_eq!(super::to_host(&copied), host_json::json!([null, null]));
    }
    // preserve_order keeps host insertion order; FN-2's copy is sorted either way.
    let unordered: host_json::Value = host_json::from_str(r#"{"b":1,"a":{"d":2,"c":3}}"#).unwrap();
    let copied = super::from_host(&unordered);
    assert_eq!(super::stringify(&copied), r#"{"a":{"c":3,"d":2},"b":1}"#);
    assert_eq!(
        host_json::to_string(&super::to_host(&copied)).unwrap(),
        r#"{"a":{"c":3,"d":2},"b":1}"#
    );
    let original = host_json::json!({"$serde_json::private::Number":"1e400","nested":[0.5,u64::MAX],"nil":null});
    let copied = super::from_host(&original);
    assert!(copied.is_object());
    assert_eq!(
        copied["$serde_json::private::Number"].as_str(),
        Some("1e400")
    );
    assert_eq!(super::to_host(&copied), original);
    let overflow =
        super::from_str("{\"positive\":1e400,\"negative\":-1e400,\"nested\":[1e400]}").unwrap();
    assert!(
        overflow["positive"].is_number(),
        "nullable validators still see a number"
    );
    assert_eq!(
        super::to_host(&overflow),
        host_json::json!({"positive":null,"negative":null,"nested":[null]})
    );
}

#[test]
fn host_json_feature_set_is_reported() {
    // Not an assertion on the feature set: a record of which one this run
    // exercised. `cargo test -p codevalanche-ai-connections` runs the plain
    // host; `--workspace --all-features` and the shell run
    // the unified one.
    let unified = host_json::from_str::<host_json::Value>("1e400").is_ok();
    let ordered = host_json::from_str::<host_json::Value>(r#"{"b":0,"a":0}"#)
        .unwrap()
        .as_object()
        .unwrap()
        .keys()
        .next()
        .map(String::as_str)
        == Some("b");
    eprintln!("host serde_json: arbitrary_precision={unified} preserve_order={ordered}");
}
#[test]
fn host_json_is_only_read_through_the_typed_boundary() {
    // Every other FN-2 module uses the isolated codevalanche-ai-json copy, so the
    // host feature set reaches FN-2 values only through from_host/to_host.
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut pending = vec![src.clone()];
    let mut offenders = Vec::new();
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pending.push(path);
            } else if path.extension().is_some_and(|e| e == "rs")
                && !path.ends_with("json_compat/host_values.rs")
                // L5e: the managed-connection runtime authority speaks the shell's
                // private frames, which are host values by construction (the shell
                // sends them; it is not an FN-2 module and never sees FN-2 values).
                && !path.ends_with("connections_runtime.rs")
                && !path.ends_with("connections_runtime/frames.rs")
                && !path.ends_with("connection_state_vector.rs")
                && std::fs::read_to_string(&path)
                    .unwrap()
                    .contains("host_json")
            {
                offenders.push(path.strip_prefix(&src).unwrap().display().to_string());
            }
        }
    }
    assert!(
        offenders.is_empty(),
        "host serde_json used outside the boundary: {offenders:?}"
    );
}
#[test]
fn typed_host_value_copies_do_not_recurse_on_deep_opaque_data() {
    let mut original = host_json::Value::Bool(true);
    for _ in 0..20000 {
        original = host_json::Value::Array(vec![original]);
    }
    let copied = super::from_host(&original);
    let returned = super::to_host(&copied);
    let mut leaf = &returned;
    for _ in 0..20000 {
        leaf = &leaf[0];
    }
    assert_eq!(leaf.as_bool(), Some(true));
    super::drop_iterative(copied);
    for root in [original, returned] {
        let mut pending = vec![root];
        while let Some(value) = pending.pop() {
            if let host_json::Value::Array(values) = value {
                pending.extend(values);
            }
        }
    }
}

#[test]
fn typed_host_value_copies_preserve_every_finite_number_bit() {
    for number in [
        91.44036886983293,
        1.2345678901234567,
        0.1,
        f64::MIN_POSITIVE,
        f64::MAX,
    ] {
        let original = host_json::Value::Number(host_json::Number::from_f64(number).unwrap());
        let returned = super::to_host(&super::from_host(&original));
        assert_eq!(
            returned.as_f64().unwrap().to_bits(),
            number.to_bits(),
            "{number}"
        );
    }
}
