use codevalanche_deepseek_launcher::{LaunchInput, LaunchPlan};
use serde_json::json;
/// The harness runs in process: no Node, loader or composition is qualified,
/// but its tool children still need the caller's process supervisor.
#[test]
fn launch_requires_the_supervisor_helper_and_explicit_directories() {
    let dir = tempfile::tempdir().unwrap();
    let input = |helper: std::path::PathBuf, workspace: std::path::PathBuf| LaunchInput {
        process_helper: helper,
        workspace_root: workspace,
        sessions_root: dir.path().join("sessions"),
        selected_model_id: "creator-local:test".into(),
        engine_base_url: "http://127.0.0.1:1234/v1".into(),
        engine_token: "test-only".into(),
        permission_mode: None,
        parent_env: json!({}),
        credential_custody: json!({}),
        additional_directories: vec![],
    };
    assert_eq!(
        LaunchPlan::build(input(dir.path().join("helper"), dir.path().into())).err().unwrap().code,
        "deepseek_harness_spawn_unavailable"
    );
    let helper = dir.path().join("helper");
    std::fs::write(&helper, "").unwrap();
    assert_eq!(
        LaunchPlan::build(input(helper.clone(), dir.path().join("missing"))).err().unwrap().code,
        "deepseek_harness_directory_invalid"
    );
    let plan = LaunchPlan::build(input(helper, dir.path().into())).unwrap();
    assert_eq!(plan.permission_mode(), "read-only");
    assert!(dir.path().join("sessions").is_dir());
    assert_eq!(plan.child_environment()["DSH_MODEL_API_KEY"], "test-only");
}
