//! The session each dedicated harness resumes for a conversation.
use super::{Continuity, ModelReservation};

/// The session the conversation resumes on the admitted ACP connection
/// (`prepareCodevalancheDedicatedSession`); any doubt is a fresh session, and the
/// actor re-reads the record when the agent can load it.
pub(super) fn acp_continuity(model: &dyn ModelReservation) -> Continuity {
    let Some(admitted) = model.acp() else { return Continuity::Fresh };
    match admitted.session.as_ref().and_then(|scope| scope.prepare(&admitted.user_data).ok()).and_then(|prepared| prepared.session_id) {
        Some(session_id) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The conversation's ZCode session, stored in the task's own home when the
/// reservation was admitted (`prepareCodevalancheZCodeSession`).
pub(super) fn zcode_continuity(model: &dyn ModelReservation) -> Continuity {
    match model.zcode().and_then(|admitted| admitted.session_id.clone()) {
        Some(session_id) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The conversation's Pi session, recorded in the task's own session namespace
/// when the reservation was admitted (`prepareCodevalancheDedicatedSession`).
pub(super) fn pi_continuity(model: &dyn ModelReservation) -> Continuity {
    match model.pi().and_then(|admitted| admitted.stored_session.clone()) {
        Some((session_id, _)) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The conversation's Muse session, recorded in the task's own session namespace
/// when the reservation was admitted (`prepareCodevalancheDedicatedSession`).
pub(super) fn muse_continuity(model: &dyn ModelReservation) -> Continuity {
    match model.muse().and_then(|admitted| admitted.stored_session.clone()) {
        Some(session_id) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The conversation's OpenCode session, recorded in the task's own session namespace
/// when the reservation was admitted (`prepareCodevalancheDedicatedSession`).
pub(super) fn opencode_continuity(model: &dyn ModelReservation) -> Continuity {
    match model.opencode().and_then(|admitted| admitted.stored_session.clone()) {
        Some(session_id) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
