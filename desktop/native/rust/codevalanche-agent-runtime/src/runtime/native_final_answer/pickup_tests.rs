use super::{next_claude_turn, Value};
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
    assert!(next_claude_turn(&event(&pickup)));
    // A substring in another field must never qualify an unrelated record.
    pickup["note"] = pickup["format"].clone();
    pickup["format"] = json!("unrelated");
    assert!(!next_claude_turn(&event(&pickup)));
}
