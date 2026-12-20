use codevalanche_computer_use_protocol::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

pub type Result<T, E = ComputerUseError> = std::result::Result<T, E>;
pub type SwitchReader = Arc<dyn Fn() -> Result<bool> + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppliedState {
    Starting,
    Active,
    Yielded,
    Stopping,
    Stopped,
    Unknown,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoritySnapshot {
    pub instance_id: String,
    pub authority_epoch: u64,
    pub seq: u64,
    pub preference_enabled: Option<bool>,
    pub applied_state: AppliedState,
    pub pending_admissions: usize,
    pub pending_approvals: usize,
    pub in_flight_effects: usize,
    pub stop_error: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerAdmission {
    pub run_id: String,
    pub workspace_id: String,
    pub generation: u64,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSnapshot {
    pub active_session: Option<ComputerUseSession>,
    pub latest_observation: Option<Observation>,
    pub authority: AuthoritySnapshot,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopResult {
    pub ok: bool,
    pub active_session_id: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowAlways,
    Deny,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskyAction {
    pub category: String,
    pub target: Option<String>,
    pub rule: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalQuestion {
    pub workspace_id: String,
    pub run_id: String,
    pub nonce: String,
    pub app_display_name: String,
    pub control_tier: ControlTier,
    pub risky_action: Option<RiskyAction>,
}

pub trait RunApprover: Send + Sync {
    fn request(&self, question: ApprovalQuestion, responder: ApprovalResponder);
}
#[derive(Clone)]
pub struct ApprovalResponder(pub(crate) Arc<DecisionCell>);
impl ApprovalResponder {
    /// A late answer cannot revive a cancelled or superseded question.
    pub fn respond(&self, decision: ApprovalDecision) -> bool {
        self.0.finish(Ok(decision))
    }
    pub fn cancel(&self) {
        self.0.finish(Err(error(
            ComputerUseErrorCode::Interrupted,
            "computer_use_confirmation_cancelled",
        )));
    }
}
pub(crate) struct DecisionCell {
    value: Mutex<Option<Result<ApprovalDecision>>>,
    ready: Condvar,
    pub(crate) cancelled: AtomicBool,
    pub(crate) admission: Arc<AtomicBool>,
}
impl DecisionCell {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            value: Mutex::new(None),
            ready: Condvar::new(),
            cancelled: AtomicBool::new(false),
            admission: Arc::new(AtomicBool::new(true)),
        })
    }
    pub fn finish(&self, value: Result<ApprovalDecision>) -> bool {
        let mut current = self.value.lock().unwrap_or_else(|e| e.into_inner());
        if current.is_some() || self.cancelled.load(Ordering::Acquire) {
            return false;
        }
        *current = Some(value);
        self.ready.notify_all();
        true
    }
    pub fn cancel(&self) {
        let _value = self.value.lock().unwrap_or_else(|e| e.into_inner());
        self.cancelled.store(true, Ordering::Release);
        self.admission.store(false, Ordering::Release);
        self.ready.notify_all();
    }
    pub fn wait(&self, timeout: Option<Duration>) -> Result<ApprovalDecision> {
        let current = self.value.lock().unwrap_or_else(|e| e.into_inner());
        let current = if let Some(timeout) = timeout {
            self.ready
                .wait_timeout_while(current, timeout, |v| {
                    v.is_none() && !self.cancelled.load(Ordering::Acquire)
                })
                .unwrap_or_else(|e| e.into_inner())
                .0
        } else {
            self.ready
                .wait_while(current, |v| {
                    v.is_none() && !self.cancelled.load(Ordering::Acquire)
                })
                .unwrap_or_else(|e| e.into_inner())
        };
        if self.cancelled.load(Ordering::Acquire) {
            return Err(error(
                ComputerUseErrorCode::Interrupted,
                "computer_use_approval_withdrawn",
            ));
        }
        current.clone().unwrap_or_else(|| {
            Err(error(
                ComputerUseErrorCode::Interrupted,
                "computer_use_approval_timed_out",
            ))
        })
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityRecord {
    pub workspace_id: String,
    pub run_id: String,
    pub session_id: Option<String>,
    pub status: String,
    pub app_id: Option<String>,
    pub app_display_name: Option<String>,
    /// The window the row is about (`target?.controlTier`, `target?.id`), when known.
    pub control_tier: Option<ControlTier>,
    pub target_id: Option<String>,
    pub target_title: Option<String>,
    pub pending_decision: Option<ApprovalQuestion>,
    pub failure: Option<ComputerUseErrorCode>,
}
pub trait WorkspaceActivity: Send + Sync {
    fn record(&self, record: ActivityRecord);
    fn settle(&self, _workspace_id: &str, _nonce: &str, _decision: ApprovalDecision) -> Result<()> {
        Ok(())
    }
}
/// Journals receive categories and outcomes; never screenshot, AX, typed text or coordinates.
pub trait RunJournal: Send + Sync {
    fn record(&self, run_id: &str, event: &str, fields: BTreeMap<String, String>);
}
#[derive(Clone, Default)]
pub struct Collaborators {
    pub activity: Option<Arc<dyn WorkspaceActivity>>,
    pub journal: Option<Arc<dyn RunJournal>>,
}
pub fn error(code: ComputerUseErrorCode, message: impl Into<String>) -> ComputerUseError {
    ComputerUseError::new(code, message, false)
}
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
