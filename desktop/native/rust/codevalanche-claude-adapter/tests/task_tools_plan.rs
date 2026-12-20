//! Plan in chat, point 1.2 (Maintainer, 7 Dec 2026): on newer models Claude Code
//! keeps its task list with the incremental `TaskCreate` / `TaskUpdate` tools
//! instead of `TodoWrite`. The adapter keeps the current list and publishes it
//! whole, in the same `codevalanche.agent_plan.v1` envelope.
use codevalanche_claude_adapter::Collector;
use serde_json::{json, Value};

fn feed(collector: &mut Collector, frame: Value) {
    collector.ingest_stdout(&format!("{frame}\n"));
}
fn create(tool_id: &str, subject: &str, active: &str) -> Value {
    json!({"type":"assistant","message":{"id":format!("msg_{tool_id}"),"model":"fixture-model","content":[
        {"type":"tool_use","id":tool_id,"name":"TaskCreate","input":{"subject":subject,"description":subject,"activeForm":active}}]}})
}
fn created(tool_id: &str, task_id: &str, subject: &str) -> Value {
    json!({"type":"user","message":{"role":"user","content":[
        {"type":"tool_result","tool_use_id":tool_id,"content":format!("Task #{task_id} created successfully: {subject}")}]},
        "tool_use_result":{"task":{"id":task_id,"subject":subject}}})
}
fn update(tool_id: &str, input: Value) -> Value {
    json!({"type":"assistant","message":{"id":format!("msg_{tool_id}"),"model":"fixture-model","content":[
        {"type":"tool_use","id":tool_id,"name":"TaskUpdate","input":input}]}})
}
fn plans(collector: &Collector) -> Vec<Value> {
    collector.snapshot()["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["type"] == "stdout" && e["content"]["format"] == "codevalanche.agent_plan.v1")
        .map(|e| e["content"].clone())
        .collect()
}
fn states(plan: &Value) -> Vec<(String, String)> {
    plan["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["title"].as_str().unwrap().to_owned(), s["state"].as_str().unwrap().to_owned()))
        .collect()
}

#[test]
fn task_create_three_then_update_publishes_the_whole_list() {
    let mut collector = Collector::new(json!({}));
    feed(&mut collector, json!({"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}));
    for (i, (subject, active)) in [("Read the screens", "Reading the screens"), ("Wire the rules", "Wiring the rules"), ("Run the tests", "Running the tests")]
        .into_iter()
        .enumerate()
    {
        let tool = format!("toolu_{i}");
        feed(&mut collector, create(&tool, subject, active));
        feed(&mut collector, created(&tool, &(i + 1).to_string(), subject));
    }
    feed(&mut collector, update("toolu_u1", json!({"taskId":"1","status":"completed"})));
    feed(&mut collector, update("toolu_u2", json!({"taskId":"2","status":"in_progress"})));
    let all = plans(&collector);
    let last = all.last().expect("a plan envelope was published");
    assert_eq!(last["planId"], "claude_todo_plan");
    assert_eq!(
        states(last),
        vec![
            ("Read the screens".into(), "done".into()),
            ("Wiring the rules".into(), "in_progress".into()),
            ("Run the tests".into(), "pending".into()),
        ]
    );
    let current = last["currentStepId"].as_str().expect("the step in progress is current");
    let step = last["steps"].as_array().unwrap().iter().find(|s| s["id"] == current).unwrap();
    assert_eq!(step["state"], "in_progress");
    // A deleted task leaves the list; the rest keep their state.
    feed(&mut collector, update("toolu_u3", json!({"taskId":"3","status":"deleted"})));
    let last = plans(&collector).last().cloned().unwrap();
    assert_eq!(last["steps"].as_array().unwrap().len(), 2);
    // The launch switches the task tools on unless the person chose otherwise.
    let mut environment = std::collections::BTreeMap::new();
    codevalanche_claude_adapter::enable_task_tools(&mut environment);
    assert_eq!(environment.get("CLAUDE_CODE_ENABLE_TODO_TOOLS").map(String::as_str), Some("1"));
    let mut chosen = std::collections::BTreeMap::from([("claude_code_enable_todo_tools".to_owned(), "0".to_owned())]);
    codevalanche_claude_adapter::enable_task_tools(&mut chosen);
    assert_eq!(chosen.len(), 1);
}
