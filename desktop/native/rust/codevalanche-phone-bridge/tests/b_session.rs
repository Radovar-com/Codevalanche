//! Tests for the port of desktop/bridge/session.mjs (Node has no dedicated
//! test file; these pin the token shape `verifyCodevalancheSession` reads).
mod b_support;

use std::sync::Arc;

use b_support::ManualClock;
use base64::Engine as _;
use codevalanche_phone_bridge::pairing::session::iso_timestamp;
use codevalanche_phone_bridge::pairing::*;
use codevalanche_phone_bridge::registry::OsEntropy;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

const SECRET: &str = "0123456789abcdef0123456789abcdef";

#[test]
fn the_token_is_base64url_json_dot_base64url_hmac_with_the_local_owner_claims() {
    let token = mint_bridge_session_token(Some(SECRET), 1_780_000_000_000, BRIDGE_SESSION_TTL_MS, &OsEntropy).unwrap();
    assert_eq!(token.expires_at_ms, 1_780_000_000_000 + BRIDGE_SESSION_TTL_MS);
    let (payload, signature) = token.value.split_once('.').unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(payload.as_bytes());
    assert_eq!(base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(signature).unwrap(), mac.finalize().into_bytes().to_vec());
    let decoded: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
    assert_eq!(
        decoded["claims"],
        json!({
            "tenantId": "local-dev", "userId": "local-user", "displayName": "Local Codevalanche", "email": null,
            "avatarUrl": null, "groups": [], "provider": "codevalanche-desktop",
            "expiresAt": "2026-05-28T20:31:40.000Z", "source": "local-dev", "sourceVersion": null,
        })
    );
    assert_eq!(decoded["issuedAtMs"], 1_780_000_000_000_i64);
    assert_eq!(decoded["jti"].as_str().unwrap().len(), 36);
}

#[test]
fn no_session_is_minted_without_a_full_length_secret() {
    for secret in [None, Some(""), Some("short"), Some("   0123456789abcdef0123456789abcde   ")] {
        assert!(mint_bridge_session_token(secret, 0, BRIDGE_SESSION_TTL_MS, &OsEntropy).is_none(), "{secret:?}");
        assert!(!BridgeSessionCredential::new(secret.map(str::to_owned), Arc::new(|| 0)).available());
    }
}

#[test]
fn the_credential_is_cached_and_re_minted_before_it_expires() {
    let clock = ManualClock::new(1_000);
    let credential = BridgeSessionCredential::new(Some(SECRET.to_owned()), clock.clock());
    let first = credential.cookie_header().unwrap();
    assert!(first.starts_with("codevalanche_session="));
    clock.advance(BRIDGE_SESSION_TTL_MS - BRIDGE_SESSION_REFRESH_BEFORE_MS - 1);
    assert_eq!(credential.cookie_header().unwrap(), first, "still fresh: the same token");
    clock.advance(1);
    assert_ne!(credential.cookie_header().unwrap(), first, "re-minted before it could expire mid-call");
}

#[test]
fn iso_timestamps_match_date_to_iso_string() {
    assert_eq!(iso_timestamp(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso_timestamp(951_782_400_123), "2000-02-29T00:00:00.123Z");
    assert_eq!(iso_timestamp(-1), "1969-12-31T23:59:59.999Z");
}
