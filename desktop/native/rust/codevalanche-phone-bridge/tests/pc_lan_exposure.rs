//! Several PCs with phone access off: the listener is on 127.0.0.1 by
//! default and on the LAN (with the relay) only while a pairing window is
//! open or a PC is paired. Every socket in these tests is bound on 127.0.0.1
//! (`lan_sockets_on_loopback_for_tests`); the LAN decision is read from the
//! state the shell sees (`boundHost`, `endpoints`, the pairing key).
#[path = "listener_support/mod.rs"]
mod listener_support;

use std::sync::atomic::Ordering;
use std::sync::Arc;

use codevalanche_phone_bridge::listener::{lan_wanted, BridgeComponents, BridgeRuntime, LanExposure};
use listener_support::*;
use serde_json::{json, Value};

#[test]
fn the_rule_opens_the_lan_only_for_a_window_or_a_paired_pc() {
    for (pairing_open, paired_pcs, on_demand) in [(false, 0, false), (true, 0, true), (false, 1, true), (true, 2, true)] {
        assert_eq!(lan_wanted(LanExposure::OnDemand, pairing_open, paired_pcs), on_demand, "{pairing_open} {paired_pcs}");
        assert!(lan_wanted(LanExposure::Always, pairing_open, paired_pcs), "phones keep their own rule");
        assert!(!lan_wanted(LanExposure::Never, pairing_open, paired_pcs));
    }
}

fn on_demand(components: Arc<StubComponents>) -> BridgeRuntime {
    BridgeRuntime::new(components as Arc<dyn BridgeComponents>, lan_interfaces())
        .lan_on_demand()
        .lan_sockets_on_loopback_for_tests()
}

fn with_relay() -> (Arc<StubComponents>, Arc<StubRelay>) {
    let relay = Arc::new(StubRelay::default());
    let components = Arc::new(StubComponents { relay: Some(Arc::clone(&relay)), ..StubComponents::default() });
    (components, relay)
}

async fn start(runtime: &BridgeRuntime, profile: &std::path::Path) -> (Value, u16) {
    let port = reserve_port();
    let state = runtime
        .start(json!({
            "target": "http://127.0.0.1:9",
            "launchToken": "launch",
            "registryPath": profile.join("mobile-bridge").join("devices.json").to_string_lossy(),
            "port": port,
            "tls": mint(profile).material,
        }))
        .await;
    (state, port)
}

fn assert_loopback(state: &Value) {
    assert!(shell_validators::state_ok(state, true), "the shell refuses {state}");
    assert_eq!(state["status"], "ready", "{state}");
    assert_eq!(state["boundHost"], "127.0.0.1", "{state}");
    assert_eq!(state["endpoints"], json!([]), "{state}");
    assert_eq!(state["transport"], "lan", "{state}");
}

fn assert_lan(state: &Value, port: u16) {
    assert!(shell_validators::state_ok(state, true), "the shell refuses {state}");
    assert_eq!(state["status"], "ready", "{state}");
    assert_eq!(state["boundHost"], "0.0.0.0", "{state}");
    assert_eq!(state["endpoints"], json!([format!("https://192.168.1.20:{port}")]), "{state}");
}

fn pc(id: &str) -> Value {
    json!({ "deviceId": id, "name": "Office", "deviceKind": "pc", "createdAt": 1, "lastSeenAt": 1 })
}

#[tokio::test]
async fn no_window_and_no_pc_keeps_the_listener_and_the_relay_on_this_computer() {
    let profile = tempfile::tempdir().unwrap();
    let (components, relay) = with_relay();
    // A phone in the registry does not open the LAN for PCs.
    components.registry.devices.lock().unwrap().push(json!({ "deviceId": "phone-1", "deviceKind": "phone" }));
    let runtime = on_demand(Arc::clone(&components));
    let (state, _) = start(&runtime, profile.path()).await;
    assert_loopback(&state);
    assert!(!runtime.listening_on_lan());
    assert!(runtime.local_addr().unwrap().ip().is_loopback());
    runtime.recheck_exposure().await;
    assert_loopback(&runtime.get_state());
    assert_eq!(relay.starts.load(Ordering::SeqCst), 0, "no relay registration while on loopback");
    runtime.stop().await;
}

#[tokio::test]
async fn opening_pairing_puts_lan_addresses_in_the_key_and_closing_it_returns_to_loopback() {
    let profile = tempfile::tempdir().unwrap();
    let (components, relay) = with_relay();
    let runtime = on_demand(Arc::clone(&components));
    let (state, port) = start(&runtime, profile.path()).await;
    assert_loopback(&state);

    let opened = runtime.open_pairing().await;
    assert_eq!(opened["ok"], true, "{opened}");
    assert_eq!(opened["endpoints"], json!([format!("https://192.168.1.20:{port}")]));
    let envelope: Value = serde_json::from_str(opened["qrPayload"].as_str().unwrap()).unwrap();
    assert_eq!(envelope["endpoints"], opened["endpoints"], "the key names the LAN address");
    assert_lan(&runtime.get_state(), port);
    assert!(runtime.listening_on_lan());
    assert_eq!(relay.starts.load(Ordering::SeqCst), 1, "the relay comes up with the LAN");
    // The same port: what a paired PC saved stays right.
    assert_eq!(runtime.local_addr().unwrap().port(), port);

    // The window closes (expired, refused, used by nobody): back to 127.0.0.1.
    components.registry.close_pairing_for_test();
    runtime.recheck_exposure().await;
    assert_loopback(&runtime.get_state());
    assert!(relay.stopped.load(Ordering::SeqCst), "the relay registration ends with the LAN");
    assert_eq!(runtime.local_addr().unwrap().port(), port);
    runtime.stop().await;
}

#[tokio::test]
async fn a_paired_pc_keeps_the_lan_after_the_window_and_revoking_the_last_one_returns_to_loopback() {
    let profile = tempfile::tempdir().unwrap();
    let (components, _relay) = with_relay();
    let runtime = on_demand(Arc::clone(&components));
    let (_, port) = start(&runtime, profile.path()).await;
    let opened = runtime.open_pairing().await;
    assert_eq!(opened["ok"], true, "{opened}");
    // A PC pairs (the window is spent) and the owner allows it.
    components.registry.devices.lock().unwrap().push(pc("pc-1"));
    components.registry.close_pairing_for_test();
    runtime.recheck_exposure().await;
    assert_lan(&runtime.get_state(), port);

    // A second PC, then both removed: the LAN closes with the last one.
    components.registry.devices.lock().unwrap().push(pc("pc-2"));
    assert_eq!(runtime.revoke_device(Some(&json!("pc-1"))).await["ok"], true);
    assert_lan(&runtime.get_state(), port);
    assert_eq!(runtime.revoke_device(Some(&json!("pc-2"))).await["ok"], true);
    assert_loopback(&runtime.get_state());
    assert!(!runtime.listening_on_lan());
    runtime.stop().await;
}

#[tokio::test]
async fn a_restart_with_a_paired_pc_comes_back_on_the_lan() {
    let profile = tempfile::tempdir().unwrap();
    let (components, _relay) = with_relay();
    components.registry.devices.lock().unwrap().push(pc("pc-1"));
    let runtime = on_demand(Arc::clone(&components));
    let (state, port) = start(&runtime, profile.path()).await;
    assert_lan(&state, port);
    runtime.stop().await;
}

#[tokio::test]
async fn a_phone_listener_is_unchanged_by_the_pc_rule() {
    let profile = tempfile::tempdir().unwrap();
    let components = Arc::new(StubComponents::default());
    let runtime = BridgeRuntime::new(components as Arc<dyn BridgeComponents>, lan_interfaces()).lan_sockets_on_loopback_for_tests();
    let (state, port) = start(&runtime, profile.path()).await;
    assert_lan(&state, port);
    runtime.recheck_exposure().await;
    assert_lan(&runtime.get_state(), port);
    runtime.stop().await;
}

#[tokio::test]
async fn without_an_identity_an_on_demand_listener_never_leaves_loopback() {
    let profile = tempfile::tempdir().unwrap();
    let (components, _relay) = with_relay();
    let runtime = on_demand(Arc::clone(&components));
    let state = runtime
        .start(json!({
            "target": "http://127.0.0.1:9",
            "launchToken": "launch",
            "registryPath": profile.path().join("devices.json").to_string_lossy(),
            "port": reserve_port(),
        }))
        .await;
    assert_eq!(state["boundHost"], "127.0.0.1");
    assert_eq!(runtime.open_pairing().await["error"], "lan_pairing_requires_tls");
    runtime.stop().await;
}

#[tokio::test]
async fn an_expired_window_closes_the_lan_by_itself() {
    let profile = tempfile::tempdir().unwrap();
    let (components, _relay) = with_relay();
    let runtime = on_demand(Arc::clone(&components));
    let (_, port) = start(&runtime, profile.path()).await;
    assert_eq!(runtime.open_pairing().await["ok"], true);
    assert_lan(&runtime.get_state(), port);
    components.registry.close_pairing_for_test();
    // No call from the shell: the periodic recheck notices within seconds.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while runtime.listening_on_lan() && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_loopback(&runtime.get_state());
    runtime.stop().await;
}

/// macOS answers the Studio on `[::1]`: the gate is the same as with
/// 127.0.0.1 (loopback until a window or a PC), whatever the Studio's family.
#[tokio::test]
async fn an_ipv6_loopback_studio_gets_the_same_gate() {
    let profile = tempfile::tempdir().unwrap();
    let (components, _relay) = with_relay();
    let runtime = on_demand(Arc::clone(&components));
    let port = reserve_port();
    let state = runtime
        .start(json!({
            "target": "http://[::1]:9",
            "launchToken": "launch",
            "registryPath": profile.path().join("mobile-bridge").join("devices.json").to_string_lossy(),
            "port": port,
            "tls": mint(profile.path()).material,
        }))
        .await;
    assert_loopback(&state);
    assert_eq!(runtime.open_pairing().await["ok"], true);
    assert_lan(&runtime.get_state(), port);
    components.registry.close_pairing_for_test();
    runtime.recheck_exposure().await;
    assert_loopback(&runtime.get_state());
    runtime.stop().await;
}
