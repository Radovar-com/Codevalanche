use super::classify_outbound_address;
use serde_json::Value;

/// The same table as `tests/contracts/outbound-shared-cases.test.mts` and the
/// connections transport: one address is never public behind one door only.
#[test]
fn every_door_sorts_an_address_alike() {
    let cases: Value =
        serde_json::from_str(include_str!("../../../../../../tests/fixtures/contracts/outbound-shared-cases.json")).unwrap();
    for (address, class) in cases["addresses"].as_object().unwrap() {
        assert_eq!(classify_outbound_address(address), class, "{address}");
    }
}
