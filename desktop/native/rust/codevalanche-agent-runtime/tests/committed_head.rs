use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use serde_json::json;
#[test]
fn native_commit_proof_tracks_ack_and_refuses_poisoned_owner() {
    let root = std::env::var_os("FN3_TEST_ROOT")
        .expect("FN3_TEST_ROOT must identify an owned temporary directory");
    let temporary = tempfile::tempdir_in(root).unwrap();
    let now = "2026-10-29T00:00:00.000Z";
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temporary.path().join("journal"),
        owner_id: "proof-fixture".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let initial = store.last_committed_head().unwrap();
    assert!(!initial.log_id().is_empty());
    assert!(!initial.key_id().is_empty());
    assert_eq!(initial.document()["eventCount"], 0);
    store.append("run-proof","run.started",&json!({"actor":{"id":"fixture-user","kind":"local_user"},"workspace":{"id":"fixture-workspace"},"permissionSnapshot":[]}),now).unwrap();
    let committed = store.last_committed_head().unwrap();
    assert_eq!(committed.log_id(), initial.log_id());
    assert_eq!(committed.key_id(), initial.key_id());
    assert_eq!(committed.document()["eventCount"], 1);
    assert_eq!(initial.document()["eventCount"], 0);
    assert!(committed.document()["mac"]
        .as_str()
        .is_some_and(|mac| !mac.is_empty()));
    std::fs::write(store.journal_root().join("events.head.json"), "{}").unwrap();
    assert!(store
        .append("run-proof", "run.checkpointed", &json!({}), now)
        .is_err());
    assert!(store.last_committed_head().is_err());
}
