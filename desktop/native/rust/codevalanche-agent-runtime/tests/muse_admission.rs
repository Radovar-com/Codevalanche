//! L5i item 1: Muse's admission against Node's own answers
//! (`scripts/fn3/muse-admission-oracle.mts` -> `tests/fixtures/fn3-agent-runtime/muse-admission-node.json`).
//! Node's provider ran over a temporary profile with one Muse connection,
//! mutated one fact at a time; the Rust admission is given the same profile and
//! must refuse with the same code, or admit exactly where Node went on to start Pi.
#![cfg(unix)]
use codevalanche_agent_runtime::{
    dedicated::{Credentials, Lease},
    muse::admission,
};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

#[path = "support/child_witness.rs"]
mod child_witness;

fn oracle() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/muse-admission-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}
struct Scripted(bool);
impl Credentials for Scripted {
    fn lease(&self, _connection: &str, _provider: &str) -> Option<Lease> {
        self.0.then(|| Lease { environment: BTreeMap::from([("META_API_KEY".to_owned(), "synthetic-dedicated-key-0001".to_owned())]) })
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
        ("META_API_KEY".to_owned(), "ambient-personal-key".to_owned()),
    ]);
    let env = child_witness::inside_the_app(&env);
    let workspace = temp.path().join("work");
    let admitted = admission::admit(
        &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
        &Scripted(true),
    )
    .unwrap();
    assert_eq!(admitted.environment["META_API_KEY"], "synthetic-dedicated-key-0001", "the leased key replaces any ambient one");
    assert!(admitted.secrets.contains(&"synthetic-dedicated-key-0001".to_owned()));
    assert!(!format!("{admitted:?}").contains("synthetic-dedicated-key-0001"));
    assert_eq!(admitted.environment["TBH_CREDENTIAL_BACKEND"], "file");
    assert_eq!(admitted.environment["MUSE_EXPERIMENTAL_SDK_ENABLED"], "on");
    // V16: of all the app holds, the child has the leased key alone.
    assert_eq!(child_witness::reached(&admitted.environment, &[]), ["META_API_KEY"]);
    // Without a connections owner every key binding is refused.
    let refused = admission::admit(
        &admission::Request { input: &request["input"], policy_context: &request["policyContext"], run_id: request["runId"].as_str(), workspace: &workspace, env: &env },
        &codevalanche_agent_runtime::dedicated::NoCredentials,
    );
    assert_eq!(refused.unwrap_err(), "muse_key_binding_unqualified");
}
