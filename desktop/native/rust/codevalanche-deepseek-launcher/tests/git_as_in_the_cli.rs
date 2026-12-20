//! DeepSeek's tool children and git (1.1.69.2 review B1; n10 NATIV: as in
//! the CLI, only Git's sign-in window off).
use codevalanche_deepseek_launcher::{LaunchInput, LaunchPlan};
use serde_json::json;
use std::collections::BTreeMap;
use std::process::Command;

fn git(dir: &std::path::Path, env: &BTreeMap<String, String>, args: &[&str]) -> std::process::Output {
    Command::new("git").current_dir(dir).args(args).env_clear().envs(env).output().unwrap()
}

/// n10 NATIV: DeepSeek's tool children run git as in the CLI: no push
/// block and PATH as given; only Git's sign-in window stays off.
#[test]
fn n10_nativ_deepseek_children_push_as_in_the_cli() {
    let dir = tempfile::tempdir().unwrap();
    let app = dir.path().join("app");
    std::fs::create_dir_all(&app).unwrap();
    let helper = app.join("codevalanche-agent-process-host");
    std::fs::write(&helper, b"x").unwrap();
    let workspace = dir.path().join("work");
    let remote = dir.path().join("remote.git");
    std::fs::create_dir_all(&workspace).unwrap();
    let mut plain: BTreeMap<String, String> = std::env::vars().filter(|(k, _)| !k.starts_with("GIT_")).collect();
    for (k, v) in [("GIT_AUTHOR_NAME", "T"), ("GIT_AUTHOR_EMAIL", "t@example.com"), ("GIT_COMMITTER_NAME", "T"), ("GIT_COMMITTER_EMAIL", "t@example.com")] {
        plain.insert(k.into(), v.into());
    }
    assert!(git(dir.path(), &plain, &["init", "-q", "--bare", remote.to_str().unwrap()]).status.success());
    assert!(git(&workspace, &plain, &["init", "-q", "-b", "main"]).status.success());
    assert!(git(&workspace, &plain, &["commit", "-q", "--allow-empty", "-m", "x"]).status.success());
    assert!(git(&workspace, &plain, &["remote", "add", "origin", remote.to_str().unwrap()]).status.success());
    let path = std::env::var("PATH").unwrap_or_default();
    let plan = LaunchPlan::build(LaunchInput {
        process_helper: helper,
        workspace_root: workspace.clone(),
        sessions_root: dir.path().join("sessions"),
        selected_model_id: "creator-local:fixture-model".into(),
        engine_base_url: "http://127.0.0.1:1/v1".into(),
        engine_token: "token".into(),
        permission_mode: Some("yolo".into()),
        parent_env: json!({"PATH": path}),
        credential_custody: json!({}),
        additional_directories: vec![],
    })
    .unwrap();
    let mut tool = plan.tool_environment().clone();
    assert_eq!(tool["GIT_TERMINAL_PROMPT"], "0");
    assert_eq!(tool["PATH"], path, "PATH is the agent's own");
    for (k, v) in [("GIT_AUTHOR_NAME", "T"), ("GIT_AUTHOR_EMAIL", "t@example.com"), ("GIT_COMMITTER_NAME", "T"), ("GIT_COMMITTER_EMAIL", "t@example.com")] {
        tool.insert(k.into(), v.into());
    }
    let pushed = git(&workspace, &tool, &["push", "-q", "origin", "main"]);
    assert!(pushed.status.success(), "{}", String::from_utf8_lossy(&pushed.stderr));
}
