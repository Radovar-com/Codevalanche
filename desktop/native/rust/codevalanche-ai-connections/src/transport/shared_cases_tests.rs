//! The same table as `tests/contracts/outbound-shared-cases.test.mts` and the
//! voice transport.
use super::{is_public_address, limits};
use serde_json::{json, Value};

fn cases() -> Value {
    serde_json::from_str(include_str!("../../../../../../tests/fixtures/contracts/outbound-shared-cases.json")).unwrap()
}

#[test]
fn only_a_public_address_is_public_here_too() {
    for (address, class) in cases()["addresses"].as_object().unwrap() {
        assert_eq!(is_public_address(address.parse().unwrap()), class == "public", "{address}");
    }
}

#[test]
fn a_request_has_the_same_budget_on_both_sides() {
    for (purpose, budget) in cases()["budgets"].as_object().unwrap() {
        let (total, idle, request, response) = limits(purpose).unwrap();
        assert_eq!(
            &json!({"totalMs": total, "idleMs": idle, "requestBytes": request, "responseBytes": response}),
            budget,
            "{purpose}"
        );
    }
}
