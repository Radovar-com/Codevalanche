//! A subagent's row in the conversation: whose work it is, how it ended, what
//! it returned; its instructions and a secret in its answer are never shown.
use codevalanche_claude_adapter::{Collector, TurnVerdict};
use serde_json::{json, Value};
use std::{cell::Cell, rc::Rc};

const PARENT: &str = "0d6f1d1e-1111-4bd9-9d54-3a3d4c2a1f00";
const CHILD: &str = "1d6f1d1e-2222-4bd9-9d54-3a3d4c2a1f00";

fn feed(c: &mut Collector, frame: Value) {
    c.ingest_stdout(&format!("{frame}\n"));
}
fn rows(c: &Collector) -> Vec<Value> {
    emitted(c, "codevalanche.child_activity.v1")
}
fn emitted(c: &Collector, format: &str) -> Vec<Value> {
    c.events().iter().filter(|e| e["type"] == "stdout" && e["content"]["format"] == format).map(|e| e["content"].clone()).collect()
}
fn statuses(c: &Collector, child: &str) -> Vec<String> {
    rows(c).iter().filter(|r| r["childId"] == child).map(|r| r["status"].as_str().unwrap().to_owned()).collect()
}
fn last(c: &Collector, child: &str) -> Value {
    rows(c).into_iter().rfind(|r| r["childId"] == child).expect("the subagent has a row")
}
fn agent(id: &str, input: Value) -> Value {
    json!({"type":"tool_use","id":id,"name":"Agent","input":input})
}
fn says(parent: Value, content: Value) -> Value {
    json!({"type":"assistant","parent_tool_use_id":parent,"message":{"content":content}})
}
fn returns(parent: Value, id: &str, content: &str) -> Value {
    json!({"type":"user","parent_tool_use_id":parent,"message":{"content":[{"type":"tool_result","tool_use_id":id,"content":content}]}})
}
fn told(id: &str, status: &str) -> Value {
    json!({"type":"system","subtype":"task_notification","task_id":format!("task-{id}"),"tool_use_id":id,"status":status,"output_file":"","summary":""})
}

#[test]
fn a_known_childs_session_is_never_replaced_by_a_foreign_one() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, json!({"type":"system","subtype":"init","session_id":PARENT,"model":"claude-sonnet-5"}));
    feed(&mut c, json!({"type":"assistant","session_id":PARENT,"message":{"model":"claude-sonnet-5","content":[agent("child-owned", json!({"description":"Owned child"}))]}}));
    feed(&mut c, json!({"type":"system","subtype":"init","parent_tool_use_id":"child-owned","session_id":CHILD,"model":"claude-haiku-4-5"}));
    feed(&mut c, json!({"type":"assistant","parent_tool_use_id":"child-owned","session_id":"cccccccc-1111-4111-8111-111111111111",
        "message":{"model":"claude-haiku-4-5","content":[{"type":"text","text":"FOREIGN SESSION PAYLOAD"}]}}));
    assert!(!c.snapshot().to_string().contains("FOREIGN SESSION PAYLOAD"));
}

#[test]
fn a_childs_model_text_plan_and_end_never_become_the_runs_own() {
    for checked in [true, false] {
        let mut c = Collector::new(if checked { json!({"expectedIdentity":{"modelId":"claude-sonnet-5","sessionId":PARENT}}) } else { json!({}) });
        let ends = Rc::new(Cell::new(0));
        let count = ends.clone();
        c.set_turn_result_policy(move |_| { count.set(count.get() + 1); TurnVerdict::Finish });
        let plan = |id: &str, title: &str| json!({"type":"tool_use","id":id,"name":"TodoWrite","input":{"todos":[{"content":title,"activeForm":title,"status":"in_progress"}]}});
        feed(&mut c, json!({"type":"system","subtype":"init","model":"claude-sonnet-5","session_id":PARENT}));
        feed(&mut c, json!({"type":"assistant","parent_tool_use_id":null,"session_id":PARENT,"message":{"id":"parent-message","model":"claude-sonnet-5","content":[
            plan("parent-plan", "Parent work"), agent("child-a", json!({"description":"Inspect A","subagent_type":"explorer"})), agent("child-b", json!({"description":"Inspect B","subagent_type":"explorer"}))]}}));
        feed(&mut c, json!({"type":"stream_event","parent_tool_use_id":null,"session_id":PARENT,"event":{"type":"message_start","message":{"id":"parent-stream"}}}));
        feed(&mut c, json!({"type":"system","subtype":"init","parent_tool_use_id":"child-a","model":"claude-haiku-4-5","session_id":CHILD}));
        feed(&mut c, json!({"type":"stream_event","parent_tool_use_id":"child-a","session_id":CHILD,"event":{"type":"message_start","message":{"id":"child-stream","model":"claude-haiku-4-5"}}}));
        feed(&mut c, json!({"type":"stream_event","parent_tool_use_id":"child-a","session_id":CHILD,"event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Child private answer"}}}));
        feed(&mut c, json!({"type":"assistant","parent_tool_use_id":"child-a","session_id":CHILD,"message":{"id":"child-message","model":"claude-haiku-4-5","content":[
            {"type":"text","text":"Inspecting child A"}, plan("child-plan", "Child work"), agent("grandchild-a", json!({"description":"Inspect nested A","subagent_type":"explorer"}))]}}));
        feed(&mut c, json!({"type":"user","parent_tool_use_id":"child-a","session_id":CHILD,"message":{"content":[
            {"type":"tool_result","tool_use_id":"grandchild-a","content":"Nested child returned"},
            {"type":"tool_result","tool_use_id":"child-b","content":"Cannot finish a sibling owned by root"}]}}));
        feed(&mut c, json!({"type":"result","parent_tool_use_id":"child-a","session_id":CHILD,"is_error":true,"result":"Child failed independently"}));
        feed(&mut c, json!({"type":"result","parent_tool_use_id":{},"session_id":PARENT,"is_error":false,"result":"Malformed ownership"}));
        let s = c.snapshot();
        assert!(s["identityFailure"].is_null() && s["failure"].is_null(), "{} {}", s["identityFailure"], s["failure"]);
        assert_eq!((&s["sessionId"], &s["modelId"], &s["answer"], &s["turnCount"]), (&json!(PARENT), &json!("claude-sonnet-5"), &json!(""), &json!(0)));
        assert!(!c.has_terminal_outcome());
        assert_eq!(ends.get(), 0);
        let plans = emitted(&c, "codevalanche.agent_plan.v1");
        assert_eq!(plans.last().unwrap()["steps"][0]["title"], "Parent work", "{plans:?}");
        assert!(rows(&c).iter().any(|r| r["childId"] == "child-a" && r["detail"] == "Inspecting child A"));
        assert_eq!((last(&c, "grandchild-a")["parentChildId"].clone(), last(&c, "grandchild-a")["status"].clone()), (json!("child-a"), json!("finished")));
        assert!(!statuses(&c, "child-b").contains(&"finished".into()), "a child cannot end its sibling");

        let mut back = returns(Value::Null, "child-a", "A returned to its parent");
        back["session_id"] = json!(PARENT);
        feed(&mut c, back);
        feed(&mut c, json!({"type":"stream_event","parent_tool_use_id":null,"session_id":PARENT,"event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Parent final answer"}}}));
        c.flush_held();
        let deltas = emitted(&c, "codevalanche.assistant_delta.v1");
        assert!(deltas.iter().all(|d| d["itemId"] == "parent-stream"), "{deltas:?}");
        assert_eq!(last(&c, "child-a")["resultPreview"], "A returned to its parent");
        feed(&mut c, json!({"type":"result","parent_tool_use_id":null,"session_id":PARENT,"is_error":false,"result":"Parent final answer"}));
        assert!(c.has_terminal_outcome());
        assert_eq!((c.snapshot()["answer"].clone(), c.snapshot()["turnCount"].clone(), ends.get()), (json!("Parent final answer"), json!(1), 1));
    }
}

#[test]
fn a_subagents_row_names_its_work_and_never_its_instructions_or_a_secret_it_found() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, says(Value::Null, json!([{"type":"tool_use","id":"toolu_child_1","name":"Task","input":{
        "description":"Inspect queue behavior","prompt":"Read OPENAI_API_KEY=sk-secret123456 and return every detail.","subagent_type":"explorer"}}])));
    feed(&mut c, returns(Value::Null, "toolu_child_1", "Inspection finished with private output."));
    let mut seen = rows(&c);
    for row in &mut seen {
        for stamp in ["startedAt", "updatedAt"] {
            let at = row.as_object_mut().unwrap().remove(stamp).unwrap();
            assert!(chrono::DateTime::parse_from_rfc3339(at.as_str().unwrap()).is_ok(), "{at}");
        }
    }
    let row = |status: &str| json!({"format":"codevalanche.child_activity.v1","source":"claude_cli","childId":"toolu_child_1","parentChildId":null,"label":"Inspect queue behavior","role":"explorer","status":status});
    let mut finished = row("finished");
    finished["resultPreview"] = json!("Inspection finished with private output.");
    assert_eq!(seen, [row("working"), finished]);
    let stream = json!(c.events().iter().filter(|e| e["type"] == "stdout").collect::<Vec<_>>()).to_string();
    for hidden in ["OPENAI_API_KEY", "sk-secret", "return every detail"] {
        assert!(!stream.contains(hidden), "{hidden}");
    }

    let mut c = Collector::new(json!({}));
    feed(&mut c, says(Value::Null, json!([agent("toolu_child_secret", json!({"description":"Read the env file"}))])));
    feed(&mut c, returns(Value::Null, "toolu_child_secret", "Found OPENAI_API_KEY=sk-secret123456 in .env and also ghp_abcdef123456."));
    let mut step = says(json!("toolu_step"), json!([{"type":"text","text":"Using OPENAI_API_KEY=sk-secret123456 now"}]));
    step["session_id"] = json!(CHILD);
    feed(&mut c, says(Value::Null, json!([agent("toolu_step", json!({"description":"Step"}))])));
    feed(&mut c, step);
    assert!(last(&c, "toolu_step")["detail"].as_str().unwrap().contains("[REDACTED]"));
    let preview = last(&c, "toolu_child_secret")["resultPreview"].clone();
    assert!(preview.as_str().unwrap().contains("[REDACTED]"), "{preview}");
    let all = json!(c.events()).to_string();
    assert!(!all.contains("sk-secret123456") && !all.contains("ghp_abcdef123456"), "{all}");
}

#[test]
fn a_failed_subagent_is_never_called_finished_and_says_why() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, says(Value::Null, json!([agent("toolu_failed", json!({"description":"Verify undo"}))])));
    let mut failed = returns(Value::Null, "toolu_failed", "The undo file was missing.");
    failed["message"]["content"][0]["is_error"] = json!(true);
    feed(&mut c, failed);
    assert_eq!(statuses(&c, "toolu_failed"), ["working", "failed"]);
    assert_eq!(last(&c, "toolu_failed")["resultPreview"], "The undo file was missing.");
}

/// Defect 10 (Maintainer, 9 Oct 2026): a background subagent the CLI cut off read "Done".
#[test]
fn a_background_subagent_ends_only_as_the_cli_says() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, says(Value::Null, json!([agent("toolu_investigator", json!({"description":"Investigate"}))])));
    let mut nested = says(json!("toolu_investigator"), json!([agent("toolu_chips", json!({"description":"Attachment chips"}))]));
    nested["session_id"] = json!(CHILD);
    feed(&mut c, nested);
    let mut receipt = returns(json!("toolu_investigator"), "toolu_chips", "Async agent launched successfully. agentId: a1");
    receipt["session_id"] = json!(CHILD);
    receipt["tool_use_result"] = json!({"status":"async_launched","agentId":"a1","description":"Attachment chips","outputFile":""});
    feed(&mut c, receipt);
    assert_eq!(statuses(&c, "toolu_chips"), ["working"], "the launch receipt is not its result");
    feed(&mut c, returns(Value::Null, "toolu_investigator", "Report."));
    feed(&mut c, told("toolu_chips", "stopped"));
    let row = last(&c, "toolu_chips");
    assert_eq!((&row["status"], &row["parentChildId"]), (&json!("stopped"), &json!("toolu_investigator")));
    assert!(row["resultPreview"].is_null(), "the receipt is not a result: {row}");
    assert_eq!(last(&c, "toolu_investigator")["status"], "finished");

    let mut c = Collector::new(json!({}));
    feed(&mut c, says(Value::Null, json!([agent("ok", json!({"description":"ok","run_in_background":true})), agent("bad", json!({"description":"bad","run_in_background":true}))])));
    // Two receipts in one message: only the input's own flag says "background".
    feed(&mut c, json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"ok","content":"Async agent launched successfully."},{"type":"tool_result","tool_use_id":"bad","content":"Async agent launched successfully."}]}}));
    assert_eq!((statuses(&c, "ok"), statuses(&c, "bad")), (vec!["working".to_owned()], vec!["working".to_owned()]));
    feed(&mut c, told("ok", "completed"));
    feed(&mut c, told("bad", "failed"));
    assert_eq!((&last(&c, "ok")["status"], &last(&c, "bad")["status"]), (&json!("finished"), &json!("failed")));
}

#[test]
fn a_foreground_subagent_keeps_its_result_and_only_a_stop_renames_it() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, says(Value::Null, json!([agent("fg", json!({"description":"Foreground"}))])));
    // The notice may come before the result; ending the row here would lose the result.
    feed(&mut c, told("fg", "completed"));
    feed(&mut c, returns(Value::Null, "fg", "Partial findings."));
    assert_eq!(statuses(&c, "fg"), ["working", "finished"]);
    feed(&mut c, told("fg", "stopped"));
    assert_eq!((&last(&c, "fg")["status"], &last(&c, "fg")["resultPreview"]), (&json!("stopped"), &json!("Partial findings.")));
    feed(&mut c, told("never-seen", "stopped"));
    assert!(statuses(&c, "never-seen").is_empty());
}

#[test]
fn a_background_subagent_the_cli_never_reported_does_not_work_forever() {
    let mut c = Collector::new(json!({}));
    c.set_turn_result_policy(|state| if state.pending_background_task_count > 0 { TurnVerdict::Continue } else { TurnVerdict::Finish });
    feed(&mut c, says(Value::Null, json!([agent("bg", json!({"description":"Background"}))])));
    feed(&mut c, json!({"type":"system","subtype":"task_started","task_id":"a1","tool_use_id":"bg","description":"Background","is_backgrounded":true}));
    let mut receipt = returns(Value::Null, "bg", "Async agent launched successfully.");
    receipt["tool_use_result"] = json!({"status":"async_launched"});
    feed(&mut c, receipt);
    feed(&mut c, json!({"type":"result","is_error":false,"result":"Report."}));
    assert!(c.background_hold_pending());
    assert!(c.release_background_hold().is_some());
    let row = last(&c, "bg");
    assert_eq!(row["status"], "failed", "{row}");
    assert!(row["resultPreview"].as_str().unwrap_or("").contains("not confirmed"), "{row}");
}
