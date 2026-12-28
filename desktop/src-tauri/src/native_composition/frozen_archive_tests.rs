//! Replays the files of tests/fixtures/fn3-agent-runtime/run-archive-node.json through the desktop's own
//! reader: a record that cannot be read is an error, never "no chat was deleted". What a run does with
//! the answer is replayed by codevalanche-agent-runtime/tests/frozen_run_answers.rs.
use super::*;

#[test]
fn every_frozen_record_of_deleted_chats_is_read_the_same() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/fn3-agent-runtime/run-archive-node.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join(".creator")).unwrap();
        // A damaged file is recorded as its text.
        let text = case["records"].as_str().map_or_else(|| case["records"].to_string(), str::to_owned);
        std::fs::write(root.path().join(".creator/archive-deletions.json"), text).unwrap();
        let open = archive_deletions_at(root.path())
            .is_ok_and(|rows| !rows.iter().any(|row| row.conversation_id == "conversation_fixture" || row.run_ids.iter().any(|run| run == "run_fixture")));
        assert_eq!(json!(open), case["expected"]["ok"], "{}", case["name"]);
    }
}
