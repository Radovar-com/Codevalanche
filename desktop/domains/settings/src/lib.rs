//! Native settings authority. Callers supply provider/runtime evidence through
//! typed Rust interfaces; this library never starts a JavaScript process.
mod compat;
mod document_patch;
use codevalanche_desktop_route_domains::studio_app_ui_state::js_json;
pub mod json;
mod normalize;
mod preference;
mod readiness;
mod retired_run_limits;
mod store;
const SETTINGS_SCHEMA_VERSION: &str = "1.0.0";
/// The `loadError` code of a settings file that is not whole JSON (damaged, or read while half-written).
pub const SETTINGS_JSON_INVALID: &str = "settings_json_invalid";
pub use compat::{
    ParsedSettings, default_settings, export_settings, merge_settings, parse_settings,
    redact_settings, revision, validate_settings,
};
pub use json::{JsonValue as LosslessValue, Text as Utf16Text};

/// The one `agent_default` ("Automatic") decoder, for callers that hold
/// `serde_json` values (the composer draft writer in Projects). Descriptive
/// intent only: decoding grants no run.
pub fn decode_agent_default_choice(value: &serde_json::Value) -> Option<serde_json::Value> {
    preference::decode_agent_default(&LosslessValue::from(value.clone())).map(|v| v.to_serde_lossy())
}
pub use normalize::{
    export_settings as export_lossless_settings, parse_settings as parse_lossless_settings,
    revision as lossless_revision,
};
pub use readiness::{
    NoRuntimeEvidence, ProviderDefinition, RuntimeProviderStatus, SettingsProjection,
};
pub use store::{
    SettingsEnvironment, SettingsReadError, SettingsSnapshot, SettingsSource, SettingsStore,
};
