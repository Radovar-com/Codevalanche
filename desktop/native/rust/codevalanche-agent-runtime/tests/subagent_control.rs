//! Subagent control: the POST
//! `runs/[runId]/subagents` body (the route's zod `ControlBody`) and
//! `createCodexCliSubagentControl`'s request or refusal per command, plus the
//! Codex event adapter's view of which threads are the run's agents and their
//! running turns (`subagents.isAgent` / `subagentTurns`).
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::actors::{subagent, ControlCommand};
use codevalanche_codex_adapter::CodexEventAdapter;
use serde_json::{json, Value};

/// Long strings are stored as `{repeat, times}`.
fn expand(value: &Value) -> Value {
    match value {
        Value::Object(map) if map.contains_key("repeat") && map.contains_key("times") => {
            Value::String(map["repeat"].as_str().unwrap().repeat(map["times"].as_u64().unwrap() as usize))
        }
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), expand(v))).collect()),
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        other => other.clone(),
    }
}
fn as_json(command: &ControlCommand) -> Value {
    match command {
        ControlCommand::Subagent { stop: true, child_id, .. } => json!({"action":"stop","childId":child_id}),
        ControlCommand::Subagent { child_id, message, message_id, .. } => {
            json!({"action":"message","childId":child_id,"message":message,"messageId":message_id})
        }
        _ => unreachable!(),
    }
}

#[test]
fn the_adapter_knows_the_runs_agents_and_their_running_turns() {
    let mut adapter = CodexEventAdapter::new("model", "connection", vec![], 0);
    adapter.set_thread_id("root");
    let spawn = json!({"threadId":"root","item":{"id":"call-1","type":"collabAgentToolCall","receiverThreadIds":[" child-1 "]}});
    adapter.push("item/started", spawn, 1);
    assert_eq!(adapter.subagent("child-1"), Some(None));
    adapter.push("turn/started", json!({"threadId":"child-1","turn":{"id":" turn-c1 "}}), 2);
    assert_eq!(adapter.subagent("child-1"), Some(Some("turn-c1")));
    adapter.push("turn/completed", json!({"threadId":"child-1","turn":{"id":"turn-c1"}}), 3);
    assert_eq!(adapter.subagent("child-1"), Some(None));
    // A thread the run did not spawn is never addressable, running or not.
    adapter.push("turn/started", json!({"threadId":"stranger","turn":{"id":"turn-s"}}), 4);
    assert_eq!(adapter.subagent("stranger"), None);
    // The root thread's own turn is not a child's.
    adapter.push("turn/started", json!({"threadId":"root","turn":{"id":"turn-root"}}), 5);
    assert_eq!(adapter.subagent("root"), None);
}

#[test]
fn finished_child_cannot_be_restarted_by_a_late_message() {
    let lookup = |child: &str| match child {
        "live" => Some(Some("child-turn".to_owned())),
        "ended" => Some(None),
        _ => None,
    };
    for stop in [true, false] {
        let control = |child| subagent::request(stop, child, "note", "m1", true, &lookup);
        assert_eq!(control("ended"), Err("child_not_running"));
        assert_eq!(control("unknown"), Err("child_unknown"));
        let (method, body) = control("live").unwrap();
        assert_eq!(method, if stop { "turn/interrupt" } else { "turn/steer" });
        assert_eq!(body["threadId"], "live");
        assert_eq!(body[if stop { "turnId" } else { "expectedTurnId" }], "child-turn");
        assert_eq!(subagent::request(stop, "live", "note", "m1", false, &lookup), Err("run_not_live"));
    }
    // The person's words travel under their own message id; blank ones never leave.
    let (_, body) = subagent::request(false, " live ", "note", "m1", true, &lookup).unwrap();
    let input = json!([{"type":"text","text":"note","text_elements":[]}]);
    assert_eq!(body, json!({"threadId":"live","expectedTurnId":"child-turn","input":input,"clientUserMessageId":"m1"}));
    assert_eq!(subagent::request(false, "live", " \n", "m1", true, &lookup), Err("message_empty"));
}
