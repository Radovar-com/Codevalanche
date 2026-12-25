//! The runtime the shell drives: ports desktop/bridge/__tests__/shell-host.test.mjs,
//! host-lifecycle.test.mjs and n10-start-binds-loopback.test.mjs (each test is
//! named after the Node test it ports).

mod listener_support;

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use codevalanche_phone_bridge::listener::*;
use listener_support::*;
use serde_json::{json, Value};
use tokio::sync::Notify;

// Every runtime here decides the LAN as production does but binds its
// sockets on 127.0.0.1: a test never listens on the network.
fn runtime_with(components: Arc<StubComponents>) -> BridgeRuntime {
    BridgeRuntime::new(components, lan_interfaces()).lan_sockets_on_loopback_for_tests()
}

fn blocking_host(components: Arc<dyn BridgeComponents>) -> BlockingBridgeRuntime {
    BlockingBridgeRuntime::from_runtime(BridgeRuntime::new(components, lan_interfaces()).lan_sockets_on_loopback_for_tests()).unwrap()
}

fn start_params(profile: &std::path::Path, port: u16) -> Value {
    json!({
        "target": "http://127.0.0.1:9",
        "launchToken": "test-launch-token",
        "registryPath": profile.join("mobile-bridge").join("devices.json").to_string_lossy(),
        "port": port,
    })
}

// ── shell-host.test.mjs: "the shell's mobile bridge host" ────────────────────

#[tokio::test]
async fn answers_the_closed_state_envelope_before_anything_is_started() {
    let runtime = runtime_with(Arc::default());
    let state = runtime.dispatch("getState", json!({})).await;
    assert_state_envelope(&state, "before start");
    assert_eq!(state["status"], "stopped");
    assert_eq!(state["port"], 7788);
}

#[tokio::test]
async fn refuses_an_incomplete_configuration_by_name_instead_of_binding_something() {
    let profile = tempfile::tempdir().unwrap();
    let runtime = runtime_with(Arc::default());
    let state = runtime
        .dispatch("start", json!({ "registryPath": profile.path().join("devices.json").to_string_lossy(), "port": 45611 }))
        .await;
    assert_state_envelope(&state, "start with no target");
    assert_eq!(state["status"], "error");
    assert_eq!(state["error"], "invalid_configuration");
    assert!(runtime.local_addr().is_none());
    // Out of range ports are refused the same way (configuredPort < 1 || > 65535).
    for port in [json!(0), json!(70000), json!(-1)] {
        let mut params = start_params(profile.path(), 1);
        params["port"] = port.clone();
        assert_eq!(
            runtime.start(params).await["error"],
            "invalid_configuration",
            "port {port}"
        );
    }
}

#[tokio::test]
async fn keeps_a_bridge_with_no_identity_on_loopback_and_refuses_to_pair_it() {
    let profile = tempfile::tempdir().unwrap();
    let runtime = runtime_with(Arc::default());
    let state = runtime
        .dispatch("start", start_params(profile.path(), reserve_port()))
        .await;
    assert_state_envelope(&state, "start without TLS");
    assert_eq!(state["status"], "ready");
    assert_eq!(state["boundHost"], "127.0.0.1");
    // The socket itself, not only the reported host: no TLS, no network.
    let bound = runtime.local_addr().expect("listening");
    assert!(bound.ip().is_loopback(), "without TLS the bridge bound {bound}");
    assert_eq!(state["pairing"], "requires_tls");
    assert_eq!(
        state["endpoints"],
        json!([]),
        "a bridge nobody can pair with advertised an address"
    );
    let addr = runtime.local_addr().unwrap();
    assert!(addr.ip().is_loopback(), "bound {addr}, not loopback");
    // The handler is reachable on loopback, in the clear.
    assert_eq!(
        send(addr, false, "GET", "/health", b"")
            .await
            .unwrap()
            .status,
        200
    );
    let paired = runtime.dispatch("openPairing", json!({})).await;
    assert_eq!(
        paired,
        json!({ "ok": false, "error": "lan_pairing_requires_tls" })
    );
    runtime.stop().await;
}

#[tokio::test]
async fn the_retired_write_switch_and_scope_grants_are_unknown_methods() {
    let runtime = runtime_with(Arc::default());
    for method in ["setWrites", "setScopes"] {
        let answer = runtime
            .dispatch(
                method,
                json!({ "enabled": true, "deviceId": "dev_x", "scopes": ["mirror"] }),
            )
            .await;
        assert_eq!(
            answer,
            json!({ "ok": false, "error": "mobile_bridge_request_invalid" }),
            "{method} still answers"
        );
    }
}

#[tokio::test]
async fn answers_an_unknown_method_rather_than_dying_on_it() {
    let profile = tempfile::tempdir().unwrap();
    let runtime = runtime_with(Arc::default());
    runtime
        .start(start_params(profile.path(), reserve_port()))
        .await;
    let answer = runtime.dispatch("nonsense", json!({})).await;
    assert_eq!(
        answer,
        json!({ "ok": false, "error": "mobile_bridge_request_invalid" })
    );
    assert_eq!(
        runtime.get_state()["status"],
        "ready",
        "the host died on an unknown method"
    );
    runtime.stop().await;
}

// ── shell-host.test.mjs: standalone cases ────────────────────────────────────

#[tokio::test]
async fn manages_the_device_registry_without_ever_binding_a_socket() {
    let profile = tempfile::tempdir().unwrap();
    let components = Arc::new(StubComponents {
        push: Some(Arc::default()),
        ..StubComponents::default()
    });
    let runtime = runtime_with(Arc::clone(&components));
    let registry_path = profile.path().join("mobile-bridge").join("devices.json");
    let opened = runtime
        .dispatch(
            "openRegistry",
            json!({ "registryPath": registry_path.to_string_lossy() }),
        )
        .await;
    assert_state_envelope(&opened, "openRegistry");
    assert_eq!(
        opened["status"], "stopped",
        "the registry mode advertised a transport"
    );
    assert_eq!(opened["boundHost"], "127.0.0.1");
    assert_eq!(opened["endpoints"], json!([]));
    assert!(
        runtime.local_addr().is_none(),
        "the registry mode bound a socket"
    );
    assert_eq!(
        components.composed.load(Ordering::SeqCst),
        0,
        "a transport composition ran"
    );

    assert_eq!(
        runtime.dispatch("listDevices", json!({})).await,
        json!({ "ok": true, "devices": [] })
    );
    let missing = runtime
        .dispatch(
            "revokeDevice",
            json!({ "deviceId": "dev_0123456789abcdef" }),
        )
        .await;
    assert_eq!(missing["ok"], true);
    assert_eq!(missing["accessAlreadyRevoked"], true);
    let audit = runtime.dispatch("readAudit", json!({ "limit": 10 })).await;
    assert_eq!(
        audit["ok"], true,
        "the audit chain was unreachable with the transport off"
    );
    assert_eq!(audit["limit"], 10);
    // A second openRegistry while one is held is a no-op, not a second writer.
    assert_eq!(
        runtime
            .dispatch("openRegistry", json!({ "registryPath": "elsewhere" }))
            .await["status"],
        "stopped"
    );
}

#[tokio::test]
async fn open_registry_without_a_path_is_an_invalid_configuration() {
    let runtime = runtime_with(Arc::default());
    let state = runtime.dispatch("openRegistry", json!({})).await;
    assert_eq!(state["error"], "invalid_configuration");
}

#[tokio::test]
async fn never_serializes_a_certificate_or_private_key_path_when_tls_material_cannot_be_read() {
    let profile = tempfile::tempdir().unwrap();
    let marker = "PRIVATE_KEY_PATH_MUST_NOT_CROSS";
    let runtime = runtime_with(Arc::default());
    let mut params = start_params(profile.path(), reserve_port());
    params["tls"] = json!({
        "certPemPath": profile.path().join(marker).join("certificate.pem").to_string_lossy(),
        "keyPemPath": profile.path().join(marker).join("private-key.pem").to_string_lossy(),
        "spkiSha256": format!("{}=", "A".repeat(43)),
    });
    let state = runtime.start(params).await;
    assert_state_envelope(&state, "unreadable TLS");
    assert_eq!(state["status"], "error");
    assert_eq!(state["error"], "unknown");
    assert_eq!(state["errorDetail"], "bridge_tls_material_unreadable");
    assert!(
        !state.to_string().contains(marker),
        "a TLS filesystem path crossed the host contract"
    );
    // Fail-closed: told to serve TLS, it opened no plaintext socket instead.
    assert!(runtime.local_addr().is_none());
}

#[tokio::test]
async fn recovers_after_a_transient_port_conflict_without_an_application_restart() {
    let profile = tempfile::tempdir().unwrap();
    let blocker = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = blocker.local_addr().unwrap().port();
    let runtime = runtime_with(Arc::default());
    let refused = runtime.start(start_params(profile.path(), port)).await;
    assert_state_envelope(&refused, "port in use");
    assert_eq!(refused["status"], "error");
    assert_eq!(refused["error"], "port_in_use");
    drop(blocker);
    let recovered = runtime.start(start_params(profile.path(), port)).await;
    assert_eq!(recovered["status"], "ready");
    assert_eq!(recovered["boundHost"], "127.0.0.1");
    assert_eq!(recovered["endpoints"], json!([]));
    assert!(recovered.get("error").is_none());
    runtime.stop().await;
}

#[tokio::test]
async fn recovers_after_transient_certificate_read_failure_and_restores_https_pairing() {
    let profile = tempfile::tempdir().unwrap();
    let runtime = runtime_with(Arc::default());
    let port = reserve_port();
    let mut params = start_params(profile.path(), port);
    params["tls"] = json!({
        "certPemPath": profile.path().join("missing-cert.pem").to_string_lossy(),
        "keyPemPath": profile.path().join("missing-key.pem").to_string_lossy(),
        "spkiSha256": format!("{}=", "A".repeat(43)),
    });
    let refused = runtime.start(params.clone()).await;
    assert_eq!(refused["status"], "error");
    assert_eq!(refused["errorDetail"], "bridge_tls_material_unreadable");
    params["tls"] = mint(profile.path()).material;
    let recovered = runtime.start(params).await;
    assert_state_envelope(&recovered, "recovered TLS");
    assert_eq!(recovered["status"], "ready");
    assert_eq!(recovered["boundHost"], "0.0.0.0");
    assert!(recovered["endpoints"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| entry.as_str().unwrap().starts_with("https://")));
    runtime.stop().await;
}

// ── shell-host.test.mjs: "the LAN pairing chain, end to end" (listener half) ─

#[tokio::test]
async fn binds_the_lan_and_advertises_https_once_an_identity_exists() {
    let profile = tempfile::tempdir().unwrap();
    let minted = mint(profile.path());
    let components = Arc::new(StubComponents::default());
    let runtime = runtime_with(Arc::clone(&components));
    let port = reserve_port();
    let mut params = start_params(profile.path(), port);
    params["tls"] = minted.material.clone();
    let state = runtime.start(params).await;
    assert_state_envelope(&state, "start with TLS");
    assert_eq!(state["status"], "ready");
    assert_eq!(state["boundHost"], "0.0.0.0");
    assert_eq!(state["pairing"], "available");
    // Link-local and loopback are never advertised; https only.
    assert_eq!(
        state["endpoints"],
        json!([format!("https://192.168.1.20:{port}")])
    );
    // The LAN is decided above (boundHost 0.0.0.0, LAN endpoints); the test
    // socket itself is on loopback, so nothing listens on the network.
    let addr = runtime.local_addr().unwrap();
    assert!(addr.ip().is_loopback(), "bound {addr}: tests keep sockets on loopback");
    // The routes were told the pin; the socket serves the stored certificate.
    assert_eq!(
        components.seen_spki.lock().unwrap().as_deref(),
        Some(minted.spki.as_str())
    );
    let local = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let reply = send(local, true, "GET", "/health", b"").await.unwrap();
    assert_eq!(reply.status, 200);
    assert_eq!(
        reply.served_certificate.as_deref(),
        Some(minted.cert_der.as_slice())
    );
    assert_eq!(runtime.stop().await, json!({ "ok": true, "stopped": true }));
    assert!(!can_connect(local).await, "bridge port survived host stop");
}

#[tokio::test]
async fn mints_a_pairing_envelope_from_the_window_the_verifier_checks() {
    let profile = tempfile::tempdir().unwrap();
    let minted = mint(profile.path());
    let components = Arc::new(StubComponents::default());
    let runtime = runtime_with(Arc::clone(&components));
    let port = reserve_port();
    let mut params = start_params(profile.path(), port);
    params["tls"] = minted.material.clone();
    runtime.start(params).await;
    let paired = runtime.dispatch("openPairing", json!({})).await;
    assert_eq!(paired["ok"], true);
    assert_eq!(paired["code"], "123456");
    assert_eq!(paired["expiresAt"], 1_900_000_000_000u64);
    assert_eq!(
        paired["endpoints"],
        json!([format!("https://192.168.1.20:{port}")])
    );
    let envelope: Value = serde_json::from_str(paired["qrPayload"].as_str().unwrap()).unwrap();
    assert_eq!(
        envelope["spkiSha256"],
        minted.spki.as_str(),
        "the QR pin is not the served identity's"
    );
    assert_eq!(
        envelope["nonce"],
        components.registry.pending_nonce().unwrap().as_str()
    );
    assert!(envelope.get("relay").is_none(), "no relay, no relay route");
    // Stop closes the pairing window with the transport.
    runtime.stop().await;
    assert_eq!(components.registry.pending_nonce(), None);
    assert_eq!(
        runtime.dispatch("openPairing", json!({})).await,
        json!({ "ok": false, "error": "bridge_not_ready" })
    );
}

#[tokio::test]
async fn refuses_to_pair_when_no_lan_address_exists() {
    let profile = tempfile::tempdir().unwrap();
    let components = Arc::new(StubComponents::default());
    let runtime = BridgeRuntime::new(
        Arc::clone(&components) as Arc<dyn BridgeComponents>,
        Arc::new(FixedInterfaces(vec![])),
    )
    .lan_sockets_on_loopback_for_tests();
    let mut params = start_params(profile.path(), reserve_port());
    params["tls"] = mint(profile.path()).material;
    runtime.start(params).await;
    assert_eq!(
        runtime.dispatch("openPairing", json!({})).await,
        json!({ "ok": false, "error": "lan_pairing_no_network" })
    );
    assert_eq!(
        components.registry.pending_nonce(),
        None,
        "a refused pairing opened a window"
    );
    runtime.stop().await;
}

#[tokio::test]
async fn reports_lan_relay_only_while_the_relay_is_connected_and_adds_its_route_to_the_qr() {
    let profile = tempfile::tempdir().unwrap();
    let relay = Arc::new(StubRelay::default());
    let components = Arc::new(StubComponents {
        relay: Some(Arc::clone(&relay)),
        ..StubComponents::default()
    });
    let runtime = runtime_with(Arc::clone(&components));
    let mut params = start_params(profile.path(), reserve_port());
    params["tls"] = mint(profile.path()).material;
    runtime.start(params).await;
    let paired = runtime.open_pairing().await;
    let envelope: Value = serde_json::from_str(paired["qrPayload"].as_str().unwrap()).unwrap();
    assert_eq!(
        envelope["relay"]["pairDeviceId"],
        format!("pair-{}", envelope["nonce"].as_str().unwrap())
    );
    let state = runtime.get_state();
    assert_state_envelope(&state, "relay connected");
    assert_eq!(state["transport"], "lan_relay");
    runtime.stop().await;
    assert!(
        relay.stopped.load(Ordering::SeqCst),
        "the relay outlived the bridge"
    );
    assert_eq!(runtime.get_state()["transport"], "lan");
}

#[tokio::test]
async fn a_relay_that_fails_to_start_leaves_the_lan_as_it_was() {
    let profile = tempfile::tempdir().unwrap();
    let relay = Arc::new(StubRelay::default());
    relay.fail_start.store(true, Ordering::SeqCst);
    let components = Arc::new(StubComponents {
        relay: Some(Arc::clone(&relay)),
        ..StubComponents::default()
    });
    let runtime = runtime_with(Arc::clone(&components));
    let mut params = start_params(profile.path(), reserve_port());
    params["tls"] = mint(profile.path()).material;
    assert_eq!(runtime.start(params).await["status"], "ready");
    let paired = runtime.open_pairing().await;
    assert_eq!(paired["ok"], true);
    let envelope: Value = serde_json::from_str(paired["qrPayload"].as_str().unwrap()).unwrap();
    assert!(envelope.get("relay").is_none());
    assert_eq!(runtime.get_state()["transport"], "lan");
    assert!(relay.stopped.load(Ordering::SeqCst));
    runtime.stop().await;
}

#[tokio::test]
async fn makes_a_revocation_drop_the_push_token_with_the_access() {
    let profile = tempfile::tempdir().unwrap();
    let push = Arc::new(StubPush::default());
    push.tokens
        .lock()
        .unwrap()
        .push("dev_0123456789abcdef".into());
    let components = Arc::new(StubComponents {
        push: Some(Arc::clone(&push)),
        ..StubComponents::default()
    });
    components
        .registry
        .devices
        .lock()
        .unwrap()
        .push(json!({ "deviceId": "dev_0123456789abcdef", "name": "Phone" }));
    let runtime = runtime_with(Arc::clone(&components));
    runtime
        .start(start_params(profile.path(), reserve_port()))
        .await;
    assert_eq!(runtime.get_state()["deviceCount"], 1);
    assert_eq!(
        runtime.dispatch("revokeDevice", json!({})).await,
        json!({ "ok": false, "error": "device_id_invalid" })
    );
    let revoked = runtime
        .dispatch(
            "revokeDevice",
            json!({ "deviceId": "dev_0123456789abcdef" }),
        )
        .await;
    assert_eq!(
        revoked,
        json!({ "ok": true, "deviceCount": 0, "pushTokenRemoved": true })
    );
    let again = runtime
        .dispatch(
            "revokeDevice",
            json!({ "deviceId": "dev_0123456789abcdef" }),
        )
        .await;
    assert_eq!(
        again,
        json!({ "ok": true, "deviceCount": 0, "accessAlreadyRevoked": true, "pushTokenRemoved": false })
    );
    assert_eq!(
        runtime
            .dispatch("notifyPhones", json!({ "kind": "run_completed" }))
            .await["devices"],
        0
    );
    runtime.stop().await;
}

/// The access is gone but the phone's push token is still on disk: the owner
/// is told, with the same answer when it is asked again, until it is deleted.
#[tokio::test]
async fn a_push_token_that_could_not_be_deleted_is_not_reported_as_a_clean_revocation() {
    let profile = tempfile::tempdir().unwrap();
    let push = Arc::new(StubPush::default());
    push.tokens.lock().unwrap().push("dev_0123456789abcdef".into());
    push.fail_revoke.store(true, Ordering::SeqCst);
    let components = Arc::new(StubComponents { push: Some(Arc::clone(&push)), ..StubComponents::default() });
    components.registry.devices.lock().unwrap().push(json!({ "deviceId": "dev_0123456789abcdef", "name": "Phone" }));
    let runtime = runtime_with(Arc::clone(&components));
    runtime.start(start_params(profile.path(), reserve_port())).await;
    let params = json!({ "deviceId": "dev_0123456789abcdef" });
    let left = json!({ "ok": false, "error": "push_token_revoke_failed", "accessRevoked": true, "deviceCount": 0 });
    assert_eq!(runtime.dispatch("revokeDevice", params.clone()).await, left);
    assert_eq!(runtime.get_state()["deviceCount"], 0, "the access itself is revoked");
    assert_eq!(runtime.dispatch("revokeDevice", params.clone()).await, left);
    let told = runtime.dispatch("notifyPhones", json!({ "kind": "run_completed" })).await;
    assert_eq!(told["devices"], 0, "a removed phone is never notified, even while its token is still here");
    push.fail_revoke.store(false, Ordering::SeqCst);
    assert_eq!(
        runtime.dispatch("revokeDevice", params).await,
        json!({ "ok": true, "deviceCount": 0, "accessAlreadyRevoked": true, "pushTokenRemoved": true })
    );
    runtime.stop().await;
}

#[tokio::test]
async fn without_a_push_store_notify_answers_by_name() {
    let runtime = runtime_with(Arc::default());
    assert_eq!(
        runtime.dispatch("notifyPhones", json!({})).await,
        json!({ "ok": false, "error": "push_token_store_unavailable" })
    );
    assert_eq!(
        runtime.dispatch("listDevices", json!({})).await,
        json!({ "ok": false, "error": "bridge_not_ready" })
    );
    assert_eq!(
        runtime.dispatch("readAudit", json!({})).await,
        json!({ "ok": false, "error": "bridge_not_ready" })
    );
}

#[tokio::test]
async fn a_hydrate_failure_is_registry_unreadable_and_binds_nothing() {
    let profile = tempfile::tempdir().unwrap();
    let components = Arc::new(StubComponents::default());
    components
        .registry
        .fail_hydrate
        .store(true, Ordering::SeqCst);
    let runtime = runtime_with(Arc::clone(&components));
    let port = reserve_port();
    let state = runtime.start(start_params(profile.path(), port)).await;
    assert_eq!(
        (state["status"].as_str(), state["error"].as_str()),
        (Some("error"), Some("registry_unreadable"))
    );
    assert!(!can_connect(std::net::SocketAddr::from(([127, 0, 0, 1], port))).await);
}

#[tokio::test]
async fn a_composition_failure_reports_only_a_closed_detail() {
    let profile = tempfile::tempdir().unwrap();
    let components = Arc::new(StubComponents::default());
    *components.compose_error.lock().unwrap() = Some("C:\\secret\\path exploded");
    let runtime = runtime_with(Arc::clone(&components));
    let state = runtime
        .start(start_params(profile.path(), reserve_port()))
        .await;
    assert_eq!(state["error"], "unknown");
    assert_eq!(state["errorDetail"], "bridge_start_failed");
    assert!(!state.to_string().contains("secret"));
}

// ── supervision ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn start_while_ready_is_idempotent_and_stop_twice_reports_nothing_to_stop() {
    let profile = tempfile::tempdir().unwrap();
    let components = Arc::new(StubComponents::default());
    let runtime = runtime_with(Arc::clone(&components));
    let params = start_params(profile.path(), reserve_port());
    let first = runtime.start(params.clone()).await;
    let second = runtime.start(params).await;
    assert_eq!(first, second);
    assert_eq!(
        components.composed.load(Ordering::SeqCst),
        1,
        "a second start composed a second bridge"
    );
    assert_eq!(runtime.stop().await, json!({ "ok": true, "stopped": true }));
    assert_eq!(
        runtime.stop().await,
        json!({ "ok": true, "stopped": false })
    );
    assert_eq!(runtime.get_state()["status"], "stopped");
}

#[tokio::test]
async fn a_stop_that_overtakes_a_start_leaves_no_socket_behind() {
    let profile = tempfile::tempdir().unwrap();
    let components = Arc::new(StubComponents::default());
    let gate = Arc::new(Notify::new());
    *components.registry.hold_hydrate.lock().unwrap() = Some(Arc::clone(&gate));
    let runtime = Arc::new(runtime_with(Arc::clone(&components)));
    let port = reserve_port();
    let starting = {
        let runtime = Arc::clone(&runtime);
        let params = start_params(profile.path(), port);
        tokio::spawn(async move { runtime.start(params).await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(runtime.get_state()["status"], "starting");
    runtime.stop().await;
    gate.notify_one();
    let state = starting.await.unwrap();
    assert_eq!(
        state["status"], "stopped",
        "an overtaken start installed itself"
    );
    assert!(runtime.local_addr().is_none());
    assert!(
        !can_connect(std::net::SocketAddr::from(([127, 0, 0, 1], port))).await,
        "an overtaken start left a socket"
    );
}

#[tokio::test]
async fn restart_brings_the_same_transport_back_on_the_same_port() {
    let profile = tempfile::tempdir().unwrap();
    let runtime = runtime_with(Arc::default());
    let port = reserve_port();
    runtime.start(start_params(profile.path(), port)).await;
    let restarted = runtime.restart().await;
    assert_eq!(restarted["status"], "ready");
    assert_eq!(restarted["port"], port);
    assert_eq!(
        send(runtime.local_addr().unwrap(), false, "GET", "/health", b"")
            .await
            .unwrap()
            .status,
        200
    );
    runtime.stop().await;
    let never_started = runtime_with(Arc::default());
    assert_eq!(
        never_started.restart().await["error"],
        "invalid_configuration"
    );
}

/// host-lifecycle.test.mjs: "real host drains … on stop followed by EOF / EOF
/// with live listener". The shell's thread calls, then goes away; the
/// listener must not survive either way.
#[test]
fn the_blocking_runtime_answers_from_plain_threads_and_closes_on_eof() {
    for explicit_stop in [true, false] {
        let profile = tempfile::tempdir().unwrap();
        let host =
            blocking_host(Arc::new(StubComponents::default()));
        let port = reserve_port();
        let state = host
            .call(
                "start",
                start_params(profile.path(), port),
                Duration::from_secs(10),
            )
            .unwrap();
        assert_eq!(state["status"], "ready");
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        assert!(std::net::TcpStream::connect(addr).is_ok());
        if explicit_stop {
            assert_eq!(
                host.call("stop", json!({}), Duration::from_secs(5))
                    .unwrap(),
                json!({ "ok": true, "stopped": true })
            );
        }
        drop(host);
        assert!(
            std::net::TcpStream::connect(addr).is_err(),
            "listener survived EOF (explicit stop: {explicit_stop})"
        );
    }
}

#[test]
fn a_blocking_call_past_its_deadline_is_host_timeout() {
    let profile = tempfile::tempdir().unwrap();
    let components = Arc::new(StubComponents::default());
    let gate = Arc::new(Notify::new());
    *components.registry.hold_hydrate.lock().unwrap() = Some(Arc::clone(&gate));
    let host = blocking_host(components);
    let error = host
        .call(
            "start",
            start_params(profile.path(), reserve_port()),
            Duration::from_millis(100),
        )
        .unwrap_err();
    assert_eq!(error.code(), "host_timeout");
    gate.notify_one();
    host.shutdown();
}

// ── resolveLanEndpoints (host.mjs) ───────────────────────────────────────────

fn iface(name: &str, address: &str, internal: bool) -> InterfaceAddress {
    InterfaceAddress { name: name.into(), address: address.parse().unwrap(), internal }
}

#[test]
fn lan_endpoints_skip_loopback_and_link_local_and_put_the_home_address_first() {
    let interfaces = FixedInterfaces(vec![
        iface("Wi-Fi", "192.168.1.9", false),
        iface("Ethernet", "10.0.0.5", false),
        iface("Ethernet 2", "169.254.3.3", false),
        iface("Loopback Pseudo-Interface 1", "127.0.0.1", true),
        iface("Wi-Fi", "192.168.1.9", false),
        iface("Wi-Fi 2", "192.168.1.10", false),
        iface("Unplugged", "0.0.0.0", false),
    ]);
    assert_eq!(
        lan_endpoints(&interfaces, 7788),
        vec!["https://192.168.1.10:7788", "https://192.168.1.9:7788", "https://10.0.0.5:7788"],
    );
}

/// The probe on this PC (17 Dec 2026) put the WSL adapter first: the listener
/// sorted as text and never knew adapter names, so the phone's 1.5 s
/// "home first" try went to an address it cannot reach.
#[test]
fn the_listener_puts_the_home_wi_fi_before_the_wsl_hyper_v_adapter() {
    let interfaces = FixedInterfaces(vec![
        iface("vEthernet (WSL (Hyper-V firewall))", "172.25.16.1", false),
        iface("Wi-Fi", "192.168.100.72", false),
    ]);
    assert_eq!(
        lan_endpoints(&interfaces, 64052),
        vec!["https://192.168.100.72:64052", "https://172.25.16.1:64052"],
    );
    // The same answer the QR builder gets from the one resolver.
    assert_eq!(lan_endpoints(&interfaces, 1), resolve_lan_endpoints(&interfaces.0, 1));
}

#[test]
fn the_system_interfaces_carry_adapter_names() {
    for entry in SystemInterfaces.ipv4_addresses().iter().filter(|entry| !entry.internal) {
        assert!(!entry.name.trim().is_empty(), "{entry:?}");
    }
}

#[test]
fn the_system_interfaces_never_list_loopback_as_lan() {
    for endpoint in lan_endpoints(&SystemInterfaces, 7788) {
        assert!(endpoint.starts_with("https://"));
        assert!(
            !endpoint.starts_with("https://127.") && !endpoint.starts_with("https://169.254."),
            "{endpoint}"
        );
    }
}

// ── n10-start-binds-loopback.test.mjs (start.mjs, the operator launcher) ─────

#[test]
fn n10_start_with_nothing_set_listens_only_on_127_0_0_1() {
    assert_eq!(operator_bind_host(None, false).unwrap(), "127.0.0.1");
    assert_eq!(operator_bind_host(Some(""), false).unwrap(), "127.0.0.1");
    assert_eq!(bind_host_for(false), "127.0.0.1");
}

#[test]
fn n10_without_tls_a_network_address_is_refused_and_nothing_listens() {
    for address in ["0.0.0.0", "192.168.1.20", "::"] {
        assert_eq!(
            operator_bind_host(Some(address), false),
            Err("bridge_lan_requires_tls"),
            "{address}"
        );
    }
    assert_eq!(
        operator_bind_host(Some("127.0.0.2"), false).unwrap(),
        "127.0.0.2"
    );
    assert_eq!(
        operator_bind_host(Some("localhost"), false).unwrap(),
        "localhost"
    );
}

#[test]
fn n10_with_tls_configured_it_goes_to_the_network_only_on_https() {
    assert_eq!(operator_bind_host(None, true).unwrap(), "0.0.0.0");
    assert_eq!(bind_host_for(true), "0.0.0.0");
}

// ── GET /health: the phone's "home first, then relay" probe ──────────────────

/// bridge.test.mjs "Health is open — it proves the bridge is up without
/// revealing anything" + Lot G3 (no `host`, no `pairedDevices`), over the
/// pinned TLS listener. The phone uses the LAN only if this answers within
/// 1.5 s, so it must be unsigned and fast: no signature, no engine round trip.
#[tokio::test]
async fn health_answers_unsigned_fast_over_pinned_tls_and_leaks_nothing() {
    let profile = tempfile::tempdir().unwrap();
    let minted = mint(profile.path());
    let components = Arc::new(StubComponents::default());
    let runtime = runtime_with(Arc::clone(&components));
    let port = reserve_port();
    let mut params = start_params(profile.path(), port);
    // The engine target is a dead port: /health must not touch it.
    params["target"] = json!("http://127.0.0.1:1");
    params["tls"] = minted.material.clone();
    assert_eq!(runtime.start(params).await["status"], "ready");
    let local = std::net::SocketAddr::from(([127, 0, 0, 1], port));

    // Warm-up excluded nothing: every probe is a fresh connection + handshake,
    // as the phone does it, and carries no credential header at all.
    for _ in 0..3 {
        let began = std::time::Instant::now();
        let reply = send(local, true, "GET", "/health", b"").await.unwrap();
        let took = began.elapsed();
        assert!(
            took < Duration::from_millis(200),
            "/health took {took:?} on loopback"
        );
        assert_eq!(reply.status, 200);
        assert_eq!(
            reply.served_certificate.as_deref(),
            Some(minted.cert_der.as_slice()),
            "not the pinned identity"
        );
        let body: Value = serde_json::from_str(&reply.text).unwrap();
        // Exactly the Node /health fields, nothing about the desktop or its phones.
        assert_eq!(
            body,
            json!({ "ok": true, "service": "codevalanche-bridge", "readOnly": false, "writes": true, "pairingOpen": false })
        );
        assert_eq!(reply.headers["cache-control"], "no-store");
    }
    // pairingOpen follows the window; still nothing else.
    assert_eq!(runtime.open_pairing().await["ok"], true);
    let open = send(local, true, "GET", "/health?x=1", b"").await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&open.text).unwrap()["pairingOpen"],
        true
    );
    // Only GET /health is the open door; anything else goes to the routes.
    let other = send(local, true, "POST", "/health", b"{}").await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&other.text).unwrap()["path"],
        "/health"
    );
    // No registry write: the device list is untouched.
    assert_eq!(components.registry.device_count(), 0);
    runtime.stop().await;
}

#[tokio::test]
async fn health_is_answered_by_the_listener_before_the_routes() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = Arc::clone(&calls);
    let routes: Arc<dyn BridgeHandler> = Arc::new(move |_request: BridgeRequest| {
        seen.fetch_add(1, Ordering::SeqCst);
        async move {
            json_response(
                hyper::StatusCode::UNAUTHORIZED,
                &json!({ "ok": false, "error": "unauthorized" }),
            )
        }
    });
    let handler: Arc<dyn BridgeHandler> = Arc::new(WithHealth::new(Arc::new(|| false), routes));
    let listener = bind(
        ListenerConfig {
            host: std::net::IpAddr::from([127, 0, 0, 1]),
            port: 0,
            tls: None,
            limits: ListenerLimits::default(),
        },
        handler,
    )
    .await
    .unwrap();
    let health = send(listener.local_addr(), false, "GET", "/health", b"")
        .await
        .unwrap();
    assert_eq!(health.status, 200);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        0,
        "the routes (signature check) saw /health"
    );
    let signed = send(listener.local_addr(), false, "GET", "/mirror/runs", b"")
        .await
        .unwrap();
    assert_eq!(signed.status, 401);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    listener.stop().await;
}

/// The shell's kill handle: stops the transport from another thread.
#[test]
fn the_kill_switch_closes_the_port_from_another_thread() {
    let profile = tempfile::tempdir().unwrap();
    let host = blocking_host(Arc::new(StubComponents::default()));
    let port = reserve_port();
    let state = host.call("start", start_params(profile.path(), port), Duration::from_secs(10)).unwrap();
    assert_eq!(state["status"], "ready");
    let kill = host.kill_switch();
    std::thread::spawn(move || kill()).join().unwrap();
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    assert!(std::net::TcpStream::connect(addr).is_err(), "the kill switch left the port open");
    assert_eq!(host.call("getState", json!({}), Duration::from_secs(5)).unwrap()["status"], "stopped");
    assert!(!host.is_closed());
}
