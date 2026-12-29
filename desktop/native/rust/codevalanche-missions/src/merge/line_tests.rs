use super::*;

#[test]
fn the_owner_is_offered_what_the_card_offers() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../../../tests/fixtures/contracts/merge-actions-shared-cases.json")).unwrap();
    assert!(cases.len() >= 15, "{} cases", cases.len());
    for case in cases {
        let merge = &case["merge"];
        let other = merge["conflictWith"].as_array().is_some_and(|agents| !agents.is_empty());
        let offered = owner_actions(merge["state"].as_str().unwrap(), merge, other);
        assert_eq!(json!(offered), case["actions"], "{}", case["name"]);
    }
}
