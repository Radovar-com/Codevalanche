//! Desktop run HTTP projections and in-process adapters.
mod action_contract;
pub(in crate::http) mod message_contract;
mod action_projection;
pub(in crate::http) mod action_reply;
#[cfg(test)]
pub(in crate::http) use action_reply::mutations::probe_plain;
mod action_routes;
mod shape;
mod approve;
mod question;
mod cancel;
pub(in crate::http) use cancel::CancelIssues;
pub mod automation_origins;
mod controls;
pub mod admission_receipt;
pub mod command_receipts;
pub mod authorized_root;
pub mod completion;
mod turn_verdict;
pub mod execution;
pub mod observation;
pub mod recover;
pub mod unwaited_approval;
pub mod queued_steer;
pub(crate) mod prompt_queue {
    pub(crate) mod intent;
    pub(crate) mod read;

    pub(crate) fn read_contract() -> serde_json::Value {
        (read::operation_contract().export)()
    }

    pub(crate) fn intent_contract() -> serde_json::Value {
        (intent::operation_contract().export)()
    }
}
pub mod prompt_queue_tick;
pub mod restart_intent;
pub mod recovery_attempts;
pub mod history;
mod history_running;
pub(crate) mod running_read;
pub use history_running::locale_compare;
pub(crate) use history_running::waiting_request;
mod history_verification;
mod listing;
pub mod redaction;
pub mod edge;
pub mod query;
pub mod reads;
pub mod run_os;
pub mod service;
pub mod workspace_close;
pub mod start;
mod start_queue;

/// Display eligibility only. Neither accepts nor resolves an approval.
pub fn known_approval_scope(scope: &serde_json::Value) -> bool {
    approve::ApprovalScope::read(scope).is_some()
}
