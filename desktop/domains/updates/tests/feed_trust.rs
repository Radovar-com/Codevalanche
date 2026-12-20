use base64::{engine::general_purpose::STANDARD, Engine};
use creator_native_updates::{canonicalize, verify_feed, SIGNATURE_DOMAIN, SIGNATURE_SCHEMA};
use ed25519_dalek::{
    pkcs8::{spki::der::pem::LineEnding, EncodePublicKey},
    Signer, SigningKey,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn signed(body: Value) -> (Value, String) {
    let key = SigningKey::from_bytes(&[7; 32]);
    let public = key.verifying_key();
    let pem = public.to_public_key_pem(LineEnding::LF).unwrap();
    let der = public.to_public_key_der().unwrap();
    let digest = format!("{:x}", Sha256::digest(der.as_bytes()));
    let signature = key.sign(format!("{SIGNATURE_DOMAIN}{}", canonicalize(&body)).as_bytes());
    let mut doc = body;
    doc["feedSignature"] = json!({"schema":SIGNATURE_SCHEMA,"keyId":format!("ed25519-{}",&digest[..16]),"signature":STANDARD.encode(signature.to_bytes())});
    (doc, pem)
}

#[test]
fn canonical_json_uses_javascript_utf16_key_order_and_number_format() {
    let value = json!({"\u{e000}":1,"\u{10000}":2,"large":1e21,"small":1e-7,"negativeZero":-0.0});
    assert_eq!(
        canonicalize(&value),
        "{\"large\":1e+21,\"negativeZero\":0,\"small\":1e-7,\"𐀀\":2,\"\":1}"
    );
}

#[test]
fn verified_body_removes_only_signature_and_rejects_tamper() {
    let body = json!({"version":"1.2.0","updatesHalted":false,"nested":{"z":1,"a":2}});
    let (mut doc, key) = signed(body.clone());
    assert_eq!(verify_feed(&doc, std::slice::from_ref(&key)).unwrap(), body);
    doc["updatesHalted"] = json!(true);
    assert_eq!(
        verify_feed(&doc, &[key]).unwrap_err(),
        "update_feed_signature_invalid"
    );
}

#[test]
fn trust_list_is_fail_closed_and_envelope_is_closed() {
    let (mut doc, key) = signed(json!({"version":"1.2.0"}));
    assert_eq!(
        verify_feed(&doc, &[]).unwrap_err(),
        "update_feed_trust_not_configured"
    );
    assert_eq!(
        verify_feed(&doc, &[key.clone(), "broken".into()]).unwrap_err(),
        "update_feed_trust_not_configured"
    );
    assert_eq!(
        verify_feed(&json!({}), std::slice::from_ref(&key)).unwrap_err(),
        "update_feed_unsigned"
    );
    doc["feedSignature"]["extra"] = json!(true);
    assert_eq!(
        verify_feed(&doc, &[key]).unwrap_err(),
        "update_feed_signature_invalid"
    );
}

#[test]
fn existing_typescript_signer_vector_verifies_in_native_code() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/javascript-feed.json")).unwrap();
    let body = verify_feed(
        &fixture["document"],
        &[fixture["publicKey"].as_str().unwrap().into()],
    )
    .unwrap();
    assert_eq!(canonicalize(&body), fixture["canonical"].as_str().unwrap());
}
