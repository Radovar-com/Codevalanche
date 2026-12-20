use serde_json::{json, Value};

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
    json!({
        "status": status,
        "restartAttempt": 0,
        // No supervisor was injected, so no restart ceiling is being enforced
        // and none is claimed. `supervised_sidecar_frame` is the shape the
        // shipped shell reports; this one survives for the headless
        // configurations that genuinely have no supervised child.
        "maxRestarts": 0,
        "reason": reason,
        "proxyState": proxy_state,
        "identityMode": identity_mode,
        "sessionState": session_state,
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
    json!({
        "status": snapshot.phase.as_str(),
        "restartAttempt": snapshot.restart_attempt.min(snapshot.max_restarts),
        "maxRestarts": snapshot.max_restarts,
        "reason": snapshot.reason.as_str(),
        "proxyState": proxy_state,
        "identityMode": identity_mode,
        "sessionState": session_state,
    })
}
