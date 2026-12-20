use codevalanche_claude_adapter::Collector;
use serde_json::json;

#[test]
fn n10_t3_stderr_after_a_successful_reply_is_reported_without_changing_the_answer() {
    let mut collector = Collector::new(json!({}));
    collector.ingest_stdout(&format!("{}\n", json!({"type":"result","subtype":"success","is_error":false,
        "session_id":"11111111-1111-4111-8111-111111111111","result":"The completed answer","num_turns":1})));
    assert!(collector.has_terminal_outcome(), "fixture must reach a native result first");
    let before = collector.snapshot();
    collector.ingest_stderr("Stop hook error: synthetic late failure\n");
    let after = collector.snapshot();
    assert_eq!(after["answer"], before["answer"]);
    assert_eq!(after["success"], before["success"]);
    assert!(collector.stderr_tail().contains("synthetic late failure"), "late native stderr was discarded");
    assert!(after["events"].as_array().unwrap().iter().any(|event| event["type"] == "stderr"
        && event["content"].as_str().is_some_and(|text| text.contains("synthetic late failure"))));
}
