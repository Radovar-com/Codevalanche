use super::*;
use crate::commands::authorities::security_state::SidecarFrame;

/// The frame both `sidecar.getState` and `sidecar.onEvent` carry.
///
/// Proxy/identity/session are NOT known here — they belong to the proxy and the
/// cookie jar — so the event frame reports them as `unknown` and the
/// `getState` reader overlays the real values it can see. Both shapes satisfy
/// `isCodevalancheDesktopHostSidecarStateEvent`.
pub fn state_frame(snapshot: &SidecarStatusSnapshot) -> Value {
    json!(SidecarFrame {
        status: snapshot.phase.as_str(),
        restart_attempt: snapshot.restart_attempt,
        max_restarts: snapshot.max_restarts,
        reason: snapshot.reason.as_str(),
        proxy_state: "unknown",
        identity_mode: "unknown",
        session_state: "unknown",
    })
}

pub(super) fn publish_event(
    events: &Mutex<Option<SidecarEventSink>>,
    snapshot: &SidecarStatusSnapshot,
) {
    // CLONED OUT FROM UNDER THE LOCK. A subscriber that blocks must not be able
    // to stall the restart, and must never be called while this mutex is held.
    let sink = events.lock().ok().and_then(|guard| guard.as_ref().cloned());
    if let Some(sink) = sink {
        sink(state_frame(snapshot));
    }
}
