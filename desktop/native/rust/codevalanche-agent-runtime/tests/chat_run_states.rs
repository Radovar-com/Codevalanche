//! The state the engine reads from every list of events the chat tests show on screen. Those tests
//! take it from the same file (`tests/_helpers/recordedRunStates.mts`), so a screen is never checked
//! against a state the engine would not send. The pages that answer their own window read
//! `window-run-states.json` the same way (`tests/_helpers/windowRunStates.ts`). A new list of events goes in with an empty `state`:
//! this test then prints the one to record.
use codevalanche_agent_runtime::kernel;
use serde_json::{json, Map, Value};

fn recorded() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/contracts/chat-run-states.json")).unwrap()
}
fn events(recorded: &Value, positions: &Value) -> Vec<Value> {
    positions
        .as_array()
        .unwrap()
        .iter()
        .map(|position| recorded["events"][position.as_u64().unwrap() as usize].clone())
        .collect()
}

#[test]
fn every_state_the_chat_tests_show_is_the_one_the_engine_reads() {
    every_state_is_the_one_the_engine_reads(&recorded(), 100);
}

#[test]
fn every_state_a_test_window_answers_with_is_the_one_the_engine_reads() {
    let windows = include_str!("../../../../../tests/fixtures/contracts/window-run-states.json");
    every_state_is_the_one_the_engine_reads(&serde_json::from_str(windows).unwrap(), 60);
}

fn every_state_is_the_one_the_engine_reads(recorded: &Value, least: usize) {
    let empty = kernel::empty_state();
    let runs = recorded["runs"].as_array().unwrap();
    assert!(runs.len() >= least, "{} runs", runs.len());
    for run in runs {
        let state = kernel::replay(&events(recorded, &run["events"])).unwrap();
        let read: Map<String, Value> = state
            .as_object()
            .unwrap()
            .iter()
            .filter(|(field, value)| empty.get(field.as_str()) != Some(*value))
            .map(|(field, value)| (field.clone(), value.clone()))
            .collect();
        assert_eq!(run["state"], json!(read), "events {}; the engine reads {}", run["events"], json!(read));
        // A run told in fewer words than the engine writes leaves fields out; the file names them.
        let absent: Vec<&String> = empty.as_object().unwrap().keys().filter(|field| state.get(field.as_str()).is_none()).collect();
        assert_eq!(run.get("absent").unwrap_or(&json!([])), &json!(absent), "events {}: fields left out", run["events"]);
    }
}

#[test]
fn every_recorded_run_is_a_journal_the_engine_accepts() {
    let recorded = recorded();
    let journals = recorded["journals"].as_object().unwrap();
    assert!(!journals.is_empty());
    for (name, positions) in journals {
        let checked = kernel::validate_log(&events(&recorded, positions));
        assert_eq!(checked["ok"], true, "{name}: {checked}");
    }
}
