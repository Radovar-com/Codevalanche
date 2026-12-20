//! Fields a newer build asks this one to keep (split out of `registry.rs`, by move only).
use serde_json::{json, Value};

/// P08 (execution 36): the manifest fields a newer build asks older builds to keep. A newer build
/// that adds top-level fields names them in `forwardFields`; this build reads the manifest in its
/// own shape (unknown fields are still left out of what it serves, and retired ones are still
/// dropped), but writes those named fields, and the list, back on every save. So a rollback and a
/// later update again do not lose that build's data.
pub(crate) const FORWARD_FIELDS: &str = "forwardFields";
pub(super) fn forward_fields(raw: &Value) -> Vec<(String, Value)> {
    let Some(names) = raw.get(FORWARD_FIELDS).and_then(Value::as_array) else {
        return Vec::new();
    };
    let names: Vec<&str> = names.iter().filter_map(Value::as_str).collect();
    let mut kept = vec![(FORWARD_FIELDS.to_string(), json!(names))];
    for name in names {
        if let Some(value) = raw.get(name) {
            kept.push((name.to_string(), value.clone()));
        }
    }
    kept
}
