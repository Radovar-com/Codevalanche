use codevalanche_agent_runtime::runtime::native_plans::{
    claude_content, codex_input, NativeAttachment,
};
use serde_json::{json, Value};

#[test]
fn the_deepseek_plan_names_no_node_and_carries_the_engine_route() {
    use codevalanche_deepseek_launcher::{LaunchInput, LaunchPlan};
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let tmp = tempfile::tempdir_in(root).unwrap();
    let plan = LaunchPlan::build(LaunchInput {
        process_helper: std::env::var_os("FN3_AGENT_HELPER")
            .expect("FN3_AGENT_HELPER required")
            .into(),
        workspace_root: tmp.path().into(),
        sessions_root: tmp.path().into(),
        selected_model_id: "creator-local:opaque-model".into(),
        engine_base_url: "http://127.0.0.1:1/v1".into(),
        engine_token: "fixture-token".into(),
        permission_mode: Some("full".into()),
        parent_env: json!({"CODEVALANCHE_DESKTOP_NODE_EXECUTABLE":"/opt/node","PATH":"/usr/bin"}),
        credential_custody: json!({}),
        additional_directories: vec![],
    })
    .unwrap();
    let env = plan.child_environment();
    assert_eq!(env["DSH_MODEL_ID"], "opaque-model");
    assert_eq!(env["DSH_MODEL_BASE_URL"], "http://127.0.0.1:1/v1");
    assert_eq!(env["DSH_PERMISSION_MODE"], "danger-full-access");
    assert_eq!(plan.permission_mode(), "danger-full-access");
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE"));
}

#[test]
fn claude_reuse_key_keeps_every_effective_launch_setting_except_resume_and_mcp_path() {
    let mut plan = codevalanche_agent_runtime::actors::claude::ClaudeRun {
        helper: std::env::var_os("FN3_AGENT_HELPER").expect("FN3_AGENT_HELPER required").into(),
        launch_options: json!({"model":"opaque","sessionId":"native-session","resume":false,"mcpConfigPath":"one","reasoningEffort":"custom"}),
        collector_options: json!({}),
        initial_input: Value::Null,
        accepts_effort: true,
        mcp: None,
        parked: None,
        plugin: None,
    };
    let key = plan.reuse_key();
    plan.launch_options["resume"] = json!(true);
    plan.launch_options["mcpConfigPath"] = json!("two");
    assert!(plan.reuse_key() == key);
    for (field, value) in [
        ("reasoningEffort", json!("another")),
        ("permissionMode", json!("different")),
        ("sessionId", json!("other-session")),
    ] {
        let old = plan.launch_options.clone();
        plan.launch_options[field] = value;
        assert!(plan.reuse_key() != key);
        plan.launch_options = old;
    }
}

#[test]
fn claude_reuse_key_ignores_the_per_run_mcp_config_path_but_not_the_plugin_launch() {
    use codevalanche_agent_runtime::runtime::plugin_launch::PluginRun;
    let plan = |path: &str, servers: Value| codevalanche_agent_runtime::actors::claude::ClaudeRun {
        helper: "/fn3/helper".into(),
        launch_options: json!({"model":"opaque","sessionId":"s","extraArgs":["--plugin-dir","/p","--mcp-config",path]}),
        collector_options: json!({}),
        initial_input: Value::Null,
        accepts_effort: true,
        mcp: None,
        parked: None,
        plugin: Some(PluginRun::new(vec![], None).with_reuse(json!({"entries":[],"dirs":["/p"],"strict":false,"servers":servers}))),
    };
    // `fingerprintClaudeCliSessionLaunch`: the flag stays, its per-run file does not.
    assert!(plan("/a/mcp.json", json!(["x"])).reuse_key() == plan("/b/mcp.json", json!(["x"])).reuse_key());
    assert!(plan("/a/mcp.json", json!(["x"])).reuse_key() != plan("/a/mcp.json", json!(["x", "y"])).reuse_key());
}
