use super::*;

#[test]
fn canonical_unc_text_keeps_its_network_root_and_device_namespaces_stay_distinct() {
    assert_eq!(ordinary_path_text(Path::new(r"\\?\C:\Users\fixture\claude.exe")), r"C:\Users\fixture\claude.exe");
    assert_eq!(ordinary_path_text(Path::new(r"\\?\UNC\server\share\claude.exe")), r"\\server\share\claude.exe");
    assert_ne!(ordinary_path_text(Path::new(r"\\?\UNC\server\share\claude.exe")), r"UNC\server\share\claude.exe");
    assert_eq!(ordinary_path_text(Path::new(r"\\?\GLOBALROOT\Device\claude.exe")), r"\\?\GLOBALROOT\Device\claude.exe");
}

#[test]
#[cfg(windows)]
fn native_update_authority_accepts_equivalent_windows_spellings_only() {
    struct NoNetwork;
    impl crate::HttpTransport for NoNetwork {
        fn execute(&self, _: crate::HttpRequest) -> Result<crate::HttpResponse, crate::TransportError> {
            panic!("update-route classification must not use the network")
        }
    }
    struct NoSecrets;
    impl crate::SecretCustody for NoSecrets {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { panic!("no credential writes") }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { panic!("no credential reads") }
    }
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let native = home.join(".local/bin/claude.exe");
    std::fs::create_dir_all(native.parent().unwrap()).unwrap();
    std::fs::write(&native, b"synthetic executable identity").unwrap();
    let ctx = Context::new(
        root.path().into(),
        std::collections::BTreeMap::from([("USERPROFILE".into(), home.display().to_string())]),
        1_793_145_600_000,
        std::sync::Arc::new(NoNetwork),
        std::sync::Arc::new(NoSecrets),
    ).unwrap();
    for selected in [
        native.clone(),
        PathBuf::from(native.to_string_lossy().replace('/', r"\")),
        native.canonicalize().unwrap(),
    ] {
        let route = update_route_on(&ctx, "claude", Some(&selected), Some("2.1.9"), true);
        assert_eq!(route["kind"], "claude_native_self_update", "{selected:?}: {route}");
        assert!(crate::qualification::verify_update_route(&route));
    }
    let sibling = home.join("other/bin/claude.exe");
    std::fs::create_dir_all(sibling.parent().unwrap()).unwrap();
    std::fs::write(&sibling, b"unmanaged identity").unwrap();
    let route = update_route_on(&ctx, "claude", Some(&sibling), Some("2.1.9"), true);
    assert_eq!(route["kind"], "unavailable");
    assert_eq!(route["reason"], "unmanaged_install");
    std::fs::remove_file(&native).unwrap();
    let route = update_route_on(&ctx, "claude", Some(&native), Some("2.1.9"), true);
    assert_eq!(route["kind"], "unavailable");
    assert_eq!(route["reason"], "filesystem_evidence_missing");
}
