//! Public progress data only. Operation admission and execution stay in the authority.
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliDisplayFrame {
    pub schema: &'static str,
    pub cli_id: String,
    pub operation_id: String,
    pub sequence: u64,
    pub phase: String,
    pub route_kind: Option<String>,
    pub before_version: Option<String>,
    pub after_version: Option<String>,
    pub pending_restart: bool,
    pub error: Option<String>,
    pub updated_at: u64,
}

pub(super) type CliDisplayState = Option<CliDisplayFrame>;
