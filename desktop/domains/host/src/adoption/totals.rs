//! The two numbers in the confirmation dialog, independent of offer policy
//! and pending recovery. Keep extension fields in their existing order.
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayTotals {
    pub workspace_count: u64,
    pub conversation_count: u64,
}

pub(super) fn empty() -> Value {
    let mut body = Map::from_iter([("ok".into(), json!(true))]);
    if let Value::Object(fields) = json!(DisplayTotals { workspace_count: 0, conversation_count: 0 }) {
        body.extend(fields);
    }
    body.insert("offered".into(), json!(false));
    body.into()
}

pub(super) fn summary(description: Value) -> Value {
    let mut body = Map::from_iter([("ok".into(), json!(true))]);
    // A legacy or partial description still travels unchanged. Do not
    // manufacture zeros for a missing count, or interpret other fields.
    let mut counts = DisplayTotals::deserialize(&description).ok().map(|totals| json!(totals));
    if let Value::Object(fields) = description {
        for (key, original) in fields {
            let count = counts.as_mut().and_then(|values| values.get_mut(&key)).map(Value::take);
            body.insert(key, count.unwrap_or(original));
        }
    }
    body.into()
}
