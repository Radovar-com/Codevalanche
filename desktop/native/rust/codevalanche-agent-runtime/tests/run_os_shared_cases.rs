//! The same cases as `tests/contracts/run-os-shared-cases.test.mts`: the engine
//! and the screen read a run's events alike.
use codevalanche_agent_runtime::http::runs::run_os::bundle;
use serde_json::Value;

#[test]
fn the_engine_reads_a_run_as_the_screen_does() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/contracts/run-os-shared-cases.json")).unwrap();
    let at = fixture["generatedAt"].as_str().unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 23, "{} cases", cases.len());
    for case in cases {
        let read = bundle(&case["state"], case["events"].as_array().unwrap(), at).unwrap();
        // Part by part first: a whole run in one message says nothing.
        for (part, fields) in case["expected"].as_object().into_iter().flatten() {
            for (key, expected) in fields.as_object().into_iter().flatten() {
                assert_eq!(&read[part][key], expected, "{} {part}.{key}", case["name"]);
            }
        }
        assert_eq!(read, case["expected"], "{}", case["name"]);
    }
}
