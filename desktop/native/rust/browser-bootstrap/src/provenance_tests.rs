//! The start card says the same from the engine and from the page
//! (`tests/contracts/start-provenance-shared-cases.test.mts`).
use super::*;

#[test]
fn a_project_names_what_it_was_started_from() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/contracts/start-provenance-shared-cases.json")).unwrap();
    assert!(cases.len() >= 13, "{} cases", cases.len());
    for case in cases {
        assert_eq!(provenance(&case["workspace"]), case["expected"], "{}", case["name"]);
    }
}
