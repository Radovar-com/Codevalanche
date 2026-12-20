use serde::{de::value::StrDeserializer, Deserialize, Serialize};
use serde_json::{json, Value};

/// Reduced run state. The agent-message generator reads these explicit Serde
/// names to produce the TypeScript type with the same wire spellings.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) enum RunStatus {
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "waiting_approval")]
    WaitingApproval,
    #[serde(rename = "waiting_user_input")]
    WaitingUserInput,
    #[serde(rename = "interrupted")]
    Interrupted,
    #[serde(rename = "cancel_requested")]
    CancelRequested,
    #[serde(rename = "cancelled")]
    Cancelled,
    #[serde(rename = "finished")]
    Finished,
    #[serde(rename = "failed")]
    Failed,
}

impl RunStatus {
    pub(crate) fn read(state: &Value) -> Option<Self> {
        Self::from_wire(&state["status"])
    }

    pub(crate) fn from_wire(status: &Value) -> Option<Self> {
        let status = status.as_str()?;
        Self::deserialize(StrDeserializer::<serde::de::value::Error>::new(status)).ok()
    }

    /// P10: the statuses this one may move to next. Identical to the client's
    /// `CODEVALANCHE_AGENT_RUN_STATUS_TRANSITIONS` (`lib/agent/codevalancheAgentRunTransitions.ts`);
    /// `tests/p10_run_status_transitions.rs` compares the two. A terminal status has none.
    pub(crate) fn allowed_next(self) -> &'static [Self] {
        use RunStatus::*;
        match self {
            Idle => &[Running],
            Running => &[WaitingApproval, WaitingUserInput, Interrupted, CancelRequested, Finished, Failed],
            WaitingApproval => &[Running, WaitingUserInput, Interrupted, CancelRequested, Failed, Finished],
            WaitingUserInput => &[Running, WaitingApproval, Interrupted, CancelRequested, Failed, Finished],
            Interrupted => &[Running, WaitingApproval, WaitingUserInput, CancelRequested, Cancelled, Failed, Finished],
            CancelRequested => &[Interrupted, Cancelled, Failed],
            Cancelled | Finished | Failed => &[],
        }
    }

    pub(crate) fn wire(self) -> &'static str {
        use RunStatus::*;
        match self {
            Idle => "idle",
            Running => "running",
            WaitingApproval => "waiting_approval",
            WaitingUserInput => "waiting_user_input",
            Interrupted => "interrupted",
            CancelRequested => "cancel_requested",
            Cancelled => "cancelled",
            Finished => "finished",
            Failed => "failed",
        }
    }

    pub(crate) fn is_terminal(self) -> bool {
        matches!(self, Self::Finished | Self::Failed | Self::Cancelled)
    }

    pub(crate) fn terminal_outcome(self) -> Option<&'static str> {
        match self {
            Self::Finished => Some("succeeded"),
            Self::Failed => Some("failed"),
            Self::Cancelled => Some("stopped"),
            _ => None,
        }
    }

    pub(super) fn write(self, state: &mut Value) {
        state["status"] = json!(self);
    }
}

/// The status a Studio history or running-work row DRAWS for a run: the
/// reduced `RunStatus` plus what the presentation adds (a remote approval, an
/// external agent at work, a changed-files diff). It is a projection of the
/// run state, never stored. The agent-message generator reads these Serde
/// names into `projectionStatuses` and `CodevalancheAgentStudioProjectionStatus`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) enum StudioStatus {
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "waiting_remote_approval")]
    WaitingRemoteApproval,
    #[serde(rename = "waiting_user_input")]
    WaitingUserInput,
    #[serde(rename = "running_external_agent")]
    RunningExternalAgent,
    #[serde(rename = "interrupted")]
    Interrupted,
    #[serde(rename = "external_diff_ready")]
    ExternalDiffReady,
    #[serde(rename = "external_diff_decided")]
    ExternalDiffDecided,
    #[serde(rename = "finished")]
    Finished,
    #[serde(rename = "cancel_requested")]
    CancelRequested,
    #[serde(rename = "cancelled")]
    Cancelled,
    #[serde(rename = "failed")]
    Failed,
}

impl StudioStatus {
    pub(crate) fn wire(self) -> &'static str {
        use StudioStatus::*;
        match self {
            Idle => "idle",
            Running => "running",
            WaitingRemoteApproval => "waiting_remote_approval",
            WaitingUserInput => "waiting_user_input",
            RunningExternalAgent => "running_external_agent",
            Interrupted => "interrupted",
            ExternalDiffReady => "external_diff_ready",
            ExternalDiffDecided => "external_diff_decided",
            Finished => "finished",
            CancelRequested => "cancel_requested",
            Cancelled => "cancelled",
            Failed => "failed",
        }
    }
}

#[cfg(test)]
mod wire_tests {
    use super::*;

    #[test]
    fn wire_spellings_match_serde() {
        use RunStatus as R;
        for status in [R::Idle, R::Running, R::WaitingApproval, R::WaitingUserInput, R::Interrupted, R::CancelRequested, R::Cancelled, R::Finished, R::Failed] {
            assert_eq!(serde_json::to_value(status).ok(), Some(json!(status.wire())));
        }
        use StudioStatus as S;
        for status in [
            S::Idle, S::Running, S::WaitingRemoteApproval, S::WaitingUserInput, S::RunningExternalAgent, S::Interrupted,
            S::ExternalDiffReady, S::ExternalDiffDecided, S::Finished, S::CancelRequested, S::Cancelled, S::Failed,
        ] {
            assert_eq!(serde_json::to_value(status).ok(), Some(json!(status.wire())));
        }
    }
}
