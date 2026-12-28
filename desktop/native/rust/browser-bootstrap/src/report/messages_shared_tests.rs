//! The same cases as tests/contracts/shared-calculations.test.mts.
use super::provider;
use serde_json::{json, Value};

#[test]
fn a_model_id_names_the_same_provider_as_on_the_screen() {
    let cases: Vec<(String, Option<String>)> = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/contracts/shared-calculations/model-provider.json"
    ))
    .unwrap();
    let message = json!({"originConversationId": "earlier"});
    for (id, expected) in cases {
        let run = json!({"conversationId": "here", "modelId": id});
        assert_eq!(provider(&message, Some(&run), "here"), expected.map_or(Value::Null, Value::from), "{id}");
    }
}
