//! One written form for one JSON value. `serde_json` sorts the keys of an
//! object, or keeps them as inserted when any crate of the same build asks for
//! `preserve_order`; a digest over them would then depend on the build.
use serde_json::Value;

/// The same value with the keys of every object sorted.
pub(crate) fn in_key_order(value: Value) -> Value {
    match value {
        Value::Object(object) => {
            let mut entries: Vec<_> = object.into_iter().collect();
            entries.sort_by(|(left, _), (right, _)| left.cmp(right));
            Value::Object(entries.into_iter().map(|(key, value)| (key, in_key_order(value))).collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(in_key_order).collect()),
        other => other,
    }
}
