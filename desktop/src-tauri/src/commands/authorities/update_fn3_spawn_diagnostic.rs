//! Fixed native-spawn refusal vocabulary. Never serialize an error message,
//! command, environment, workspace path, or arbitrary error string.
use serde_json::{json, Value};
#[derive(Clone, Copy)]
pub enum Phase {
    Grant,
    Permit,
    Scope,
    Custody,
    Snapshot,
    Spawn,
    Capture,
    Setup,
}
impl Phase {
    fn name(self) -> &'static str {
        match self {
            Self::Grant => "grant",
            Self::Permit => "permit",
            Self::Scope => "scope",
            Self::Custody => "custody",
            Self::Snapshot => "snapshot",
            Self::Spawn => "spawn",
            Self::Capture => "capture",
            Self::Setup => "setup",
        }
    }
}
fn reason(code: &str) -> String {
    let known: &str = match code {
        code if code.starts_with("turn_custody_writer_alive:") => "turn_custody_writer_alive",
        "turn_custody_writer_alive" => "turn_custody_writer_alive",
        "turn_custody_owner_unknown" => "turn_custody_owner_unknown",
        "turn_custody_producer_active" => "turn_custody_producer_active",
        "turn_custody_closed_proof_invalid" => "turn_custody_closed_proof_invalid",
        "closed_capture_preserved" => "closed_capture_preserved",
        "path_escape" => "path_escape",
        "invalid_path" => "invalid_path",
        "not_found" => "not_found",
        "already_exists" => "already_exists",
        "wrong_kind" => "wrong_kind",
        "unexpected_link" => "unexpected_link",
        "permission_denied" => "permission_denied",
        "stale_baseline" => "stale_baseline",
        "lock_busy" => "lock_busy",
        "lock_broken" => "lock_broken",
        "limit_exceeded" => "limit_exceeded",
        "journal_corrupt" => "journal_corrupt",
        "journal_version" => "journal_version",
        "transaction_state" => "transaction_state",
        "conflicting_ops" => "conflicting_ops",
        "recovery_impossible" => "recovery_impossible",
        "io" => "io",
        "fn3_grant_revoked" => "fn3_grant_revoked",
        "fn3_grant_unavailable" => "fn3_grant_unavailable",
        "fn3_foreground_stopped" => "fn3_foreground_stopped",
        "backend_execution_permit_not_live" => "backend_execution_permit_not_live",
        "update_activity_unavailable" => "update_activity_unavailable",
        "fn3_custody_unavailable" => "fn3_custody_unavailable",
        "fn3_custody_missing" => "fn3_custody_missing",
        "turn_custody_scope_mismatch" => "turn_custody_scope_mismatch",
        "turn_custody_writer_scope_mismatch" => "turn_custody_writer_scope_mismatch",
        "turn_custody_owner_mismatch" => "turn_custody_owner_mismatch",
        "turn_custody_live" => "turn_custody_live",
        "turn_custody_unavailable" => "turn_custody_unavailable",
        "turn_custody_invalid" => "turn_custody_invalid",
        "native_spawn_refused" => "native_spawn_refused",
        "backend_process_spawn_failed" => "backend_process_spawn_failed",
        "backend_process_unavailable" => "backend_process_unavailable",
        "backend_process_command_invalid" => "backend_process_command_invalid",
        "backend_process_scope_invalid" => "backend_process_scope_invalid",
        "backend_operation_not_executing" => "backend_operation_not_executing",
        "capture_mismatch" => "capture_mismatch",
        "setup_guard_refused" => "setup_guard_refused",
        "fn3_setup_guard_unavailable" => "fn3_setup_guard_unavailable",
        // 9 Nov 2026: a refusal code the list does not name (the backend's
        // `backend_process_*` and `update_*` answers) is logged as itself when
        // it is a plain identifier, so a failed run says why; anything else
        // stays "other".
        _ if !code.is_empty() && code.len() <= 64 && code.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_') => code,
        _ => "other",
    };
    known.to_owned()
}
pub fn details(run_id: &str, phase: Phase, code: &str) -> Value {
    let bound_id = !run_id.is_empty()
        && run_id.len() <= 160
        && run_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.' | b':'));
    json!({"format":"codevalanche.native_spawn_refusal.v1",
        "runId": if bound_id {run_id} else {"invalid_run_id"}, "phase":phase.name(), "reason":reason(code)})
}
