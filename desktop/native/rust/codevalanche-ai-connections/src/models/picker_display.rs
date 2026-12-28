//! Labels and catalog observations shown by the picker. No connection or selection data.
use serde::Serialize;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PickerModelOrigin {
    Local,
    Subscription,
    GeminiCli,
    ApiKey,
}

#[derive(Serialize)]
pub struct PickerModelHome<'a> {
    pub kind: PickerModelOrigin,
    pub name: &'a str,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PickerCatalogHealth {
    Fresh,
    Stale,
    Loading,
    Error,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickerCatalogReading<'a> {
    pub provider_id: &'a str,
    pub state: PickerCatalogHealth,
    pub error: Option<&'a str>,
    pub model_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe_outcome: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe_duration_ms: Option<u64>,
}
