//! Several PCs, part 1 (18 Dec 2026): the host side of a `pc` device without
//! a socket — the pairing key, the match number, `/pair` with `deviceKind:"pc"`,
//! the waiting record on disk, Allow, and the switches per kind. Phones are
//! checked to be byte-for-byte what they were.
mod b_support;

use std::sync::Arc;

use b_support::*;
use codevalanche_phone_bridge::pairing::*;
use codevalanche_phone_bridge::registry::*;
use serde_json::{json, Value};

const PCS_TOO: DeviceKinds = DeviceKinds { phones: true, pcs: true };

fn env(device_kinds: DeviceKinds) -> PairEnvironment<'static> {
    PairEnvironment { host_name: "DESK-PC", relay_public: None, legacy_browser: None, device_kinds }
}

fn pair_with(devices: &BridgeDevices, body: Value, kinds: DeviceKinds) -> PairResponse {
    let body = body.to_string();
    devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent: None }, &env(kinds))
}

fn fixture(label: &str) -> (tempfile::TempDir, Arc<BridgeDevices>) {
    let dir = temp_dir(label);
    let devices = b_support::devices(dir.path().join("devices.json"), ManualClock::new(1_000_000).clock());
    devices.hydrate().unwrap();
    (dir, devices)
}

fn fixed_fixture(label: &str) -> (tempfile::TempDir, Arc<BridgeDevices>) {
    let dir = temp_dir(label);
    let mut config = b_support::config(dir.path().join("devices.json"), ManualClock::new(1_000_000).clock());
    config.entropy = Arc::new(FixedEntropy { byte: 0xab, integer: 4213 });
    let devices = BridgeDevices::new(config);
    devices.hydrate().unwrap();
    (dir, devices)
}

// ── the match number ────────────────────────────────────────────────────────

/// Vectors computed independently (Python `hmac`/`hashlib`), so the client
/// half can be checked against the same numbers in any language.
#[test]
fn the_match_number_has_fixed_test_vectors() {
    assert_eq!(PC_MATCH_LABEL, "codevalanche-pc-match/v1\n");
    for (device_id, secret, expected) in [
        ("dev_0123456789abcdef", "0".repeat(64), "1372"),
        ("dev_0123456789abcdef", "f".repeat(64), "8596"),
        ("dev_ffffffffffffffff", "0123456789abcdef".repeat(4), "2640"),
        ("dev_0101010101010101", "02".repeat(32), "7106"),
    ] {
        assert_eq!(pc_match_number(device_id, &secret), expected, "{device_id}");
    }
}

#[test]
fn the_match_number_is_four_digits_and_depends_on_both_the_secret_and_the_id() {
    let base = pc_match_number("dev_0123456789abcdef", &"1".repeat(64));
    assert!(base.len() == 4 && base.bytes().all(|b| b.is_ascii_digit()));
    let mut differs_by_secret = 0;
    let mut differs_by_id = 0;
    for n in 0..20u8 {
        let secret = format!("{:02x}", n).repeat(32);
        if pc_match_number("dev_0123456789abcdef", &secret) != base {
            differs_by_secret += 1;
        }
        if pc_match_number(&format!("dev_01234567890000{:02x}", n), &"1".repeat(64)) != base {
            differs_by_id += 1;
        }
    }
    assert!(differs_by_secret >= 18 && differs_by_id >= 18, "{differs_by_secret} {differs_by_id}");
}

// ── the pairing key ─────────────────────────────────────────────────────────

fn spki() -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode([7u8; 32])
}

#[test]
fn the_pairing_key_is_the_qr_envelope_as_one_line_and_parses_through_the_same_rules() {
    let envelope = build_lan_pairing_envelope(
        "004213",
        &"a".repeat(64),
        &["https://192.168.1.20:7788".to_owned()],
        2_000_000,
        &spki(),
        Some("Biroul lui Ștefan"),
        None,
    )
    .unwrap();
    let key = pairing_key_from_envelope(&envelope);
    assert!(key.starts_with("cva-pair:"));
    assert!(key["cva-pair:".len()..].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{key}");
    assert!(!key.contains('\n') && !key.contains('='));
    assert_eq!(pairing_key_envelope_text(&key).unwrap(), envelope, "exactly the QR's bytes");
    assert_eq!(parse_pairing_key(&format!("  {key}\r\n"), 1_000_000).unwrap(), parse_pairing_envelope(&envelope, 1_000_000).unwrap());
    // Same expiry rule as the QR.
    assert_eq!(parse_pairing_key(&key, 3_000_000).err(), parse_pairing_envelope(&envelope, 3_000_000).err());
    for hostile in [
        "".to_owned(),
        "cva-pair:".to_owned(),
        key.replace("cva-pair:", "cva-pair;"),
        key.replace("cva-pair:", "CVA-PAIR:"),
        format!("{key}=="),
        format!("{key} x"),
        format!("cva-pair:{}", "A".repeat(20_000)),
        format!("cva-pair:{}", base64_url("not json")),
    ] {
        assert!(parse_pairing_key(&hostile, 1_000_000).is_err(), "{hostile:.60}");
    }
}

fn base64_url(text: &str) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(text)
}

// ── /pair ───────────────────────────────────────────────────────────────────

#[test]
fn a_pc_pairs_waiting_and_hears_so_while_a_phone_answer_is_byte_identical() {
    // Phone, before and after PCs exist: the same bytes on the wire.
    let (_a, before) = fixed_fixture("phone-before");
    let code = before.open_pairing();
    let old = pair_with(&before, json!({ "code": code, "name": "Pixel", "deviceKind": "phone" }), DeviceKinds::PHONES_ONLY);
    let (_b, after) = fixed_fixture("phone-after");
    let code = after.open_pairing();
    let new = pair_with(&after, json!({ "code": code, "name": "Pixel", "deviceKind": "phone" }), PCS_TOO);
    assert_eq!(serde_json::to_string(&old.body).unwrap(), serde_json::to_string(&new.body).unwrap());
    let id = format!("dev_{}", "ab".repeat(8));
    let secret = "ab".repeat(32);
    assert_eq!(
        serde_json::to_string(&new.body).unwrap(),
        format!(r#"{{"ok":true,"deviceId":"{id}","deviceSecret":"{secret}","host":"DESK-PC"}}"#)
    );
    // And the phone's record on disk carries no approval field.
    let text = std::fs::read_to_string(_b.path().join("devices.json")).unwrap();
    assert!(!text.contains("approval"), "{text}");
    assert!(!after.awaiting_approval(&id));

    // A PC: enrolled waiting, told so, and given exactly what a phone gets.
    let (dir, devices) = fixture("pc");
    let code = devices.open_pairing();
    // A key this build does not know (a later same-account proof) is ignored.
    let reply = pair_with(&devices, json!({ "code": code, "name": "Birou", "deviceKind": "pc", "accountProof": "later" }), PCS_TOO);
    assert_eq!(reply.status, 200, "{reply:?}");
    let body = reply.body.as_object().unwrap();
    assert_eq!(body.keys().map(String::as_str).collect::<Vec<_>>(), ["ok", "deviceId", "deviceSecret", "host", "approval"]);
    assert_eq!(body["approval"], "pending");
    let device_id = body["deviceId"].as_str().unwrap();
    let secret = body["deviceSecret"].as_str().unwrap();
    assert!(devices.awaiting_approval(device_id));
    assert!(!devices.pairing_open(), "the window is single use for a PC too");

    // On the Devices screen: a PC, waiting, with the number the PC computes.
    let listed = serde_json::to_value(devices.list_devices()).unwrap();
    assert_eq!(listed[0]["deviceKind"], "pc");
    assert_eq!(listed[0]["approval"], "pending");
    assert_eq!(listed[0]["matchNumber"], json!(pc_match_number(device_id, secret)));
    assert!(listed[0].get("secret").is_none());
    assert!(b_support::shell_validators::device_list_ok(json!({ "ok": true, "devices": listed }).as_object().unwrap()));

    // On disk: `approval:"pending"`; a reload keeps it waiting.
    let text = std::fs::read_to_string(dir.path().join("devices.json")).unwrap();
    assert!(text.contains(r#""deviceKind": "pc""#) && text.contains(r#""approval": "pending""#), "{text}");
    let reloaded = load_device_registry(&dir.path().join("devices.json"));
    assert!(reloaded.devices[0].awaiting_approval());
}

#[test]
fn allow_is_durable_and_refuse_removes_the_pc() {
    let (dir, devices) = fixture("allow");
    let code = devices.open_pairing();
    let first = pair_with(&devices, json!({ "code": code, "name": "Birou", "deviceKind": "pc" }), PCS_TOO);
    let first = first.body["deviceId"].as_str().unwrap().to_owned();
    assert_eq!(devices.approve_device(&first).unwrap(), ApproveOutcome::Approved);
    assert!(!devices.awaiting_approval(&first));
    assert_eq!(devices.approve_device(&first).unwrap(), ApproveOutcome::Approved, "a second Allow changes nothing");
    assert_eq!(devices.approve_device("dev_ffffffffffffffff").unwrap(), ApproveOutcome::NotFound);
    let listed = serde_json::to_value(devices.list_devices()).unwrap();
    assert!(listed[0].get("approval").is_none() && listed[0].get("matchNumber").is_none(), "{listed}");
    let reloaded = load_device_registry(&dir.path().join("devices.json"));
    assert!(!reloaded.devices[0].awaiting_approval());
    assert!(std::fs::read_to_string(dir.path().join("devices.json")).unwrap().contains(r#""approval": "approved""#));

    let code = devices.open_pairing();
    let second = pair_with(&devices, json!({ "code": code, "name": "Laptop", "deviceKind": "pc" }), PCS_TOO);
    let second = second.body["deviceId"].as_str().unwrap().to_owned();
    assert_eq!(devices.revoke_device(&second).unwrap(), RevokeOutcome::Revoked { device_count: 1 });
    assert!(!devices.is_paired(&second));
}

#[test]
fn a_failed_allow_write_leaves_the_pc_waiting() {
    let dir = temp_dir("allow-fail");
    let mut config = b_support::config(dir.path().join("devices.json"), ManualClock::new(1_000_000).clock());
    let fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let failing = Arc::clone(&fail);
    config.saver = Some(Arc::new(move |path: &std::path::Path, registry: &Registry| {
        if failing.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(std::io::Error::other("disk full"));
        }
        save_device_registry(path, registry)
    }));
    let devices = BridgeDevices::new(config);
    devices.hydrate().unwrap();
    let code = devices.open_pairing();
    let reply = pair_with(&devices, json!({ "code": code, "deviceKind": "pc" }), PCS_TOO);
    let id = reply.body["deviceId"].as_str().unwrap().to_owned();
    fail.store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(devices.approve_device(&id).is_err());
    assert!(devices.revoke_device_by_self(&id).is_err());
    assert!(devices.is_paired(&id));
    assert_eq!(load_device_registry(&dir.path().join("devices.json")).devices.len(), 1);
    assert!(devices.awaiting_approval(&id), "memory changes only after the file holds the change");
}

#[test]
fn a_kind_switched_off_cannot_pair_and_the_window_stays_open_for_an_allowed_one() {
    let (_dir, devices) = fixture("kinds");
    let code = devices.open_pairing();
    let refused = pair_with(&devices, json!({ "code": code, "deviceKind": "pc" }), DeviceKinds::PHONES_ONLY);
    assert_eq!((refused.status, refused.body.clone()), (403, json!({ "ok": false, "error": "device_kind_disabled" })));
    assert!(devices.pairing_open());
    for phone in [json!({ "code": code, "deviceKind": "phone" }), json!({ "code": code }), json!({ "code": code, "deviceKind": "browser" })] {
        let refused = pair_with(&devices, phone, DeviceKinds { phones: false, pcs: true });
        assert_eq!((refused.status, refused.body["error"].clone()), (403, json!("device_kind_disabled")));
    }
    assert!(devices.pairing_open());
    let unknown = pair_with(&devices, json!({ "code": code, "deviceKind": "tablet" }), PCS_TOO);
    assert_eq!((unknown.status, unknown.body["error"].clone()), (400, json!("device_kind_invalid")));
    let phone = pair_with(&devices, json!({ "code": code, "deviceKind": "phone" }), DeviceKinds::PHONES_ONLY);
    assert_eq!(phone.status, 200);
    assert!(phone.body.get("approval").is_none());
}

// ── the record ──────────────────────────────────────────────────────────────

#[test]
fn old_records_stay_approved_and_a_pc_without_a_known_decision_waits() {
    let secret = "1".repeat(64);
    let record = |extra: Value| {
        let mut base = json!({ "deviceId": "dev_0123456789abcdef", "name": "x", "secret": secret, "createdAt": 1, "lastSeenAt": 2 });
        base.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        DeviceRecord::from_json(&base).expect("usable")
    };
    assert!(!record(json!({})).awaiting_approval(), "a record from before approvals");
    assert!(!record(json!({ "deviceKind": "phone" })).awaiting_approval());
    assert!(record(json!({ "deviceKind": "pc" })).awaiting_approval(), "fail closed");
    assert!(record(json!({ "deviceKind": "pc", "approval": "pending" })).awaiting_approval());
    assert!(!record(json!({ "deviceKind": "pc", "approval": "approved" })).awaiting_approval());
    // An unknown word is kept as written and counts as no decision.
    let odd = record(json!({ "deviceKind": "pc", "approval": "maybe" }));
    assert!(odd.awaiting_approval());
    assert_eq!(serde_json::to_value(&odd).unwrap()["approval"], "maybe");
    // A phone record is written exactly as before.
    let phone = record(json!({ "deviceKind": "phone", "platform": "ios" }));
    assert_eq!(
        serde_json::to_string(&phone).unwrap(),
        format!(r#"{{"deviceId":"dev_0123456789abcdef","name":"x","secret":"{secret}","createdAt":1,"lastSeenAt":2,"deviceKind":"phone","platform":"ios"}}"#)
    );
}
