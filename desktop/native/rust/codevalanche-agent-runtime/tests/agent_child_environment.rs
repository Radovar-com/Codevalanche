//! What an agent's own program is given: the person's environment, and nothing
//! the app loaded or holds for itself except the key the launch selected.
use codevalanche_agent_runtime::provider_routes::env::{strip_loaded_provider_keys, subscription_child, terminal_child};
use serde_json::json;
use std::collections::BTreeMap;

type Env = BTreeMap<String, String>;
const MARKER: &str = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA";
const KEYS: [&str; 5] = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "ZAI_API_KEY"];

fn exported() -> Env {
    KEYS.iter().chain(&["PATH", "SSH_AUTH_SOCK"]).map(|name| ((*name).to_owned(), format!("synthetic-{name}"))).collect()
}
/// The same keys, named by the shell as loaded from the app's own store.
fn loaded() -> Env {
    let mut env = exported();
    env.insert(MARKER.into(), json!({"v":1,"added":KEYS,"original":{}}).to_string());
    env
}
fn names(env: &Env) -> Vec<&str> {
    env.keys().map(String::as_str).collect()
}

#[test]
fn a_selected_key_stays_and_the_others_the_app_loaded_do_not() {
    let env = loaded();
    let stripped = strip_loaded_provider_keys(&env, &["ANTHROPIC_API_KEY"], &env);
    assert_eq!(names(&stripped), ["ANTHROPIC_API_KEY", MARKER, "PATH", "SSH_AUTH_SOCK"]);
    let child = terminal_child(&env, &["ANTHROPIC_API_KEY"]);
    assert_eq!(names(&child), ["ANTHROPIC_API_KEY", "PATH", "SSH_AUTH_SOCK"]);
    assert_eq!(child["ANTHROPIC_API_KEY"], "synthetic-ANTHROPIC_API_KEY");
    for harness in ["claude-code", "codex", "opencode"] {
        assert_eq!(names(&subscription_child(harness, &env)), ["PATH", "SSH_AUTH_SOCK"], "{harness}");
    }
}

#[test]
fn keys_the_person_exported_are_left_in_place() {
    let env = exported();
    assert_eq!(strip_loaded_provider_keys(&env, &["ANTHROPIC_API_KEY"], &env), env);
    assert_eq!(terminal_child(&env, &["ANTHROPIC_API_KEY"]), env);
    assert_eq!(subscription_child("codex", &env), env);
}

#[test]
fn the_apps_update_tokens_never_reach_a_child_and_the_persons_github_ones_do() {
    let given: Env = [
        "PATH", "HOME", "GH_TOKEN", "GITHUB_TOKEN", "gh_pat",
        "CREATOR_DESKTOP_UPDATE_TOKEN", "CODEVALANCHE_DESKTOP_UPDATE_TOKEN", "CODEVALANCHE_DESKTOP_UPDATE_FEED_TOKEN",
        "CREATOR_DESKTOP_UPDATE_SIGNING_SECRET", "codevalanche_desktop_update_publish_token",
    ].iter().map(|name| ((*name).to_owned(), "not_real".to_owned())).collect();
    for child in [terminal_child(&given, &[]), subscription_child("codex", &given), subscription_child("claude-code", &given)] {
        assert_eq!(names(&child), ["GH_TOKEN", "GITHUB_TOKEN", "HOME", "PATH", "gh_pat"]);
    }
}
