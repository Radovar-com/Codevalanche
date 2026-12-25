//! P04: the kernel's ONE classification of run journal events.
//!
//! Every reducer and validator branch in the kernel matches on `EventKind`,
//! never on a free string; the wire spelling of each kind is written once, in
//! the list below. `KINDS` (the run-domain catalogue) is generated from the
//! same list. `scripts/contracts/run-status-copies.mjs` compares the list with
//! the client's catalogue (`lib/agent/codevalancheAgentEventKinds.ts`) and
//! refuses a free-string event comparison in `kernel.rs` or
//! `kernel_validation.rs`.
use serde_json::Value;

macro_rules! event_kinds {
    ($($variant:ident => $wire:literal,)*) => {
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub(crate) enum EventKind {
            $($variant,)*
        }

        impl EventKind {
            #[cfg(test)]
            pub(crate) fn wire(self) -> &'static str {
                match self {
                    $(Self::$variant => $wire,)*
                }
            }

            pub(crate) fn from_wire(kind: &str) -> Option<Self> {
                match kind {
                    $($wire => Some(Self::$variant),)*
                    _ => None,
                }
            }
        }

        /// The run-domain event catalogue, in wire spelling.
        pub const KINDS: &[&str] = &[$($wire,)*];
    };
}

event_kinds! {
    RunStarted => "run.started",
    RunCheckpointed => "run.checkpointed",
    RunCancelRequested => "run.cancel.requested",
    RunRecoveryDecision => "run.recovery.decision",
    RunFinished => "run.finished",
    RunFailed => "run.failed",
    RunCancelled => "run.cancelled",
    PlanProposed => "plan.proposed",
    ToolRequested => "tool.requested",
    ToolStarted => "tool.started",
    ToolProviderEntered => "tool.provider_entered",
    ToolStdout => "tool.stdout",
    ToolStderr => "tool.stderr",
    ToolExited => "tool.exited",
    ToolResolved => "tool.resolved",
    ToolFailed => "tool.failed",
    UserQuestionRequested => "user_question.requested",
    UserQuestionAnswered => "user_question.answered",
    UserQuestionResumeStarted => "user_question.resume_started",
    UserQuestionCancelled => "user_question.cancelled",
    UserQuestionTimedOut => "user_question.timed_out",
    ApprovalRequested => "approval.requested",
    ApprovalGranted => "approval.granted",
    ApprovalRejected => "approval.rejected",
    ApprovalBatched => "approval.batched",
    EvidenceAdded => "evidence.added",
    BudgetUpdated => "budget.updated",
    ClaimWaived => "claim.waived",
    LeaseTakeover => "lease.takeover",
    AuthorityDenied => "authority.denied",
    ExternalDiffDecisionRequested => "external_diff.decision_requested",
    ExternalDiffDecided => "external_diff.decided",
}

impl EventKind {
    /// The kind of a journal event, or `None` for a kind this build does not know.
    pub(crate) fn of(event: &Value) -> Option<Self> {
        event["kind"].as_str().and_then(Self::from_wire)
    }

    /// The three events that end a run.
    pub(crate) fn ends_run(self) -> bool {
        matches!(self, Self::RunFinished | Self::RunFailed | Self::RunCancelled)
    }

    /// Tool progress between the request and its end.
    pub(crate) fn is_tool_progress(self) -> bool {
        matches!(
            self,
            Self::ToolStarted | Self::ToolProviderEntered | Self::ToolStdout | Self::ToolStderr | Self::ToolExited
        )
    }

    /// The two events that end a tool call.
    pub(crate) fn ends_tool(self) -> bool {
        matches!(self, Self::ToolResolved | Self::ToolFailed)
    }

    /// A person's answer to (or the end of) a pending question.
    pub(crate) fn settles_question(self) -> bool {
        matches!(
            self,
            Self::UserQuestionAnswered
                | Self::UserQuestionResumeStarted
                | Self::UserQuestionCancelled
                | Self::UserQuestionTimedOut
        )
    }

    /// A decision on a pending approval.
    pub(crate) fn decides_approval(self) -> bool {
        matches!(self, Self::ApprovalGranted | Self::ApprovalBatched | Self::ApprovalRejected)
    }
}

/// `pendingUserQuestion.status`: the phase of the run's pending question.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
pub(crate) enum QuestionStatus {
    #[serde(rename = "waiting")]
    Waiting,
    #[serde(rename = "answered")]
    Answered,
    #[serde(rename = "resuming")]
    Resuming,
    #[serde(rename = "resumed")]
    Resumed,
    #[serde(rename = "cancelled")]
    Cancelled,
    #[serde(rename = "timed_out")]
    TimedOut,
}

impl QuestionStatus {
    pub(crate) fn wire(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Answered => "answered",
            Self::Resuming => "resuming",
            Self::Resumed => "resumed",
            Self::Cancelled => "cancelled",
            Self::TimedOut => "timed_out",
        }
    }

    /// The phase a question takes on a settling event; `None` for any other kind.
    pub(crate) fn after(kind: EventKind) -> Option<Self> {
        match kind {
            EventKind::UserQuestionAnswered => Some(Self::Answered),
            EventKind::UserQuestionResumeStarted => Some(Self::Resuming),
            EventKind::UserQuestionCancelled => Some(Self::Cancelled),
            EventKind::UserQuestionTimedOut => Some(Self::TimedOut),
            _ => None,
        }
    }

    /// The owner has not answered it yet, or its answer has not reached the agent.
    pub(crate) fn open(value: &Value) -> bool {
        Self::Waiting.is(value) || Self::Answered.is(value)
    }

    /// True when `value` (a projected `pendingUserQuestion.status`) is this phase.
    pub(crate) fn is(self, value: &Value) -> bool {
        value.as_str() == Some(self.wire())
    }
}

/// `toolCalls[].status`: where one tool call of the run stands.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
pub(crate) enum ToolStatus {
    #[serde(rename = "requested")]
    Requested,
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "resolved")]
    Resolved,
    #[serde(rename = "failed")]
    Failed,
    #[serde(rename = "needs_verification")]
    NeedsVerification,
}

impl ToolStatus {
    pub(crate) fn wire(self) -> &'static str {
        match self {
            Self::Requested => "requested",
            Self::Running => "running",
            Self::Resolved => "resolved",
            Self::Failed => "failed",
            Self::NeedsVerification => "needs_verification",
        }
    }

    /// True when `value` (a projected `toolCalls[].status`) is this status.
    pub(crate) fn is(self, value: &Value) -> bool {
        value.as_str() == Some(self.wire())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_kind_round_trips_through_its_wire_spelling() {
        for wire in KINDS {
            let kind = EventKind::from_wire(wire).expect("listed kind parses");
            assert_eq!(kind.wire(), *wire);
        }
        assert_eq!(EventKind::from_wire("project.created"), None);
        assert_eq!(EventKind::from_wire("run.unknown"), None);
    }

    #[test]
    fn tool_status_wire_matches_serde() {
        for status in [
            ToolStatus::Requested,
            ToolStatus::Running,
            ToolStatus::Resolved,
            ToolStatus::Failed,
            ToolStatus::NeedsVerification,
        ] {
            assert_eq!(serde_json::to_value(status).ok(), Some(Value::from(status.wire())));
            assert!(status.is(&Value::from(status.wire())));
        }
    }

    #[test]
    fn question_status_wire_matches_serde() {
        for status in [
            QuestionStatus::Waiting,
            QuestionStatus::Answered,
            QuestionStatus::Resuming,
            QuestionStatus::Resumed,
            QuestionStatus::Cancelled,
            QuestionStatus::TimedOut,
        ] {
            assert_eq!(serde_json::to_value(status).ok(), Some(Value::from(status.wire())));
        }
    }
}
