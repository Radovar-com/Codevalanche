use codevalanche_desktop_host_domain::HttpReply;
use serde_json::json;
#[test]
fn serialized_json_keeps_escaped_utf16_units_at_the_http_boundary() {
    let raw = r#"{"ok":true,"text":"before \ud800 after"}"#;
    let reply = HttpReply::raw_json(200, raw.to_owned());
    assert_eq!(reply.encoded_body(), raw.as_bytes());
    assert_eq!(reply.headers["Content-Type"], "application/json");
}
#[test]
fn no_content_and_scalar_json_keep_distinct_http_bodies() {
    assert_eq!(
        HttpReply::json(204, serde_json::Value::Null).encoded_body(),
        Vec::<u8>::new()
    );
    assert_eq!(
        HttpReply::json(200, json!({"ok":true})).encoded_body(),
        br#"{"ok":true}"#
    );
}
