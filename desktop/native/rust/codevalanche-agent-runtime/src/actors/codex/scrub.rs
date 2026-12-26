use serde_json::Value;

/// Replaces acquired known secrets inside every decoded string value.
pub(super) fn scrub_known(value: &mut Value, known: &[String]) {
    match value {
        Value::String(text) => {
            for secret in known.iter().filter(|s| !s.is_empty()) {
                if text.contains(secret.as_str()) {
                    *text = text.replace(secret.as_str(), "[REDACTED]");
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| scrub_known(v, known)),
        Value::Object(map) => map.values_mut().for_each(|v| scrub_known(v, known)),
        _ => {}
    }
}
