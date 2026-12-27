//! The same cases as tests/contracts/shared-calculations.test.mts.
use super::fit;
use serde_json::{json, Value};

const GIB: f64 = 1024.0 * 1024.0 * 1024.0;

#[test]
fn a_model_that_cannot_fit_is_the_same_one_as_in_the_library() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/contracts/shared-calculations/local-model-fit.json"
    ))
    .unwrap();
    for case in cases {
        let mut memory = case["memoryGiB"].clone();
        for value in memory.as_object_mut().unwrap().values_mut() {
            if let Some(gib) = value.as_f64() {
                *value = json!((gib * GIB) as u64);
            }
        }
        let verdict = fit(case["sizeGiB"].as_u64().unwrap() * GIB as u64, &memory);
        assert_eq!(verdict == "willNotFit", case["willNotFit"] == true, "{case} {verdict}");
    }
}
