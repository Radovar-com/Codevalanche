use codevalanche_browser_data::{field_utf, parse_fields};

#[test]
fn browser_field_projection_preserves_known_strings_and_ignores_unknown_utf16_keys() {
    let fields = parse_fields(
        r#"{"requestId":"before","unused":"\ud800","\udfff":{"nested":"\udc00"},"requestId":"after","text":"a\ud800b"}"#,
    )
    .unwrap();
    assert_eq!(
        field_utf(&fields, "requestId")
            .unwrap()
            .to_unicode()
            .as_deref(),
        Some("after")
    );
    assert_eq!(
        field_utf(&fields, "text").unwrap().as_units(),
        &[0x61, 0xd800, 0x62]
    );
    assert_eq!(fields.len(), 3);
    assert_eq!(fields["unused"].get(), r#""\ud800""#);
}

#[test]
fn browser_field_projection_validates_the_entire_json_document() {
    for text in [
        "[]",
        "null",
        "42",
        r#"{"requestId":"ok","unused":}"#,
        r#"{"requestId":"ok"} {}"#,
    ] {
        assert!(parse_fields(text).is_none(), "{text}");
    }
}
