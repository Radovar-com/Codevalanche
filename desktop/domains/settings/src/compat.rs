//! Compatibility adapters for callers whose data is Unicode scalar JSON.
//! Stored documents and raw HTTP responses use the lossless domain directly.
use crate::{json::JsonValue, normalize};
use serde_json::Value;
use std::collections::HashSet;
#[derive(Debug, Clone)]
pub struct ParsedSettings {
    pub settings: Value,
    pub warnings: Vec<Value>,
    pub provider_aliases: HashSet<String>,
}
pub fn default_settings() -> Value {
    normalize::default_settings().to_serde_lossy()
}
pub fn parse_settings(raw: &str) -> Result<ParsedSettings, String> {
    normalize::parse_settings(raw).map(|p| ParsedSettings {
        settings: p.settings.to_serde_lossy(),
        warnings: p.warnings.iter().map(JsonValue::to_serde_lossy).collect(),
        provider_aliases: p.provider_aliases,
    })
}
pub fn validate_settings(s: &Value) -> Result<(), String> {
    normalize::validate_settings(&s.clone().into())
}
pub fn redact_settings(s: &Value) -> Value {
    normalize::redact_settings(&s.clone().into()).to_serde_lossy()
}
pub fn merge_settings(c: &Value, i: &Value) -> Result<Value, String> {
    normalize::merge_settings(&c.clone().into(), &i.clone().into()).map(|v| v.to_serde_lossy())
}
pub fn export_settings(s: &Value) -> String {
    normalize::export_settings(&s.clone().into())
}
pub fn revision(s: &Value) -> String {
    normalize::revision(&s.clone().into())
}
