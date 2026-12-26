use super::state::fold_steps;
use serde_json::json;

fn evidence(seq: u64, payload: serde_json::Value) -> serde_json::Value {
    json!({"v":1,"runId":"run-notice","seq":seq,"ts":"2026-12-23T10:00:00.000Z","kind":"evidence.added","payloadV":1,"payload":payload})
}

/// 26 Dec 2026: Codex calls a command that the person's Stop ended failed; the turn says that it was stopped.
#[test]
fn a_command_the_stop_ended_reads_stopped_with_its_exit() {
    let item = |phase: &str, status: &str, exit: serde_json::Value| json!({"kind":"stream_json","toolCallId":"t","content":json!({
        "schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex","eventType":phase,"raw":{"type":phase,"threadId":"t","turnId":"u",
        "item":{"type":"commandExecution","id":"c1","command":"npm run dev","cwd":"/work","status":status,"commandActions":[],"exitCode":exit}}}).to_string()});
    let events = [
        json!({"v":1,"runId":"run-notice","seq":1,"ts":"2026-12-23T10:00:00.000Z","kind":"run.started","payloadV":1,"payload":{}}),
        evidence(2, item("item/started", "inProgress", json!(null))),
        evidence(3, item("item/completed", "stopped", json!(-1))),
        json!({"v":1,"runId":"run-notice","seq":4,"ts":"2026-12-23T10:00:01.000Z","kind":"run.cancelled","payloadV":1,"payload":{}}),
    ];
    let snapshot = fold_steps(&events, None).unwrap();
    assert_eq!((&snapshot["steps"][0]["status"], &snapshot["steps"][0]["exitCode"]), (&json!("stopped"), &json!(-1.0)), "{snapshot}");
}
