//! The state the engine reads from each run the window's tests draw, and what it says of a
//! journal that is not whole. The window takes both from the same file
//! (`tests/_helpers/engineRunStates.mts`).
use codevalanche_agent_runtime::kernel;
use serde_json::{json, Value};

fn each_run_reads_as_recorded(rows: &str) -> usize {
    let rows: Vec<Value> = serde_json::from_str(rows).unwrap();
    for (index, row) in rows.iter().enumerate() {
        let events = row["events"].as_array().unwrap();
        assert_eq!(kernel::validate_log(events), row["check"], "run {index}, {}", row["from"]);
        let Some(state) = row.get("state") else { continue };
        assert_eq!(&kernel::replay(events).unwrap(), state, "run {index}, {}", row["from"]);
    }
    rows.len()
}

#[test]
fn every_run_the_window_tests_draw_has_the_state_the_engine_gives_it() {
    let rows = include_str!("../../../../../tests/fixtures/contracts/studio-run-states.json");
    assert!(each_run_reads_as_recorded(rows) >= 26);
}

/// What a journal may hold and what it adds up to: starts, approvals, tools, stops, evidence,
/// cut output. Most rows break one rule; `check` names every rule broken, in order.
#[test]
fn every_rule_of_the_run_journal_answers_as_recorded() {
    let rows = include_str!("../../../../../tests/fixtures/contracts/run-log-rules.json");
    assert!(each_run_reads_as_recorded(rows) >= 95);
}

#[test]
fn an_old_tool_answer_is_read_in_todays_shape() {
    let old = json!({"v":1,"runId":"run_1","seq":2,"ts":"2026-06-03T10:00:01.000Z","kind":"tool.resolved","payloadV":0,
        "payload":{"toolCallId":"tool_1","capabilityId":"fs.read_file","providerId":"local-fs","result":{"content":"old"}}});
    let read = kernel::upcast(&old);
    assert_eq!(read["payloadV"], 1);
    assert_eq!(read["payload"]["output"], json!({"content": "old"}));
}
