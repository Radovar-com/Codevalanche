//! The faster speeds a turn may ask its harness for.
use serde_json::Value;

/// A turn may name only a speed the model's harness declares right now: the
/// primary one or any other in its list.
pub(super) fn native_speed_declared(offer: &Value, name: &str, value: &Value) -> bool {
    value.is_string()
        && offer["parameterName"] == name
        && (offer["parameterValue"] == *value
            || offer["tiers"]
                .as_array()
                .is_some_and(|tiers| tiers.iter().any(|tier| tier["value"] == *value)))
}

#[cfg(test)]
mod native_speed_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_turn_takes_any_declared_speed_and_no_other() {
        let offer = json!({"parameterName":"serviceTierForTurn","parameterValue":"priority",
            "tiers":[{"value":"priority","name":"Fast"},{"value":"ultrafast","name":"Ultrafast"}]});
        let declared = |offer: &Value, name: &str, value: Value| native_speed_declared(offer, name, &value);
        assert!(declared(&offer, "serviceTierForTurn", json!("priority")));
        assert!(declared(&offer, "serviceTierForTurn", json!("ultrafast")));
        assert!(!declared(&offer, "serviceTierForTurn", json!("turbo")));
        assert!(!declared(&offer, "service_tier", json!("ultrafast")));
        assert!(!declared(&offer, "serviceTierForTurn", Value::Null));
        // A saved list from before the tiers existed, and a model with no faster speed.
        let old = json!({"parameterName":"serviceTierForTurn","parameterValue":"priority"});
        assert!(declared(&old, "serviceTierForTurn", json!("priority")));
        assert!(!declared(&old, "serviceTierForTurn", json!("ultrafast")));
        assert!(!declared(&Value::Null, "serviceTierForTurn", json!("priority")));
    }
}
