//! The `zai` row of the text route against the frozen exchanges.
use super::*;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/zai-text-node.json"));

#[test]
fn every_frozen_exchange_is_answered_the_same() {
    text_replay::replay(FIXTURE, text_replay::single(FIXTURE, "ZAI_API_KEY"));
}

/// The marker of a field the call did not carry.
fn given(value: &Value) -> Option<&Value> {
    (value["undefined"] != true).then_some(value)
}
fn answer(result: Result<Value, String>) -> Value {
    result.map_or_else(|message| serde_json::json!({"error": message}), |value| serde_json::json!({"ok": value}))
}

#[test]
fn every_frozen_effort_and_limit_is_ruled_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    for row in fixture["contract"].as_array().unwrap() {
        let (model, max) = (row["modelId"].as_str().unwrap(), given(&row["max"]));
        assert_eq!(answer(zai_contract::reasoning_body(model, row["providerId"].as_str().unwrap(), given(&row["effort"]).and_then(Value::as_str), max)), row["body"], "{row}");
        assert_eq!(answer(zai_contract::byok_max_tokens(model, max)), row["byok"], "{row}");
    }
    for row in fixture["claude"].as_array().unwrap() {
        let (model, effort) = (row["modelId"].as_str().unwrap(), given(&row["effort"]).and_then(Value::as_str));
        assert_eq!(answer(claude_cli::normalize_effort(model, effort).map(|effort| effort.map_or(Value::Null, Value::from))), row["rule"], "{row}");
        let options = serde_json::json!({"modelId": model, "prompt": "p", "reasoningEffort": effort});
        assert_eq!(answer(validate(&options).map(Value::from).map_err(|error| error.message())), row["selection"], "{row}");
    }
}

#[test]
fn every_frozen_route_refusal_is_the_same() {
    text_replay::refusals(FIXTURE, "route");
}

/// The rows of the whole route: which provider a model id names, what refuses a call and in which order.
#[test]
fn every_frozen_route_row_is_the_same() {
    let recording = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/text-model-route-node.json"));
    text_replay::refusals(&text_replay::with_changes(recording, "text-model-route-node.json"), "rows");
}
