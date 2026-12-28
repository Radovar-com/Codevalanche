#[test]
fn signed_bundled_descriptor_verifies_and_tampering_refuses() {
    let raw = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../desktop/runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json"
    ));
    let sig = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../desktop/runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json.sig"
    ));
    assert!(super::verify_pack_signature(raw, sig));
    assert!(!super::verify_pack_signature(
        &raw.replace("b12977", "b99999"),
        sig
    ));
    assert!(!super::verify_pack_signature(raw, "AAAA"));
}
#[test]
fn canonical_descriptor_digest_keeps_original_typescript_order() {
    let v: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../desktop/runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json"
    )))
    .unwrap();
    let raw = super::canonical_descriptor(&v).unwrap();
    assert!(raw.starts_with(
        "{\"format\":\"creator-runtime-pack/v1\",\"packId\":\"llama-cpp-vulkan-x64\""
    ));
    assert!(raw.ends_with("}]}"));
}

/// The b12977 engine replaces an already activated b10453 or b10660 pack.
/// Activation refuses a different descriptor at the same packRevision ("a fork,
/// not an update"); PCs that ran local models activated b10453 at revision 1,
/// and PCs that took the b10660 build activated revision 2, so the new pin must
/// carry a higher revision than both or it could never install there.
#[test]
fn the_bundled_llama_pack_supersedes_the_activated_b10453_and_b10660_revisions() {
    const ACTIVATED_B10453_REVISION: u64 = 1;
    const ACTIVATED_B10660_REVISION: u64 = 2;
    let v: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../desktop/runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json"
    )))
    .unwrap();
    assert_eq!(v["engineVersion"], "b12977");
    let revision = v["packRevision"].as_u64().unwrap();
    assert!(revision > ACTIVATED_B10453_REVISION);
    assert!(revision > ACTIVATED_B10660_REVISION);
}

/// The file that names the active engine is believed only when every field agrees with the
/// signed description. One that agrees goes on to the program's own bytes, missing here.
#[test]
fn an_activation_that_disagrees_with_the_signed_pack_is_refused_before_its_files_are_read() {
    use super::windows_packs::LLAMA;
    use serde_json::json;
    struct Nothing;
    impl crate::HttpTransport for Nothing {
        fn execute(&self, _: crate::HttpRequest) -> Result<crate::HttpResponse, crate::TransportError> {
            Err(crate::TransportError::Upstream)
        }
    }
    impl crate::SecretCustody for Nothing {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("none".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("none".into()) }
    }
    let dir = tempfile::tempdir().unwrap();
    let none = std::sync::Arc::new(Nothing);
    let ctx = crate::Context::new(dir.path().into(), Default::default(), 1_700_000_000_000, none.clone(), none).unwrap();
    let signed = super::descriptor(LLAMA).unwrap();
    let revision = signed["packRevision"].as_u64().unwrap();
    let root = |revision: u64| ctx.user_data.join("runtime-packs/payloads").join(format!("{LLAMA}-r{revision}"));
    let active = json!({
        "format":"codevalanche-runtime-pack-activation/v1", "packId":LLAMA, "packRevision":revision,
        "descriptorSha256":super::descriptor_hash(&signed).unwrap(), "payloadRoot":root(revision), "descriptor":signed
    });
    let read = |pointer: &serde_json::Value| super::validate_pointer(&ctx, LLAMA, pointer).unwrap_err();
    assert_eq!(read(&active), "payload_invalid");
    let mut earlier = active.clone();
    earlier["format"] = json!("creator-runtime-pack-activation/v1");
    assert_eq!(read(&earlier), "payload_invalid", "the format of earlier versions is still read");
    for (path, value) in [
        ("/format", json!("another/v1")),
        ("/packId", json!("another-pack")),
        ("/packRevision", json!(revision + 1)),
        ("/packRevision", json!(0)),
        ("/descriptorSha256", json!("not-a-digest")),
        ("/descriptorSha256", json!("0".repeat(64))),
        ("/payloadRoot", json!(dir.path().join("elsewhere"))),
    ] {
        let mut changed = active.clone();
        *changed.pointer_mut(path).unwrap() = value.clone();
        assert_eq!(read(&changed), "runtime_pack_verification_failed", "{path} {value}");
    }
    // Two fields changed together agree with each other, not with the signed pack.
    let mut moved = active.clone();
    moved["packRevision"] = json!(revision + 1);
    moved["payloadRoot"] = json!(root(revision + 1));
    assert!(super::validate_pointer(&ctx, LLAMA, &moved).is_err());
}
