//! PC A for the end-to-end tests: the real composed bridge host on
//! 127.0.0.1 over real TLS, with a given (fake) engine.
#![allow(dead_code)]
use std::path::Path;
use std::sync::Arc;

use codevalanche_phone_bridge::compose::{EngineFactory, MemoryAuditChain, PhoneBridgeComponents, PhoneBridgeOptions};
use codevalanche_phone_bridge::listener::{BridgeRuntime, FixedInterfaces};
use codevalanche_phone_bridge::pairing::InterfaceAddress;
use serde_json::{json, Value};

/// A second loopback address, outside the test listener: "the home network is not here".
pub const AWAY_FROM_HOME: &str = "127.0.0.2";

pub async fn until(what: &str, mut predicate: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while std::time::Instant::now() < deadline {
        if predicate() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("did not reach: {what}");
}

pub struct Minted {
    pub material: Value,
    pub spki: String,
}

pub fn mint(root: &Path) -> Minted {
    let store = codevalanche_bridge_tls::CertificateStore::open(&root.join("bridge-tls")).unwrap();
    let ensured = store.ensure().unwrap();
    Minted {
        material: json!({
            "certPemPath": ensured.cert_pem_path.to_string_lossy(),
            "keyPemPath": ensured.key_pem_path.to_string_lossy(),
            "spkiSha256": ensured.spki_sha256_base64,
        }),
        spki: ensured.spki_sha256_base64,
    }
}

pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

/// The relay a host uses: the public `wss:` origin its keys name, and (local
/// fakes only) the loopback `ws://` origin it really dials.
pub struct HostRelay {
    pub origin: String,
    pub dial: Option<String>,
}

pub async fn start_host_on(root: &Path, engine: Arc<dyn EngineFactory>, pcs: bool, home: &str, relay: Option<HostRelay>) -> (Arc<BridgeRuntime>, u16, String) {
    let registry = root.join("profile").join("mobile-bridge").join("devices.json");
    let mut options = PhoneBridgeOptions::new(engine);
    options.audit = Some(Arc::new(MemoryAuditChain::default()));
    options.host_name = "Birou".into();
    options.device_kinds = Arc::new(codevalanche_phone_bridge::pairing::DeviceKinds { phones: true, pcs });
    if let Some(relay) = relay {
        // A fresh room from a random throwaway token, provisioned the way the
        // host does on first start.
        codevalanche_phone_bridge::relay::owner::ensure_companion_relay_owner_config(&registry, &relay.origin).unwrap();
        let config = codevalanche_phone_bridge::relay::owner::read_companion_relay_owner_config(&registry).unwrap().unwrap();
        options.relay_dial_override = relay.dial.map(|dial| format!("{dial}/v1/companion-relay/{}", config.room_id));
        options.relay_origin = Some(relay.origin);
    }
    let components = Arc::new(PhoneBridgeComponents::new(options));
    let interfaces = Arc::new(FixedInterfaces(vec![InterfaceAddress { name: "Wi-Fi".into(), address: home.parse().unwrap(), internal: false }]));
    let runtime = Arc::new(BridgeRuntime::new(components, interfaces).loopback_only());
    let minted = mint(root);
    // `free_port` lets the port go before the host binds it, so a test
    // running in parallel can take it first: try another port then.
    let mut last = Value::Null;
    for _ in 0..3 {
        let port = free_port();
        let state = runtime
            .start(json!({ "target": "http://127.0.0.1:9", "launchToken": "launch", "registryPath": registry.to_string_lossy(), "port": port, "tls": minted.material }))
            .await;
        if state["status"] == "ready" {
            assert_eq!(state["boundHost"], "127.0.0.1");
            return (runtime, port, minted.spki);
        }
        last = state;
    }
    panic!("the host did not start: {last}")
}

pub async fn pairing_key(runtime: &BridgeRuntime) -> String {
    let opened = runtime.open_pairing().await;
    assert_eq!(opened["ok"], true, "{opened}");
    opened["pairingKey"].as_str().expect("the host offers a pairing key while PCs may pair").to_owned()
}
