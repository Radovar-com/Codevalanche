#[path = "../src/sse/protocol.rs"]
mod protocol;
pub use codevalanche_agent_runtime::{AgentError, AgentResult};
use serde_json::Value;
fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/sse-node.json"
    ))
    .unwrap()
}

#[test]
fn bounded_index_window_has_the_same_lag_range_as_full_node_batch() {
    let fixture = fixture();
    for row in fixture["plans"].as_array().unwrap() {
        let mut input = row["input"].clone();
        let events = input["events"].as_array_mut().unwrap();
        let count = events.len();
        let head = events
            .last()
            .and_then(|event| event["seq"].as_u64())
            .unwrap_or(input["state"]["lastObservedSeq"].as_u64().unwrap());
        input["events"].as_array_mut().unwrap().truncate(64);
        assert_eq!(
            protocol::plan_window(&input, count, head).unwrap(),
            row["result"]
        );
    }
}

#[test]
fn wire_frames_keep_exact_utf16_json_and_initial_cursor() {
    assert_eq!(protocol::initial(9).unwrap()["lastObservedSeq"], 9);
    assert!(protocol::initial(9_007_199_254_740_992).is_err());
    let encoded = r#"{"chunk":"\ud800"}"#;
    assert_eq!(
        protocol::frame("agent_event", encoded),
        format!("event: agent_event\ndata: {encoded}\n\n").into_bytes()
    );
    assert_eq!(protocol::LOG_ID, "codevalanche_agent_event_log_v1");
}
