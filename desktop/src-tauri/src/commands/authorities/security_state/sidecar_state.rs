use serde::Serialize;
use serde_json::{json, Value};

type DiagnosticLabel = &'static str;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarFrame {
    pub status: DiagnosticLabel,
    pub restart_attempt: u32,
    pub max_restarts: u32,
    pub reason: DiagnosticLabel,
    pub proxy_state: DiagnosticLabel,
    pub identity_mode: DiagnosticLabel,
    pub session_state: DiagnosticLabel,
}

/// Builds the `sidecar.getState` frame from what the shell observed.
///
/// `exit_code` is `None` while the child is alive. A shell that has already
/// dropped its runtime reports `stopped`, which is true — it is shutting down.
pub fn sidecar_frame(running: bool, exit_code: Option<u32>) -> Value {
    sidecar_diagnostic_frame(
        running,
        exit_code,
        if running { "unknown" } else { "stopped" },
        "unknown",
        "unknown",
    )
}

/// Adds only the closed, credential-free runtime facts owned by the native
/// shell. The proxy origin/capabilities and session value never enter this
/// function, so they cannot accidentally become DesktopHost response fields.
pub fn sidecar_diagnostic_frame(
    running: bool,
    exit_code: Option<u32>,
    proxy_state: &'static str,
    identity_mode: &'static str,
    session_state: &'static str,
) -> Value {
    let (status, reason) = match (running, exit_code) {
        (false, _) => ("stopped", "shutdown"),
        (true, None) => ("healthy", "ready"),
        // Exited without being asked to. This shell has no restart policy, so
        // `dead` is the end state rather than a step towards `restarting`.
        (true, Some(_)) => ("dead", "process_exit"),
    };
    json!(SidecarFrame {
        status,
        restart_attempt: 0,
        max_restarts: 0,
        reason,
        proxy_state,
        identity_mode,
        session_state,
    })
}

/// The frame for a shell that IS supervising its sidecar.
///
/// Restart facts come from the supervisor (the only thing that knows them) and
/// the proxy/identity/session facts from the runtime, so a single read reports
/// one consistent picture instead of two half-truths. The attempt count is
/// clamped to the ceiling because the renderer contract refuses a state
/// claiming more restarts than its own maximum — and a refused frame would take
/// the whole diagnostics surface down with it.
pub fn supervised_sidecar_frame(
    snapshot: crate::sidecar_supervisor::SidecarStatusSnapshot,
    proxy_state: &'static str,
    identity_mode: &'static str,
    session_state: &'static str,
) -> Value {
    json!(SidecarFrame {
        status: snapshot.phase.as_str(),
        restart_attempt: snapshot.restart_attempt.min(snapshot.max_restarts),
        max_restarts: snapshot.max_restarts,
        reason: snapshot.reason.as_str(),
        proxy_state,
        identity_mode,
        session_state,
    })
}
