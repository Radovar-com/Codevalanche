//! What an agent's card says is what its latest task did. The same journals are read by the
//! renderer's fold in `tests/chat/codevalanche-subagent-reports.test.mts`.
use codevalanche_agent_runtime::steps::route::answer;
use serde_json::{json, Value};

fn body(events: &[Value], query: &[(String, String)]) -> Value {
    let (status, body) = answer(events, "r", query);
    assert_eq!(status, 200, "{body}");
    serde_json::from_str(&body).unwrap()
}
fn read(cases: &str) {
    let cases: Value = serde_json::from_str(cases).unwrap();
    let mut wrong = vec![];
    for (name, case) in cases.as_object().unwrap() {
        let events = case["events"].as_array().unwrap();
        for (child, expect) in case["expect"].as_object().unwrap() {
            let mut card = body(events, &[("subagent".into(), child.clone())])["transcript"].take();
            let steps = body(events, &[])["steps"].take();
            let row = steps["steps"].as_array().unwrap().iter().find(|s| s["id"] == format!("subagent:{child}"));
            card["rowResult"] = row.map_or(Value::Null, |r| r["subagent"]["result"].clone());
            for (field, value) in expect.as_object().unwrap() {
                if &card[field] != value {
                    wrong.push(format!("{name}: {child}.{field} is {}, not {value}", card[field]));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn a_reused_codex_agent_shows_its_latest_task_and_that_tasks_result() {
    read(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-later-tasks.json"));
}

#[test]
fn an_agent_started_by_an_agent_ends_as_its_result_says() {
    read(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/claude-nested-agents.json"));
}

/// What Codex 0.179.0 itself sent for one agent given two tasks (recorded from the app-server over a local
/// provider). Its agent tools of today keep the task's text encrypted, so only the report can be shown.
#[test]
fn an_agent_of_todays_codex_tools_shows_what_it_reported() {
    let recorded: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-v2-agent.json")).unwrap();
    let mut forwarder = codevalanche_codex_adapter::SubagentForwarder::default();
    let mut events = vec![json!({"v":1,"runId":"r","seq":1,"ts":"2026-12-25T20:22:33.000Z","payloadV":1,"kind":"run.started","payload":{}})];
    let mut reports = vec![];
    for notification in recorded["notifications"].as_array().unwrap() {
        let (method, params) = (notification["method"].as_str().unwrap(), &notification["params"]);
        let mut lines = vec![];
        let of_agents = if params["threadId"] == "root" {
            if params["item"].is_object() {
                lines.push(json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex","eventType":method,
                    "raw":{"type":method,"threadId":"root","item":params["item"]}}));
            }
            forwarder.observe_root(method, params)
        } else {
            forwarder.forward(method, params, params["threadId"].as_str().unwrap())
        };
        let kept: Vec<Value> = of_agents.into_iter().map(|event| {
            let mut line = json!({"format":"codevalanche.codex_subagent_thread_event.v1"});
            line.as_object_mut().unwrap().extend(event.as_object().unwrap().clone());
            line
        }).collect();
        assert_eq!(kept, notification["kept"].as_array().cloned().unwrap_or_default(), "{method}");
        lines.extend(kept);
        for line in lines {
            let seq = events.len() + 1;
            events.push(json!({"v":1,"runId":"r","seq":seq,"ts":format!("2026-12-25T20:22:{:02}.000Z", 33 + seq / 4),"payloadV":1,
                "kind":"evidence.added","payload":{"kind":"stream_json","content":line.to_string()}}));
        }
        if params["threadId"] == "root" && params["item"]["kind"] == "completed" && method == "item/completed" {
            let card = body(&events, &[("subagent".into(), "child".into())])["transcript"].take();
            assert_eq!((&card["label"], &card["status"], &card["model"]), (&json!("card73"), &json!("finished"), &json!("gpt-6.2-sol")));
            reports.push(card["report"].clone());
        }
    }
    assert_eq!(reports, ["first result passed", "second result failed"]);
}
