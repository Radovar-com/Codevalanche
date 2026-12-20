use super::*;
pub(crate) fn count(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n.round() as u64)
}
fn request_id(v: &Value) -> Option<&str> {
    ["responseId", "id"]
        .iter()
        .find_map(|k| v[k].as_str().filter(|s| !s.trim().is_empty()))
}
pub fn extract_usage(v: &Value, model: &str) -> Result<Value, GeminiError> {
    let u = &v["usageMetadata"];
    let input = count(&u["promptTokenCount"]).or_else(|| count(&u["inputTokenCount"]));
    let output = count(&u["candidatesTokenCount"]).or_else(|| count(&u["outputTokenCount"]));
    let cache = count(&u["cachedContentTokenCount"]);
    if input.zip(cache).is_some_and(|(i, c)| c > i) {
        return Err(GeminiError::new("text_model_cache_accounting_invariant_violated",format!("text_model_cache_accounting_invariant_violated: cache-read ({}) + cache-creation (unknown) exceeds total input ({}).",cache.unwrap(),input.unwrap())));
    }
    let total = input
        .zip(output)
        .map(|(i, o)| i.saturating_add(o))
        .or_else(|| count(&u["totalTokenCount"]));
    let source = if input.is_some() || output.is_some() || total.is_some() {
        "provider"
    } else {
        "unavailable"
    };
    Ok(
        json!({"provider":"gemini","modelId":model,"providerRequestId":request_id(v),"inputTokens":input,"outputTokens":output,"totalTokens":total,"cacheReadInputTokens":cache,"cacheCreationInputTokens":null,"reasoningOutputTokens":count(&u["thoughtsTokenCount"]),"source":source}),
    )
}
pub fn read_text(v: &Value) -> String {
    if let Some(s) = v["text"].as_str() {
        return s.into();
    }
    v["candidates"][0]["content"]["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["thought"] != true)
        .filter_map(|p| p["text"].as_str())
        .collect::<String>()
}
pub fn function_calls(v: &Value) -> Value {
    v["candidates"][0]["content"]["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p.get("functionCall").filter(|v| v.is_object()).cloned())
        .collect::<Vec<_>>()
        .into()
}
pub(crate) fn update_snapshot(snapshot: &mut Value, chunk: &Value) {
    if let Some(id) = request_id(chunk) {
        snapshot["responseId"] = id.into()
    }
    if chunk["usageMetadata"].is_object() {
        snapshot["usageMetadata"] = chunk["usageMetadata"].clone()
    }
}
