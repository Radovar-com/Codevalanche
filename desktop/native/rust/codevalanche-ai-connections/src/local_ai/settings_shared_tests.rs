//! The same cases as tests/contracts/shared-calculations.test.mts.
use super::validate_model_patch;
use serde_json::Value;

#[test]
fn model_settings_are_accepted_and_refused_as_on_the_screen() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/contracts/shared-calculations/local-model-settings.json"
    ))
    .unwrap();
    for case in cases {
        assert_eq!(validate_model_patch(&case["patch"]).is_ok(), case["valid"] == true, "{}", case["patch"]);
    }
}
