//! Ports of the `/pair` route tests (bridge.test.mjs: names at the UTF-16
//! boundary, the ten-guess lock, the concurrent cap, pair-then-read), the
//! relay block on the LAN `/pair` reply (server.mjs 863-869), and `openPairing`
//! checked by the shell's own validator (mobile_bridge.rs).
mod b_support;

use std::sync::{Arc, Barrier};

use b_support::shell_validators::{device_list_ok as validate_device_list_result, pairing_ok as validate_pairing_result};
use b_support::*;
use base64::Engine as _;
use codevalanche_phone_bridge::pairing::*;
use codevalanche_phone_bridge::registry::host::host_list_devices;
use codevalanche_phone_bridge::registry::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const ENV: PairEnvironment<'static> = PairEnvironment { host_name: "DESK-PC", relay_public: None, legacy_browser: None, device_kinds: DeviceKinds::PHONES_ONLY };

fn pair(devices: &BridgeDevices, body: Value, user_agent: Option<&str>) -> PairResponse {
    let body = body.to_string();
    devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent }, &ENV)
}

fn fixture(label: &str) -> (tempfile::TempDir, Arc<BridgeDevices>, Arc<ManualClock>) {
    let dir = temp_dir(label);
    let clock = ManualClock::new(1_000_000);
    let devices = b_support::devices(dir.path().join("devices.json"), clock.clock());
    devices.hydrate().unwrap();
    (dir, devices, clock)
}

#[test]
fn pair_requests_persist_only_complete_unicode_scalars_at_the_utf16_boundary() {
    let (dir, devices, _) = fixture("names");
    for (requested, expected) in [
        (format!(r#""{}😀""#, "a".repeat(63)), "a".repeat(63)),
        (r#""\uD83D""#.to_owned(), "unnamed device".to_owned()),
        (r#""\uDE00""#.to_owned(), "unnamed device".to_owned()),
    ] {
        let code = devices.open_pairing();
        let body = format!(r#"{{"code":"{code}","name":{requested}}}"#);
        let reply = devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent: None }, &ENV);
        assert_eq!(reply.status, 200, "{reply:?}");
        assert_eq!(devices.list_devices().last().unwrap().name, expected);
    }
    let persisted = load_device_registry(&dir.path().join("devices.json"));
    let names: Vec<&str> = persisted.devices.iter().map(|device| device.name.as_str()).collect();
    assert_eq!(names, ["a".repeat(63).as_str(), "unnamed device", "unnamed device"]);
}

#[test]
fn pairing_locks_after_ten_wrong_codes_until_the_operator_opens_a_new_code() {
    let (_dir, devices, _) = fixture("rate");
    devices.open_pairing();
    for _ in 0..10 {
        let reply = pair(&devices, json!({ "code": "not-it", "name": "attacker" }), None);
        assert_eq!((reply.status, reply.body.clone()), (401, json!({ "ok": false, "error": "pairing_refused" })));
    }
    let locked = pair(&devices, json!({ "code": "not-it", "name": "attacker" }), None);
    assert_eq!((locked.status, locked.body["error"].as_str()), (429, Some("pairing_rate_limited")));
    assert!(devices.pairing_rate_limited());
    let code = devices.open_pairing();
    assert_eq!(pair(&devices, json!({ "code": code, "name": "iPhone" }), None).status, 200);
}

#[test]
fn concurrent_wrong_codes_cannot_spend_more_guesses_than_the_pairing_cap_allows() {
    let (_dir, devices, _) = fixture("race");
    devices.open_pairing();
    let barrier = Arc::new(Barrier::new(40));
    let statuses: Vec<u16> = (0..40)
        .map(|_| {
            let (devices, barrier) = (Arc::clone(&devices), Arc::clone(&barrier));
            std::thread::spawn(move || {
                barrier.wait();
                pair(&devices, json!({ "code": "000000", "name": "probe".repeat(600) }), None).status
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect();
    let refused = statuses.iter().filter(|status| **status == 401).count();
    let limited = statuses.iter().filter(|status| **status == 429).count();
    assert_eq!(refused, 10, "the cap bounds guesses exactly");
    assert_eq!(refused + limited, 40, "every attempt is answered");
}

#[test]
fn the_pair_route_refuses_bodies_it_cannot_read_and_kinds_it_does_not_know() {
    let (_dir, devices, _) = fixture("refusals");
    let code = devices.open_pairing();
    let big = vec![b' '; MAX_PAIR_BODY_BYTES + 1];
    let reply = devices.handle_pair(&PairRequest { body: &big, body_too_large: false, user_agent: None }, &ENV);
    assert_eq!((reply.status, reply.body["error"].as_str()), (413, Some("body_too_large")));
    let reply = devices.handle_pair(&PairRequest { body: b"{not json", body_too_large: false, user_agent: None }, &ENV);
    assert_eq!((reply.status, reply.body["error"].as_str()), (400, Some("body_not_json")));
    // An empty body is `{}`: no secret named, a refused guess.
    let reply = devices.handle_pair(&PairRequest { body: b"", body_too_large: false, user_agent: None }, &ENV);
    assert_eq!(reply.status, 401);
    for kind in [json!("legacy"), json!(null), json!(7)] {
        let reply = pair(&devices, json!({ "code": code, "deviceKind": kind }), None);
        assert_eq!((reply.status, reply.body["error"].as_str()), (400, Some("device_kind_invalid")), "{kind}");
    }
    assert!(devices.pending_pairing().is_some(), "a refused kind does not spend the window");
    struct Closed;
    impl LegacyBrowserGate for Closed {
        fn authorize(&self, _: Option<&str>) -> bool {
            false
        }
    }
    let env = PairEnvironment { legacy_browser: Some(&Closed), ..ENV };
    let body = json!({ "code": code, "deviceKind": "browser" }).to_string();
    let reply = devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent: None }, &env);
    assert_eq!((reply.status, reply.body["error"].as_str()), (403, Some("web_remote_active")));
    let body = json!({ "code": code, "deviceKind": "browser" }).to_string();
    let reply = devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent: Some("okhttp/4.12.0") }, &ENV);
    assert_eq!(reply.status, 200);
    let record = devices.registry_snapshot().devices[0].clone();
    assert_eq!((record.device_kind, record.platform), (DeviceKind::Browser, Some(DevicePlatform::Android)));
}

#[test]
fn end_to_end_pair_then_read_and_every_step_refuses_the_unpaired() {
    let (dir, devices, clock) = fixture("e2e");
    let observer = Arc::new(RecordingObserver::default());
    devices.subscribe(observer.clone());
    assert!(!devices.pairing_open());
    assert_eq!(pair(&devices, json!({ "code": "123456" }), None).status, 401, "nothing redeems a closed window");
    let code = devices.open_pairing();
    assert!(devices.pairing_open());
    let reply = pair(&devices, json!({ "code": code, "name": "iPhone" }), Some("Codevalanche/1 CFNetwork/1494.0.7 Darwin/23.4.0"));
    assert_eq!(reply.status, 200);
    let body = reply.body.as_object().unwrap();
    assert_eq!(body.keys().cloned().collect::<Vec<_>>().len(), 4, "{body:?}");
    assert_eq!(body["host"], "DESK-PC");
    assert!(body.get("relay").is_none(), "no relay configured, no relay block");
    let device_id = body["deviceId"].as_str().unwrap();
    let secret = body["deviceSecret"].as_str().unwrap();
    assert!(devices.pending_pairing().is_none() && !devices.pairing_open(), "spending the code closes the window");
    assert_eq!(pair(&devices, json!({ "code": code }), None).status, 401, "the code is single-use");
    assert_eq!(*observer.0.lock().unwrap(), [RegistryEvent::Paired { device_id: device_id.into() }]);

    let signed = Signed::new(device_id, secret, "GET", "/mirror/runs", clock.now(), "");
    assert!(devices.with_registry(|registry| verify_signed_request(registry, "GET", "/mirror/runs", "", &signed.headers(), clock.now()).is_ok()));
    let stranger = Signed::new("dev_0000000000000000", secret, "GET", "/mirror/runs", clock.now(), "");
    assert_eq!(
        devices.with_registry(|registry| verify_signed_request(registry, "GET", "/mirror/runs", "", &stranger.headers(), clock.now()).map(|_| ())),
        Err(AuthRefusal::UnknownDevice)
    );
    // The secret survives a restart: the file holds it.
    let restarted = b_support::devices(dir.path().join("devices.json"), clock.clock());
    assert_eq!(restarted.hydrate().unwrap(), 1);
    assert_eq!(restarted.registry_snapshot().find(device_id).unwrap().secret, secret);
    assert_eq!(restarted.list_devices()[0].platform, Some(DevicePlatform::Ios));
}

#[test]
fn an_expired_window_refuses_its_own_code() {
    let (_dir, devices, clock) = fixture("expired");
    let code = devices.open_pairing();
    clock.advance(PAIRING_CODE_TTL_MS + 1);
    assert!(!devices.pairing_open());
    assert_eq!(pair(&devices, json!({ "code": code }), None).status, 401);
}

#[test]
fn a_failed_pairing_write_pairs_nobody() {
    let dir = temp_dir("pair-fail");
    let mut config = config(dir.path().join("devices.json"), ManualClock::new(0).clock());
    config.saver = Some(Arc::new(|_, _| Err(std::io::Error::other("disk full"))));
    let devices = BridgeDevices::new(config);
    let code = devices.open_pairing();
    let reply = pair(&devices, json!({ "code": code }), None);
    assert_eq!((reply.status, reply.body["error"].as_str()), (503, Some("device_registry_pair_persist_failed")));
    assert_eq!(devices.device_count(), 0);
    assert!(devices.pending_pairing().is_some(), "the window stays open for a retry");
}

// ── the relay block (server.mjs 863-869; PREDARE.md) ───────────────────────

fn relay_fixture(label: &str) -> (tempfile::TempDir, Arc<BridgeDevices>) {
    let dir = temp_dir(label);
    let mut config = config(dir.path().join("devices.json"), ManualClock::new(1_000_000).clock());
    config.relay_epochs = Some(Arc::new(FakeRelayEpochs::default()));
    let devices = BridgeDevices::new(config);
    devices.hydrate().unwrap();
    (dir, devices)
}

const RELAY_URL: &str = "wss://codevalanche-companion-relay.codevalanche.workers.dev/v1/companion-relay/room_1";

#[test]
fn a_lan_pairing_reply_carries_the_relay_block_when_a_relay_is_configured() {
    let (_dir, devices) = relay_fixture("relay-pair");
    let relay = RelayPublic { url: RELAY_URL.into(), room_id: "room_1".into() };
    let env = PairEnvironment { relay_public: Some(&relay), ..ENV };
    let code = devices.open_pairing();
    let body = json!({ "code": code }).to_string();
    let reply = devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent: None }, &env);
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body["relay"], json!({ "v": 1, "url": RELAY_URL, "roomId": "room_1", "epoch": 3 }));
}

// ── openPairing, accepted by the shell's own validator ──────────────────────

fn spki() -> String {
    base64::engine::general_purpose::STANDARD.encode(Sha256::digest(b"codevalanche-test-identity"))
}

struct Relay {
    connected: bool,
}

impl QrRelay for Relay {
    fn public(&self) -> RelayPublic {
        RelayPublic { url: RELAY_URL.into(), room_id: "room_1".into() }
    }
    fn ready(&self, _deadline: std::time::Instant) -> bool {
        true
    }
    fn connected(&self) -> bool {
        self.connected
    }
}

#[test]
fn open_pairing_produces_what_the_shell_validator_accepts_with_and_without_the_relay() {
    let (_dir, devices) = relay_fixture("open");
    let endpoints = vec!["https://192.168.1.20:7788".to_owned(), "https://[fe80::1]:7788".to_owned()];

    let lan = devices.open_lan_pairing(Some(&spki()), &endpoints, None, None);
    assert!(validate_pairing_result(lan.as_object().unwrap()), "{lan}");
    let envelope: Value = serde_json::from_str(lan["qrPayload"].as_str().unwrap()).unwrap();
    assert!(envelope.get("relay").is_none());
    assert_eq!(envelope["nonce"], devices.pending_pairing().unwrap().nonce, "the QR and the verifier read ONE window");

    let with_relay = devices.open_lan_pairing(Some(&spki()), &endpoints, Some(&Relay { connected: true }), Some("Studio-PC"));
    assert!(validate_pairing_result(with_relay.as_object().unwrap()), "{with_relay}");
    let envelope: Value = serde_json::from_str(with_relay["qrPayload"].as_str().unwrap()).unwrap();
    let pending = devices.pending_pairing().unwrap();
    assert_eq!(envelope["relay"]["pairDeviceId"], format!("pair_{}", &pending.nonce[..48]));
    assert_eq!(envelope["relay"]["url"], RELAY_URL);
    assert_eq!(envelope["relay"]["epoch"], 1);
    assert!(parse_pairing_envelope(with_relay["qrPayload"].as_str().unwrap(), 1_000_000).is_ok(), "the phone-side parser accepts it");
    // A redeemed QR: the nonce pairs.
    let reply = pair(&devices, json!({ "nonce": pending.nonce }), None);
    assert_eq!(reply.status, 200);

    let offline = devices.open_lan_pairing(Some(&spki()), &endpoints, Some(&Relay { connected: false }), None);
    assert!(validate_pairing_result(offline.as_object().unwrap()));
    assert!(serde_json::from_str::<Value>(offline["qrPayload"].as_str().unwrap()).unwrap().get("relay").is_none());

    let listed = host_list_devices(Some(&devices));
    assert!(validate_device_list_result(listed.as_object().unwrap()), "{listed}");
}

#[test]
fn open_pairing_refuses_before_replacing_a_window_on_screen() {
    let (_dir, devices) = relay_fixture("open-refuse");
    let endpoints = vec!["https://192.168.1.20:7788".to_owned()];
    let first = devices.open_lan_pairing(Some(&spki()), &endpoints, None, None);
    for (refused, error) in [
        (devices.open_lan_pairing(None, &endpoints, None, None), "lan_pairing_requires_tls"),
        (devices.open_lan_pairing(Some(&spki()), &[], None, None), "lan_pairing_no_network"),
    ] {
        assert_eq!(refused, json!({ "ok": false, "error": error }));
        assert!(validate_pairing_result(refused.as_object().unwrap()));
    }
    assert_eq!(devices.pending_pairing().unwrap().code, first["code"], "the window on screen is untouched");
    // An envelope that cannot be minted safely closes the window it opened.
    let insecure = devices.open_lan_pairing(Some(&spki()), &["http://192.168.1.20:7788".to_owned()], None, None);
    assert_eq!(insecure, json!({ "ok": false, "error": "lan_pairing_envelope_invalid" }));
    assert!(devices.pending_pairing().is_none());
}

// ── home first, then relay (phone-app requirements, 17 Dec) ────────────────

fn iface(name: &str, address: &str, internal: bool) -> InterfaceAddress {
    InterfaceAddress { name: name.into(), address: address.parse().unwrap(), internal }
}

/// Port of lan-endpoint-order.test.mjs (999a0b36ca), same case.
#[test]
fn the_home_lan_address_leads_the_qr_endpoints_virtual_adapters_and_cgnat_go_last() {
    let interfaces = [
        iface("vEthernet (WSL)", "172.29.48.1", false),
        iface("Tailscale", "100.101.2.3", false),
        iface("Ethernet 2", "10.8.0.4", false),
        iface("Wi-Fi", "192.168.1.23", false),
        iface("Wi-Fi", "fe80::1", false),
        iface("Loopback", "127.0.0.1", true),
        iface("Unplugged", "169.254.10.2", false),
    ];
    assert_eq!(
        resolve_lan_endpoints(&interfaces, 7788),
        ["https://192.168.1.23:7788", "https://10.8.0.4:7788", "https://100.101.2.3:7788", "https://172.29.48.1:7788"]
    );
}

#[test]
fn endpoint_ranks_follow_the_node_rules_at_their_edges() {
    let rank = |name: &str, address: &str| lan_address_rank(name, address.parse().unwrap());
    assert_eq!(rank("Wi-Fi", "172.16.0.1"), 2);
    assert_eq!(rank("Wi-Fi", "172.32.0.1"), 3);
    assert_eq!(rank("Wi-Fi", "100.63.0.1"), 3);
    assert_eq!(rank("Wi-Fi", "100.127.0.1"), 4);
    assert_eq!(rank("Wi-Fi", "100.128.0.1"), 3);
    for name in ["Hyper-V Virtual Ethernet", "HyperV", "VirtualBox Host-Only", "tun0", "TAP1", "utun3", "Npcap Loopback Adapter", "docker0", "ZeroTier One"] {
        assert_eq!(rank(name, "192.168.56.1"), 4, "{name}");
    }
    for name in ["Wi-Fi", "Ethernet", "tunnel", "tap", "Laptop"] {
        assert_eq!(rank(name, "192.168.56.1"), 0, "{name}");
    }
    // An address on several interfaces keeps its best rank; ties sort by text.
    let interfaces = [iface("vEthernet", "192.168.0.9", false), iface("Wi-Fi", "192.168.0.9", false), iface("Wi-Fi", "192.168.0.10", false)];
    assert_eq!(resolve_lan_endpoints(&interfaces, 1), ["https://192.168.0.10:1", "https://192.168.0.9:1"]);
    assert!(resolve_lan_endpoints(&[], 1).is_empty());
}

#[test]
fn a_relay_qr_still_names_the_home_lan_address_first() {
    let (_dir, devices) = relay_fixture("home-first");
    let interfaces = [iface("vEthernet (WSL)", "172.29.48.1", false), iface("Ethernet 2", "10.0.0.5", false), iface("Wi-Fi", "192.168.1.20", false)];
    let endpoints = resolve_lan_endpoints(&interfaces, 7788);
    let opened = devices.open_lan_pairing(Some(&spki()), &endpoints, Some(&Relay { connected: true }), Some("Studio-PC"));
    assert!(validate_pairing_result(opened.as_object().unwrap()));
    let envelope: Value = serde_json::from_str(opened["qrPayload"].as_str().unwrap()).unwrap();
    assert!(envelope.get("relay").is_some());
    assert_eq!(envelope["endpoints"][0], "https://192.168.1.20:7788", "home first, then relay");
    assert_eq!(opened["endpoints"][0], "https://192.168.1.20:7788");
}

#[test]
fn one_registry_credentials_paired_through_the_relay_work_on_the_lan_and_vice_versa() {
    // The relay delivers /pair and signed requests to the SAME BridgeDevices
    // (Node: the relay proxies to the one bridge on loopback). Nothing about a
    // device records which transport paired it.
    let (_dir, devices) = relay_fixture("one-registry");
    let relay = RelayPublic { url: RELAY_URL.into(), room_id: "room_1".into() };
    let via_relay = PairEnvironment { relay_public: Some(&relay), ..ENV };
    let endpoints = vec!["https://192.168.1.20:7788".to_owned()];

    // Paired through the relay with the scanned nonce (no User-Agent on a relayed request)…
    devices.open_lan_pairing(Some(&spki()), &endpoints, Some(&Relay { connected: true }), Some("Studio-PC"));
    let nonce = devices.pending_pairing().unwrap().nonce;
    let body = json!({ "nonce": nonce, "name": "Relay phone" }).to_string();
    let relayed = devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent: None }, &via_relay);
    assert_eq!(relayed.status, 200);
    // …then paired on the LAN with the typed code.
    let code = devices.open_pairing();
    let lan = pair(&devices, json!({ "code": code, "name": "LAN phone" }), Some("okhttp/4.12.0"));
    assert_eq!(lan.status, 200);

    let now = 1_000_000;
    for reply in [&relayed, &lan] {
        let (id, secret) = (reply.body["deviceId"].as_str().unwrap(), reply.body["deviceSecret"].as_str().unwrap());
        // The same signed request verifies whichever way it arrives: one registry, one check.
        let signed = Signed::new(id, secret, "GET", "/mirror/runs", now, "");
        assert!(devices.with_registry(|registry| verify_signed_request(registry, "GET", "/mirror/runs", "", &signed.headers(), now).is_ok()));
        // And the relay knows every paired device's key, however it paired.
        let rows = devices.relay_descriptors("room_1").unwrap();
        assert!(rows.iter().any(|row| row.device_id == id && row.secret == secret));
    }
    assert_eq!(devices.device_count(), 2);
    // Revoking one ends it on both transports at once.
    let relayed_id = relayed.body["deviceId"].as_str().unwrap();
    devices.revoke_device(relayed_id).unwrap();
    assert!(!devices.is_paired(relayed_id));
    assert!(devices.relay_descriptors("room_1").unwrap().iter().all(|row| row.device_id != relayed_id));
}

// tests/adapters/mobile-bridge-state-transport.test.mjs (d1517b9d55)
#[test]
fn the_qr_may_name_the_pc_top_level_host_name_optional_1_64_chars_never_address_like_and_the_validators_accept_it() {
    let endpoints = vec!["https://192.168.1.10:7788".to_owned()];
    let (code, expires_at) = ("123456", 1_000_120_000_i64);
    let mint = |host_name: Option<&str>| -> Value {
        serde_json::from_str(&build_lan_pairing_envelope(code, &"a".repeat(64), &endpoints, expires_at, &spki(), host_name, None).unwrap()).unwrap()
    };
    assert_eq!(mint(Some("Studio-PC"))["hostName"], "Studio-PC");
    assert_eq!(mint(Some("  Studio-PC  "))["hostName"], "Studio-PC");
    assert_eq!(mint(Some(&"x".repeat(64)))["hostName"], "x".repeat(64));
    assert!(mint(None).get("hostName").is_none(), "older shape unchanged without a name");
    let too_long = "x".repeat(65);
    for none in ["", "   ", too_long.as_str(), "192.168.1.5", "fe80::1", "pc:7788", "https://pc", "a/b", "a\\b", "me@pc", "a\nb", "a\u{202e}b"] {
        assert!(mint(Some(none)).get("hostName").is_none(), "{none:?}");
    }
    let result = |qr: &Value| json!({ "ok": true, "code": code, "expiresAt": expires_at, "endpoints": endpoints, "qrPayload": qr.to_string() });
    let room = "R".repeat(43);
    let relay = json!({ "v": 1, "url": format!("wss://relay.example/v1/companion-relay/{room}"), "roomId": room, "pairDeviceId": "pair_abc", "epoch": 1 });
    assert!(validate_pairing_result(result(&mint(Some("Studio-PC"))).as_object().unwrap()));
    let mut with_relay = mint(Some("Studio-PC"));
    with_relay["relay"] = relay;
    assert!(validate_pairing_result(result(&with_relay).as_object().unwrap()));
    for bad in [json!(""), json!("x".repeat(65)), json!("a\nb"), json!(" pad"), json!("pc:1"), json!("a/b"), json!("10.0.0.1"), json!(7)] {
        let mut qr = mint(None);
        qr["hostName"] = bad.clone();
        assert!(!validate_pairing_result(result(&qr).as_object().unwrap()), "{bad}");
    }
}

// companion-contract-sol6-generator.test.mjs (03382b3c3f): the same accepted
// and refused names, through the builder (a refused name is left out).
#[test]
fn the_pairing_envelope_accepts_an_optional_pc_name_and_refuses_an_address_like_one() {
    for ok in ["Studio-PC", "Birou Studio", &"x".repeat(64), "ПК-офис"] {
        assert_eq!(normalize_pairing_host_name(Some(ok)).as_deref(), Some(ok), "{ok}");
    }
    for bad in ["", &"x".repeat(65), "192.168.1.5", "pc:7788", "https://pc", "a/b", "a\\b", "me@pc", "a\nb", "a\u{202e}b"] {
        assert_eq!(normalize_pairing_host_name(Some(bad)), None, "{bad:?}");
    }
    // " pad" / "pad " are trimmed by the builder (Node trims too); only the
    // shell validator refuses an untrimmed name on the wire.
    assert_eq!(normalize_pairing_host_name(Some(" pad")).as_deref(), Some("pad"));
    assert_eq!(normalize_pairing_host_name(None), None);
    // 64 characters counted as characters, not UTF-16 units (Node: [...name].length).
    assert_eq!(normalize_pairing_host_name(Some(&"😀".repeat(64))).map(|name| name.chars().count()), Some(64));
}

#[test]
fn open_pairing_puts_the_computer_name_in_the_qr_after_expires_at_and_before_relay() {
    let (_dir, devices) = relay_fixture("host-name");
    let endpoints = vec!["https://192.168.1.20:7788".to_owned()];
    let opened = devices.open_lan_pairing(Some(&spki()), &endpoints, Some(&Relay { connected: true }), Some("  Studio-PC "));
    assert!(validate_pairing_result(opened.as_object().unwrap()), "{opened}");
    let text = opened["qrPayload"].as_str().unwrap();
    let (expires, name, relay) = (text.find("\"expiresAt\"").unwrap(), text.find("\"hostName\":\"Studio-PC\"").unwrap(), text.find("\"relay\"").unwrap());
    assert!(expires < name && name < relay, "{text}");
    // The real name of this machine, as the host passes it.
    let real = computer_host_name();
    let opened = devices.open_lan_pairing(Some(&spki()), &endpoints, None, real.as_deref());
    assert!(validate_pairing_result(opened.as_object().unwrap()), "{opened}");
    let envelope: Value = serde_json::from_str(opened["qrPayload"].as_str().unwrap()).unwrap();
    assert_eq!(envelope.get("hostName").and_then(Value::as_str).map(str::to_owned), normalize_pairing_host_name(real.as_deref()));
    assert!(real.is_some(), "this machine has a name");
}
