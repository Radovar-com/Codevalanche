//! The `gemini` row of the text route against the frozen exchanges.
use super::*;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/gemini-text-node.json"));

#[test]
fn every_frozen_exchange_is_answered_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let text = |name: &str| fixture[name].as_str().unwrap().to_owned();
    text_replay::replay(FIXTURE, |_| ("GEMINI_API_KEY", text("ambientKey"), text("key")));
}
