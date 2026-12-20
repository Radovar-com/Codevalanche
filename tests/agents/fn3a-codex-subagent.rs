#[path = "fn3a-node-support.rs"]
mod node_support;
use codevalanche_codex_adapter::SubagentForwarder;
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
#[test]
fn delayed_subagent_items_flush_in_order_and_internal_threads_stay_out() {
    let recording = json!([
     {"threadId":"child","method":"item/completed","params":{"turnId":"u","item":{"id":"a","type":"agentMessage","text":"held answer"},"completedAtMs":12}},
     {"threadId":"helper","method":"item/completed","params":{"item":{"id":"h","type":"agentMessage","text":"internal"}}},
     {"threadId":"helper","method":"thread/started","params":{"thread":{"id":"helper","source":{"subAgent":"review"}}}},
     {"root":true,"method":"item/started","params":{"item":{"type":"collabAgentToolCall","receiverThreadIds":["child"]}}},
     {"threadId":"child","method":"thread/started","params":{"thread":{"id":"child","source":{"subAgent":{"thread_spawn":{"parent_thread_id":"root","agent_nickname":"Builder","agent_role":"worker"}}}}}},
     {"threadId":"child","method":"item/agentMessage/delta","params":{"delta":"not forwarded"}},
     {"threadId":"child","method":"thread/tokenUsage/updated","params":{"turnId":"u","tokenUsage":{"total":{"totalTokens":12}}}},
     {"threadId":"child","method":"turn/completed","params":{"turn":{"id":"u","status":"failed","durationMs":12.5,"error":{"message":" reason "}}}},
     {"threadId":"helper","method":"turn/completed","params":{"turn":{"id":"uh","status":"completed"}}}
    ]);
    let mut forward = SubagentForwarder::default();
    let mut actual = Vec::new();
    for e in recording.as_array().unwrap() {
        let output = if e["root"] == true {
            forward.observe_root(e["method"].as_str().unwrap(), &e["params"])
        } else {
            forward.forward(
                e["method"].as_str().unwrap(),
                &e["params"],
                e["threadId"].as_str().unwrap(),
            )
        };
        actual.extend(output);
    }
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let mut child = Command::new(node_support::node_path())
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-subagent-reference.mts"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            serde_json::to_string(&json!([recording]))
                .unwrap()
                .as_bytes(),
        )
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let expected: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(json!(actual), expected[0]);
}
