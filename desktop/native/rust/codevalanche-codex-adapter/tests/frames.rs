//! What one line from the Codex app-server may say, and what ends the session.
use codevalanche_codex_adapter::Protocol;
use serde_json::{json, Value};

fn feed(protocol: &mut Protocol, frame: &Value) {
    protocol.feed(format!("{frame}\n").as_bytes());
}
fn after_a_request(frame: &Value) -> Protocol {
    let mut protocol = Protocol::new(true);
    assert_eq!(protocol.request("thread/read", json!({})).unwrap()["id"], 1);
    feed(&mut protocol, frame);
    protocol
}

#[test]
fn a_frame_from_a_newer_codex_is_passed_on_whole() {
    let extra = json!({"type": "future_vendor_frame", "full_text": "λ🙂".repeat(10_000), "extension": {"nested": [{"unrestricted": "retain exactly"}]}});
    for params in [json!({"model": "future-model", "extension": extra}), json!([extra]), json!({"null": null, "fraction": 0.15, "nested": [{"future": true}]})] {
        let protocol = after_a_request(&json!({"method": "vendor/future", "params": params}));
        assert_eq!(protocol.events(), [json!({"kind": "notification", "method": "vendor/future", "params": params})]);
        protocol.healthy().unwrap();
    }
}

#[test]
fn a_line_that_is_not_a_frame_ends_the_session() {
    for frame in [
        json!(null), json!([]), json!({}), json!({"method": 6}), json!({"method": ""}), json!({"id": 1}), json!({"id": 1, "error": "rejected"}),
        json!({"id": 0.4, "result": {}}), json!({"id": 2, "result": {}}), json!({"id": null, "method": "vendor/request"}),
        json!({"id": {}, "method": "vendor/request"}), json!({"id": [], "method": "vendor/request"}), json!({"id": 3, "method": 7}),
    ] {
        let protocol = after_a_request(&frame);
        assert_eq!(protocol.healthy().unwrap_err().code, "invalid_output", "{frame}");
        assert!(!protocol.events().iter().any(|event| event["kind"] == "notification" || event["kind"] == "server_request"), "{frame}");
    }
}

#[test]
fn an_error_answer_keeps_its_meaning_whatever_the_vendor_put_in_it() {
    for (error, code) in [
        (json!({}), json!(null)),
        (json!({"code": "vendor-code", "message": "native refusal", "data": {"future": [null, 2]}}), json!(null)),
        (json!({"code": -32001, "message": "native refusal"}), json!(-32001)),
    ] {
        let mut protocol = after_a_request(&json!({"id": 1, "error": error}));
        let answer = protocol.take_response(1).unwrap();
        assert_eq!((&answer["code"], &answer["protocolErrorCode"]), (&json!("request_failed"), &code), "{error}");
        protocol.healthy().unwrap();
    }
}

#[test]
fn a_request_from_codex_keeps_the_number_or_the_text_it_is_known_by() {
    for id in [json!(""), json!("vendor-request"), json!(-1), json!(0), json!(9_007_199_254_740_991u64)] {
        let protocol = after_a_request(&json!({"id": id, "method": "vendor/request", "params": {}}));
        assert_eq!(protocol.events()[0]["id"], id);
        assert_eq!(protocol.respond(id.clone(), json!({}), None).unwrap()["id"], id);
    }
}
