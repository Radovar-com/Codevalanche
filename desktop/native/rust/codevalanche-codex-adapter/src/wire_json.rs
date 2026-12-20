//! JavaScript JSON wire compatibility: Number spelling and index-key ordering.
use serde_json::{Map, Value};
pub(crate) fn object_keys(object: &Map<String, Value>) -> Vec<&String> {
    let index = |key: &str| {
        key.parse::<u32>()
            .ok()
            .filter(|n| *n != u32::MAX && n.to_string() == key)
    };
    let mut keys: Vec<_> = object.keys().collect();
    keys.sort_by_key(|key| (index(key).is_none(), index(key).unwrap_or(0)));
    keys
}
pub(crate) fn stringify(value: &Value) -> String {
    match value {
        Value::Array(array) => format!(
            "[{}]",
            array.iter().map(stringify).collect::<Vec<_>>().join(",")
        ),
        Value::Object(object) => format!(
            "{{{}}}",
            object_keys(object)
                .into_iter()
                .map(|key| format!(
                    "{}:{}",
                    serde_json::to_string(key).unwrap_or_default(),
                    stringify(&object[key])
                ))
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Number(number) => {
            let n = number.as_f64().unwrap_or(0.0);
            if !n.is_finite() {
                "null".into()
            } else if n == 0.0 {
                "0".into()
            } else {
                ryu_js::Buffer::new().format_finite(n).into()
            }
        }
        _ => value.to_string(),
    }
}
pub(crate) fn normalize(value: &mut Value) {
    match value {
        Value::Array(values) => {
            for value in values {
                normalize(value);
            }
        }
        Value::Object(object) => {
            for value in object.values_mut() {
                normalize(value);
            }
            let keys = object_keys(object).into_iter().cloned().collect::<Vec<_>>();
            let mut ordered = Map::new();
            for key in keys {
                if let Some(value) = object.shift_remove(&key) {
                    ordered.insert(key, value);
                }
            }
            *object = ordered;
        }
        Value::Number(number) => {
            if let Some(n) = number.as_f64() {
                let normalized = if n.fract() == 0.0 && n >= 0.0 && n < (u64::MAX as f64) {
                    Value::from(n as u64)
                } else if n.fract() == 0.0 && n < 0.0 && n >= (i64::MIN as f64) {
                    Value::from(n as i64)
                } else {
                    serde_json::Number::from_f64(n)
                        .map(Value::Number)
                        .unwrap_or(Value::Null)
                };
                *value = normalized;
            }
        }
        _ => {}
    }
}
