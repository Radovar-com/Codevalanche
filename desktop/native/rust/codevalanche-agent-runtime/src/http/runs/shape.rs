//! The parts of a receipt's own schema, read without assuming its form. The
//! exported contract is compared with the saved one, so a missing part shows there.
use serde_json::{json, Value};

pub(super) fn fields(shape: &Value) -> impl Iterator<Item = (&String, &Value)> {
    shape["properties"].as_object().into_iter().flatten()
}

pub(super) fn required(shape: &Value) -> Vec<Value> {
    shape["required"].as_array().cloned().unwrap_or_default()
}

pub(super) fn names(shape: &Value) -> impl Iterator<Item = &str> {
    shape["required"].as_array().into_iter().flatten().filter_map(Value::as_str)
}

pub(super) fn require(shape: &mut Value, name: &str) {
    if let Some(names) = shape["required"].as_array_mut() {
        names.push(json!(name));
    }
}

pub(super) fn drop_key(object: &mut Value, key: &str) {
    if let Some(object) = object.as_object_mut() {
        object.shift_remove(key);
    }
}

/// Older peers may add their own fields to this object.
pub(super) fn open(shape: &mut Value) {
    drop_key(shape, "additionalProperties");
}
