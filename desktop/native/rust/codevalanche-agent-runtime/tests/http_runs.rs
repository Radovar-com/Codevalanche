use codevalanche_agent_runtime::http::runs::{query, reads};
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/runs-http-node.json"
    ))
    .unwrap()
}

#[test]
fn public_event_text_redaction_preserves_keys_and_json_punctuation() {
    for case in fixture()["redactions"].as_array().unwrap() {
        assert_eq!(reads::public_value(&case["input"]), case["expected"]);
    }
}

#[test]
fn public_wire_redaction_preserves_lone_utf16_while_masking_adjacent_assignments() {
    for case in fixture()["wire"].as_array().unwrap() {
        assert_eq!(
            reads::public_json(case["input"].as_str().unwrap()).unwrap(),
            case["expected"].as_str().unwrap()
        );
    }
}

#[test]
fn wire_event_page_keeps_exact_legacy_strings_and_measures_their_public_bytes() {
    let f = fixture();
    let temp =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required"))
            .unwrap();
    let mut rows: Vec<String> = f["scenarios"][0]["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| serde_json::to_string(e).unwrap())
        .collect();
    rows.push(f["wire"][2]["input"].as_str().unwrap().into());
    std::fs::write(temp.path().join("events.jsonl"), rows.join("\n") + "\n").unwrap();
    let store =
        codevalanche_agent_runtime::RuntimeStore::open(codevalanche_agent_runtime::JournalConfig {
            root_dir: temp.path().into(),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: f["now"].as_str().unwrap().into(),
        })
        .unwrap();
    let events = store.read_run_for_wire("run_fixture").unwrap();
    let page = reads::page_wire("run_fixture", &events, 3, events.first(), 2, 1).unwrap();
    assert!(
        page.contains(f["wire"][2]["expected"].as_str().unwrap()),
        "{page}"
    );
    assert!(!page.contains("fn3-opaque-"));
}
