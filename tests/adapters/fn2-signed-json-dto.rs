use super::*;
#[test]
fn fn2_signed_manifest_dto_keeps_future_numeric_and_real_private_key_metadata() {
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let key = Ed25519KeyPair::from_pkcs8(
        Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
            .unwrap()
            .as_ref(),
    )
    .unwrap();
    let mut der = vec![
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];
    der.extend_from_slice(key.public_key().as_ref());
    let public = format!(
        "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
        BASE64.encode(der)
    );
    for revision in ["1", "1.0"] {
        let text = format!(
            r#"{{"schema":"codevalanche.harness-manifest@1","revision":{revision},"generatedAt":"2026-10-08T00:00:00Z","expiresAt":"2099-12-19T10:00:00Z","channel":"recommended","npmPins":{{"schema":"codevalanche.cli-update.qualified-pins@1","generated":"synthetic","packages":[{{"packageName":"@future/tool","extra":{{"$serde_json::private::Number":"not a number"}},"numeric":0.5}}]}}}}"#
        );
        let mut message = b"codevalanche.harness-manifest@1\n".to_vec();
        message.extend_from_slice(text.as_bytes());
        let signature = BASE64.encode(key.sign(&message).as_ref());
        let result = parse_signed_harness_manifest(
            text.as_bytes(),
            &signature,
            "1.0.0",
            1,
            &[public.as_str()],
            1_900_000_000_000,
        );
        if revision == "1" {
            assert_eq!(
                result
                    .expect("future metadata must preserve original strict DOM")
                    .ignored_packages,
                vec!["@future/tool"]
            );
        } else {
            assert!(
                result.is_err(),
                "decimal revision must not acquire integer DTO semantics"
            );
        }
    }
}
