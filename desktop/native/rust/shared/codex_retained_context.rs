//! Provider-reported context for one request. The desktop projection and
//! the journal replay use the same aliases and JavaScript-safe arithmetic.
use serde_json::Value;

pub(super) fn retained(token: &Value, count: fn(&Value) -> Option<u64>) -> Option<(u64, Option<u64>)> {
    let last = token.get("last").filter(|row| row.is_object()).unwrap_or(token);
    // Null permits the legacy spelling. A malformed primary value cannot
    // silently select another counter for the same field.
    let counter = |camel: &str, snake: &str| {
        count(last.get(camel).filter(|v| !v.is_null()).unwrap_or(&last[snake]))
    };
    let used = counter("totalTokens", "total_tokens").or_else(|| {
        let input = counter("inputTokens", "input_tokens")?;
        let output = counter("outputTokens", "output_tokens")?;
        count(&Value::from(input.checked_add(output)?))
    })?;
    let window = ["modelContextWindow", "modelContextWindowTokens", "model_context_window_tokens"]
        .iter()
        .filter_map(|key| token.get(*key))
        .find(|value| !value.is_null())
        .and_then(count);
    Some((used, window))
}

#[cfg(test)]
pub(super) fn check_shared_readings(read: impl Fn(&Value) -> Value) {
    let rows: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../tests/contracts/codex-retained-context.json"
    ))
    .expect("context corpus");
    assert_eq!(rows.len(), 20);
    for row in rows {
        assert_eq!(read(&row["usage"]).to_string(), row["reading"].to_string(), "{row}");
    }
}
