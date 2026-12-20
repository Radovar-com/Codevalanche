#![cfg(windows)]
use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_host::{
    ApplicationRule, ComputerUseGrantStore, GrantAuthorization, GrantDecision, GrantScope,
    windows_identity_for_executable,
};
use codevalanche_computer_use_protocol::*;
use std::sync::Arc;

fn root() -> std::path::PathBuf {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/.tmp")
        .join(format!("computer-use-native-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&p).unwrap();
    p.canonicalize().unwrap()
}
#[test]
fn native_backend_is_constructed_on_its_own_thread_without_capture_or_input() {
    const TEST: &str = "native_backend_is_constructed_on_its_own_thread_without_capture_or_input";
    if std::env::var("COMPUTER_USE_TEST_PROCESS").as_deref() != Ok(TEST) {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([TEST, "--exact", "--nocapture", "--test-threads=1"])
            .env("COMPUTER_USE_TEST_PROCESS", TEST)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    }
    let root = root();
    let host = NativeHost::windows(root.join("rules.json"), root.join("lease"));
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| Ok(false)),
        Collaborators::default(),
    );
    assert!(!r.native_host().is_started());
    r.bind_run_workspace("native-test", "workspace").unwrap();
    let response = r.request(RequestEnvelope {
        protocol_version: PROTOCOL_VERSION.into(),
        request_id: "native-hello".into(),
        run_id: "native-test".into(),
        turn_id: "turn".into(),
        request: ComputerUseRequest::Hello,
    });
    let ComputerUseResponse::Hello { capabilities } = response.response else {
        panic!("native hello: {:?}", response.response);
    };
    assert_eq!(capabilities.platform, ComputerUsePlatform::Windows);
    assert!(capabilities.global_escape);
    assert!(r.native_host().is_started());
    assert!(r.read_snapshot().active_session.is_none());
    assert!(r.stop_active_session().ok);
    drop(r);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn own_process_identity_and_approval_are_bound_to_executable_content_and_path() {
    let root = root();
    let executable = std::env::current_exe().unwrap();
    let original = windows_identity_for_executable(&executable);
    assert!(original.canonical_id.contains("#content-sha256:"));
    let path = root.join("test-owned-program.exe");
    std::fs::copy(executable, &path).unwrap();
    let before = windows_identity_for_executable(&path);
    let store_path = root.join("rules.json");
    let mut store = ComputerUseGrantStore::empty(store_path.clone());
    store
        .upsert(ApplicationRule {
            grant_id: "allow".into(),
            identity: before.clone(),
            display_name: "Test-owned program".into(),
            control_tier: ControlTier::Full,
            decision: GrantDecision::Allow,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: 1,
            revoked_at_ms: None,
        })
        .unwrap();
    store.save().unwrap();
    assert_eq!(
        store.authorize("allow", &before, ControlTier::Full, "run"),
        GrantAuthorization::Allowed
    );
    std::fs::write(&path, b"test-owned replacement executable bytes").unwrap();
    let after = windows_identity_for_executable(&path);
    assert_ne!(before.canonical_id, after.canonical_id);
    assert_eq!(before.digest, after.digest);
    let reloaded = ComputerUseGrantStore::load(store_path).unwrap();
    assert_eq!(
        reloaded.authorize("allow", &after, ControlTier::Full, "run"),
        GrantAuthorization::Missing
    );
    std::fs::remove_dir_all(root).unwrap();
}
