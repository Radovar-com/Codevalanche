// The providers half of tests/fixtures/fn7-l7c/connections-verification-node.json.
// It reads what only the `configured` module may read, so it is built inside the
// package on every system, unlike the replay beside it.
use super::verification;
use serde_json::Value;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/connections-verification-node.json"));

#[test]
fn every_frozen_provider_is_declared_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    for (id, frozen) in fixture["providers"].as_object().unwrap() {
        let native = verification::provider(id).map_or(Value::Null, |p| {
            serde_json::json!({"kind": p.kind, "defaultBaseUrl": p.default_base_url, "modelDiscovery": p.model_discovery})
        });
        assert_eq!(&native, frozen, "{id}");
    }
}
