//! The request the desktop authority sends, and the answers this host prints.
use super::*;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum UpdateOperation {
    /// Claude Code's own `update` at the official native install path.
    ClaudeNativeSelfUpdate,
    /// Codex from its official GitHub release.
    CodexReleaseUpdate,
    /// Claude Code's first install through Anthropic's own installer.
    ClaudeNativeInstall,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct UpdateRequest {
    pub(super) schema: String,
    pub(super) operation: UpdateOperation,
    pub(super) cli_id: String,
    pub(super) executable_path: Option<String>,
    /// A trusted root supplied by the Tauri authority for the Codex release's
    /// previous program and its operation lock. Only the Codex release takes one.
    #[serde(default)]
    pub(super) state_root: Option<String>,
    #[serde(default)]
    pub(super) lease_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateResponse {
    pub(super) ok: bool,
    pub(super) before_version: String,
    pub(super) after_version: String,
}

#[derive(Serialize)]
pub(super) struct ErrorResponse {
    pub(super) ok: bool,
    pub(super) code: String,
    /// Present only when the spawned update failed. The code stays the answer;
    /// the diagnostic is what lets someone reading `main.log` find out why.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) diagnostic: Option<StepDiagnostic>,
}

/// A refusal plus, when the spawned update caused it, its diagnostic.
#[derive(Debug)]
pub(super) struct HostFailure {
    pub(super) code: String,
    pub(super) diagnostic: Option<StepDiagnostic>,
}

impl From<String> for HostFailure {
    fn from(code: String) -> Self {
        Self {
            code,
            diagnostic: None,
        }
    }
}

pub(super) fn parse_update_request(bytes: &[u8]) -> Result<UpdateRequest, String> {
    let request: UpdateRequest =
        serde_json::from_slice(bytes).map_err(|_| "cli_update_request_invalid".to_string())?;
    let has_executable = request
        .executable_path
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    let valid_fields = match request.operation {
        UpdateOperation::ClaudeNativeSelfUpdate | UpdateOperation::ClaudeNativeInstall => {
            request.cli_id == "claude"
                && has_executable
                && request.state_root.is_none()
                && request.lease_id.is_none()
        }
        UpdateOperation::CodexReleaseUpdate => {
            request.cli_id == "codex"
                && has_executable
                && request
                    .state_root
                    .as_deref()
                    .is_some_and(valid_state_root_path)
                && request
                    .lease_id
                    .as_deref()
                    .is_some_and(is_cli_update_lease_id)
        }
    };
    if request.schema != REQUEST_SCHEMA || !valid_fields {
        return Err("cli_update_request_invalid".to_string());
    }
    Ok(request)
}

pub(super) fn valid_state_root_path(value: &str) -> bool {
    let path = Path::new(value);
    path.is_absolute() && has_only_normal_path_components(path)
}

pub(super) fn is_cli_update_lease_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
