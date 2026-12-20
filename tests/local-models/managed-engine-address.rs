// 10 Dec 2026: connecting Codevalanche Local in Settings saves the engine's own
// address. That address must still mean "the app's own engine" (start it, list
// the downloaded models); any other address is a server of the person's own.
fn managed_address_ctx(port: Option<&str>) -> (tempfile::TempDir, Context) {
    let dir = tempfile::tempdir().unwrap();
    let env: BTreeMap<String, String> = port.map(|p| ("CODEVALANCHE_MANAGED_ENGINE_PORT".to_owned(), p.to_owned())).into_iter().collect();
    let ctx = Context::new(dir.path().into(), env, 1_793_145_600_000, Arc::new(NoNetwork), Arc::new(NoSecrets)).unwrap();
    (dir, ctx)
}

#[test]
fn the_saved_address_of_the_apps_own_engine_still_lists_its_models() {
    let (_dir, ctx) = managed_address_ctx(None);
    for own in [None, Some(""), Some("  "), Some("http://127.0.0.1:11540"), Some("http://127.0.0.1:11540/"), Some("http://localhost:11540"), Some("http://[::1]:11540")] {
        assert!(discovers_managed_engine(&ctx, own), "{own:?} is the app's own engine");
    }
    for foreign in ["http://127.0.0.1:1234", "http://127.0.0.1:11540/v1", "https://127.0.0.1:11540", "http://192.168.1.5:11540",
        "http://127.0.0.1:11540/?x=1", "http://user@127.0.0.1:11540", "not a url"] {
        assert!(!discovers_managed_engine(&ctx, Some(foreign)), "{foreign} is a server of the person's own");
    }
}

#[test]
fn the_apps_own_engine_follows_its_configured_port() {
    let (_dir, ctx) = managed_address_ctx(Some("11660"));
    assert_eq!(managed_engine_port(&ctx), 11660);
    assert!(discovers_managed_engine(&ctx, Some("http://127.0.0.1:11660")));
    assert!(!discovers_managed_engine(&ctx, Some("http://127.0.0.1:11540")));
}
