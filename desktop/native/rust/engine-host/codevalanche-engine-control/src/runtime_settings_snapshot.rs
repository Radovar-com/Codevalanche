//! Operation-scoped preferences. This capture is input, never launch authorization.
//! Carry the SAME instance through preparation and store its input_key on commit.
use super::{model_settings, read_document, refusal, saved_default_context_tokens};
use crate::{catalog::CatalogEntry, runtime::RuntimeRefusal};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ModelKvCachePreference { Automatic, DisableQuantization }
/// Private fields prevent a consumer changing a knob without changing provenance.
#[derive(Clone, Debug)]
pub(crate) struct RuntimeSettingsSnapshot {
    model_id: String,
    artifact_sha256: String,
    model: Value,
    default_context_tokens: Option<u64>,
    speed_profile: &'static str,
    input_key: String,
    guardrail: (String, Option<u64>),
}

pub(crate) fn capture_runtime_settings(entry: &CatalogEntry) -> Result<RuntimeSettingsSnapshot, RuntimeRefusal> {
    RuntimeSettingsSnapshot::from_document(entry, &read_document().map_err(refusal)?)
}

impl RuntimeSettingsSnapshot {
    pub(crate) fn from_document(entry: &CatalogEntry, document: &Value) -> Result<Self, RuntimeRefusal> {
        if entry.model_id.trim().is_empty() || entry.model_id.len() > 512 {
            return Err(refusal("Model settings require an exact model ID.".into()));
        }
        let model = model_settings(document, &entry.model_id, &entry.sha256).map_err(refusal)?;
        let default_context_tokens = saved_default_context_tokens(document);
        let speed_profile = super::speed_profile_from_document(document);
        // Only Turbo changes the load format. Thinking preferences are live.
        let turbo_cache = speed_profile == "turbo" && model["kvCachePreference"].is_null();
        let guardrail = super::load_guardrail_policy(document)?;
        let input_key = json!({"format":"codevalanche-runtime-settings-capture/v1",
            "modelId":entry.model_id,"tag":entry.tag,"artifactSha256":entry.sha256,
            "defaultContextTokens":default_context_tokens,
            "turboCache":turbo_cache,"settings":model}).to_string();
        Ok(Self { model_id:entry.model_id.clone(), artifact_sha256:entry.sha256.clone(), model, default_context_tokens, speed_profile, input_key, guardrail })
    }
    pub(crate) fn guardrail(&self) -> &(String, Option<u64>) { &self.guardrail }
    /// Alternate provenance is used only if the launch planner proved that the
    /// other speed profile would select the same context and K/V precisions.
    pub(crate) fn alternate_speed_input_key(&self) -> Option<String> {
        if !self.model["kvCachePreference"].is_null() { return None; }
        let mut key: Value = serde_json::from_str(&self.input_key).ok()?;
        key["turboCache"] = json!(self.speed_profile != "turbo");
        Some(key.to_string())
    }
    pub(crate) fn speed_profile(&self) -> &'static str { self.speed_profile }
    pub(crate) fn input_key(&self) -> &str { &self.input_key }
    pub(crate) fn context_tokens(&self) -> Option<u64> { self.model["contextTokens"].as_u64() }
    pub(crate) fn default_context_tokens(&self) -> Option<u64> { self.default_context_tokens }
    pub(crate) fn keep_in_memory(&self) -> Option<bool> { self.model["keepInMemory"].as_bool() }
    /// This is requested concurrency, not admitted sequences or process slots.
    pub(crate) fn parallel_requests(&self) -> Option<u64> { self.model["parallelRequests"].as_u64() }
    /// Wire names: temperature, topK, topP, minP, repeatPenalty. Absence stays absent.
    pub(crate) fn sampling(&self) -> Option<&Value> { self.model.get("sampling").filter(|v| !v.is_null()) }
    pub(crate) fn kv_cache_preference(&self) -> ModelKvCachePreference {
        if self.model["kvCachePreference"].as_str() == Some("disable_quantization") {
            ModelKvCachePreference::DisableQuantization
        } else { ModelKvCachePreference::Automatic }
    }
    pub(crate) fn ensure_binding(&self, entry: &CatalogEntry) -> Result<(), RuntimeRefusal> {
        if self.model_id != entry.model_id || self.artifact_sha256 != entry.sha256 {
            Err(refusal("Captured model settings do not match this exact artifact.".into()))
        } else { Ok(()) }
    }
}

#[cfg(test)]
#[path = "runtime_settings_snapshot_tests.rs"]
mod tests;
