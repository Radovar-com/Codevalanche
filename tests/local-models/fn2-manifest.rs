#[test]
fn signed_manifest_corpus_preserves_native_shape_clock_and_signature_rules() {
    use base64::Engine;
    use serde_json::Value;
    let corpus: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/harness-manifest-signed-corpus.json"
    )))
    .unwrap();
    let keys_doc: Value =
        serde_json::from_str(corpus["trustedKeysJson"].as_str().unwrap()).unwrap();
    let keys = keys_doc["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| k["publicKeyPem"].as_str().unwrap().to_string())
        .collect::<Vec<_>>();
    for case in corpus["cases"].as_array().unwrap() {
        let mut bytes = base64::engine::general_purpose::STANDARD
            .decode(case["bytesBase64"].as_str().unwrap())
            .unwrap();
        bytes.extend(std::iter::repeat_n(
            b' ',
            case["suffixSpaces"].as_u64().unwrap_or(0) as usize,
        ));
        let selected = if case["keyList"] == true {
            keys.clone()
        } else {
            vec![case["publicKeyPem"]
                .as_str()
                .unwrap_or(corpus["publicKeyPem"].as_str().unwrap())
                .to_string()]
        };
        let result = super::verify_document(
            &bytes,
            case["signature"].as_str().unwrap(),
            &selected,
            Some(corpus["nowMs"].as_i64().unwrap()),
        );
        assert_eq!(
            result.is_ok(),
            case["accepted"].as_bool().unwrap(),
            "case {} result {:?}",
            case["id"],
            result.err()
        );
    }
}
#[test]
fn manifest_package_derives_only_pinned_registry_url_and_exact_payload() {
    let v = serde_json::json!({"cliVersion":"1.2.3","descriptor":"{}","descriptorSha256":"a".repeat(64),"executableSha256":"b".repeat(64),"archive":{"sizeBytes":10,"sha256":"c".repeat(64),"sha512":"x"},"publisher":{"version":"1.2.3-win32-x64","npmSignature":"AAAA","thumbprintSha256":"d".repeat(64)}});
    assert!(super::codex_descriptor(&v).is_err());
}
#[test]
fn trusted_key_list_corpus_matches_the_existing_native_parser() {
    let corpus: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/harness-manifest-signed-corpus.json"
    )))
    .unwrap();
    for case in corpus["trustedKeyListCases"].as_array().unwrap() {
        assert_eq!(
            super::keys_from_document(case["text"].as_str().unwrap().as_bytes()).is_ok(),
            case["valid"].as_bool().unwrap(),
            "{}",
            case["id"]
        );
    }
}
