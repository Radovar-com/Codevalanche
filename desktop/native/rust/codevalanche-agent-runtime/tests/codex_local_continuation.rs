//! When a managed local model's unfinished turn is asked to carry on, by the
//! frozen answers of the earlier implementation.
use codevalanche_agent_runtime::actors::codex_continuation::{Continuation, CONTINUATION_INPUT};
use serde_json::{json, Value};

#[test]
fn every_frozen_turn_gets_the_same_decision() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-local-continuation-node.json")).unwrap();
    assert_eq!(fixture["input"], CONTINUATION_INPUT);
    let scenarios = fixture["scenarios"].as_array().unwrap();
    assert!(!scenarios.is_empty());
    for scenario in scenarios {
        let mut turn = Continuation::default();
        let answers: Vec<Value> = scenario["ops"]
            .as_array()
            .unwrap()
            .iter()
            .map(|op| match op["op"].as_str().unwrap() {
                "observe" => {
                    turn.observe(op["method"].as_str().unwrap(), &op["params"], op["root"].as_str().unwrap_or_default());
                    Value::Null
                }
                "take" => json!(turn.take(&op["turn"], op["current"].as_str(), op["interrupted"] == true)),
                "stalled" => json!(turn.stalled(&op["turn"], op["current"].as_str())),
                "retired" => json!(turn.retired(&op["params"])),
                other => panic!("{other}"),
            })
            .collect();
        assert_eq!(json!(answers), scenario["answers"], "{}", scenario["name"]);
    }
}
