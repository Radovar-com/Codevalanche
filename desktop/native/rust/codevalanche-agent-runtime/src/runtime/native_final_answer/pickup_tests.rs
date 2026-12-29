use super::{next_question, project, Value};
use serde_json::json;

#[test]
fn claude_turn_boundary_uses_the_adapter_pickup_format() {
    let mut pickup = codevalanche_claude_adapter::steer_picked_up_envelope(
        "run-1",
        &json!({"messageId":"m1","sameTurn":false,"evidenceKind":"native_user_message_replay"}),
        "2026-12-10T17:00:00Z",
    );
    let event = |value: &Value| json!({"runId":"run-1","payload":{"chunk":value.to_string()}});
    assert_eq!(pickup["format"], "codevalanche.harness_steer_picked_up.v1");
    assert!(next_question(&event(&pickup)));
    // A substring in another field must never qualify an unrelated record.
    pickup["note"] = pickup["format"].clone();
    pickup["format"] = json!("unrelated");
    assert!(!next_question(&event(&pickup)));
}

/// Real Codex 0.179.0 reads a message sent while it finishes in the same turn and
/// then writes a second final answer.
#[test]
fn an_answer_codex_gave_before_it_read_the_next_message_stays_in_the_text() {
    let answer = |seq: u64, text: &str| json!({"runId":"run-1","kind":"evidence.added","seq":seq,"payload":{"kind":"stream_json",
        "capabilityId":"external_agent.run","toolCallId":"root","content":json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex",
        "raw":{"type":"item/completed","item":{"type":"agentMessage","phase":"final_answer","text":text}}}).to_string()}});
    let line = crate::runtime::steer::claude_picked_up_stdout(
        "run-1",
        &json!({"source":"codex_cli","messageId":"m1","deliveredTurnId":"t","turnId":"t","sameTurn":true,"evidenceKind":"native_user_message_replay"}),
        "2026-12-10T17:00:00Z",
    );
    assert!(line["text"].as_str().unwrap().contains("\"source\":\"codex_cli\""));
    let read = json!({"runId":"run-1","kind":"tool.stdout","seq":2,"payload":{"capabilityId":"external_agent.run","toolCallId":"root","chunk":line["text"]}});
    let text = |events: &[Value]| project(events, "root").unwrap().text;
    assert_eq!(text(&[answer(1, "First."), read.clone(), answer(3, "Second.")]), "First.\n\nSecond.");
    // Read before any answer: one answer covers both.
    assert_eq!(text(&[read, answer(3, "Both.")]), "Both.");
    assert_eq!(text(&[answer(1, "Draft."), answer(3, "Final.")]), "Final.");
}
