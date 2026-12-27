//! The engine reads a saved session as the screen does
//! (`tests/contracts/session-snapshot-shared-cases.test.mts`).
use codevalanche_projects::recovery::normalize_snapshot;
use serde_json::Value;

#[test]
fn a_saved_session_reads_the_same_on_both_sides() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/contracts/session-snapshot-shared-cases.json")).unwrap();
    assert!(cases.len() >= 33, "{} cases", cases.len());
    for case in cases {
        assert_eq!(normalize_snapshot(&case["snapshot"]), case["expected"], "{}", case["name"]);
    }
}
