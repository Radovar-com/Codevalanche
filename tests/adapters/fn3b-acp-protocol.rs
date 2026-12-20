use codevalanche_acp_client::*;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn wire(frame: &Value) -> Vec<u8> {
    format!("{frame}\n").into_bytes()
}

#[test]
fn correlates_out_of_order_responses_without_coercing_opaque_ids() {
    let mut client = AcpClient::new();
    let first = client
        .request("initialize", json!({"protocolVersion":1}))
        .unwrap();
    let second = client
        .request("session/new", json!({"cwd":"synthetic"}))
        .unwrap();
    assert_eq!(
        first,
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}})
    );
    assert_eq!(second["id"], 2);
    let orphan = json!({"jsonrpc":"2.0","id":"1","result":{}});
    assert_eq!(
        client.feed(&wire(&orphan)).unwrap(),
        vec![AcpEvent::OrphanResponse { frame: orphan }]
    );
    let session = json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"opaque/session","future":[null,{"x":1}]},"extension":true});
    assert_eq!(
        client.feed(&wire(&session)).unwrap(),
        vec![AcpEvent::Response {
            id: json!(2),
            method: "session/new".into(),
            result: session["result"].clone(),
            frame: session
        }]
    );
    let error = json!({"jsonrpc":"2.0","id":1,"error":{"code":401,"message":"auth required","future":{"count":1}}});
    assert_eq!(
        client.feed(&wire(&error)).unwrap(),
        vec![AcpEvent::ErrorResponse {
            id: json!(1),
            method: "initialize".into(),
            error: error["error"].clone(),
            frame: error.clone()
        }]
    );
    assert_eq!(
        client.feed(&wire(&error)).unwrap(),
        vec![AcpEvent::OrphanResponse { frame: error }]
    );
}

#[test]
fn preserves_updates_and_unknown_methods_across_every_utf8_byte_boundary() {
    let update = json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"provider_future_update","content":{"text":"Salut ✓ ș 🦀"},"nested":{"raw":[1,false,null]}}},"future":"yes"});
    let bytes = wire(&update);
    for split in 0..=bytes.len() {
        let mut client = AcpClient::new();
        let mut events = client.feed(&bytes[..split]).unwrap();
        events.extend(client.feed(&bytes[split..]).unwrap());
        assert_eq!(
            events,
            vec![AcpEvent::SessionUpdate {
                params: update["params"].clone(),
                frame: update.clone()
            }],
            "split {split}"
        );
    }
    let mut client = AcpClient::new();
    let frame = json!({"jsonrpc":"2.0","id":"opaque:31","method":"terminal/create","params":[{"new":"field"}]});
    assert_eq!(
        client.feed(&wire(&frame)).unwrap(),
        vec![AcpEvent::UnknownRequest {
            id: json!("opaque:31"),
            method: "terminal/create".into(),
            params: frame["params"].clone(),
            frame
        }]
    );
    let frame = json!({"jsonrpc":"2.0","method":"vendor/notification","params":{"extension":true}});
    assert_eq!(
        client.feed(&wire(&frame)).unwrap(),
        vec![AcpEvent::Notification {
            method: "vendor/notification".into(),
            params: frame["params"].clone(),
            frame
        }]
    );
}

#[test]
fn permissions_remain_async_events_and_decisions_never_widen_a_grant() {
    let mut client = AcpClient::new();
    let frame = json!({"jsonrpc":"2.0","id":"permission/opaque","method":"session/request_permission","params":{"sessionId":"s","toolCall":{"rawInput":{"cmd":"synthetic"}},"options":[{"optionId":"opaque-always","kind":"allow_always"},{"optionId":"opaque-once","kind":"allow_once"},{"optionId":"opaque-reject","kind":"reject_once"}]}});
    assert_eq!(
        client.feed(&wire(&frame)).unwrap(),
        vec![AcpEvent::PermissionRequest {
            id: frame["id"].clone(),
            params: frame["params"].clone(),
            frame: frame.clone()
        }]
    );
    for decision in [
        PermissionDecision::AllowOnce,
        PermissionDecision::AllowSession,
    ] {
        assert_eq!(
            build_permission_response(&frame["id"], &frame["params"], decision).unwrap(),
            json!({"jsonrpc":"2.0","id":"permission/opaque","result":{"outcome":{"outcome":"selected","optionId":"opaque-once"}}})
        );
    }
    assert_eq!(
        build_permission_response(&json!(17), &frame["params"], PermissionDecision::Deny).unwrap()
            ["result"],
        json!({"outcome":{"outcome":"selected","optionId":"opaque-reject"}})
    );
    let only_always =
        json!({"sessionId":"s","options":[{"optionId":"allow_once","kind":"allow_always"}]});
    assert_eq!(
        build_permission_response(&json!(17), &only_always, PermissionDecision::AllowOnce).unwrap()
            ["result"],
        json!({"outcome":{"outcome":"cancelled"}})
    );
    let missing = json!({"sessionId":"s","options":[]});
    assert_eq!(
        build_permission_response(&json!(17), &missing, PermissionDecision::Deny).unwrap()
            ["result"],
        json!({"outcome":{"outcome":"cancelled"}})
    );
}

#[test]
fn timeouts_and_transport_failure_settle_pending_requests_once() {
    let mut client = AcpClient::new();
    client
        .request_with_timeout("initialize", json!({}), Duration::from_secs(3600))
        .unwrap();
    client
        .request("session/prompt", json!({"sessionId":"s","prompt":[]}))
        .unwrap();
    assert!(client.expire_timeouts(Instant::now()).is_empty());
    let failures = client.expire_timeouts(Instant::now() + Duration::from_secs(7200));
    assert!(
        matches!(&failures[..],[AcpEvent::RequestFailed{id,method,error}] if id==&json!(1) && method=="initialize" && error.code=="acp_request_timeout")
    );
    assert!(client
        .expire_timeouts(Instant::now() + Duration::from_secs(10800))
        .is_empty());
    let failures = client.fail_all("child exited");
    assert!(
        matches!(&failures[..],[AcpEvent::RequestFailed{id,method,error}] if id==&json!(2) && method=="session/prompt" && error.code=="acp_transport_closed")
    );
    assert!(client.fail_all("again").is_empty());
    assert!(client.request("initialize", json!({})).is_err());
}

#[test]
fn legacy_ingress_retains_deepseek_consumption_without_gating_on_shadow_validation() {
    let mut client = AcpClient::with_legacy_ingress(AcpConfig::default());
    client.request("initialize", json!({})).unwrap();
    let frame =
        json!({"method":"session/update","params":{"update":{"content":{"text":"legacy text"}}}});
    let mut bytes = b"provider diagnostic\n42\nnull\n".to_vec();
    bytes.extend(wire(&frame));
    let response = json!({"id":1.0,"result":{"protocolVersion":1}});
    bytes.extend(wire(&response));
    assert_eq!(
        client.feed(&bytes).unwrap(),
        vec![
            AcpEvent::SessionUpdate {
                params: frame["params"].clone(),
                frame
            },
            AcpEvent::Response {
                id: json!(1.0),
                method: "initialize".into(),
                result: response["result"].clone(),
                frame: response
            },
        ]
    );
    let options = json!({"options":[{"optionId":"allow-once","kind":"allow"},{"optionId":"reject-once","kind":"reject"}]});
    assert_eq!(
        build_permission_response(&json!(7), &options, PermissionDecision::AllowOnce).unwrap()
            ["result"]["outcome"]["optionId"],
        "allow-once"
    );
}

#[test]
fn legacy_depth_limit_is_terminal_instead_of_silently_losing_a_pending_response() {
    let mut client = AcpClient::with_legacy_ingress(AcpConfig::default());
    client.request("session/prompt", json!({})).unwrap();
    assert!(client
        .feed(b"provider diagnostic\n{not JSON}\n")
        .unwrap()
        .is_empty());
    let nested = format!("{}null{}", "[".repeat(140), "]".repeat(140));
    let response =
        format!("{{\"id\":1,\"result\":{{\"stopReason\":\"end_turn\",\"extension\":{nested}}}}}\n");
    let error = client.feed(response.as_bytes()).unwrap_err();
    assert_eq!(error.code, "acp_json_depth_exceeded");
    assert_eq!(
        client.request("initialize", json!({})).unwrap_err().code,
        "acp_json_depth_exceeded"
    );
    let failures = client.fail_all(error.message);
    assert!(
        matches!(&failures[..], [AcpEvent::RequestFailed { id, method, error }]
        if id == &json!(1) && method == "session/prompt" && error.code == "acp_transport_closed")
    );
    assert!(client.fail_all("again").is_empty());
}

#[test]
fn keepalive_activity_cannot_restart_an_existing_request_deadline() {
    let mut client = AcpClient::new();
    client
        .request_with_timeout("initialize", json!({}), Duration::from_millis(100))
        .unwrap();
    let original_deadline_probe = Instant::now() + Duration::from_millis(120);
    // Later traffic would move a mistakenly restarted 100ms deadline beyond
    // the probe, while the original deadline must already have expired there.
    std::thread::sleep(Duration::from_millis(80));
    let events = client
        .feed(b"{\"jsonrpc\":\"2.0\",\"method\":\"vendor/keepalive\",\"params\":{}}\n")
        .unwrap();
    assert!(
        matches!(&events[..], [AcpEvent::Notification { method, .. }] if method == "vendor/keepalive")
    );
    let failures = client.expire_timeouts(original_deadline_probe);
    assert!(
        matches!(&failures[..], [AcpEvent::RequestFailed { id, method, error }]
        if id == &json!(1) && method == "initialize" && error.code == "acp_request_timeout")
    );
}

#[test]
fn inbound_lines_use_js_trim_including_bom_but_preserve_non_js_nel() {
    // This is the ECMAScript WhiteSpace + LineTerminator set used by the
    // existing TS reader's .trim(). LF itself is already the wire delimiter.
    let trim_characters = [
        '\u{0009}', '\u{000b}', '\u{000c}', '\u{0020}', '\u{00a0}', '\u{1680}', '\u{2000}',
        '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}', '\u{2007}',
        '\u{2008}', '\u{2009}', '\u{200a}', '\u{202f}', '\u{205f}', '\u{3000}', '\u{feff}',
        '\u{000d}', '\u{2028}', '\u{2029}',
    ];
    for character in trim_characters {
        for legacy in [false, true] {
            let mut client = if legacy {
                AcpClient::with_legacy_ingress(AcpConfig::default())
            } else {
                AcpClient::new()
            };
            client.request("initialize", json!({})).unwrap();
            let response = format!("{character}{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{{\"protocolVersion\":1}}}}{character}\n");
            let events = client.feed(response.as_bytes()).unwrap();
            assert!(
                matches!(&events[..], [AcpEvent::Response { id, method, .. }] if id == &json!(1) && method == "initialize"),
                "U+{:04X} legacy={legacy}",
                character as u32
            );
        }
    }
    let nel_prefixed =
        "\u{0085}{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\u{0085}\n";
    let mut strict = AcpClient::new();
    strict.request("initialize", json!({})).unwrap();
    assert_eq!(
        strict.feed(nel_prefixed.as_bytes()).unwrap_err().code,
        "acp_invalid_json"
    );
    let mut legacy = AcpClient::with_legacy_ingress(AcpConfig::default());
    legacy.request("initialize", json!({})).unwrap();
    assert!(legacy.feed(nel_prefixed.as_bytes()).unwrap().is_empty());
    let events = legacy
        .feed(b"{\"id\":1,\"result\":{\"protocolVersion\":1}}\n")
        .unwrap();
    assert!(matches!(&events[..], [AcpEvent::Response { id, .. }] if id == &json!(1)));
}

#[test]
fn bounded_framing_rejects_invalid_utf8_and_never_parses_unterminated_frames() {
    let mut client = AcpClient::with_config(AcpConfig { max_frame_bytes: 8 });
    assert!(client.feed(b"12345678").unwrap().is_empty());
    assert_eq!(client.feed(b"9").unwrap_err().code, "acp_frame_too_large");
    assert!(
        client.feed(b"\n").is_err(),
        "a framing fault must stay fatal"
    );
    let mut client = AcpClient::new();
    assert_eq!(
        client.feed(&[0xff, b'\n']).unwrap_err().code,
        "acp_invalid_utf8"
    );
    let mut client = AcpClient::new();
    assert_eq!(
        client.feed(b"not-json\n").unwrap_err().code,
        "acp_invalid_json"
    );
    let mut client = AcpClient::new();
    assert!(client
        .feed(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}")
        .unwrap()
        .is_empty());
    assert_eq!(client.finish().unwrap_err().code, "acp_truncated_frame");
    let mut client = AcpClient::new();
    assert!(client.feed(b" \r\n\t\n").unwrap().is_empty());
    assert!(client.finish().unwrap().is_empty());
    assert!(client.request("initialize", json!({})).is_err());
}

#[test]
fn validator_acceptance_matches_retained_corpus_and_rejects_malformed_consumed_fields() {
    let corpus: Value =
        serde_json::from_str(include_str!("../_fixtures/acp-protocol/corpus.json")).unwrap();
    for case in corpus["cases"].as_array().unwrap() {
        if let Some(frame) = case.get("frame") {
            assert!(validate_envelope(frame), "{}", case["name"]);
        }
        if let Some(result) = case.get("result") {
            assert!(
                validate_result(case["method"].as_str().unwrap(), result),
                "{}",
                case["name"]
            );
        }
    }
    for value in [
        json!({"protocolVersion":1.5}),
        json!({"protocolVersion":1,"agentCapabilities":{"promptCapabilities":{"image":"yes"}}}),
    ] {
        assert!(!validate_result("initialize", &value));
    }
    for frame in [
        json!({"jsonrpc":"2.0","id":1}),
        json!({"jsonrpc":"2.0","id":true,"result":null}),
        json!({"jsonrpc":"2.0","id":null,"method":"extension/request"}),
        json!({"jsonrpc":"2.0","id":1,"result":null,"error":{}}),
    ] {
        assert!(!validate_envelope(&frame));
    }
    assert!(validate_envelope(
        &json!({"jsonrpc":"2.0","id":null,"result":null})
    ));
    assert!(validate_envelope(
        &json!({"jsonrpc":"2.0","id":0.5,"result":null})
    ));
    assert!(!validate_envelope(
        &json!({"jsonrpc":"2.0","id":0.5,"method":"vendor/request"})
    ));
    assert!(validate_permission(
        &json!({"sessionId":"","options":{"unknown":true}})
    ));
    assert!(validate_permission_option(
        &json!({"optionId":"opaque","kind":"allow_once","extension":[]})
    ));
    assert!(!validate_permission_option(
        &json!({"optionId":"opaque","kind":"allow"})
    ));
    assert!(validate_update(
        &json!({"sessionId":"","update":{"sessionUpdate":"future","nested":[null]}})
    ));
    assert!(!validate_update(
        &json!({"sessionId":"s","update":{"sessionUpdate":""}})
    ));
}
