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
