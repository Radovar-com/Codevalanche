//! HTTP presentation only. The provider maps have already been filtered.
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUsage {
    pub day: Value,
    pub week: Value,
    pub month: Value,
    pub computed_at: Value,
    pub partial: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexUsageCard {
    pub rate_limit_windows: Value,
}

#[derive(Serialize)]
pub struct LocalUsage {
    #[serde(rename = "anthropic-cli")]
    pub anthropic_cli: Option<ClaudeUsage>,
    pub codex: Option<CodexUsageCard>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUsage {
    pub ok: bool,
    pub providers: Map<String, Value>,
    pub connections: Map<String, Value>,
    pub codex_reset_credits: Value,
    pub default_source_bindings: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<LocalUsage>,
}
