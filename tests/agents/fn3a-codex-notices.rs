#[path = "fn3a-node-support.rs"]
mod node_support;
use codevalanche_codex_adapter::{StartupNoticeFilter, StartupNoticeRegistry};
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
#[test]
fn startup_notices_repeat_per_conversation_but_during_turn_warnings_stay_visible() {
    let events = json!([
     {"method":"configWarning","params":{"summary":"  Same config ","details":"message  "},"turnStarted":false},
     {"method":"warning","params":{"message":"Same config message"},"turnStarted":false},
     {"method":"warning","params":{"message":"Same config message"},"turnStarted":true},
     {"method":"deprecationNotice","params":{"summary":"Different"},"turnStarted":true},
     {"method":"deprecationNotice","params":{"summary":"Different"},"turnStarted":true}
    ]);
    let cases = json!([{"workspaceId":"fn3a-notice","conversationId":"one","events":events},{"workspaceId":"fn3a-notice","conversationId":"one","events":events},{"workspaceId":"fn3a-notice","conversationId":"two","events":events},{"workspaceId":"","conversationId":"","events":events},{"workspaceId":"","conversationId":"","events":events}]);
    let registry = StartupNoticeRegistry::default();
    let actual: Vec<_> = cases
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            let mut filter = StartupNoticeFilter::new(
                registry.clone(),
                c["workspaceId"].as_str().unwrap(),
                c["conversationId"].as_str().unwrap(),
            );
            c["events"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| {
                    filter.repeats(
                        e["method"].as_str().unwrap(),
                        &e["params"],
                        e["turnStarted"] == true,
                    )
                })
                .collect::<Vec<_>>()
        })
        .collect();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let mut child = Command::new(node_support::node_path())
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-notices-reference.mts"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(&cases).unwrap().as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let expected: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(json!(actual), expected);
}
