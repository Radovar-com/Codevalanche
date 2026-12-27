use super::*;
use base64::Engine as _;
use serde_json::json;

struct StubAuthority(Value);

impl MobileBridgeAuthority for StubAuthority {
    fn invoke(&self, _path: &str, _request: &Value) -> Value {
        self.0.clone()
    }
}

const DEVICE_ID: &str = "dev_0123456789abcdef";

#[test]
fn the_phone_companion_refusal_passes_on_every_method_and_only_exactly() {
    let refusal = json!({ "ok": false, "error": "feature_disabled" });
    for (path, request) in [
        ("mobileBridge.getState", Value::Null),
        ("mobileBridge.openPairing", Value::Null),
        ("mobileBridge.listDevices", Value::Null),
        ("mobileBridge.revokeDevice", json!({ "deviceId": "dev_0123456789abcdef" })),
        ("mobileBridge.readAudit", json!({ "limit": 5 })),
        ("mobileBridge.enable", Value::Null),
        ("mobileBridge.disable", Value::Null),
    ] {
        assert_eq!(dispatch(&StubAuthority(refusal.clone()), path, &request), refusal, "{path}");
    }
    let widened = json!({ "ok": false, "error": "feature_disabled", "extra": 1 });
    assert!(!is_feature_disabled_result(widened.as_object().expect("object")));
    let truthful = json!({ "ok": true, "error": "feature_disabled" });
    assert!(!is_feature_disabled_result(truthful.as_object().expect("object")));
}

#[test]
fn the_adapter_covers_all_ten_mobile_bridge_methods() {
    assert_eq!(PATHS.len(), 10);
}

#[test]
fn the_writes_switch_and_scope_grants_are_gone() {
    for path in ["mobileBridge.setWrites", "mobileBridge.setScopes"] {
        assert!(!PATHS.contains(&path), "{path} is still served");
        assert_eq!(
            validate_request(path, &json!({ "enabled": true }))
                .unwrap_err()
                .code(),
            REQUEST_INVALID
        );
    }
}

#[test]
fn a_device_id_the_host_would_have_coerced_never_reaches_the_registry() {
    assert!(validate_request(
        "mobileBridge.revokeDevice",
        &json!({ "deviceId": DEVICE_ID })
    )
    .is_ok());
    for hostile in [
        json!({ "deviceId": 7 }),
        json!({ "deviceId": "" }),
        json!({ "deviceId": "dev_ZZZZ" }),
        json!({ "deviceId": "dev_0123456789ABCDEF" }),
        json!({}),
    ] {
        assert!(
            validate_request("mobileBridge.revokeDevice", &hostile).is_err(),
            "accepted {hostile}"
        );
    }
}

#[test]
fn the_audit_limit_is_refused_rather_than_clamped() {
    assert!(validate_request("mobileBridge.readAudit", &json!({ "limit": 50 })).is_ok());
    for hostile in [
        json!({ "limit": 0 }),
        json!({ "limit": 201 }),
        json!({ "limit": "50" }),
        json!({ "limit": 1.5 }),
        json!({}),
    ] {
        assert!(
            validate_request("mobileBridge.readAudit", &hostile).is_err(),
            "accepted {hostile}"
        );
    }
}

#[test]
fn a_device_secret_never_reaches_the_renderer() {
    let honest = json!({
        "ok": true,
        "devices": [{
            "deviceId": DEVICE_ID, "name": "Owner phone",
            "createdAt": 1, "lastSeenAt": 2
        }]
    });
    assert_eq!(
        dispatch(
            &StubAuthority(honest.clone()),
            "mobileBridge.listDevices",
            &Value::Null
        ),
        honest
    );
    let leaking = json!({
        "ok": true,
        "devices": [{
            "deviceId": DEVICE_ID, "name": "Owner phone",
            "createdAt": 1, "lastSeenAt": 2, "secret": "deadbeef"
        }]
    });
    assert_eq!(
        dispatch(
            &StubAuthority(leaking),
            "mobileBridge.listDevices",
            &Value::Null
        )["ok"],
        json!(false)
    );
}

#[test]
fn a_paired_phone_may_carry_its_platform_and_only_a_known_one() {
    let list = |device: Value| json!({ "ok": true, "devices": [device] });
    for platform in ["android", "ios"] {
        let honest = list(json!({
            "deviceId": DEVICE_ID, "name": "Phone",
            "createdAt": 1, "lastSeenAt": 2, "platform": platform
        }));
        assert_eq!(
            dispatch(&StubAuthority(honest.clone()), "mobileBridge.listDevices", &Value::Null),
            honest,
            "{platform}"
        );
    }
    for platform in [json!("windows"), json!(""), json!(null), json!(1), json!(["ios"])] {
        let refused = list(json!({
            "deviceId": DEVICE_ID, "name": "Phone",
            "createdAt": 1, "lastSeenAt": 2, "platform": platform
        }));
        assert_eq!(
            dispatch(&StubAuthority(refused), "mobileBridge.listDevices", &Value::Null)["ok"],
            json!(false),
            "{platform}"
        );
    }
    let user_agent = list(json!({
        "deviceId": DEVICE_ID, "name": "Phone", "createdAt": 1, "lastSeenAt": 2,
        "platform": "ios", "userAgent": "Codevalanche/1 CFNetwork/1494 Darwin/23.4.0"
    }));
    assert_eq!(
        dispatch(&StubAuthority(user_agent), "mobileBridge.listDevices", &Value::Null)["ok"],
        json!(false),
        "a raw User-Agent never reaches the renderer"
    );
}

#[test]
fn a_partial_revocation_keeps_saying_access_was_removed() {
    let partial = json!({
        "ok": false, "error": "push_token_store_unavailable",
        "accessRevoked": true, "deviceCount": 0
    });
    assert_eq!(
        dispatch(
            &StubAuthority(partial.clone()),
            "mobileBridge.revokeDevice",
            &json!({ "deviceId": DEVICE_ID })
        ),
        partial
    );
    let misleading = json!({
        "ok": false, "error": "push_token_store_unavailable",
        "accessRevoked": false, "deviceCount": 0
    });
    assert_eq!(
        dispatch(
            &StubAuthority(misleading),
            "mobileBridge.revokeDevice",
            &json!({ "deviceId": DEVICE_ID })
        )["ok"],
        json!(false)
    );
}

#[test]
fn an_ok_audit_read_may_not_admit_a_broken_chain() {
    let broken_but_ok = json!({ "ok": true, "entries": [], "total": 0, "chainValid": false });
    assert_eq!(
        dispatch(
            &StubAuthority(broken_but_ok),
            "mobileBridge.readAudit",
            &json!({ "limit": 10 })
        )["ok"],
        json!(false)
    );
    let honest_break = json!({
        "ok": false, "entries": [], "total": 3, "chainValid": false,
        "corruptIndex": 1, "error": "audit_chain_invalid"
    });
    assert_eq!(
        dispatch(
            &StubAuthority(honest_break.clone()),
            "mobileBridge.readAudit",
            &json!({ "limit": 10 })
        ),
        honest_break
    );
    assert!(validate_response(
        "mobileBridge.readAudit",
        &json!({ "ok": false, "error": "C:\\private\\audit.json" })
    )
    .is_err());
}

#[test]
fn a_healthy_audit_read_requires_genesis_and_continuous_links() {
    let first = json!({
        "schema": "codevalanche-mobile-bridge-audit-v1", "at": 1,
        "deviceId": DEVICE_ID, "routeId": "device-management",
        "outcome": "scopes_changed", "previousHash": null,
        "sha256": "a".repeat(64)
    });
    let second = json!({
        "schema": "codevalanche-mobile-bridge-audit-v1", "at": 2,
        "deviceId": DEVICE_ID, "routeId": "device-management",
        "outcome": "scopes_changed", "previousHash": "a".repeat(64),
        "sha256": "b".repeat(64)
    });
    let healthy = json!({
        "ok": true, "entries": [first.clone(), second.clone()],
        "total": 2, "chainValid": true
    });
    assert!(validate_response("mobileBridge.readAudit", &healthy).is_ok());

    for previous_hash in [Value::Null, json!(""), json!("c".repeat(64))] {
        let mut broken = second.clone();
        broken["previousHash"] = previous_hash;
        let response = json!({
            "ok": true, "entries": [first.clone(), broken],
            "total": 2, "chainValid": true
        });
        assert!(validate_response("mobileBridge.readAudit", &response).is_err());
    }

    let mut wrong_entry = first.clone();
    wrong_entry["previousHash"] = json!("a".repeat(64));
    let wrong_genesis = json!({
        "ok": true, "entries": [wrong_entry], "total": 1, "chainValid": true
    });
    assert!(validate_response("mobileBridge.readAudit", &wrong_genesis).is_err());
}

#[test]
fn a_pairing_qr_may_carry_the_connected_relay_route_in_the_phone_shape() {
    let pin = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
    let bridge_id = "0707070707070707";
    let nonce = "a".repeat(64);
    let envelope = |relay: Option<Value>| {
        let mut qr = json!({
            "v": 3, "bridgeId": bridge_id, "tls": {"spkiSha256": pin},
            "endpoints": ["https://192.168.1.10:7788"], "nonce": nonce,
            "code": "123456", "expiresAt": 1_800_000_000_000u64
        });
        if let Some(relay) = relay { qr["relay"] = relay; }
        json!({
            "ok": true, "code": "123456", "expiresAt": 1_800_000_000_000u64,
            "endpoints": ["https://192.168.1.10:7788"], "qrPayload": qr.to_string()
        })
    };
    let room = "R".repeat(43);
    let relay = json!({"v": 1, "url": format!("wss://relay.example/v1/companion-relay/{room}"),
        "roomId": room, "pairDeviceId": "pair_abc", "epoch": 1});
    assert!(validate_response("mobileBridge.openPairing", &envelope(None)).is_ok());
    assert!(validate_response("mobileBridge.openPairing", &envelope(Some(relay.clone()))).is_ok());
    let named = |name: Value| {
        let mut result = envelope(None);
        let mut qr: Value = serde_json::from_str(result["qrPayload"].as_str().unwrap()).unwrap();
        qr["hostName"] = name;
        result["qrPayload"] = json!(qr.to_string());
        result
    };
    assert!(validate_response("mobileBridge.openPairing", &named(json!("Studio-PC"))).is_ok());
    assert!(validate_response("mobileBridge.openPairing", &named(json!("x".repeat(64)))).is_ok());
    for bad in [json!(""), json!(7), json!("x".repeat(65)), json!("a\nb"), json!("a\u{202e}b"), json!(" pad"),
                json!("192.168.1.5"), json!("pc:7788"), json!("https://pc"), json!("a/b"), json!("a\\b"), json!("me@pc")] {
        assert!(validate_response("mobileBridge.openPairing", &named(bad)).is_err());
    }
    let mut wrong = Vec::new();
    for (key, bad) in [
        ("url", json!("wss://relay.example/v1/companion-relay/other")),
        ("url", json!(format!("https://relay.example/v1/companion-relay/{room}"))),
        ("url", json!(format!("wss://relay.example/v1/companion-relay/{room}?t=1"))),
        ("epoch", json!(0)),
        ("pairDeviceId", json!("bad id")),
        ("v", json!(2)),
        ("hostToken", json!("x")),
    ] {
        let mut hostile = relay.clone();
        hostile[key] = bad;
        wrong.push(hostile);
    }
    for hostile in wrong {
        assert!(validate_response("mobileBridge.openPairing", &envelope(Some(hostile))).is_err());
    }
}

#[test]
fn state_reports_connected_relay_and_refuses_invented_transports() {
    let state = json!({
        "ok": true, "status": "ready", "accessEnabled": true,
        "delegation": "local-owner", "port": 7788,
        "accessActivation": { "temporary": false, "expiresAt": null },
        "endpoints": ["https://192.168.1.10:7788"], "deviceCount": 1,
        "lastAuditAt": null, "transport": "lan_relay", "boundHost": "0.0.0.0",
        "pairing": "available"
    });
    assert!(validate_response("mobileBridge.getState", &state).is_ok());
    for invented in ["remote", "relay", "unconfigured", ""] {
        let mut hostile = state.clone();
        hostile["transport"] = json!(invented);
        assert!(validate_response("mobileBridge.getState", &hostile).is_err());
    }
}

#[test]
fn state_and_pairing_results_require_complete_https_only_envelopes() {
    let state = json!({
        "ok": true, "status": "ready", "accessEnabled": true,
        "delegation": "local-owner", "port": 7788,
        "accessActivation": { "temporary": false, "expiresAt": null },
        "endpoints": ["https://192.168.1.10:7788"], "deviceCount": 0,
        "lastAuditAt": null, "transport": "lan", "boundHost": "0.0.0.0",
        "pairing": "available"
    });
    assert!(validate_response("mobileBridge.getState", &state).is_ok());
    let mut insecure_state = state.clone();
    insecure_state["endpoints"] = json!(["http://192.168.1.10:7788"]);
    let mut loopback_pairing = state.clone();
    loopback_pairing["boundHost"] = json!("127.0.0.1");
    loopback_pairing["endpoints"] = json!([]);
    // The owner's decision and the delegation are required fields: a state
    // that omits either leaves the card guessing from `status` alone, which
    // is exactly the conflation this separation removes.
    let mut no_decision = state.clone();
    no_decision.as_object_mut().expect("state").remove("accessEnabled");
    let mut invented_delegation = state.clone();
    invented_delegation["delegation"] = json!("account");
    for hostile in [
        insecure_state,
        loopback_pairing,
        no_decision,
        invented_delegation,
        json!({ "status": "ready", "ok": true }),
    ] {
        assert!(
            validate_response("mobileBridge.getState", &hostile).is_err(),
            "accepted hostile state {hostile}"
        );
    }

    // A disabled bridge is not a failed one: `ok` stays true and no remedy
    // is presented. A blocked one is the reverse.
    let mut disabled = state.clone();
    disabled["status"] = json!("disabled");
    disabled["accessEnabled"] = json!(false);
    disabled["boundHost"] = json!("127.0.0.1");
    disabled["endpoints"] = json!([]);
    disabled["pairing"] = json!("requires_tls");
    assert!(validate_response("mobileBridge.getState", &disabled).is_ok());
    let mut disabled_with_error = disabled.clone();
    disabled_with_error["error"] = json!("port_in_use");
    assert!(validate_response("mobileBridge.getState", &disabled_with_error).is_err());

    let mut blocked = disabled.clone();
    blocked["status"] = json!("blocked");
    blocked["accessEnabled"] = json!(true);
    blocked["ok"] = json!(false);
    blocked["error"] = json!("port_in_use");
    assert!(validate_response("mobileBridge.getState", &blocked).is_ok());
    let mut blocked_claiming_ok = blocked.clone();
    blocked_claiming_ok["ok"] = json!(true);
    assert!(validate_response("mobileBridge.getState", &blocked_claiming_ok).is_err());

    let pairing = json!({
        "ok": true, "code": "004213", "expiresAt": 1_772_000_200_000_i64,
        "endpoints": ["https://192.168.1.10:7788"],
        "qrPayload": concat!(
            "{\"v\":3,\"bridgeId\":\"0000000000000000\",",
            "\"tls\":{\"spkiSha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\"},",
            "\"endpoints\":[\"https://192.168.1.10:7788\"],",
            "\"nonce\":\"0000000000000000000000000000000000000000000000000000000000000000\",",
            "\"code\":\"004213\",\"expiresAt\":1772000200000}"
        )
    });
    assert!(validate_response("mobileBridge.openPairing", &pairing).is_ok());
    let mut inconsistent = pairing.clone();
    inconsistent["qrPayload"] = json!(pairing["qrPayload"]
        .as_str()
        .expect("payload")
        .replace("0000000000000000", "ffffffffffffffff"));
    assert!(validate_response("mobileBridge.openPairing", &inconsistent).is_err());
    let insecure = json!({
        "ok": true, "code": "004213", "expiresAt": 1_772_000_200_000_i64,
        "endpoints": ["http://192.168.1.10:7788"], "qrPayload": "{\"v\":3}"
    });
    assert!(validate_response("mobileBridge.openPairing", &insecure).is_err());
}

/// The two access commands take NOTHING and answer a two-shape envelope.
///
/// A caller that could smuggle a field into `enable` would have a second
/// way to say what enabling means; an answer whose `accessEnabled` did not
/// match the direction asked for would leave the card and the transport
/// disagreeing about whether remote access is on.
#[test]
fn the_access_commands_take_nothing_and_must_state_the_decision_they_made() {
    for path in ["mobileBridge.enable", "mobileBridge.disable"] {
        // `noArgs` in desktop-host-bridge.js sends exactly `null`.
        assert!(validate_request(path, &Value::Null).is_ok(), "{path}");
        for hostile in [
            json!({}),
            json!({ "force": true }),
            json!({ "enabled": true }),
            json!(1),
        ] {
            assert!(
                validate_request(path, &hostile).is_err(),
                "{path} accepted {hostile}"
            );
        }
    }

    assert!(
        validate_response("mobileBridge.enable", &json!({ "ok": true, "accessEnabled": true }))
            .is_ok()
    );
    assert!(validate_response(
        "mobileBridge.disable",
        &json!({ "ok": true, "accessEnabled": false })
    )
    .is_ok());
    // An enable that reported the feature as off — or said nothing at all.
    assert!(validate_response(
        "mobileBridge.enable",
        &json!({ "ok": true, "accessEnabled": false })
    )
    .is_err());
    assert!(validate_response("mobileBridge.enable", &json!({ "ok": true })).is_err());
    assert!(validate_response(
        "mobileBridge.disable",
        &json!({ "ok": false, "error": "access_settings_persist_failed" })
    )
    .is_ok());
    assert!(validate_response(
        "mobileBridge.disable",
        &json!({ "ok": false, "error": "something_invented" })
    )
    .is_err());
}

#[test]
fn a_rename_reaches_the_registry_only_with_a_device_id_and_a_clean_name() {
    assert!(PATHS.contains(&"mobileBridge.renameDevice"));
    assert!(validate_request(
        "mobileBridge.renameDevice",
        &json!({ "deviceId": DEVICE_ID, "name": "Kitchen iPad" })
    )
    .is_ok());
    let emoji_limit = "\u{1F4F1}".repeat(32);
    assert!(validate_request(
        "mobileBridge.renameDevice",
        &json!({ "deviceId": DEVICE_ID, "name": emoji_limit })
    )
    .is_ok());
    for hostile in [
        json!({ "deviceId": DEVICE_ID, "name": "" }),
        json!({ "deviceId": DEVICE_ID, "name": "   " }),
        json!({ "deviceId": DEVICE_ID, "name": " padded " }),
        json!({ "deviceId": DEVICE_ID, "name": "a".repeat(65) }),
        json!({ "deviceId": DEVICE_ID, "name": "\u{1F4F1}".repeat(33) }),
        json!({ "deviceId": DEVICE_ID, "name": "tab\there" }),
        json!({ "deviceId": DEVICE_ID, "name": "nul\u{0}" }),
        json!({ "deviceId": DEVICE_ID, "name": "c1\u{85}" }),
        json!({ "deviceId": DEVICE_ID, "name": "rtl\u{202E}x" }),
        json!({ "deviceId": DEVICE_ID, "name": "iso\u{2066}x" }),
        json!({ "deviceId": DEVICE_ID, "name": 7 }),
        json!({ "deviceId": "dev_ZZZZ", "name": "fine" }),
        json!({ "deviceId": DEVICE_ID }),
        json!({ "deviceId": DEVICE_ID, "name": "fine", "extra": true }),
    ] {
        assert!(
            validate_request("mobileBridge.renameDevice", &hostile).is_err(),
            "accepted {hostile}"
        );
    }
    assert!(
        validate_response("mobileBridge.renameDevice", &json!({ "ok": true, "name": "Kitchen iPad" })).is_ok()
    );
    for error in [
        "unauthorized_sender",
        "bridge_not_ready",
        "device_id_invalid",
        "device_name_invalid",
        "device_not_found",
        "device_registry_rename_failed",
    ] {
        assert!(
            validate_response("mobileBridge.renameDevice", &json!({ "ok": false, "error": error })).is_ok(),
            "{error}"
        );
    }
    for hostile in [
        json!({ "ok": true }),
        json!({ "ok": true, "name": "" }),
        json!({ "ok": true, "name": "x", "secret": "deadbeef" }),
        json!({ "ok": false, "error": "something_invented" }),
    ] {
        assert!(
            validate_response("mobileBridge.renameDevice", &hostile).is_err(),
            "accepted {hostile}"
        );
    }
}

#[test]
fn revoking_every_device_takes_nothing_and_reports_counts_only() {
    assert!(PATHS.contains(&"mobileBridge.revokeAllDevices"));
    assert!(validate_request("mobileBridge.revokeAllDevices", &Value::Null).is_ok());
    assert!(validate_request("mobileBridge.revokeAllDevices", &json!({ "keep": DEVICE_ID })).is_err());
    assert!(validate_response(
        "mobileBridge.revokeAllDevices",
        &json!({ "ok": true, "deviceCount": 0, "revokedCount": 2, "pushTokensRemoved": 1 })
    )
    .is_ok());
    for error in ["unauthorized_sender", "bridge_not_ready", "device_registry_revoke_failed"] {
        assert!(validate_response(
            "mobileBridge.revokeAllDevices",
            &json!({ "ok": false, "error": error })
        )
        .is_ok());
    }
    for hostile in [
        json!({ "ok": true, "deviceCount": 0, "revokedCount": 2 }),
        json!({ "ok": true, "deviceCount": -1, "revokedCount": 2, "pushTokensRemoved": 0 }),
        json!({ "ok": true, "deviceCount": 0, "revokedCount": 2, "pushTokensRemoved": 0, "revokedDeviceIds": [] }),
        json!({ "ok": false, "error": "device_not_found" }),
    ] {
        assert!(
            validate_response("mobileBridge.revokeAllDevices", &hostile).is_err(),
            "accepted {hostile}"
        );
    }
}

#[test]
fn a_listed_device_accepts_only_a_known_kind() {
    for kind in ["phone", "browser", "pc"] {
        let listed = json!({ "ok": true, "devices": [{
            "deviceId": DEVICE_ID, "name": "Owner phone", "createdAt": 1, "lastSeenAt": 2, "deviceKind": kind
        }] });
        assert!(validate_response("mobileBridge.listDevices", &listed).is_ok(), "{kind}");
    }
    for kind in [json!("legacy"), json!("tablet"), json!(1)] {
        let listed = json!({ "ok": true, "devices": [{
            "deviceId": DEVICE_ID, "name": "Owner phone", "createdAt": 1, "lastSeenAt": 2, "deviceKind": kind
        }] });
        assert!(validate_response("mobileBridge.listDevices", &listed).is_err(), "{kind}");
    }
}
