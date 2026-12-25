//! What a turn used, as OpenCode counts it: each assistant message (one per
//! model request) carries its own tokens, told again as they grow.
use serde_json::{Map, Value};

pub(super) fn find<'a>(list: &'a [(String, Value)], key: &str) -> Option<&'a Value> {
    list.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}
pub(super) fn put(list: &mut Vec<(String, Value)>, key: String, value: Value) {
    match list.iter_mut().find(|(k, _)| *k == key) {
        Some(slot) => slot.1 = value,
        None => list.push((key, value)),
    }
}

/// The tokens of the last turn's assistant messages.
#[derive(Default)]
pub struct TurnTokens(Vec<(String, Value)>);
impl TurnTokens {
    /// Input without the cached prompt, output with the reasoning OpenCode
    /// counts apart; `None` when no message said it.
    pub fn total(&self) -> Option<Value> {
        let mut turn = None;
        for (_, tokens) in &self.0 {
            crate::actors::process_result::add_usage(&mut turn, tokens, |tokens| {
                let count = |value: &Value| value.as_u64();
                let reasoning = count(&tokens["reasoning"]);
                [count(&tokens["input"]), count(&tokens["output"]).map(|output| output + reasoning.unwrap_or(0)),
                    count(&tokens["cache"]["read"]), count(&tokens["cache"]["write"]), reasoning]
            });
        }
        turn
    }
    pub fn forget(&mut self) {
        self.0.clear();
    }
    pub(super) fn note(&mut self, message: &Map<String, Value>) {
        if let Some(id) = message.get("id").and_then(Value::as_str) {
            put(&mut self.0, id.to_owned(), message.get("tokens").cloned().unwrap_or(Value::Null));
        }
    }
}
