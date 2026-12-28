#[path = "fn3a-codex-recorded.rs"]
mod recorded;
use codevalanche_codex_adapter::{CodexEventAdapter, SubagentForwarder};
use serde_json::{json, Value};
#[test]
fn delayed_subagent_items_flush_in_order_and_internal_threads_stay_out() {
    let recording = json!([
     {"threadId":"child","method":"item/completed","params":{"turnId":"u","item":{"id":"a","type":"agentMessage","text":"held answer"},"completedAtMs":12}},
     {"threadId":"helper","method":"item/completed","params":{"item":{"id":"h","type":"agentMessage","text":"internal"}}},
     {"threadId":"helper","method":"thread/started","params":{"thread":{"id":"helper","source":{"subAgent":"review"}}}},
     {"root":true,"method":"item/started","params":{"item":{"type":"collabAgentToolCall","receiverThreadIds":["child"]}}},
     {"threadId":"child","method":"thread/started","params":{"thread":{"id":"child","source":{"subAgent":{"thread_spawn":{"parent_thread_id":"root","agent_nickname":"Builder","agent_role":"worker"}}}}}},
     {"threadId":"child","method":"item/agentMessage/delta","params":{"delta":"not forwarded"}},
     {"threadId":"child","method":"thread/tokenUsage/updated","params":{"turnId":"u","tokenUsage":{"total":{"totalTokens":12}}}},
     {"threadId":"child","method":"turn/completed","params":{"turn":{"id":"u","status":"failed","durationMs":12.5,"error":{"message":" reason "}}}},
     {"threadId":"helper","method":"turn/completed","params":{"turn":{"id":"uh","status":"completed"}}}
    ]);
    let mut forward = SubagentForwarder::default();
    let mut actual = Vec::new();
    for e in recording.as_array().unwrap() {
        let output = if e["root"] == true {
            forward.observe_root(e["method"].as_str().unwrap(), &e["params"])
        } else {
            forward.forward(
                e["method"].as_str().unwrap(),
                &e["params"],
                e["threadId"].as_str().unwrap(),
            )
        };
        actual.extend(output);
    }
    let expected = recorded::expected("subagent threads", &json!([recording]));
    assert_eq!(json!(actual), expected[0]);
}

/// An agent works in its own thread: its items, turns and size are its own lines, without a key and
/// without fragments, and its answer, error, size and end never move the run that started it. The
/// screen's reading of these same lines: `tests/chat/codevalanche-codex-subagent-thread-transcripts.test.mts`.
#[test]
fn an_agents_own_thread_is_kept_as_its_own_lines_and_never_moves_the_run() {
    let secret = format!("sk-proj-{}", "Synthetic0Key1".repeat(3));
    let recorded = include_str!("../fixtures/fn3-agent-runtime/codex-delegated-agent.json").replace("{secret}", &secret);
    let recorded: Value = serde_json::from_str(&recorded).unwrap();
    let mut adapter = CodexEventAdapter::new("model", "connection", vec![secret.clone()], 0);
    adapter.set_thread_id("thread_root");
    for (at, sent) in recorded["notifications"].as_array().unwrap().iter().enumerate() {
        adapter.push(sent["method"].as_str().unwrap(), sent["params"].clone(), at as u64 * 1000);
        if sent["method"] == "turn/completed" && sent["params"]["threadId"] != "thread_root" {
            let seen = adapter.snapshot();
            assert_eq!(seen["raw"], "Delegating ", "the agent's words are not the run's answer");
            let moved = seen["controls"].as_array().unwrap().iter().any(|control| !["prefill_started", "prefill_stopped"].contains(&control["kind"].as_str().unwrap()));
            assert!(!moved, "{}", seen["controls"]);
        }
    }
    let seen = adapter.snapshot();
    let lines: Vec<Value> = seen["events"].as_array().unwrap().iter()
        .filter_map(|event| event["entry"]["content"].as_str().or(event["text"].as_str()))
        .map(|line| serde_json::from_str(line).unwrap()).collect();
    let kept: Vec<Value> = recorded["journal"].as_array().unwrap().iter()
        .filter_map(|event| event["payload"]["content"].as_str().or(event["payload"]["chunk"].as_str()))
        .map(|line| serde_json::from_str(line).unwrap()).collect();
    let told = |kind: &str| seen["controls"].as_array().unwrap().iter().filter(|control| control["kind"] == kind).map(|control| control["value"].clone()).collect::<Vec<_>>();
    assert_eq!(told("terminal").iter().map(|turn| &turn["id"]).collect::<Vec<_>>(), ["turn_root"]);
    assert_eq!(told("token_usage").iter().map(|usage| &usage["threadId"]).collect::<Vec<_>>(), ["thread_root"]);
    assert_eq!(lines, kept);
    assert!(!json!(lines).to_string().contains(&secret));
}

#[test]
fn a_helper_or_an_unnamed_thread_is_never_kept_and_an_agents_agent_is() {
    let mut forward = SubagentForwarder::default();
    let mut sent = Vec::new();
    let mut from = |events: Vec<Value>| sent.extend(events.iter().map(|event| format!("{} {}", event["threadId"].as_str().unwrap(), event["method"].as_str().unwrap())));
    let says = |id: &str| json!({"turnId":"t","item":{"type":"agentMessage","id":id,"text":"hi"}});
    from(forward.forward("thread/started", &json!({"thread":{"id":"review","parentThreadId":"root","source":{"subAgent":"review"}}}), "review"));
    from(forward.forward("item/completed", &says("r1"), "review"));
    from(forward.forward("thread/started", &json!({"thread":{"id":"bob"}}), "bob"));
    from(forward.forward("item/completed", &says("b1"), "bob"));
    from(forward.forward("item/agentMessage/delta", &json!({"turnId":"t","itemId":"b1","delta":"hi"}), "bob"));
    from(forward.forward("item/completed", &says("s1"), "stranger"));
    from(forward.observe_root("item/completed", &json!({"item":{"type":"collabAgentToolCall","id":"c","tool":"spawnAgent","receiverThreadIds":["bob"]}})));
    from(forward.forward("item/completed", &json!({"turnId":"t","item":{"type":"collabAgentToolCall","id":"c2","tool":"spawnAgent","receiverThreadIds":["carol"]}}), "bob"));
    from(forward.forward("turn/started", &json!({"turn":{"id":"tc"}}), "carol"));
    assert_eq!(sent, ["bob thread/started", "bob item/completed", "bob item/completed", "carol turn/started"]);
}
