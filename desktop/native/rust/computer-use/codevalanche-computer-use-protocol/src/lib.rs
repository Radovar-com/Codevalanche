use serde::{Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

pub mod tagged;

pub const PROTOCOL_VERSION: &str = "codevalanche.computer-use@1";

/// The request id the host puts on a line nobody asked for.
///
/// The host is otherwise strictly request/response, which left one event with
/// no way out: the user pressing Esc ends the session inside the host, and the
/// desktop kept showing "Computer Use is active" until the agent's next call
/// happened to fail. The host now writes one `session_stopped` envelope under
/// this id when that happens, and the desktop client routes it to its event
/// listeners instead of to a waiting request.
pub const HOST_EVENT_REQUEST_ID: &str = "codevalanche-host-event";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestEnvelope {
    pub protocol_version: String,
    pub request_id: String,
    pub run_id: String,
    pub turn_id: String,
    pub request: ComputerUseRequest,
}

// Read through `tagged::deserialize_tagged`; see that module and the
// `wire_enum_reads_through_plain_values` impls below.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(
    remote = "Self",
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ComputerUseRequest {
    Hello,
    ListApps,
    ListRules,
    UpsertRule {
        rule: ApplicationRule,
    },
    RevokeRule {
        grant_id: String,
        revoked_at_ms: u64,
    },
    ListWindows {
        app_id: Option<String>,
    },
    LaunchApp {
        app_id: String,
    },
    /// Open an installed application that may not be running yet, by the name
    /// the Start menu shows for it. Opening grants nothing: controlling the
    /// app still needs `begin_session` and the user's approval.
    OpenApp {
        name: String,
    },
    BeginSession {
        app_id: String,
        window_id: String,
        grant_id: String,
        /// CU2-24n: the run asks in Full access (no approvals). Only then may
        /// a session control Codevalanche's own window. Set by Codevalanche
        /// from the run's own permission, never by the agent.
        #[serde(default, skip_serializing_if = "is_false")]
        full_access: bool,
    },
    Observe {
        session_id: String,
        include_screenshot: bool,
        include_accessibility: bool,
    },
    Act {
        session_id: String,
        target_id: String,
        observation_id: String,
        actions: Vec<ComputerUseAction>,
    },
    StopSession {
        session_id: String,
        reason: StopReason,
    },
    Shutdown,
}

// Read through `tagged::deserialize_tagged`; see that module and the
// `wire_enum_reads_through_plain_values` impls below.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(
    remote = "Self",
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ComputerUseAction {
    Click {
        x: f64,
        y: f64,
        button: MouseButton,
        count: u8,
    },
    Type {
        text: String,
    },
    Press {
        keys: Vec<String>,
    },
    Scroll {
        x: f64,
        y: f64,
        delta_x: f64,
        delta_y: f64,
    },
    Drag {
        from_x: f64,
        from_y: f64,
        to_x: f64,
        to_y: f64,
    },
    Invoke {
        element_index: u32,
    },
    SetValue {
        element_index: u32,
        value: String,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    UserRequested,
    EscapePressed,
    RunCancelled,
    OwnerExited,
    /// The agent ended its own session (for example to switch windows). Unlike
    /// a stop the user asked for, it does not withdraw the user's approval.
    AgentRequested,
}

impl StopReason {
    /// A stop the person at the keyboard asked for: the Stop buttons or Esc.
    /// Those withdraw the approval the run was holding, so the agent has to
    /// ask again before it can take the app back.
    pub fn withdraws_approval(self) -> bool {
        matches!(self, Self::UserRequested | Self::EscapePressed)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputerUseErrorCode {
    Unavailable,
    PermissionRequired,
    AppApprovalRequired,
    ActionConfirmationRequired,
    RequestInvalid,
    TargetNotFound,
    TargetChanged,
    TargetDenied,
    ObservationStale,
    ForegroundMismatch,
    SecureDesktop,
    DesktopLocked,
    CaptureFailed,
    InputFailed,
    Interrupted,
    SessionBusy,
    SessionNotFound,
    ProtocolMismatch,
}

#[derive(Clone, Debug, Deserialize, Error, PartialEq, Serialize)]
#[error("{message}")]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseError {
    pub code: ComputerUseErrorCode,
    pub message: String,
    pub retryable: bool,
}

impl ComputerUseError {
    pub fn new(code: ComputerUseErrorCode, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseEnvelope {
    pub protocol_version: String,
    pub request_id: String,
    pub response: ComputerUseResponse,
}

// Read through `tagged::deserialize_tagged`; see that module and the
// `wire_enum_reads_through_plain_values` impls below.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(
    remote = "Self",
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ComputerUseResponse {
    Hello {
        capabilities: CapabilitySnapshot,
    },
    Apps {
        apps: Vec<Application>,
    },
    Rules {
        rules: Vec<ApplicationRule>,
    },
    RuleUpdated {
        rule: ApplicationRule,
        #[serde(default)]
        invalidated_session_ids: Vec<String>,
        #[serde(default)]
        active_session_ids: Vec<String>,
    },
    RuleRevoked {
        grant_id: String,
        #[serde(default)]
        invalidated_session_ids: Vec<String>,
        #[serde(default)]
        active_session_ids: Vec<String>,
    },
    Windows {
        windows: Vec<Target>,
    },
    AppLaunched {
        app_id: String,
    },
    AppOpened {
        name: String,
    },
    SessionStarted {
        session: ComputerUseSession,
    },
    Observation {
        observation: Observation,
    },
    ActionCompleted {
        observation: Observation,
    },
    SessionStopped {
        session_id: String,
        reason: StopReason,
    },
    Shutdown,
    Error {
        error: ComputerUseError,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputerUsePlatform {
    Windows,
    Macos,
    Unsupported,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionStatus {
    Granted,
    Denied,
    NotRequired,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitySnapshot {
    pub platform: ComputerUsePlatform,
    pub capture: bool,
    pub accessibility: bool,
    pub input: bool,
    pub global_escape: bool,
    pub screen_recording_permission: PermissionStatus,
    pub accessibility_permission: PermissionStatus,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationIdentity {
    pub canonical_id: String,
    pub digest: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GrantDecision {
    Allow,
    Deny,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GrantScope {
    Once,
    Session,
    Always,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationRule {
    pub grant_id: String,
    pub identity: ApplicationIdentity,
    pub display_name: String,
    pub control_tier: ControlTier,
    pub decision: GrantDecision,
    pub scope: GrantScope,
    pub session_id: Option<String>,
    pub approved_at_ms: u64,
    pub revoked_at_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Application {
    pub id: String,
    pub identity: ApplicationIdentity,
    pub display_name: String,
    pub is_running: bool,
    pub windows: Vec<Target>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlTier {
    Full,
    ViewOnly,
    ClickOnly,
    Denied,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub id: String,
    pub app_id: String,
    pub title: Option<String>,
    pub bounds: Rect,
    pub scale_factor: f64,
    pub control_tier: ControlTier,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseSession {
    pub id: String,
    pub run_id: String,
    pub turn_id: String,
    pub target: Target,
    pub started_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub id: String,
    pub target_id: String,
    pub captured_at_ms: u64,
    pub screenshot: Option<Screenshot>,
    pub accessibility: Option<AccessibilityState>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Screenshot {
    pub id: String,
    pub mime_type: String,
    pub data_base64: String,
    pub width: u32,
    pub height: u32,
    pub origin_x: f64,
    pub origin_y: f64,
    pub scale_factor: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessibilityState {
    pub tree: String,
    pub focused_element: Option<String>,
    pub selected_text: Option<String>,
}

/// The `type`-tagged wire enums are derived with `remote = "Self"` (inherent
/// `serialize`/`deserialize` functions) and implement the serde traits here,
/// so that reading goes through `tagged::deserialize_tagged` and keeps working
/// when the final binary turns on serde_json's `arbitrary_precision`.
#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde's skip_serializing_if passes the field by reference.")]
fn is_false(value: &bool) -> bool {
    !*value
}

/// CU2-24n: whether an application is Codevalanche itself, by any of its
/// names (executable, display name or canonical id). Its window is the one
/// an agent may control only in Full access.
pub fn is_codevalanche_itself(name: &str) -> bool {
    name.to_ascii_lowercase().contains("codevalanche")
}

macro_rules! wire_enum_reads_through_plain_values {
    ($($name:ident),+) => {$(
        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                $name::serialize(self, serializer)
            }
        }
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                tagged::deserialize_tagged(deserializer, $name::deserialize)
            }
        }
    )+};
}
wire_enum_reads_through_plain_values!(ComputerUseRequest, ComputerUseAction, ComputerUseResponse);

impl ComputerUseRequest {
    pub fn validate(&self) -> Result<(), ComputerUseError> {
        match self {
            Self::Hello | Self::ListApps | Self::ListRules | Self::Shutdown => Ok(()),
            Self::UpsertRule { rule } => rule.validate(),
            Self::RevokeRule { grant_id, .. } => validate_identifier("grantId", grant_id),
            Self::ListWindows { app_id } => {
                if let Some(app_id) = app_id {
                    validate_identifier("appId", app_id)?;
                }
                Ok(())
            }
            Self::LaunchApp { app_id } => validate_identifier("appId", app_id),
            Self::OpenApp { name } => {
                validate_identifier("name", name)?;
                if name.chars().any(char::is_control) {
                    return Err(invalid_request("name must not contain control characters"));
                }
                Ok(())
            }
            Self::BeginSession {
                app_id,
                window_id,
                grant_id,
                ..
            } => {
                validate_identifier("appId", app_id)?;
                validate_identifier("windowId", window_id)?;
                validate_identifier("grantId", grant_id)
            }
            Self::Observe { session_id, .. } | Self::StopSession { session_id, .. } => {
                validate_identifier("sessionId", session_id)
            }
            Self::Act {
                session_id,
                target_id,
                observation_id,
                actions,
            } => {
                validate_identifier("sessionId", session_id)?;
                validate_identifier("targetId", target_id)?;
                validate_identifier("observationId", observation_id)?;
                if actions.is_empty() || actions.len() > 16 {
                    return Err(invalid_request(
                        "actions must contain between 1 and 16 items",
                    ));
                }
                for action in actions {
                    action.validate()?;
                }
                Ok(())
            }
        }
    }
}

impl ApplicationRule {
    pub fn validate(&self) -> Result<(), ComputerUseError> {
        validate_identifier("grantId", &self.grant_id)?;
        validate_identifier("application canonicalId", &self.identity.canonical_id)?;
        validate_identifier("application displayName", &self.display_name)?;
        if self.identity.digest.len() != 64
            || !self
                .identity
                .digest
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(invalid_request(
                "application identity digest must be 64 hexadecimal characters",
            ));
        }
        if matches!(self.scope, GrantScope::Once | GrantScope::Session)
            && self.session_id.as_deref().is_none_or(str::is_empty)
        {
            return Err(invalid_request(
                "a one-time or session grant must name its session",
            ));
        }
        Ok(())
    }
}

/// Use the same physical names for risk checks and linked-step validation.
/// Keep the original key on the wire so Windows retains the keypad location.
pub fn canonical_action_key(key: &str) -> &str {
    match key {
        "kp_enter" | "numpadenter" | "return" => "enter",
        "kp_delete" | "numpaddelete" | "del" => "delete",
        other => other,
    }
}

/// None means malformed. A chord has at most one non-modifier, across
/// both array items and plus-separated tokens. Ctrl++ ends in a literal +.
pub fn chord_submits<'a>(keys: impl IntoIterator<Item = &'a str>) -> Option<bool> {
    let (mut count, mut primary, mut submits) = (0, false, false);
    for part in keys {
        let mut tokens: Vec<_> = part.trim().split('+').map(str::trim).collect();
        if tokens.ends_with(&["", ""]) {
            tokens.truncate(tokens.len() - 2);
            tokens.push("+");
        }
        for token in tokens {
            count += 1;
            if token.is_empty() || count > 32 {
                return None;
            }
            let lower = token.to_ascii_lowercase();
            match canonical_action_key(&lower) {
                "control" | "control_l" | "ctrl" | "shift" | "shift_l" | "alt" | "alt_l"
                | "option" | "cmd" | "command" | "meta" | "super" => continue,
                _ if primary => return None,
                name => {
                    primary = true;
                    submits = matches!(name, "enter" | "delete" | "backspace" | "space");
                }
            }
        }
    }
    (count > 0).then_some(submits)
}

impl ComputerUseAction {
    pub fn validate(&self) -> Result<(), ComputerUseError> {
        match self {
            Self::Click { x, y, count, .. } => {
                validate_coordinates(&[*x, *y])?;
                if !(1..=3).contains(count) {
                    return Err(invalid_request("click count must be between 1 and 3"));
                }
                Ok(())
            }
            Self::Type { text } => {
                if text.is_empty() || text.len() > 100_000 {
                    return Err(invalid_request(
                        "typed text must contain between 1 and 100000 bytes",
                    ));
                }
                Ok(())
            }
            Self::Press { keys } => {
                if keys.is_empty()
                    || keys.len() > 16
                    || chord_submits(keys.iter().map(String::as_str)).is_none()
                {
                    return Err(invalid_request(
                        "keys must describe one chord in 1 to 16 non-empty items",
                    ));
                }
                Ok(())
            }
            Self::Scroll {
                x,
                y,
                delta_x,
                delta_y,
            } => validate_coordinates(&[*x, *y, *delta_x, *delta_y]),
            Self::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
            } => validate_coordinates(&[*from_x, *from_y, *to_x, *to_y]),
            Self::Invoke { element_index } => {
                if *element_index == 0 || *element_index > 10_000 {
                    return Err(invalid_request("element index must be between 1 and 10000"));
                }
                Ok(())
            }
            Self::SetValue {
                element_index,
                value,
            } => {
                if *element_index == 0 || *element_index > 10_000 || value.len() > 100_000 {
                    return Err(invalid_request(
                        "element index or replacement value is outside its bound",
                    ));
                }
                Ok(())
            }
        }
    }
}

pub fn validate_protocol_version(version: &str) -> Result<(), ComputerUseError> {
    if version == PROTOCOL_VERSION {
        return Ok(());
    }
    Err(ComputerUseError {
        code: ComputerUseErrorCode::ProtocolMismatch,
        message: format!("Unsupported Computer Use protocol version: {version}"),
        retryable: false,
    })
}

fn validate_identifier(label: &str, value: &str) -> Result<(), ComputerUseError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err(invalid_request(format!(
            "{label} must contain between 1 and 256 bytes"
        )));
    }
    Ok(())
}

fn validate_coordinates(values: &[f64]) -> Result<(), ComputerUseError> {
    if values.iter().any(|value| !value.is_finite()) {
        return Err(invalid_request("coordinates must be finite"));
    }
    Ok(())
}

fn invalid_request(message: impl Into<String>) -> ComputerUseError {
    ComputerUseError {
        code: ComputerUseErrorCode::RequestInvalid,
        message: message.into(),
        retryable: false,
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
mod tests;
