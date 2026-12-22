use super::*;
use crate::commands::mobile_bridge::{dispatch, validate_response, MobileBridgeAuthority};

struct Shell<'a>(&'a MobileBridgeAuthorityImpl);

impl MobileBridgeAuthority for Shell<'_> {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        self.0.invoke(path, request)
    }
}

const STATE: &str = "mobileBridge.getState";

fn phone_choice(profile: &Path, on: bool) {
    std::fs::write(
        crate::feature_flags::feature_flags_path(profile),
        json!({"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":on}}).to_string(),
    ).unwrap();
}

#[test]
fn the_scoped_pc_read_is_refused_while_several_pcs_is_off() {
    let directory = tempfile::tempdir().unwrap();
    let profile = directory.path();
    let phone = inert_authority(profile);
    assert!(phone.core.config.mode == BridgeMode::Phone);
    assert_eq!(dispatch(&Shell(&phone), STATE, &json!({"scope":"local_pc"}))["error"], "feature_disabled");
    assert!(phone.host_lease().is_none());
    phone.shutdown();
}

/// Several PCs on, phone access off: the listener is on 127.0.0.1 and
/// advertises nothing; making a key puts it on the LAN (sockets stay on
/// loopback in tests) with the LAN addresses in the key.
#[test]
fn the_pc_listener_stays_on_this_computer_until_a_key_is_made() {
    let directory = tempfile::tempdir().unwrap();
    let profile = directory.path();
    let request = json!({"scope":"local_pc"});
    crate::feature_flags::test_seam::set_remote_pcs(profile, true);
    phone_choice(profile, false);
    let mut config = rust_host::shell_config(
        profile, "http://127.0.0.1:9".into(), "synthetic".into(), None,
        Some(test_tls_host(&test_app_root())),
    );
    assert!(config.mode == BridgeMode::Pcs);
    // The shell's own factory, without the public relay.
    config.in_process_host = Some(rust_host::rust_bridge_factory_with_kinds(
        Arc::new(rust_host::InProcessEngineFactory),
        None,
        Arc::new(codevalanche_phone_bridge::pairing::DeviceKinds { phones: false, pcs: true }),
    ));
    let port = free_port();
    let host = authority_for_test(config, port);
    *host.core.slot.lock().unwrap() = Slot::Disabled;
    host.core.access_enabled.store(false, Ordering::SeqCst);
    let shell = Shell(&host);
    for invalid in [json!({"scope":"other"}), json!({"scope":"local_pc","enable":true}), json!({})] {
        assert_eq!(dispatch(&shell, STATE, &invalid)["error"], "mobile_bridge_request_invalid");
    }
    assert_eq!(dispatch(&shell, "mobileBridge.enable", &request)["error"], "mobile_bridge_request_invalid");
    assert_eq!(dispatch(&shell, STATE, &request)["status"], "disabled");
    assert!(host.host_lease().is_none());
    assert_eq!(dispatch(&shell, "mobileBridge.enable", &Value::Null)["ok"], true);
    let deadline = Instant::now() + Duration::from_secs(30);
    let state = loop {
        let reply = dispatch(&shell, STATE, &request);
        if reply["status"] != "starting" || Instant::now() > deadline { break reply; }
        std::thread::sleep(Duration::from_millis(25));
    };
    assert_eq!(state["status"], "ready", "{state}");
    assert_eq!(state["transport"], "lan");
    assert_eq!(state["boundHost"], "127.0.0.1");
    assert_eq!(state["endpoints"], json!([]), "nothing advertised before a key");
    assert!(validate_response(STATE, &state).is_err(), "a phone read never sees the PC listener as a phone one");

    let pairing = dispatch(&shell, "mobileBridge.openPairing", &Value::Null);
    assert!(pairing["pairingKey"].is_string(), "pairing refusal: {pairing}");
    let qr: Value = serde_json::from_str(pairing["qrPayload"].as_str().unwrap()).unwrap();
    assert!(qr.get("relay").is_none());
    let open = dispatch(&shell, STATE, &request);
    assert_eq!(open["boundHost"], "0.0.0.0", "{open}");
    assert_eq!(open["endpoints"], pairing["endpoints"], "the key names the LAN addresses");
    // Tests advertise 127.0.0.1 as the "home network" (see `lan_runtime`).
    assert_eq!(pairing["endpoints"], json!([format!("https://127.0.0.1:{port}")]), "{pairing}");
    // The socket itself never left loopback in this test.
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_ok());
    host.shutdown();
    crate::feature_flags::test_seam::set_remote_pcs(profile, false);
}

#[test]
fn remote_pcs_scoped_state_refuses_mixed_replies() {
    struct Reply(Value);
    impl MobileBridgeAuthority for Reply {
        fn invoke(&self, _: &str, _: &Value) -> Value { self.0.clone() }
    }
    let local = json!({
        "ok": true, "status": "ready", "accessEnabled": true,
        "delegation": "local-owner", "port": 7788,
        "accessActivation": { "temporary": false, "expiresAt": null },
        "endpoints": [], "deviceCount": 0,
        "lastAuditAt": null, "transport": "lan", "boundHost": "127.0.0.1",
        "pairing": "available"
    });
    let mut lan = local.clone();
    lan["boundHost"] = json!("0.0.0.0");
    lan["endpoints"] = json!(["https://192.168.1.20:7788"]);
    let request = json!({"scope":"local_pc"});
    assert_eq!(dispatch(&Reply(local.clone()), STATE, &request)["status"], "ready");
    assert_eq!(dispatch(&Reply(lan.clone()), STATE, &request)["status"], "ready");
    for (base, field, bad) in [
        (&local, "boundHost", json!("127.0.0.2")), (&local, "boundHost", json!("::1")),
        (&local, "status", json!("unknown")), (&local, "pairing", json!("other")),
        (&local, "endpoints", json!(["https://127.0.0.1:7788"])),
        (&local, "endpoints", json!(["https://192.168.1.20:7788"])),
        (&lan, "endpoints", json!([])), (&lan, "pairing", json!("requires_tls")),
        (&lan, "endpoints", json!(["http://192.168.1.20:7788"])),
    ] {
        let mut wrong = base.clone();
        wrong[field] = bad;
        assert_eq!(dispatch(&Reply(wrong), STATE, &request)["error"], "mobile_bridge_result_invalid", "{field}");
    }
}
