//! Values the Node modules produced (web-remote/pairingCode.mjs, keys.mjs,
//! cloudflare/companion/room.mjs, webRemoteService.mjs's host credential, all
//! on Node 24 with WebCrypto, 17 Dec 2026). A browser and an old desktop must
//! compute the same rooms, codes, fingerprints and proofs as this port.
use super::codec::b64;
use super::keys::{self, CredentialContext, PublicKeys};
use super::ordered::Ordered;
use super::pairing_code::{self, MatchingInput};

#[test]
fn rooms_codes_and_commitments_match_node() {
    assert_eq!(pairing_code::derive_room_id(&"h".repeat(43)).ok().as_deref(), Some("1mM9HaAkKZis75Sf5LFDLIQLVQmo-imVEMyp-Q_FXmc"));
    let lane = pairing_code::derive_pairing("abcd-efgh", "owner").ok();
    assert_eq!(lane.as_ref().map(|l| l.host_token.as_str()), Some("dqsNNSSWIHEMrwBaeKYtRgRDkgHmAVlMrj8neHuJn24"));
    assert_eq!(lane.as_ref().map(|l| l.room_id.as_str()), Some("ch2BxWUnTgDZVvfKX-MjKup7bl55Ww_8cImpC_iBinY"));
    assert_eq!(lane.as_ref().map(|l| l.device.secret.as_str()), Some("c90e797f00774ff65f0e10b9151ebea1ca68a167231caf55f3ef2c6ea4215710"));
    assert_eq!(pairing_code::commitment(&"f".repeat(64), &"a".repeat(64)), "8efb9d8bd80fb463d2a3450ad37b52841851414111f98c654fd47a66ca42f335");
    let code = pairing_code::matching_code(&MatchingInput {
        pair_room_id: "p",
        room_id: "r",
        desktop_fingerprint: "d",
        client_fingerprint: "c",
        desktop_nonce: "n1",
        browser_nonce: "n2",
    });
    assert_eq!(code, "012908");
}

const PUBLIC: &str = r#"{"signing":{"kty":"EC","crv":"P-256","x":"-Rv3zWtAtSrSH43xfxAbgk44oYqVYDojaPVA4gQD82o","y":"SodWlDVlRW23jp483n5c37O0WLwgUlTSDg84vcGNqos"},"exchange":{"kty":"EC","crv":"P-256","x":"-Rv3zWtAtSrSH43xfxAbgk44oYqVYDojaPVA4gQD82o","y":"SodWlDVlRW23jp483n5c37O0WLwgUlTSDg84vcGNqos"}}"#;

#[test]
fn a_browser_signed_request_and_key_fingerprint_match_node() {
    let value: serde_json::Value = serde_json::from_str(PUBLIC).unwrap_or_default();
    let public = PublicKeys::validate(&value).ok();
    let Some(public) = public else { panic!("node keys must validate") };
    assert_eq!(public.fingerprint(), "93fec2ed8264643cdb87889f95d0fb6dfab9b0ba8a43f6d68bc1768c405a5351");
    let text = r#"{"sessionId":"s","accountSessionId":"a","requestId":"r","method":"POST","path":"/x","body":{"z":1,"a":[2.5,1e+21,"é\n"],"m":{"b":true,"a":null}},"timestamp":5}"#;
    let signed = Ordered::parse(text).unwrap_or(Ordered::Null);
    let signature = "2ATHlbSsxP8F-bxDioP9H5FToSpPQdzbSwXUa3fPyFpZvSqV0TFYpaS0xYGbkKnDVmEPqCNaFj3ZIwudfkzPFQ";
    assert!(keys::verify(&public, &signed, signature), "a WebCrypto proof verifies in Rust");
    let reordered = Ordered::parse(&text.replace(r#""b":true,"a":null"#, r#""a":null,"b":true"#)).unwrap_or(Ordered::Null);
    assert!(!keys::verify(&public, &reordered, signature));
}

#[test]
fn web_credentials_expand_as_node_does() {
    let shared: Vec<u8> = (0u8..32).collect();
    let credentials = keys::expand_credentials(&shared, &CredentialContext { room_id: "room", device_id: "device", epoch: 1 });
    assert_eq!(credentials.as_ref().map(|c| b64(&c.key)).as_deref(), Some("KF-cM6ndTTUuIV_MMgB_Ikshcj1JHwJ3EXnhVw79Wds"));
    assert_eq!(credentials.as_ref().map(|c| c.route_token.as_str()), Some("kjLacE_Q8kR8vh4Bn10S9ozIOyoUV3tBxn7QfuTB2UU"));
}

#[test]
fn the_web_room_host_credential_matches_node() {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, "h".repeat(43).as_bytes());
    assert_eq!(b64(ring::hmac::sign(&key, b"Codevalanche web remote host v1").as_ref()), "X6CVfL45vwMtHjIYZCvPlM1FIHrPFpzYIbpExka9VRM");
}
