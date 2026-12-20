use codevalanche_agent_runtime::actors::claude::LiveControls;
use codevalanche_agent_runtime::actors::controls::ControlReply;
use serde_json::{json, Value};
#[test]
fn claude_live_ack_is_correlated_and_late_ack_cannot_claim_applied() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/actors-controls.json"
    ))
    .unwrap();
    let mut controls = LiveControls::default();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let frame = controls.begin(
        "apply_flag_settings",
        json!({"settings":{"effortLevel":"future-effort"}}),
        tx,
    );
    assert_eq!(frame["request"], fixture["effort"]["request"]);
    assert!(!controls.accept(&json!({"type":"control_response","response":{"subtype":"success","request_id":"unrelated"}})));
    assert!(rx.try_recv().is_err());
    assert!(controls.accept(&json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"]}})));
    assert_eq!(rx.recv().unwrap(), ControlReply::Accepted);
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let late = controls.begin("set_permission_mode", json!({"mode":"acceptEdits"}), tx);
    controls.expire(std::time::Instant::now() + std::time::Duration::from_secs(6));
    assert_eq!(rx.recv().unwrap(), ControlReply::Indeterminate);
    assert!(controls.accept(&json!({"type":"control_response","response":{"subtype":"success","request_id":late["request_id"]}})));
}
