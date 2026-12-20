#[path = "fn3a-node-support.rs"]
mod node_support;
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
fn reference(cases: &Value) -> Value {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let node = node_support::node_path();
    let mut child = Command::new(node)
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-reference.mts"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(cases).unwrap().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}
#[test]
fn existing_semantic_recording_keeps_known_and_future_events_visible() {
    let fixtures: Value =
        serde_json::from_str(include_str!("../fixtures/harness-semantic-events-v1.json")).unwrap();
    let cases: Vec<_> = fixtures
        .as_array()
        .unwrap()
        .iter()
        .map(|f| json!({"op":"semantic","harnessId":f["harnessId"],"raw":f["raw"]}))
        .collect();
    let actual: Vec<_> = fixtures
        .as_array()
        .unwrap()
        .iter()
        .map(|f| {
            codevalanche_codex_adapter::project_semantic(
                f["harnessId"].as_str().unwrap(),
                &f["raw"],
            )
        })
        .collect();
    assert_eq!(json!(actual), reference(&json!(cases)));
}
#[test]
fn usage_context_and_plan_match_typescript_on_legacy_current_and_malformed_shapes() {
    let cases = json!([
      {"op":"usage","value":{"last":{"inputTokens":8,"cachedInputTokens":2,"outputTokens":4,"reasoningOutputTokens":1},"total":{"inputTokens":800,"cachedInputTokens":200,"outputTokens":400,"reasoningOutputTokens":100}}},
      {"op":"usage","value":{"last":{"totalTokens":12},"total":{"input_tokens":8,"cached_input_tokens":0,"output_tokens":4,"reasoning_output_tokens":0}}},
      {"op":"usage","value":{"inputTokens":-1,"cachedInputTokens":0,"outputTokens":4,"reasoningOutputTokens":0}},
      {"op":"context","value":{"tokenUsage":{"last":{"inputTokens":8,"outputTokens":4},"total":{"totalTokens":99999},"modelContextWindowTokens":200000},"selectedModelId":"model","connectionId":"connection","threadId":"t","turnId":"u"}},
      {"op":"context","value":{"tokenUsage":{"last":{"total_tokens":42},"modelContextWindow":258400},"selectedModelId":"local","connectionId":"c","threadId":"t","turnId":"u","localEngine":{"effectiveWindowTokens":8192,"maxWindowTokens":32768}}},
      {"op":"plan","itemType":"todo_list","value":{"todos":[{"text":" inspect ","status":"in-progress"},{"title":"repair","completed":true},{"content":"verify","status":"pending"}]}},
      {"op":"plan","itemType":"plan","value":{"plan":[{"step":"okay"},{"step":""}]}},
      {"op":"activity","itemType":"file_change","value":{"changes":[{"path":"src/example.rs"}]}},
      {"op":"activity","itemType":"mcpToolCall","value":{"tool":"read_file"}},
      {"op":"activity","itemType":"webSearch","value":{"query":" useful query "}},
      {"op":"activity","itemType":"reasoning","value":{}},
      {"op":"activity","itemType":"context_compaction","value":{}}
    ]);
    let actual: Vec<Value> = cases
        .as_array()
        .unwrap()
        .iter()
        .map(|c| match c["op"].as_str().unwrap() {
            // One reading is a run with a single model request.
            "usage" => codevalanche_codex_adapter::TurnUsage::default().add(&c["value"]),
            "context" => codevalanche_codex_adapter::read_context_window(&c["value"]),
            "plan" => {
                codevalanche_codex_adapter::read_plan(c["itemType"].as_str().unwrap(), &c["value"])
            }
            "activity" => codevalanche_codex_adapter::classify_activity(
                c["itemType"].as_str().unwrap(),
                &c["value"],
            ),
            _ => unreachable!(),
        })
        .collect();
    assert_eq!(json!(actual), reference(&cases));
}
#[test]
fn every_existing_codex_rollout_record_projects_identically_in_order() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/_fixtures/codex-rollout-01561");
    let mut paths = Vec::new();
    for directory in std::fs::read_dir(root).unwrap() {
        for entry in std::fs::read_dir(directory.unwrap().path()).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|e| e == "jsonl") {
                paths.push(path);
            }
        }
    }
    paths.sort();
    let mut cases = Vec::new();
    let mut actual = Vec::new();
    for path in paths {
        for line in std::fs::read_to_string(path).unwrap().lines() {
            let record: Value = serde_json::from_str(line).unwrap();
            let raw = record["payload"].clone();
            cases.push(json!({"op":"semantic","harnessId":"codex","raw":raw}));
            actual.push(codevalanche_codex_adapter::project_semantic("codex", &raw));
        }
    }
    assert!(
        actual.len() > 40,
        "existing recording corpus unexpectedly empty"
    );
    assert_eq!(json!(actual), reference(&json!(cases)));
}
