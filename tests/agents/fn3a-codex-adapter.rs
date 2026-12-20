#[path = "fn3a-node-support.rs"]
mod node_support;
use codevalanche_codex_adapter::CodexEventAdapter;
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
#[test]
fn composed_adapter_preserves_the_complete_emitted_event_array() {
    let input = json!({"baseTimeMs":1793188800000i64,"model":"model","connection":"connection","known":["opaque-key"],"notifications":[
    {"at":0,"method":"thread/started","params":{"thread":{"id":"root"}}},
    {"at":1,"method":"turn/started","params":{"threadId":"root","turn":{"id":"u"}}},
    {"at":2,"method":"item/started","params":{"threadId":"root","turnId":"u","item":{"id":"r","type":"reasoning"}}},
    {"at":3,"method":"item/completed","params":{"threadId":"root","turnId":"u","item":{"id":"r","type":"reasoning"}}},
    {"at":4,"method":"turn/plan/updated","params":{"threadId":"root","plan":[{"step":"Inspect opaque-key","status":"in_progress"}]}},
    {"at":5,"method":"turn/plan/updated","params":{"threadId":"root","plan":[{"step":"Inspect opaque-key","status":"in_progress"}]}},
    {"at":6,"method":"item/agentMessage/delta","params":{"threadId":"root","turnId":"u","itemId":"answer","delta":"ordinary opaque-"}},
    {"at":7,"method":"item/agentMessage/delta","params":{"threadId":"root","turnId":"u","itemId":"answer","delta":"key TOKEN=literal"}},
    {"at":150,"method":"item/completed","params":{"threadId":"root","turnId":"u","item":{"id":"answer","type":"agentMessage","text":"ordinary opaque-key TOKEN=literal"}}},
    {"at":151,"method":"turn/completed","params":{"threadId":"root","turn":{"id":"u","status":"completed"}}}
    ]});
    let mut adapter = CodexEventAdapter::new(
        "model",
        "connection",
        vec!["opaque-key".into()],
        1793188800000,
    );
    for event in input["notifications"].as_array().unwrap() {
        adapter.push(
            event["method"].as_str().unwrap(),
            event["params"].clone(),
            event["at"].as_u64().unwrap(),
        );
    }
    let actual = adapter.snapshot();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let mut child = Command::new(node_support::node_path())
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-adapter-reference.mts"))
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
            serde_json::to_string(&json!([input.clone()]))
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
    assert_eq!(actual, expected[0]);
    // Exercise the standalone post-login comparator on a test-created replay,
    // without launching a CLI or accessing any authentication.
    let temporary = tempfile::Builder::new()
        .prefix("fn3a live compare ")
        .tempdir()
        .unwrap();
    let recording = temporary.path().join("recording.json");
    std::fs::write(
        &recording,
        serde_json::to_vec(
            &json!({"input":input,"snapshot":actual,"closureConfirmed":true,"status":"completed"}),
        )
        .unwrap(),
    )
    .unwrap();
    let compare = Command::new(node_support::node_path())
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-live-compare.mts"))
        .arg(&recording)
        .output()
        .unwrap();
    assert!(
        compare.status.success(),
        "{}",
        String::from_utf8_lossy(&compare.stderr)
    );
}

#[test]
fn ten_thousand_deltas_keep_exact_raw_and_visible_text_and_every_semantic_frame() {
    let mut adapter=CodexEventAdapter::new("fixture-model","fixture-connection",vec![],0);adapter.set_thread_id("root");
    adapter.push("turn/started",json!({"threadId":"root","turn":{"id":"turn"}}),0);
    let mut expected=String::new();let mut expected_semantic=Vec::new();
    for index in 0..10_000 {
        let delta=format!("word-{index} ș🙂 ");expected.push_str(&delta);
        adapter.push("item/agentMessage/delta",json!({"threadId":"root","turnId":"turn","itemId":"answer","delta":delta}),index+1);
        // Semantic/native frames cross the same owner and must stay exact.
        if index%100==0 {
            let raw=json!({"type":"item/reasoning/textDelta","threadId":"root","turnId":"turn","itemId":format!("reason-{index}"),"delta":format!("semantic-{index}")});
            expected_semantic.push(raw.clone());let mut params=raw;params.as_object_mut().unwrap().remove("type");
            adapter.push("item/reasoning/textDelta",params,index+1);
        }
    }
    adapter.push("item/completed",json!({"threadId":"root","turnId":"turn","item":{"id":"answer","type":"agentMessage","text":expected}}),10_001);
    adapter.push("turn/completed",json!({"threadId":"root","turn":{"id":"turn","status":"completed"}}),10_002);
    let snapshot=adapter.snapshot();assert_eq!(snapshot["raw"],expected);assert_eq!(snapshot["safe"],expected);
    let semantics:Vec<Value>=snapshot["events"].as_array().unwrap().iter().filter(|event|event["kind"]=="evidence").filter_map(|event|serde_json::from_str::<Value>(event["entry"]["content"].as_str()?).ok()).filter(|frame|frame["eventType"]=="item/reasoning/textDelta").map(|frame|frame["raw"].clone()).collect();
    assert_eq!(semantics,expected_semantic);
    assert_eq!(snapshot["controls"].as_array().unwrap().iter().filter(|control|control["kind"]=="prefill_stopped").count(),1);
}
