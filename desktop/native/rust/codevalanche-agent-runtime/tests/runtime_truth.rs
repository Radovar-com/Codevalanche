use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use serde_json::Value;

// The Node oracle predates the additive, content-free cache diagnostic. Keep
// its verification verdict exact and validate the new diagnostic separately.
fn verification_truth(store: &RuntimeStore) -> Value {
    let mut truth = store.runtime_truth().unwrap();
    let cache = truth.as_object_mut().unwrap().remove("snapshotCache").unwrap();
    assert_eq!(cache.as_object().unwrap().len(), 3);
    assert!(cache["state"].as_str().is_some_and(|state| !state.is_empty()));
    assert!(cache["rawBytes"].is_u64());
    assert!(cache["compressedBytes"].is_u64());
    truth
}

#[test]
fn native_startup_truth_matches_actual_desktop_signed_and_unsigned_verdicts() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/runtime-truth-node.json"
    ))
    .unwrap();
    let root =
        std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must identify an owned directory");
    let temp = tempfile::tempdir_in(root).unwrap();
    let signed = temp.path().join("signed");
    let config = |root: &std::path::Path| JournalConfig {
        root_dir: root.into(),
        owner_id: "truth-fixture".into(),
        external_key: None,
        created_at: fixture["now"].as_str().unwrap().into(),
    };
    let expected = |name: &str| {
        fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["name"] == name)
            .unwrap()["truth"]
            .clone()
    };
    let store = RuntimeStore::open(config(&signed)).unwrap();
    assert_eq!(verification_truth(&store), expected("fresh"));
    drop(store);
    let store = RuntimeStore::open(config(&signed)).unwrap();
    assert_eq!(verification_truth(&store), expected("existing_empty"));
    store
        .append(
            "run_truth",
            "run.started",
            &fixture["event"]["payload"],
            fixture["now"].as_str().unwrap(),
        )
        .unwrap();
    // The public field is the opening verdict, like the retained desktop deps.
    assert_eq!(verification_truth(&store), expected("existing_empty"));
    drop(store);
    let store = RuntimeStore::open(config(&signed)).unwrap();
    assert_eq!(verification_truth(&store), expected("existing_one"));
    std::fs::write(signed.join("events.head.json"), "{}").unwrap();
    assert!(store
        .append(
            "run_truth",
            "run.checkpointed",
            &serde_json::json!({}),
            fixture["now"].as_str().unwrap()
        )
        .is_err());
    assert!(
        store.runtime_truth().is_err(),
        "an unavailable owner must not invent a clean current verdict"
    );
    let legacy = temp.path().join("legacy");
    std::fs::create_dir_all(&legacy).unwrap();
    std::fs::write(
        legacy.join("manifest.json"),
        serde_json::json!({"schemaVersion":1,"storageEngine":"jsonl","createdAt":fixture["now"]})
            .to_string(),
    )
    .unwrap();
    std::fs::write(
        legacy.join("events.jsonl"),
        format!("{}\n", fixture["event"]),
    )
    .unwrap();
    let legacy = RuntimeStore::open(config(&legacy)).unwrap();
    assert_eq!(verification_truth(&legacy), expected("legacy_one"));
}
