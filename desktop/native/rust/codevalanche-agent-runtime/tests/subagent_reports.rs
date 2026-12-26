//! What an agent's card says is what its latest task did. The same journals are read by the
//! renderer's fold in `tests/chat/codevalanche-subagent-reports.test.mts`.
use codevalanche_agent_runtime::steps::route::answer;
use serde_json::Value;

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
