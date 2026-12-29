//! Ports of tests/adapters/companion-crypto.test.mjs,
//! companion-replay-store.test.mjs and the room vector.

use codevalanche_phone_bridge::relay::crypto::*;
use codevalanche_phone_bridge::relay::stores::*;
use serde_json::{json, Value};
use std::path::PathBuf;

fn repo_file(rel: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..").join(rel)
}

fn device() -> RelayDescriptor {
    RelayDescriptor { room_id: "owner-room".into(), device_id: "dev_one".into(), epoch: 1, key_kind: KeyKind::Device, secret: "a".repeat(64), expires_at_ms: None }
}

#[test]
fn published_public_aes_hkdf_fixture_decrypts_and_routing_derivation_stays_byte_exact() {
    let vector: Value = serde_json::from_str(&std::fs::read_to_string(repo_file("cloudflare/companion/crypto-vector-v1.json")).unwrap()).unwrap();
    let descriptor: RelayDescriptor = serde_json::from_value(vector["descriptor"].clone()).unwrap();
    let credentials = derive_credentials(&descriptor).unwrap();
    assert_eq!(credentials.route_token, vector["routeToken"].as_str().unwrap());
    assert_eq!(credentials.route_token_hash, vector["routeTokenHash"].as_str().unwrap());
    assert_eq!(String::from_utf8(aad(&vector["frame"])).unwrap(), vector["AAD"].as_str().unwrap());
    assert_eq!(open(&descriptor, &vector["frame"]).unwrap(), vector["plaintext"]);
    // Sealing with the fixture's nonce and frame id reproduces its ciphertext byte for byte.
    let nonce: [u8; 12] = unb64(vector["frame"]["nonce"].as_str().unwrap()).unwrap().try_into().unwrap();
    let sealed = seal_with(&descriptor, 1, Direction::PhoneToDesktop, "vector-request", &vector["plaintext"], "00000000-0000-4000-8000-000000000001", nonce).unwrap();
    assert_eq!(sealed["ciphertext"], vector["frame"]["ciphertext"]);
}

#[test]
fn derived_room_id_matches_the_public_room_vector() {
    let vector: Value = serde_json::from_str(&std::fs::read_to_string(repo_file("cloudflare/companion/room-vector-v1.json")).unwrap()).unwrap();
    assert_eq!(vector["label"].as_str().unwrap(), COMPANION_RELAY_ROOM_LABEL);
    let room = derive_companion_relay_room_id(vector["hostToken"].as_str().unwrap()).unwrap();
    assert_eq!(room, vector["roomId"].as_str().unwrap());
    assert!(is_derived_companion_relay_room_id(&room));
    assert!(derive_companion_relay_room_id("short").is_err());
}

#[test]
fn aead_binds_routing_metadata_purpose_and_ciphertext_relay_credential_is_not_a_device_secret() {
    let d = device();
    let keys = derive_credentials(&d).unwrap();
    let pair = derive_credentials(&RelayDescriptor { key_kind: KeyKind::Pair, ..d.clone() }).unwrap();
    assert_ne!(keys.route_token, d.secret);
    assert_ne!(keys.route_token, pair.route_token);
    let frame = seal(&d, 1, Direction::PhoneToDesktop, "request-1", &json!({"hello": "secret"})).unwrap();
    assert_eq!(open(&d, &frame).unwrap(), json!({"hello": "secret"}));
    assert!(open(&RelayDescriptor { key_kind: KeyKind::Pair, ..d.clone() }, &frame).is_err());
    for field in ["roomId", "deviceId", "requestId", "direction"] {
        let mut changed = frame.clone();
        changed[field] = Value::String(format!("{}x", frame[field].as_str().unwrap()));
        assert!(open(&d, &changed).is_err(), "{field}");
    }
    let mut changed = frame.clone();
    changed["sequence"] = 2.into();
    assert!(open(&d, &changed).is_err());
    let mut changed = frame.clone();
    let c = frame["ciphertext"].as_str().unwrap();
    changed["ciphertext"] = Value::String(format!("{}AA", &c[..c.len() - 2]));
    assert!(open(&d, &changed).is_err());
    assert!(!frame.to_string().contains("secret"));
}

#[test]
fn every_frame_is_sealed_under_a_nonce_of_its_own() {
    let d = device();
    let nonces: std::collections::HashSet<String> = (1..=64)
        .map(|sequence| {
            let frame = seal(&d, sequence, Direction::PhoneToDesktop, "request-1", &json!({})).unwrap();
            frame["nonce"].as_str().expect("the frame names its nonce").to_owned()
        })
        .collect();
    assert_eq!(nonces.len(), 64);
}

#[test]
fn fragmentation_preserves_80k_unicode_and_14mib_attachment_bytes_across_encryption() {
    use base64::Engine as _;
    let d = device();
    let body = format!("{}{}", "🙂".repeat(40000), "x".repeat(14 * 1024 * 1024));
    let packet = json!({"requestId": "large-request", "method": "POST", "path": "/api/companion/send", "deviceHeaders": {}, "bodyBase64": base64::engine::general_purpose::STANDARD.encode(body)});
    let parts = fragment(&packet).unwrap();
    assert!(parts.len() > 1);
    let mut receiver = Reassembler::default();
    let mut result = None;
    for (i, part) in parts.iter().enumerate() {
        let frame = seal(&d, i as u64 + 1, Direction::PhoneToDesktop, "large-request", part).unwrap();
        result = receiver.accept(&open(&d, &frame).unwrap(), "").unwrap();
    }
    assert_eq!(result.unwrap(), packet);
    assert_eq!(receiver.bytes(), 0);
}

#[test]
fn assembly_rejects_changed_metadata_duplicate_chunks_invalid_digest_and_bounded_memory() {
    let parts = fragment(&json!({"requestId": "a", "bodyBase64": "a".repeat(300000)})).unwrap();
    let mut r = Reassembler::default();
    r.accept(&parts[0], "").unwrap();
    assert!(r.accept(&parts[0], "").is_err());
    let mut fresh = Reassembler::default();
    fresh.accept(&parts[0], "").unwrap();
    let mut bad = parts[1].clone();
    bad["digest"] = "0".repeat(64).into();
    assert!(fresh.accept(&bad, "").is_err());
    let mut small = Reassembler::new(16);
    assert!(small.accept(&parts[0], "").is_err());
    let mut corrupt = Reassembler::default();
    let mut last = parts.last().unwrap().clone();
    last["data"] = "AA".into();
    for p in &parts[..parts.len() - 1] {
        corrupt.accept(p, "").unwrap();
    }
    assert!(corrupt.accept(&last, "").is_err());
}

#[test]
fn real_sqlite_endpoint_counters_survive_process_store_restart_and_reject_regression_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("counters.sqlite");
    let d = Direction::PhoneToDesktop;
    let mut store = SqliteReplayStore::open(&path).unwrap();
    assert_eq!(store.load("owner-room", "dev_one", 1, d).unwrap(), 0);
    store.save("owner-room", "dev_one", 1, d, 9).unwrap();
    assert!(store.save("owner-room", "dev_one", 1, d, 9).is_err());
    assert!(store.save("owner-room", "dev_one", 1, d, 8).is_err());
    assert_eq!(store.load("owner-room", "dev_one", 1, d).unwrap(), 9);
    store.close();
    store = SqliteReplayStore::open(&path).unwrap();
    assert_eq!(store.load("owner-room", "dev_one", 1, d).unwrap(), 9);
    store.save("owner-room", "dev_one", 1, d, 11).unwrap();
    assert_eq!(store.load("owner-room", "dev_one", 1, d).unwrap(), 11);
    assert_eq!(store.load("owner-room", "dev_one", 2, d).unwrap(), 0);
    assert_eq!(store.load("owner-room", "dev_one", 1, Direction::DesktopToPhone).unwrap(), 0);
    store.close();
    assert!(SqliteReplayStore::open(std::path::Path::new(":memory:")).is_err());
}
