//! L5i item 2: OpenCode's admission against Node's own answers
//! (the retired opencode-admission oracle -> `tests/fixtures/fn3-agent-runtime/opencode-admission-node.json`).
//! Node's provider ran over a temporary profile with one OpenCode connection,
//! mutated one fact at a time; the Rust admission is given the same profile and
//! must refuse with the same code, or admit exactly where Node went on to start OpenCode.
#![cfg(unix)]
use codevalanche_agent_runtime::{
    dedicated::{Credentials, Lease},
    opencode::admission,
};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, sync::LazyLock};

/// As the app makes it: new for every run.
static PASSWORD: LazyLock<String> = LazyLock::new(|| format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()));

#[path = "support/child_witness.rs"]
mod child_witness;

fn oracle() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/opencode-admission-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}
struct Scripted(bool);
impl Credentials for Scripted {
    fn lease(&self, _connection: &str, _provider: &str) -> Option<Lease> {
        self.0.then(|| Lease { environment: BTreeMap::from([("OPENAI_API_KEY".to_owned(), "synthetic-dedicated-key-0001".to_owned())]) })
    }
}

#[test]
fn a_managed_key_reaches_only_the_run_environment_and_its_redaction_list() {
    // The OpenCode sign-in needs no lease; a managed key binding does, and only
    // the run's environment and redaction list carry it.
    let run = oracle()["runs"].as_array().unwrap().iter().find(|r| r["name"] == "admitted").cloned().unwrap();
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let root = temp.path().to_string_lossy().into_owned();
    let place = |text: &str| text.replace("$ROOT", &root);
    std::fs::create_dir_all(temp.path().join("work")).unwrap();
    std::fs::create_dir_all(temp.path().join("bin")).unwrap();
    for (relative, content) in run["files"].as_object().unwrap() {
        let file = temp.path().join(relative);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, place(content.as_str().unwrap())).unwrap();
    }
    let user_data = temp.path().join("user-data");
    let mut store: Value = serde_json::from_str(&place(run["store"].as_str().unwrap())).unwrap();
    store["entries"][0]["launch"]["credentialConnectionId"] = "cvconn_00000000-0000-4000-8000-0000000000aa".into();
    store["entries"][0]["launch"]["credentialProviderId"] = "openai".into();
    std::fs::write(user_data.join("acp-connections.json"), store.to_string()).unwrap();
    let request: Value = serde_json::from_str(&place(&run["request"].to_string())).unwrap();
    let env: BTreeMap<String, String> = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned()),
        ("PATH".to_owned(), temp.path().join("bin").to_string_lossy().into_owned()),
        ("OPENAI_API_KEY".to_owned(), "ambient-personal-key".to_owned()),
    ]);
    let env = child_witness::inside_the_app(&env);
    let workspace = temp.path().join("work");
    let ask = |credentials: &dyn Credentials| {
        admission::admit(
            &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
            credentials,
            &PASSWORD,
        )
    };
    let admitted = ask(&Scripted(true)).unwrap();
    assert_eq!(admitted.environment["OPENAI_API_KEY"], "synthetic-dedicated-key-0001", "the leased key replaces any ambient one");
    assert_eq!(admitted.environment["OPENCODE_SERVER_PASSWORD"], *PASSWORD);
    assert!(admitted.secrets.contains(&"synthetic-dedicated-key-0001".to_owned()));
    assert!(admitted.secrets.contains(&*PASSWORD));
    let shown = format!("{admitted:?}");
    assert!(!shown.contains("synthetic-dedicated-key-0001") && !shown.contains(PASSWORD.as_str()));
    // V16: of all the app holds, the child has the leased key alone.
    assert_eq!(child_witness::reached(&admitted.environment, &[]), ["OPENAI_API_KEY"]);
    // Without a connections owner every key binding is refused.
    assert_eq!(ask(&codevalanche_agent_runtime::dedicated::NoCredentials).unwrap_err(), "acp_key_binding_unqualified");
}

#[test]
fn the_sign_in_needs_no_lease_and_the_server_gets_its_own_password() {
    let run = oracle()["runs"].as_array().unwrap().iter().find(|r| r["name"] == "admitted").cloned().unwrap();
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let root = temp.path().to_string_lossy().into_owned();
    let place = |text: &str| text.replace("$ROOT", &root);
    std::fs::create_dir_all(temp.path().join("work")).unwrap();
    for (relative, content) in run["files"].as_object().unwrap() {
        let file = temp.path().join(relative);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, place(content.as_str().unwrap())).unwrap();
    }
    let user_data = temp.path().join("user-data");
    std::fs::write(user_data.join("acp-connections.json"), place(run["store"].as_str().unwrap())).unwrap();
    let request: Value = serde_json::from_str(&place(&run["request"].to_string())).unwrap();
    let env: BTreeMap<String, String> = BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned())]);
    let workspace = temp.path().join("work");
    let admitted = admission::admit(
        &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
        &codevalanche_agent_runtime::dedicated::NoCredentials,
        &PASSWORD,
    )
    .unwrap();
    assert_eq!(admitted.environment["OPENCODE_SERVER_PASSWORD"], *PASSWORD);
    assert_eq!(admitted.args, admission::SERVER_ARGS.to_vec());
    assert_eq!(admitted.native_provider_id, "openai");
    assert!(admitted.secrets.contains(&*PASSWORD));
}

#[test]
fn a_variant_opencode_lists_for_the_model_is_admitted_and_no_other() {
    let run = oracle()["runs"].as_array().unwrap().iter().find(|r| r["name"] == "admitted").cloned().unwrap();
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let root = temp.path().to_string_lossy().into_owned();
    let place = |text: &str| text.replace("$ROOT", &root);
    std::fs::create_dir_all(temp.path().join("work")).unwrap();
    for (relative, content) in run["files"].as_object().unwrap() {
        let file = temp.path().join(relative);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, place(content.as_str().unwrap())).unwrap();
    }
    let user_data = temp.path().join("user-data");
    let mut store: Value = serde_json::from_str(&place(run["store"].as_str().unwrap())).unwrap();
    store["entries"][0]["probe"]["thoughtLevels"] = serde_json::json!({"m1": {"current": null, "options": [{"value": "low", "name": "low"}, {"value": "max", "name": "max"}]}});
    std::fs::write(user_data.join("acp-connections.json"), store.to_string()).unwrap();
    let mut request: Value = serde_json::from_str(&place(&run["request"].to_string())).unwrap();
    let env: BTreeMap<String, String> = BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned())]);
    let workspace = temp.path().join("work");
    let mut ask = |effort: Value| {
        request["input"]["reasoningEffort"] = effort;
        admission::admit(
            &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
            &codevalanche_agent_runtime::dedicated::NoCredentials,
            &PASSWORD,
        )
        .map(|admitted| admitted.effort)
    };
    assert_eq!(ask("max".into()), Ok(Some("max".to_owned())));
    assert_eq!(ask(Value::Null), Ok(None));
    assert_eq!(ask("high".into()), Err("opencode_option_unavailable".to_owned()));
}
