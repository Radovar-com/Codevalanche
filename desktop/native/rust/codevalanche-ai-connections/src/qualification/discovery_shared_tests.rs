//! The same cases as tests/contracts/shared-calculations.test.mts.
use super::verify_update_route;
use serde_json::Value;

#[test]
fn an_update_route_is_accepted_and_refused_as_on_the_screen() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/contracts/shared-calculations/cli-update-route.json"
    ))
    .unwrap();
    for case in cases {
        assert_eq!(verify_update_route(&case["route"]), case["valid"] == true, "{case}");
    }
}
