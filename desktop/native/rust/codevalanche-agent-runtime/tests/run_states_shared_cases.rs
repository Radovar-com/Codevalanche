//! The state the engine reads from each of these journals. The window's tests take it from the
//! same file (`tests/contracts/agent-actions-1190-journal.test.mts` and its neighbours), so a
//! screen is never checked against a state the engine would not send.
use codevalanche_agent_runtime::{kernel, JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::Path};

fn shared() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/contracts/run-states-shared-cases.json")).unwrap()
}
fn files(root: &Path) -> BTreeMap<String, Vec<u8>> {
    fs::read_dir(root)
        .unwrap()
        .map(|entry| entry.unwrap())
        .filter(|entry| entry.file_type().unwrap().is_file())
        .map(|entry| (entry.file_name().to_string_lossy().into_owned(), fs::read(entry.path()).unwrap()))
        .collect()
}

#[test]
fn a_journal_an_older_version_left_reads_the_same_and_stays_as_it_was() {
    let shared = shared();
    let journals = shared["journals"].as_array().unwrap();
    assert!(journals.len() >= 16, "{} journals", journals.len());
    for journal in journals {
        let name = &journal["name"];
        let events = journal["events"].as_array().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("journal");
        fs::create_dir(&root).unwrap();
        let created = events[0]["ts"].as_str().unwrap();
        let manifest = json!({"schemaVersion": 1, "storageEngine": "jsonl", "createdAt": created});
        fs::write(root.join("manifest.json"), manifest.to_string()).unwrap();
        fs::write(root.join("events.jsonl"), events.iter().map(|event| format!("{event}\n")).collect::<String>()).unwrap();
        let before = files(&root);
        let store = RuntimeStore::open(JournalConfig {
            root_dir: root.clone(),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: created.into(),
        })
        .unwrap();
        let read = store.read_run(events[0]["runId"].as_str().unwrap()).unwrap();
        assert_eq!(&read, events, "{name}");
        for (file, bytes) in &before {
            assert_eq!(&fs::read(root.join(file)).unwrap(), bytes, "{name}: {file}");
        }
        assert_eq!(kernel::validate_log(&read)["ok"], journal["valid"], "{name}");
        for step in journal["states"].as_array().unwrap() {
            let through = step["through"].as_u64().unwrap() as usize;
            let state = kernel::replay(&read[..through]).unwrap();
            for (field, expected) in step["state"].as_object().unwrap() {
                assert_eq!(&state[field], expected, "{name} after {through}: {field}");
            }
            assert_eq!(state, step["state"], "{name} after {through}");
            assert_eq!(
                kernel::assert_mutation_allowed(&state).is_ok(),
                state["degradedEvents"].as_array().unwrap().is_empty(),
                "{name} after {through}"
            );
        }
    }
}

#[test]
fn the_runs_of_the_history_cases_fold_to_the_states_the_window_is_given() {
    let shared = shared();
    let history: Value =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/runs-history-extra-node.json")).unwrap();
    let mut seen = 0;
    for case in history["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        for (run, expected) in shared["histories"][name].as_object().into_iter().flatten() {
            let own: Vec<_> = case["events"].as_array().unwrap().iter().filter(|event| event["runId"] == **run).cloned().collect();
            assert_eq!(&kernel::replay(&own).unwrap(), expected, "{name}: {run}");
            seen += 1;
        }
    }
    assert!(seen >= 40, "{seen} runs");
}
