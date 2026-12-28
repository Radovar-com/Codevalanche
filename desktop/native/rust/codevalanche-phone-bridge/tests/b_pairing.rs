//! Ports of the pure pairing, nonce, signing and envelope tests:
//! desktop/bridge/__tests__/bridge.test.mjs (pairing codes, request signing,
//! the shared wire contract) and lan-pairing.test.mjs.
mod b_support;

use std::collections::HashSet;

use b_support::{FixedEntropy, Signed};
use base64::Engine as _;
use codevalanche_phone_bridge::pairing::*;
use codevalanche_phone_bridge::registry::{create_empty_device_registry, enrol_device, OsEntropy};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

// ── pairing codes (bridge.test.mjs) ─────────────────────────────────────────

#[test]
fn a_pairing_code_is_six_digits_and_carries_a_bounded_lifetime() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    assert_eq!(pending.code.len(), 6);
    assert!(pending.code.bytes().all(|byte| byte.is_ascii_digit()));
    assert_eq!(pending.expires_at - pending.issued_at, PAIRING_CODE_TTL_MS);
    assert!(!pending.redeemed);
}

#[test]
fn a_code_with_a_leading_zero_keeps_all_six_digits() {
    let pending = mint_pairing_code(0, &FixedEntropy { byte: 1, integer: 42 });
    assert_eq!(pending.code, "000042");
}

fn fixed_pending() -> PendingPairing {
    mint_pairing_code(0, &FixedEntropy { byte: 0xab, integer: 123_456 })
}

#[test]
fn the_correct_code_is_accepted_exactly_once() {
    let mut pending = fixed_pending();
    assert_eq!(evaluate_pairing_redemption(Some(&pending), &json!("123456"), 10), Ok(()));
    pending.redeemed = true;
    assert_eq!(evaluate_pairing_redemption(Some(&pending), &json!("123456"), 20), Err(PairingRefusal::AlreadyUsed));
    assert_eq!(PairingRefusal::AlreadyUsed.as_str(), "pairing_code_already_used");
}

#[test]
fn an_expired_code_is_refused_even_when_it_is_the_right_code() {
    let verdict = evaluate_pairing_redemption(Some(&fixed_pending()), &json!("123456"), PAIRING_CODE_TTL_MS + 1);
    assert_eq!(verdict.unwrap_err().as_str(), "pairing_code_expired");
}

#[test]
fn no_code_can_be_redeemed_while_pairing_is_closed() {
    assert_eq!(evaluate_pairing_redemption(None, &json!("123456"), 0).unwrap_err().as_str(), "pairing_not_open");
}

#[test]
fn a_wrong_code_and_a_non_string_code_are_both_refused() {
    let pending = fixed_pending();
    for bad in [json!("123457"), json!(123456), json!("12345")] {
        assert_eq!(evaluate_pairing_redemption(Some(&pending), &bad, 1).unwrap_err().as_str(), "pairing_code_invalid");
    }
    // The typed code is trimmed like String.prototype.trim.
    assert_eq!(evaluate_pairing_redemption(Some(&pending), &json!(" 123456\u{FEFF}"), 1), Ok(()));
}

// ── the nonce (lan-pairing.test.mjs) ────────────────────────────────────────

#[test]
fn minting_a_pairing_also_mints_a_single_use_high_entropy_nonce() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    assert!(pending.nonce.len() == 64 && pending.nonce.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    assert_eq!(pending.expires_at - pending.issued_at, PAIRING_CODE_TTL_MS);
}

#[test]
fn two_mints_never_produce_the_same_nonce() {
    let seen: HashSet<String> = (0..64).map(|_| mint_pairing_code(0, &OsEntropy).nonce).collect();
    assert_eq!(seen.len(), 64);
}

#[test]
fn the_nonce_is_not_derivable_from_the_six_digits_shown_on_screen() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    // The nonce carries its own 32 bytes; the code is a separate draw.
    assert_ne!(pending.nonce, format!("{:0>64}", pending.code));
    assert_eq!(pending.nonce.len(), 64);
}

#[test]
fn a_scanned_nonce_redeems_the_pending_pairing() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    assert_eq!(evaluate_pairing_redemption(Some(&pending), &json!({ "nonce": pending.nonce }), 2_000), Ok(()));
}

#[test]
fn a_typed_code_still_redeems_the_same_pending_pairing() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    assert_eq!(evaluate_pairing_redemption(Some(&pending), &json!(pending.code), 2_000), Ok(()));
    assert_eq!(evaluate_pairing_redemption(Some(&pending), &json!({ "code": pending.code }), 2_000), Ok(()));
}

#[test]
fn a_wrong_nonce_is_refused_and_says_nonce_not_which_half_was_wrong() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    let verdict = evaluate_pairing_redemption(Some(&pending), &json!({ "nonce": "f".repeat(64) }), 2_000);
    assert_eq!(verdict.unwrap_err().as_str(), "pairing_nonce_invalid");
}

#[test]
fn a_nonce_of_the_wrong_length_is_refused_without_a_comparison() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    for bad in [json!(""), json!("f".repeat(63)), json!("f".repeat(65)), json!(42), Value::Null, json!({})] {
        let verdict = evaluate_pairing_redemption(Some(&pending), &json!({ "nonce": bad }), 2_000);
        assert_eq!(verdict, Err(PairingRefusal::NonceInvalid));
    }
}

#[test]
fn an_expired_pairing_refuses_the_nonce_too_not_only_the_code() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    let verdict = evaluate_pairing_redemption(Some(&pending), &json!({ "nonce": pending.nonce }), 1_000 + PAIRING_CODE_TTL_MS + 1);
    assert_eq!(verdict, Err(PairingRefusal::Expired));
}

#[test]
fn fail_closed_naming_both_a_code_and_a_nonce_is_refused_as_ambiguous() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    let verdict = evaluate_pairing_redemption(Some(&pending), &json!({ "code": pending.code, "nonce": pending.nonce }), 2_000);
    assert_eq!(verdict.unwrap_err().as_str(), "pairing_secret_ambiguous");
}

#[test]
fn an_empty_submission_is_refused_never_treated_as_a_match() {
    let pending = mint_pairing_code(1_000, &OsEntropy);
    for bad in [json!({}), Value::Null, json!([]), json!(42)] {
        assert!(evaluate_pairing_redemption(Some(&pending), &bad, 2_000).is_err(), "{bad} must be refused");
    }
}

#[test]
fn a_closed_pairing_window_refuses_a_nonce_that_was_valid_a_moment_ago() {
    let verdict = evaluate_pairing_redemption(None, &json!({ "nonce": "a".repeat(64) }), 2_000);
    assert_eq!(verdict, Err(PairingRefusal::NotOpen));
}

// ── request signing (bridge.test.mjs) ───────────────────────────────────────

struct Paired {
    registry: codevalanche_phone_bridge::registry::Registry,
    device_id: String,
    secret: String,
}

fn paired_fixture() -> Paired {
    let enrolment = enrol_device(&create_empty_device_registry(), Some(&json!("phone")), None, None, 0, &OsEntropy);
    Paired { registry: enrolment.registry, device_id: enrolment.device_id, secret: enrolment.device_secret }
}

#[test]
fn a_correctly_signed_request_is_accepted() {
    let p = paired_fixture();
    let signed = Signed::new(&p.device_id, &p.secret, "GET", "/mirror/runs", 1000, "");
    assert!(verify_signed_request(&p.registry, "GET", "/mirror/runs", "", &signed.headers(), 1000).is_ok());
}

#[test]
fn an_unsigned_request_is_refused() {
    let p = paired_fixture();
    let verdict = verify_signed_request(&p.registry, "GET", "/mirror/runs", "", &DeviceHeaders::default(), 0);
    assert_eq!(verdict.unwrap_err().as_str(), "missing_device_headers");
}

#[test]
fn a_signature_from_an_unknown_device_is_refused() {
    let p = paired_fixture();
    let signed = Signed::new(&p.device_id, &p.secret, "GET", "/mirror/runs", 1000, "");
    let empty = create_empty_device_registry();
    let verdict = verify_signed_request(&empty, "GET", "/mirror/runs", "", &signed.headers(), 1000);
    assert_eq!(verdict.unwrap_err(), AuthRefusal::UnknownDevice);
}

#[test]
fn a_signature_replayed_outside_the_skew_window_is_refused() {
    let p = paired_fixture();
    let signed = Signed::new(&p.device_id, &p.secret, "GET", "/mirror/runs", 1000, "");
    assert!(verify_signed_request(&p.registry, "GET", "/mirror/runs", "", &signed.headers(), 1000 + SIGNATURE_SKEW_TOLERANCE_MS).is_ok());
    assert!(verify_signed_request(&p.registry, "GET", "/mirror/runs", "", &signed.headers(), 1000 - SIGNATURE_SKEW_TOLERANCE_MS).is_ok());
    let outside = verify_signed_request(&p.registry, "GET", "/mirror/runs", "", &signed.headers(), 1000 + SIGNATURE_SKEW_TOLERANCE_MS + 1);
    assert_eq!(outside.unwrap_err().as_str(), "timestamp_out_of_tolerance");
}

#[test]
fn a_signature_is_bound_to_the_path_it_cannot_be_moved_to_another_route() {
    let p = paired_fixture();
    let signed = Signed::new(&p.device_id, &p.secret, "GET", "/mirror/runs", 1000, "");
    let verdict = verify_signed_request(&p.registry, "GET", "/mirror/runs/run_1/events", "", &signed.headers(), 1000);
    assert_eq!(verdict.unwrap_err().as_str(), "signature_mismatch");
}

#[test]
fn a_signature_is_bound_to_the_method() {
    let p = paired_fixture();
    let signed = Signed::new(&p.device_id, &p.secret, "GET", "/mirror/runs", 1000, "");
    assert_eq!(verify_signed_request(&p.registry, "POST", "/mirror/runs", "", &signed.headers(), 1000).unwrap_err(), AuthRefusal::SignatureMismatch);
}

#[test]
fn a_signature_is_bound_to_the_body() {
    let p = paired_fixture();
    let signed = Signed::new(&p.device_id, &p.secret, "POST", "/x", 1000, r#"{"a":1}"#);
    assert_eq!(verify_signed_request(&p.registry, "POST", "/x", r#"{"a":2}"#, &signed.headers(), 1000).unwrap_err(), AuthRefusal::SignatureMismatch);
}

#[test]
fn a_malformed_timestamp_is_refused_rather_than_coerced() {
    let p = paired_fixture();
    for bad in ["not-a-number", "1e3", "-5", "12.5", "\u{0661}"] {
        let headers = DeviceHeaders { device_id: Some(&p.device_id), timestamp: Some(bad), signature: Some("aa") };
        assert_eq!(verify_signed_request(&p.registry, "GET", "/mirror/runs", "", &headers, 0).unwrap_err().as_str(), "timestamp_malformed", "{bad}");
    }
    // An absurdly long digit string is Infinity in JavaScript: out of tolerance.
    let huge = "9".repeat(400);
    let headers = DeviceHeaders { device_id: Some(&p.device_id), timestamp: Some(&huge), signature: Some("aa") };
    assert_eq!(preverify_signed_request(&p.registry, &headers, 0).unwrap_err(), AuthRefusal::TimestampOutOfTolerance);
}

#[test]
fn headers_are_trimmed_and_an_upper_case_signature_is_a_mismatch() {
    let p = paired_fixture();
    let signed = Signed::new(&p.device_id, &p.secret, "GET", "/a", 1000, "");
    let padded_id = format!(" {} ", p.device_id);
    let padded_signature = format!("{}\t", signed.signature);
    let headers = DeviceHeaders { device_id: Some(&padded_id), timestamp: Some(" 1000"), signature: Some(&padded_signature) };
    assert!(verify_signed_request(&p.registry, "GET", "/a", "", &headers, 1000).is_ok());
    let upper = signed.signature.to_uppercase();
    let headers = DeviceHeaders { device_id: Some(&p.device_id), timestamp: Some("1000"), signature: Some(&upper) };
    assert_eq!(verify_signed_request(&p.registry, "GET", "/a", "", &headers, 1000).unwrap_err(), AuthRefusal::SignatureMismatch);
}

// ── the shared wire contract (bridge.test.mjs) ──────────────────────────────

const GOLDEN_SECRET: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const GOLDEN_VECTORS: [(&str, &str, &str, &str, &str); 4] = [
    ("GET", "/mirror/runs", "1780000000000", "", "025f61df2a0aba221285e13dd2fab59c15b2bb75c2a0330a884fa5371dea7fa9"),
    ("GET", "/mirror/runs/run_abc/events", "1780000000000", "", "ec7820a74fd0f27114ea7ac98797cd474796ce38a5420d44b03715cef96fef50"),
    ("POST", "/pair", "1780000000000", r#"{"code":"123456"}"#, "a7a1c987052614a2ff44f9052dbb4658280a738ede1d57dc7fa8508fc54ec086"),
    ("GET", "/mirror/runs?q=ă😀", "1780000000001", "", "c48bf0b51a796063cb39cbee7918f0c54b1dd2493438382194b0e2490974783b"),
];

#[test]
fn the_desktop_verifier_reproduces_the_shared_golden_signatures() {
    for (method, path, timestamp, body, signature) in GOLDEN_VECTORS {
        assert_eq!(sign_request(GOLDEN_SECRET, &build_signature_payload(method, path, timestamp, Some(body))), signature, "{method} {path}");
    }
}

#[test]
fn the_canonical_string_is_exactly_method_path_timestamp_sha256_body() {
    let payload = build_signature_payload("get", "/mirror/runs", "7", Some("hi"));
    let fields: Vec<&str> = payload.split('\n').collect();
    assert_eq!(fields.len(), 4);
    assert_eq!(fields[0], "GET", "the method is upper-cased before signing");
    assert_eq!(fields[1], "/mirror/runs");
    assert_eq!(fields[2], "7");
    assert_eq!(fields[3], format!("{:x}", Sha256::digest(b"hi")));
}

#[test]
fn an_absent_body_signs_identically_to_an_empty_body() {
    assert_eq!(build_signature_payload("GET", "/x", "1", None), build_signature_payload("GET", "/x", "1", Some("")));
}

// ── single-use write signatures and the refusal answer (bridge.test.mjs) ────

#[test]
fn delete_the_line_a_captured_write_cannot_be_replayed_signatures_are_single_use() {
    let ledger = WriteSignatureLedger::new();
    assert!(ledger.claim("sig-a", 1_000));
    assert!(!ledger.claim("sig-a", 1_001), "the same write signature twice is a replay");
    assert!(ledger.claim("sig-b", 1_002));
    // Remembered for longer than the skew window, then evicted.
    assert!(!ledger.claim("sig-a", 1_000 + WRITE_SIGNATURE_MEMORY_MS));
    assert!(ledger.claim("sig-c", 1_000 + WRITE_SIGNATURE_MEMORY_MS + 3));
    assert_eq!(ledger.len(), 1, "expired signatures are evicted on the way through");
    const { assert!(WRITE_SIGNATURE_MEMORY_MS > SIGNATURE_SKEW_TOLERANCE_MS * 2) };
    assert_eq!(codevalanche_phone_bridge::pairing::signing::signature_already_used(), json!({ "ok": false, "error": "signature_already_used" }));
}

#[test]
fn only_the_clock_window_refusal_is_named_to_the_phone() {
    assert_eq!(device_authentication_failure("timestamp_out_of_tolerance"), json!({ "ok": false, "error": "timestamp_out_of_tolerance" }));
    for reason in ["missing_device_headers", "unknown_device", "timestamp_malformed", "signature_mismatch"] {
        assert_eq!(device_authentication_failure(reason), json!({ "ok": false, "error": "unauthorized" }));
    }
}

// ── the envelope (lan-pairing.test.mjs) ─────────────────────────────────────

fn spki() -> String {
    base64::engine::general_purpose::STANDARD.encode(Sha256::digest(b"codevalanche-test-identity"))
}
const ENDPOINT: &str = "https://192.168.1.20:7788";

fn envelope(overrides: Value) -> String {
    let mut value = json!({
        "v": LAN_PAIRING_ENVELOPE_VERSION,
        "bridgeId": derive_bridge_id(&spki()),
        "tls": { "spkiSha256": spki() },
        "endpoints": [ENDPOINT],
        "nonce": "a".repeat(64),
        "code": "123456",
        "expiresAt": 10_000,
    });
    for (key, entry) in overrides.as_object().unwrap() {
        value[key] = entry.clone();
    }
    value.to_string()
}

#[test]
fn the_lan_envelope_names_the_version_the_identity_the_pin_and_an_https_endpoint() {
    let text = build_lan_pairing_envelope("654321", &"b".repeat(64), &[ENDPOINT.to_owned()], 41_000, &spki(), None, None).unwrap();
    let expected = format!(
        r#"{{"v":3,"bridgeId":"{}","tls":{{"spkiSha256":"{}"}},"endpoints":["{ENDPOINT}"],"nonce":"{}","code":"654321","expiresAt":41000}}"#,
        derive_bridge_id(&spki()),
        spki(),
        "b".repeat(64)
    );
    assert_eq!(text, expected, "exactly the declared fields, in the declared order");
    assert_eq!(derive_bridge_id(&spki()).len(), 16);
}

#[test]
fn bridge_id_is_derived_from_the_pin_so_the_two_can_never_disagree() {
    let digest = Sha256::digest(b"codevalanche-test-identity");
    let expected: String = digest[..8].iter().map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(derive_bridge_id(&spki()), expected);
}

#[test]
fn minting_refuses_a_plaintext_endpoint_instead_of_publishing_one() {
    let refused = build_lan_pairing_envelope("654321", &"b".repeat(64), &["http://192.168.1.20:7788".to_owned()], 41_000, &spki(), None, None);
    assert_eq!(refused.unwrap_err(), EnvelopeError::EndpointInsecure);
    let credentials = build_lan_pairing_envelope("654321", &"b".repeat(64), &["https://u:p@192.168.1.20:7788".to_owned()], 41_000, &spki(), None, None);
    assert_eq!(credentials.unwrap_err(), EnvelopeError::EndpointInsecure);
}

#[test]
fn minting_refuses_to_publish_an_envelope_with_no_tls_identity() {
    let refused = build_lan_pairing_envelope("654321", &"b".repeat(64), &[ENDPOINT.to_owned()], 41_000, "", None, None);
    assert!(refused.unwrap_err().as_str().contains("spki"));
}

#[test]
fn minting_refuses_a_bad_nonce_a_bad_code_and_no_endpoint() {
    let endpoints = [ENDPOINT.to_owned()];
    assert_eq!(build_lan_pairing_envelope("654321", &"B".repeat(64), &endpoints, 1, &spki(), None, None).unwrap_err(), EnvelopeError::NonceInvalid);
    assert_eq!(build_lan_pairing_envelope("65432", &"b".repeat(64), &endpoints, 1, &spki(), None, None).unwrap_err(), EnvelopeError::CodeInvalid);
    assert_eq!(build_lan_pairing_envelope("654321", &"b".repeat(64), &[], 1, &spki(), None, None).unwrap_err(), EnvelopeError::EndpointMissing);
}

#[test]
fn a_well_formed_current_envelope_parses_and_reports_what_to_pin() {
    let parsed = parse_pairing_envelope(&envelope(json!({})), 9_000).unwrap();
    assert_eq!(parsed.spki_sha256, spki());
    assert_eq!(parsed.endpoints[0], ENDPOINT);
    assert_eq!(parsed.nonce, "a".repeat(64));
}

// Several PCs (18 Dec 2026): a PC pasting this envelope as a pairing key shows
// "Waiting for approval on <hostName>" and keeps the relay route for later.
#[test]
fn a_parsed_envelope_keeps_the_pc_name_and_a_valid_relay_route_and_drops_an_invalid_one() {
    let relay = json!({ "v": 1, "url": "wss://relay.example/v1/companion-relay/room_1", "roomId": "room_1", "pairDeviceId": "pair_1", "epoch": 3 });
    let parsed = parse_pairing_envelope(&envelope(json!({ "hostName": " Birou ", "relay": relay })), 9_000).unwrap();
    assert_eq!(parsed.host_name.as_deref(), Some("Birou"));
    let route = parsed.relay.expect("the relay route");
    assert_eq!((route.room_id.as_str(), route.pair_device_id.as_str(), route.epoch), ("room_1", "pair_1", 3));

    let bad_relay = json!({ "v": 1, "url": "ws://relay.example/v1/companion-relay/room_1", "roomId": "room_1", "pairDeviceId": "pair_1", "epoch": 3 });
    let parsed = parse_pairing_envelope(&envelope(json!({ "hostName": "10.0.0.1", "relay": bad_relay })), 9_000).unwrap();
    assert_eq!((parsed.host_name, parsed.relay), (None, None), "an address is not a name; a plaintext relay is not a route");
}

#[test]
fn an_unknown_version_is_refused_rather_than_best_guessed() {
    assert_eq!(parse_pairing_envelope(&envelope(json!({ "v": 99 })), 9_000).unwrap_err(), "envelope_version_unsupported");
}

#[test]
fn delete_the_line_a_plaintext_endpoint_refuses_the_whole_envelope() {
    let text = envelope(json!({ "endpoints": ["http://192.168.1.20:7788"] }));
    assert_eq!(parse_pairing_envelope(&text, 9_000).unwrap_err(), "envelope_endpoint_insecure");
}

#[test]
fn one_plaintext_endpoint_among_https_ones_still_refuses_the_envelope() {
    let text = envelope(json!({ "endpoints": [ENDPOINT, "http://10.0.0.5:7788"] }));
    assert_eq!(parse_pairing_envelope(&text, 9_000).unwrap_err(), "envelope_endpoint_insecure");
}

#[test]
fn an_expired_envelope_is_refused_replaying_a_photographed_qr_gains_nothing() {
    assert_eq!(parse_pairing_envelope(&envelope(json!({ "expiresAt": 10_000 })), 10_001).unwrap_err(), "envelope_expired");
}

#[test]
fn a_bridge_id_that_disagrees_with_the_pin_is_refused_as_inconsistent() {
    let text = envelope(json!({ "bridgeId": "0".repeat(16) }));
    assert_eq!(parse_pairing_envelope(&text, 9_000).unwrap_err(), "envelope_identity_inconsistent");
}

#[test]
fn a_missing_pin_is_refused_there_would_be_nothing_to_verify_the_socket_against() {
    assert_eq!(parse_pairing_envelope(&envelope(json!({ "tls": {} })), 9_000).unwrap_err(), "envelope_pin_missing");
}

#[test]
fn a_malformed_nonce_is_refused_rather_than_sent() {
    for bad in [json!(""), json!("xyz"), json!("a".repeat(63)), json!("A".repeat(64)), json!(12345), Value::Null] {
        assert_eq!(parse_pairing_envelope(&envelope(json!({ "nonce": bad })), 9_000).unwrap_err(), "envelope_nonce_invalid");
    }
}

#[test]
fn junk_that_is_not_json_at_all_is_refused_without_throwing() {
    for junk in ["", "not json", "[]", "null", "42"] {
        assert_eq!(parse_pairing_envelope(junk, 9_000).unwrap_err(), "envelope_malformed", "{junk:?}");
    }
}

#[test]
fn no_endpoints_at_all_is_refused_there_is_nowhere_to_verify() {
    assert_eq!(parse_pairing_envelope(&envelope(json!({ "endpoints": [] })), 9_000).unwrap_err(), "envelope_endpoint_missing");
}

#[test]
fn the_pin_is_the_base64_sha256_of_the_served_spki() {
    assert_eq!(spki_sha256_of_certificate(b"codevalanche-test-identity"), spki());
}

// ── the relay block on the QR (PREDARE.md, "Contractul QR") ────────────────

fn relay_descriptor() -> RelayQrDescriptor {
    RelayQrDescriptor {
        v: 1,
        url: "wss://codevalanche-companion-relay.codevalanche.workers.dev/v1/companion-relay/room_A-1".to_owned(),
        room_id: "room_A-1".to_owned(),
        pair_device_id: "pair_0123".to_owned(),
        epoch: 1,
    }
}

#[test]
fn the_relay_block_is_appended_last_in_the_contract_shape() {
    let lan = build_lan_pairing_envelope("654321", &"b".repeat(64), &[ENDPOINT.to_owned()], 41_000, &spki(), None, None).unwrap();
    let with_relay =
        build_lan_pairing_envelope("654321", &"b".repeat(64), &[ENDPOINT.to_owned()], 41_000, &spki(), None, Some(&relay_descriptor())).unwrap();
    assert!(with_relay.starts_with(&lan[..lan.len() - 1]), "the LAN fields are unchanged and first");
    assert!(with_relay.ends_with(
        r#","relay":{"v":1,"url":"wss://codevalanche-companion-relay.codevalanche.workers.dev/v1/companion-relay/room_A-1","roomId":"room_A-1","pairDeviceId":"pair_0123","epoch":1}}"#
    ));
}

#[test]
fn a_relay_route_the_phone_would_refuse_is_never_minted() {
    for broken in [
        RelayQrDescriptor { epoch: 0, ..relay_descriptor() },
        RelayQrDescriptor { url: relay_descriptor().url + "?x=1", ..relay_descriptor() },
        RelayQrDescriptor { url: relay_descriptor().url.replace("wss:", "https:"), ..relay_descriptor() },
        RelayQrDescriptor { room_id: "other".to_owned(), ..relay_descriptor() },
        RelayQrDescriptor { pair_device_id: "has space".to_owned(), ..relay_descriptor() },
    ] {
        let refused = build_lan_pairing_envelope("654321", &"b".repeat(64), &[ENDPOINT.to_owned()], 41_000, &spki(), None, Some(&broken));
        assert_eq!(refused.unwrap_err(), EnvelopeError::RelayInvalid);
    }
}
