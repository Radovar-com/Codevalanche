//! Byte-exact parity of the native Codex thread store with the real Node
//! store, against `scripts/fn3/codex-threads-oracle.mts` fixtures.
use codevalanche_agent_runtime::runtime::plan_stores::codex_threads::{
    self as store, AccountIdentity, PathFlavor, ReadOptions, StoreEnv, ThreadIdentity,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn fixture() -> Value {
    let text = include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex_threads/node.json");
    serde_json::from_str(text).unwrap()
}

fn identity(value: &Value) -> ThreadIdentity {
    ThreadIdentity {
        account: AccountIdentity {
            driver_id: value["account"]["driverId"].as_str().unwrap().into(),
            account_ref: value["account"]["accountRef"].as_str().map(Into::into),
            credential_scope: value["account"]["credentialScope"].as_str().unwrap().into(),
        },
        model_id: value["modelId"].as_str().unwrap().into(),
        codex_home: value["codexHome"].as_str().unwrap().into(),
        connection_id: None,
    }
}

fn env_of(vars: &Value, platform: &str) -> StoreEnv {
    let vars: BTreeMap<String, String> = vars
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
        .collect();
    StoreEnv { vars, platform: platform.into(), flavor: PathFlavor::Posix, homedir: Some("/fallback-home".into()) }
}

fn binding_json(binding: &store::ThreadBinding) -> Value {
    json!({
        "connectionId": binding.connection_id, "driverId": binding.driver_id,
        "credentialFingerprint": binding.credential_fingerprint, "modelId": binding.model_id,
        "codexHomeId": binding.codex_home_id,
    })
}

fn entries(profile: &std::path::Path) -> Value {
    if !profile.exists() {
        return Value::Null;
    }
    let mut names: Vec<String> = std::fs::read_dir(profile)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .map(|name| {
            if name.starts_with("codex-threads.json.corrupt-") { "codex-threads.json.corrupt-*".into() } else { name }
        })
        .collect();
    names.sort();
    json!(names)
}

#[test]
fn native_run_options_follow_the_node_caller() {
    let fx = fixture();
    let codex = identity(&fx["identities"]["codexA"]);
    let api = identity(&fx["identities"]["apiKey"]);
    assert_eq!(ReadOptions::native_run(&codex), ReadOptions {
        require_bound_identity: true, allow_verified_model_switch: true,
    });
    assert_eq!(ReadOptions::native_run(&api), ReadOptions::native_run(&codex));
}

#[test]
fn windows_paths_follow_node_win32() {
    // Values from Node `path.win32.resolve` (absolute inputs).
    let w = PathFlavor::Windows;
    assert!(store::is_absolute(r"C:\x", w) && store::is_absolute("c:/x", w) && store::is_absolute(r"\\srv\share", w));
    assert!(!store::is_absolute("C:x", w) && !store::is_absolute("x", w));
    assert_eq!(store::resolve(r"C:\Users\A\..\B\.\codex\", w), r"C:\Users\B\codex");
    assert_eq!(store::resolve("c:/a//b/", w), r"c:\a\b");
    assert_eq!(store::resolve(r"C:\", w), r"C:\");
    assert_eq!(store::resolve(r"\\srv\share\a\..\b", w), r"\\srv\share\b");
    assert_eq!(store::resolve(r"\\srv\share", w), r"\\srv\share\");
}

#[test]
fn unwritable_store_is_an_error_not_success() {
    let root = tempfile::tempdir().unwrap();
    // The store path's parent is a regular file: mkdir fails, nothing is claimed.
    let blocker = root.path().join("blocker");
    std::fs::write(&blocker, "x").unwrap();
    let store_path = blocker.join("codex-threads.json");
    let mut env = env_of(&json!({"CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH": store_path.to_string_lossy()}), if cfg!(windows) { "win32" } else { "linux" });
    env.flavor = if cfg!(windows) { PathFlavor::Windows } else { PathFlavor::Posix };
    assert_eq!(store::resolve_store_path(&env).as_deref(), store_path.to_str());
    let fx = fixture();
    let who = identity(&fx["identities"]["codexA"]);
    assert!(store::upsert(&env, "w", "c", "t", Some(&who), Some("2026-10-29T12:00:00.000Z")).is_err());
}
