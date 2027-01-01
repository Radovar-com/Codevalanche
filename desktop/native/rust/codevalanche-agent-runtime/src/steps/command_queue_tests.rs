use super::state::fold_steps;
use serde_json::{json, Value};

fn line(seq: u64, second: u64, frame: Value) -> Value {
    json!({"v":1,"runId":"r","seq":seq,"ts":format!("2026-12-29T07:{:02}:{:02}.000Z", second / 60, second % 60),"kind":"evidence.added","payloadV":1,
        "payload":{"kind":"stream_json","toolCallId":"t","content":frame.to_string()}})
}
fn call(id: &str) -> Value {
    json!({"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":id,"name":"Bash","input":{"command":format!("run {id}")}}]},"parent_tool_use_id":null})
}
fn announced(id: &str) -> Value {
    json!({"type":"system","subtype":"task_started","task_id":format!("task-{id}"),"tool_use_id":id,"is_backgrounded":false,"task_type":"local_bash"})
}
fn result(id: &str) -> Value {
    json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":"ok","is_error":false}]},"parent_tool_use_id":null})
}

/// 29 Dec 2026: a step that took under a second read "4m 5s", the time of the tests it had waited for.
#[test]
fn a_command_that_waited_for_the_one_before_it_counts_only_its_own_time() {
    let mut events = vec![
        line(1, 0, call("slow")),
        line(2, 1, call("fast")),
        line(3, 3, announced("slow")),
    ];
    let waiting = fold_steps(&events, None).unwrap();
    assert!(waiting["steps"][0]["startedAt"].is_string(), "{waiting}");
    assert!(waiting["steps"][1]["startedAt"].is_null(), "{waiting}");
    events.extend([line(4, 245, result("slow")), line(5, 246, result("fast"))]);
    let done = fold_steps(&events, None).unwrap();
    assert_eq!(
        (
            &done["steps"][0]["durationMs"],
            &done["steps"][1]["durationMs"]
        ),
        (&json!(245_000.0), &json!(1_000.0)),
        "{done}"
    );
}

/// Commands that Claude Code really runs side by side are both announced, and keep their own times.
#[test]
fn commands_running_side_by_side_keep_their_own_times() {
    let events = [
        line(1, 0, call("a")),
        line(2, 1, call("b")),
        line(3, 3, announced("a")),
        line(4, 4, announced("b")),
        line(5, 20, result("a")),
        line(6, 31, result("b")),
    ];
    let done = fold_steps(&events, None).unwrap();
    assert_eq!(
        (
            &done["steps"][0]["durationMs"],
            &done["steps"][1]["durationMs"]
        ),
        (&json!(20_000.0), &json!(30_000.0)),
        "{done}"
    );
}

/// Its words were still being written when the first command was announced.
#[test]
fn a_command_asked_for_while_an_announced_one_runs_waits_for_it_too() {
    let mut events = vec![
        line(1, 0, call("slow")),
        line(2, 3, announced("slow")),
        line(3, 5, call("fast")),
    ];
    let waiting = fold_steps(&events, None).unwrap();
    assert!(waiting["steps"][1]["startedAt"].is_null(), "{waiting}");
    events.extend([line(4, 245, result("slow")), line(5, 246, result("fast"))]);
    let done = fold_steps(&events, None).unwrap();
    assert_eq!(done["steps"][1]["durationMs"], json!(1_000.0), "{done}");
}
