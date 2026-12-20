//! Per-artifact preferences. The saved load-guardrail mode is preserved data only:
//! nothing here enforces it. Never infer an artifact from a label.
use serde_json::{json, Value};
use crate::{catalog::CatalogEntry, runtime::RuntimeRefusal, RUNTIME_SETTINGS_FORMAT};

pub fn read_document() -> Result<Value, String> {
    let Ok(path) = crate::runtime::configured_environment::var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH") else { return Ok(json!({})); };
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(error) => return Err(format!("Runtime settings could not be read: {error}")),
    };
    let document: Value = serde_json::from_str(&text).map_err(|_| "Runtime settings JSON is unreadable; saved values were preserved.")?;
    if document["format"].as_str() != Some(RUNTIME_SETTINGS_FORMAT) {
        return Err("Runtime settings format is unsupported; saved values were preserved.".into());
    }
    for field in ["settings","modelSettings"] {
        if document.get(field).is_some_and(|value|!value.is_object()) {
            return Err(format!("Saved {field} container is unsupported; saved values were preserved."));
        }
    }
    Ok(document)
}

pub fn automatic() -> Value {
    json!({"contextTokens": null, "keepInMemory": null, "parallelRequests": null, "sampling": null, "kvCachePreference": null})
}

pub fn model_settings(document: &Value, model_id: &str, digest: &str) -> Result<Value, String> {
    if document.get("modelSettings").is_some_and(|value|!value.is_object()) {
        return Err("Saved model settings container is unsupported; saved values were preserved.".into());
    }
    if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return Err("Model settings require an exact artifact SHA-256.".into());
    }
    let key = format!("{model_id}@sha256:{digest}");
    let Some(record) = document.get("modelSettings").and_then(|models| models.get(&key)) else { return Ok(automatic()); };
    if record["binding"]["modelId"].as_str() != Some(model_id)
        || record["binding"]["artifactSha256"].as_str() != Some(digest) {
        return Err("Saved model settings binding does not match this artifact.".into());
    }
    let settings = record["settings"].as_object().ok_or("Saved model settings are invalid.")?;
    let mut result = automatic();
    for (key, value) in settings {
        let valid = value.is_null() || match key.as_str() {
            "contextTokens" => value.as_u64().is_some_and(|n| (1024..=1048576).contains(&n)),
            "parallelRequests" => value.as_u64().is_some_and(|n| n > 0 && n <= 9007199254740991),
            "keepInMemory" => value.is_boolean(),
            "sampling" => valid_sampling(value),
            "kvCachePreference" => value.as_str() == Some("disable_quantization"),
            _ => false,
        };
        if !valid || result.get(key).is_none() { return Err(format!("Saved model setting is unsupported or invalid: {key}")); }
        result[key] = value.clone();
    }
    Ok(result)
}

fn valid_sampling(value: &Value) -> bool {
    value.as_object().is_some_and(|items| !items.is_empty() && items.iter().all(|(key, value)| {
        value.as_f64().is_some_and(|n| n.is_finite() && match key.as_str() {
            "temperature" => n >= 0.0,
            "topK" => value.as_u64().is_some_and(|n| n <= 9007199254740991),
            "topP" | "minP" => (0.0..=1.0).contains(&n),
            "repeatPenalty" => n > 0.0,
            _ => false,
        })
    }))
}

pub fn saved_model_runtime_settings(entry: &CatalogEntry) -> Value {
    read_document().and_then(|document| model_settings(&document, &entry.model_id, &entry.sha256))
        .unwrap_or_else(|reason| json!({"error": reason}))
}
pub fn saved_model_runtime_setting(entry: &CatalogEntry, key: &str) -> Option<u64> {
    saved_model_runtime_settings(entry).get(key).and_then(Value::as_u64)
}
pub(crate) fn saved_default_context_tokens(document: &Value) -> Option<u64> {
    // Only honor a global `defaultContextTokens` when the user saved it explicitly.
    // Documents that record `explicitFields` leave Automatic mode empty so newly
    // downloaded models never silently inherit a stale 8192 fallback.
    if let Some(explicit) = document.get("explicitFields").and_then(Value::as_array) {
        if !explicit
            .iter()
            .any(|field| field.as_str() == Some("defaultContextTokens"))
        {
            return None;
        }
    }
    document
        .get("settings")
        .and_then(|settings| settings.get("defaultContextTokens"))
        .and_then(Value::as_u64)
        .filter(|tokens| (1024..=1_048_576).contains(tokens))
}
pub(crate) fn speed_profile_from_document(document: &Value) -> &'static str {
    match document["settings"]["speedProfile"].as_str() {
        Some("turbo") => "turbo",
        Some("deep") => "deep",
        _ => "balanced",
    }
}

pub(crate) fn saved_speed_profile() -> &'static str {
    speed_profile_from_document(&read_document().unwrap_or_default())
}

pub fn saved_load_guardrail_mode() -> String {
    saved_load_guardrail_mode_checked().unwrap_or_else(|_|"unavailable".into())
}
/// Physical-policy consumers must use this fallible reader, never guess a mode
/// from a missing/corrupt/newer document. Known absence alone gets the default.
pub fn saved_load_guardrail_mode_checked() -> Result<String,RuntimeRefusal> {
    let document=read_document().map_err(refusal)?;
    guardrail_mode_from_document(&document)
}
pub(crate) fn load_guardrail_policy(document: &Value) -> Result<(String, Option<u64>), RuntimeRefusal> {
    let mode = guardrail_mode_from_document(document)?;
    let custom = document
        .get("settings")
        .and_then(|s| s.get("customMaxModelBytes"))
        .and_then(Value::as_u64)
        .filter(|b| *b > 0);
    Ok((mode, custom))
}
fn guardrail_mode_from_document(document: &Value) -> Result<String,RuntimeRefusal> {
    match document.get("settings").and_then(|settings|settings.get("loadGuardrails")) {
        None=>Ok("relaxed".into()),
        Some(Value::String(mode)) if ["off","relaxed","balanced","strict","custom"].contains(&mode.as_str())=>Ok(mode.clone()),
        _=>Err(refusal("Saved load guardrail mode is unsupported or invalid; it was preserved.".into())),
    }
}
fn refusal(message: String) -> RuntimeRefusal {
    RuntimeRefusal { http_status: 409, code: "codevalanche_local_model_guardrail_refused", message }
}

#[cfg(test)]
#[path = "runtime_settings_tests.rs"]
mod tests;

#[path = "runtime_settings_snapshot.rs"]
mod snapshot;
pub(crate) use snapshot::{capture_runtime_settings, ModelKvCachePreference, RuntimeSettingsSnapshot};
