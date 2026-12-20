use serde_json::{json, Value};

#[test]
fn feature_flag_owner_is_linked_and_persists_in_the_supplied_profile() {
    let worktree =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&worktree).unwrap();
    let profile = tempfile::tempdir_in(worktree).unwrap();
    let flags = profile.path().join("feature-flags.json");
    let response = codevalanche_native_host::feature_flags::handle(
        Some(&flags),
        None,
        false,
        "PUT",
        r#"{"phoneCompanion":false}"#,
    );
    assert_eq!(response["status"], 200);
    let file: Value = serde_json::from_slice(&std::fs::read(&flags).unwrap()).unwrap();
    assert_eq!(
        file,
        json!({"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":false}})
    );
    let response =
        codevalanche_native_host::feature_flags::handle(Some(&flags), None, false, "GET", "");
    let body: Value = serde_json::from_str(response["bodyJson"].as_str().unwrap()).unwrap();
    assert_eq!(body["flags"]["phoneCompanion"]["localChoice"], false);
}

#[test]
fn cleanup_owner_is_linked_and_preserves_the_live_log() {
    let worktree =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&worktree).unwrap();
    let profile = tempfile::tempdir_in(worktree).unwrap();
    std::fs::create_dir(profile.path().join("logs")).unwrap();
    std::fs::write(profile.path().join("logs/main.log"), "keep").unwrap();
    std::fs::write(profile.path().join("logs/main.log.1"), "remove").unwrap();
    let response = codevalanche_native_host::desktop_disk_cleanup::execute(
        &json!({"root":profile.path().canonicalize().unwrap(),"dryRun":false,"nowMs":8_000_000_000_000_i64}),
    );
    assert_eq!(response["categories"][0]["removedFiles"], 1);
    assert!(profile.path().join("logs/main.log").exists());
    assert!(!profile.path().join("logs/main.log.1").exists());
}
