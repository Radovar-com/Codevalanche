//! History rows, running work and the projection redaction. The screen answers the same cases in
//! `tests/contracts/run-history-shared-cases.test.mts`.
use codevalanche_agent_runtime::http::runs::{history, redaction};
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/runs-history-extra-node.json"
    ))
    .unwrap()
}

#[test]
fn history_rows_cover_native_verification_evidence_and_redacted_paths() {
    for case in fixture()["cases"].as_array().unwrap() {
        let mut runs: Vec<(String, Vec<Value>)> = vec![];
        for event in case["events"].as_array().unwrap() {
            let id = event["runId"].as_str().unwrap().to_owned();
            match runs.iter_mut().find(|(run, _)| *run == id) {
                Some((_, events)) => events.push(event.clone()),
                None => runs.push((id, vec![event.clone()])),
            }
        }
        let rows: Vec<Value> = runs
            .iter()
            .map(|(_, events)| history::row(events).unwrap())
            .collect();
        assert_eq!(Value::Array(rows), case["history"], "{}", case["name"]);
    }
}

#[test]
fn running_work_covers_subagents_plans_attention_and_liveness() {
    let f = fixture();
    let now = f["nowMs"].as_i64().unwrap();
    for case in f["cases"].as_array().unwrap() {
        let workers: Vec<String> = case["workers"]
            .as_array()
            .map(|w| w.iter().map(|v| v.as_str().unwrap().to_owned()).collect())
            .unwrap_or_default();
        let probe = |id: &str| workers.iter().any(|w| w == id);
        let snapshot = history::running_with(
            case["events"].as_array().unwrap(),
            now,
            history::STALE_AFTER_MS,
            &probe,
        )
        .unwrap();
        assert_eq!(snapshot, case["running"], "{}", case["name"]);
    }
}
