//! L5g item 2: Pi's admission against Node's own answers
//! (`scripts/fn3/pi-admission-oracle.mts` -> `tests/fixtures/fn3-agent-runtime/pi-admission-node.json`).
//! Node's provider ran over a temporary profile with one Pi connection,
//! mutated one fact at a time; the Rust admission is given the same profile and
//! must refuse with the same code, or admit exactly where Node went on to start Pi.
#![cfg(unix)]
use codevalanche_agent_runtime::{
    dedicated::{Credentials, Lease},
    pi::admission,
};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

#[path = "support/child_witness.rs"]
mod child_witness;

fn oracle() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/pi-admission-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}
struct Scripted(bool);
impl Credentials for Scripted {
    fn lease(&self, _connection: &str, _provider: &str) -> Option<Lease> {
        self.0.then(|| Lease { environment: BTreeMap::from([("OPENAI_API_KEY".to_owned(), "synthetic-dedicated-key-0001".to_owned())]) })
    }
}

#[test]
fn the_key_reaches_only_the_run_environment_and_its_redaction_list() {
    // The Rust admission holds the leased key in its environment and names it as a secret.
    let run = oracle()["runs"].as_array().unwrap().iter().find(|r| r["name"] == "admitted").cloned().unwrap();
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let root = temp.path().to_string_lossy().into_owned();
    let place = |text: &str| text.replace("$ROOT", &root);
    std::fs::create_dir_all(temp.path().join("work")).unwrap();
    std::fs::create_dir_all(temp.path().join("bin")).unwrap();
    std::fs::write(temp.path().join("bin/node"), "#!/bin/sh\n").unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(temp.path().join("bin/node"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    for (relative, content) in run["files"].as_object().unwrap() {
        let file = temp.path().join(relative);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, place(content.as_str().unwrap())).unwrap();
    }
    let user_data = temp.path().join("user-data");
    std::fs::write(user_data.join("acp-connections.json"), place(run["store"].as_str().unwrap())).unwrap();
    let request: Value = serde_json::from_str(&place(&run["request"].to_string())).unwrap();
    let env: BTreeMap<String, String> = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned()),
        ("PATH".to_owned(), temp.path().join("bin").to_string_lossy().into_owned()),
        ("OPENAI_API_KEY".to_owned(), "ambient-personal-key".to_owned()),
    ]);
    let env = child_witness::inside_the_app(&env);
    let workspace = temp.path().join("work");
    let admitted = admission::admit(
        &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
        &Scripted(true),
    )
    .unwrap();
    assert_eq!(admitted.environment["OPENAI_API_KEY"], "synthetic-dedicated-key-0001", "the leased key replaces any ambient one");
    assert!(admitted.secrets.contains(&"synthetic-dedicated-key-0001".to_owned()));
    assert!(!format!("{admitted:?}").contains("synthetic-dedicated-key-0001"));
    assert_eq!(admitted.environment["PI_CODING_AGENT_DIR"], admitted.home.join("pi").to_string_lossy());
    assert_eq!(std::fs::read_to_string(admitted.home.join("pi/auth.json")).unwrap(), "{}\n");
    // V16: of all the app holds, the child has the leased key alone.
    assert_eq!(child_witness::reached(&admitted.environment, &[]), ["OPENAI_API_KEY"]);
    // Without a connections owner every key binding is refused.
    let refused = admission::admit(
        &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
        &codevalanche_agent_runtime::dedicated::NoCredentials,
    );
    assert_eq!(refused.unwrap_err(), "pi_key_binding_unqualified");
}

#[test]
fn pi_starts_with_its_own_arguments_and_no_injected_approval_hook() {
    // n10 NATIV (Pi V3): the stored launch is Pi's own; the app adds only the
    // provider it was set up with, never an `-e` hook that gates its tools.
    let run = oracle()["runs"].as_array().unwrap().iter().find(|r| r["name"] == "admitted").cloned().unwrap();
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let root = temp.path().to_string_lossy().into_owned();
    let place = |text: &str| text.replace("$ROOT", &root);
    std::fs::create_dir_all(temp.path().join("work")).unwrap();
    std::fs::create_dir_all(temp.path().join("bin")).unwrap();
    std::fs::write(temp.path().join("bin/node"), "#!/bin/sh\n").unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(temp.path().join("bin/node"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    for (relative, content) in run["files"].as_object().unwrap() {
        let file = temp.path().join(relative);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, place(content.as_str().unwrap())).unwrap();
    }
    let user_data = temp.path().join("user-data");
    std::fs::write(user_data.join("acp-connections.json"), place(run["store"].as_str().unwrap())).unwrap();
    let request: Value = serde_json::from_str(&place(&run["request"].to_string())).unwrap();
    let env: BTreeMap<String, String> = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned()),
        ("PATH".to_owned(), temp.path().join("bin").to_string_lossy().into_owned()),
    ]);
    let workspace = temp.path().join("work");
    let admitted = admission::admit(
        &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
        &Scripted(true),
    )
    .unwrap();
    let script = place("$ROOT/user-data/acp-installs/pi/pi-cli.mjs");
    assert_eq!(admitted.args, vec![script, "--provider".to_owned(), "openai".to_owned()], "Pi's own launch, nothing injected");
    assert!(!admitted.environment.contains_key("CODEVALANCHE_PI_RUN_ID") && !admitted.environment.contains_key("CODEVALANCHE_PI_CONNECTION_ID"));
    assert!(!admitted.home.join("codevalanche-pi-approval-bridge-v1.mjs").exists(), "no hook file is written");
}

#[test]
fn an_older_connection_launches_pi_with_what_its_cli_loads() {
    // n10 NATIV (Pi V3 N2): a connection stored before N2 still names
    // `--no-extensions` and the like; they are left out of the launch, and
    // Pi's own `--no-approve` stays.
    let run = oracle()["runs"].as_array().unwrap().iter().find(|r| r["name"] == "admitted").cloned().unwrap();
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let root = temp.path().to_string_lossy().into_owned();
    let place = |text: &str| text.replace("$ROOT", &root);
    std::fs::create_dir_all(temp.path().join("work")).unwrap();
    std::fs::create_dir_all(temp.path().join("bin")).unwrap();
    std::fs::write(temp.path().join("bin/node"), "#!/bin/sh\n").unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(temp.path().join("bin/node"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    for (relative, content) in run["files"].as_object().unwrap() {
        let file = temp.path().join(relative);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, place(content.as_str().unwrap())).unwrap();
    }
    let user_data = temp.path().join("user-data");
    let old = ["--mode", "rpc", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve"];
    let mut store: Value = serde_json::from_str(&place(run["store"].as_str().unwrap())).unwrap();
    fn widen(value: &mut Value, old: &[&str]) {
        match value {
            Value::Object(map) => {
                if let Some(Value::Array(args)) = map.get_mut("args") {
                    if args.len() == 1 && args[0].as_str().is_some_and(|a| a.ends_with("pi-cli.mjs")) {
                        args.extend(old.iter().map(|a| Value::from(*a)));
                    }
                }
                for child in map.values_mut() { widen(child, old); }
            }
            Value::Array(items) => for child in items { widen(child, old); },
            _ => {}
        }
    }
    widen(&mut store, &old);
    std::fs::write(user_data.join("acp-connections.json"), store.to_string()).unwrap();
    let request: Value = serde_json::from_str(&place(&run["request"].to_string())).unwrap();
    let env: BTreeMap<String, String> = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned()),
        ("PATH".to_owned(), temp.path().join("bin").to_string_lossy().into_owned()),
    ]);
    let workspace = temp.path().join("work");
    let admitted = admission::admit(
        &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
        &Scripted(true),
    )
    .unwrap();
    let script = place("$ROOT/user-data/acp-installs/pi/pi-cli.mjs");
    assert_eq!(admitted.args, [script.as_str(), "--mode", "rpc", "--no-approve", "--provider", "openai"]);
}
