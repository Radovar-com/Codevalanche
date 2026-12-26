//! Compare the complete stable JSON replies, including omissions, with the
//! workspace shape files. Streams, assets and changing journals have separate
//! wire probes. Never write baselines as a side effect of running these tests.
use serde_json::{json, Value};

fn shape(value: &Value) -> Value {
    match value {
        Value::Null => json!("null"),
        Value::Bool(_) => json!("boolean"),
        Value::Number(_) => json!("number"),
        Value::String(_) => json!("string"),
        Value::Array(items) if items.is_empty() => json!(["empty"]),
        Value::Array(items) => Value::Array(items.iter().map(shape).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, item)| (key.clone(), shape(item))).collect()),
    }
}

pub fn check(method: &str, tail: &str, status: u16, body: &Value) {
    let source = if status >= 400 {
        include_str!("../../../../../../contracts/workspace_route_shapes/agent-refusals.json")
    } else {
        include_str!("../../../../../../contracts/workspace_route_shapes/agent.json")
    };
    let pinned: Value = serde_json::from_str(source).unwrap();
    let route = format!("{method} /api/codevalanche-desktop/agent/{tail}");
    let expected = &pinned[&route];
    assert_eq!(json!({"status":status,"body":shape(body)}), *expected, "{route}");
    for key in body.as_object().unwrap().keys() {
        let mut changed = body.clone();
        changed.as_object_mut().unwrap().remove(key);
        assert_ne!(shape(&changed), expected["body"], "{route} missing {key}");
        changed[key] = json!({"wrong":true});
        assert_ne!(shape(&changed), expected["body"], "{route} mistyped {key}");
    }
}
