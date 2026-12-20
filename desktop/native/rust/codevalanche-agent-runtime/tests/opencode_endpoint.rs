//! L5i item 2: the OpenCode startup line against Node's own answers
//! (`scripts/fn3/opencode-endpoint-oracle.mts` -> `tests/fixtures/fn3-agent-runtime/opencode-endpoint-node.json`).
use codevalanche_agent_runtime::opencode::endpoint::{Outcome, Watcher, TIMEOUT_MS};
use serde_json::Value;

#[test]
fn the_startup_line_settles_as_it_does_in_node() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/opencode-endpoint-node.json");
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut failures = Vec::new();
    for run in fixture["runs"].as_array().unwrap() {
        let mut watcher = Watcher::new();
        let mut settled: Option<Outcome> = None;
        let mut clock = 0;
        for step in run["steps"].as_array().unwrap() {
            let outcome = if let Some(text) = step.get("text").and_then(Value::as_str) {
                watcher.data(text.as_bytes())
            } else if let Some(hex) = step.get("hex").and_then(Value::as_str) {
                let bytes: Vec<u8> = (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect();
                watcher.data(&bytes)
            } else if step.get("error").is_some() {
                watcher.error()
            } else if step.get("close").is_some() {
                watcher.close()
            } else if step.get("abort").is_some() || step.get("preAbort").is_some() {
                watcher.abort()
            } else if let Some(ms) = step.get("wait").and_then(Value::as_u64) {
                clock += ms;
                if clock >= TIMEOUT_MS { watcher.timeout() } else { None }
            } else {
                None
            };
            settled = settled.or(outcome);
        }
        let got = match &settled {
            None => Value::String("pending".into()),
            Some(Outcome::Endpoint(url)) => serde_json::json!({"endpoint": url}),
            Some(Outcome::Failed(code)) => serde_json::json!({"error": code}),
        };
        if got != run["result"] {
            failures.push(format!("{}: node {} rust {}", run["name"], run["result"], got));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
