//! The answer shapes of the conversation routes.
use super::{Response, Result};
use serde_json::{json, Value};

pub(super) fn merge_ok(status: u16, value: Value) -> Result<Response> {
    let mut fields = serde_json::Map::new();
    fields.insert("ok".into(), json!(true));
    if let Value::Object(values) = value {
        fields.extend(values);
    }
    Response::json(status, &Value::Object(fields))
}
