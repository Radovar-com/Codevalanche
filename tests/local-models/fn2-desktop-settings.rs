#[test]
#[cfg(windows)]
fn native_default_writer_retries_windows_transient_rename_sharing() {
    use std::{sync::mpsc, time::Duration};
    let (_d, c) = fixture();
    let defaults = desktop_settings::load(&c).unwrap();
    let path = c.user_data.join("settings.json");
    crate::storage::write_json_atomic(&path, &defaults.value()).unwrap();
    let initial = desktop_settings::load(&c).unwrap();
    let held = codevalanche_engine_control::artifact_lease::open_immutable_read(&path).unwrap();
    let (tx, rx) = mpsc::channel();
    let ctx = Arc::new(c);
    let thread_ctx = ctx.clone();
    let worker = std::thread::spawn(move || {
        tx.send(
            desktop_settings::set_default(&thread_ctx, &initial, "creator-local:qwen3.8:27b")
                .map_err(|e| e.code),
        )
        .unwrap()
    });
    let waited = rx.recv_timeout(Duration::from_millis(100));
    drop(held);
    assert!(
        waited.is_err(),
        "sharing contention returned before its bounded retry: {waited:?}"
    );
    assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap().is_ok());
    worker.join().unwrap();
    assert_eq!(
        crate::storage::read_json(&path).unwrap().unwrap()["defaultModelId"],
        "creator-local:qwen3.8:27b"
    );
}
#[test]
fn native_set_default_matches_original_settings_intent_and_canonical_first_run() {
    let oracle: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-desktop-settings-oracle.json"
    )))
    .unwrap();
    for case in oracle["cases"].as_array().unwrap() {
        let (_d, c) = fixture();
        let path = c.user_data.join("settings.json");
        if !case["document"].is_null() {
            std::fs::write(&path, serde_json::to_vec(&case["document"]).unwrap()).unwrap()
        }
        let result = desktop_settings::load(&c);
        if case["loadedState"] != "file" && !case["document"].is_null() {
            assert!(result.is_err());
            continue;
        }
        let loaded = result.unwrap();
        assert_eq!(loaded.value(), case["loaded"]);
        desktop_settings::set_default(&c, &loaded, oracle["modelId"].as_str().unwrap()).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let effective = desktop_settings::load(&c).unwrap().value();
        assert_eq!(effective, case["written"], "input {}", case["document"]);
        if let Some(value) = case["document"]["providers"][0].get("futureKnob") {
            assert_eq!(written["providers"][0]["futureKnob"], *value);
        }
    }
}
#[test]
fn native_default_writer_shares_existing_directory_lock_and_refuses_a_stale_intent() {
    use std::{
        sync::mpsc,
        time::{Duration, Instant},
    };
    let (_d, c) = fixture();
    let old = desktop_settings::load(&c).unwrap();
    let lock = c.user_data.join("settings.json.write.lock");
    // The settings writer judges a lock's age by the real clock, so its owner
    // takes it at the real time too: the fixture's fixed date is long stale.
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let guard = codevalanche_fs_atomic::lock::try_acquire_directory(&lock, now_ms, 30000)
        .unwrap()
        .unwrap();
    let ctx = Arc::new(c);
    let thread_ctx = Arc::clone(&ctx);
    let mut concurrent = old.value();
    let (tx, rx) = mpsc::channel();
    let writer = std::thread::spawn(move || {
        let r = desktop_settings::set_default(&thread_ctx, &old, "creator-local:qwen3.8:27b");
        tx.send(r.map_err(|e| e.code)).unwrap()
    });
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
    concurrent["defaultModelId"] = json!("openai:newer");
    crate::storage::write_json_atomic(&ctx.user_data.join("settings.json"), &concurrent).unwrap();
    guard.release().unwrap();
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap_err(),
        "settings_revision_conflict"
    );
    writer.join().unwrap();
    assert_eq!(
        crate::storage::read_json(&ctx.user_data.join("settings.json"))
            .unwrap()
            .unwrap()["defaultModelId"],
        "openai:newer"
    );
    let _ = Instant::now();
}
