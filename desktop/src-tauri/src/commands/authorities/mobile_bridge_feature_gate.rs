//! The phone companion preview flag's two transitions for the mobile bridge
//! (see `crate::feature_flags`). Split out of `mobile_bridge.rs` only for size.

use super::*;

/// The phone companion flag went OFF: take the transport down, persist nothing.
///
/// Like [`disable_transport`] in every step that tears down (trial cancelled,
/// generation bumped before the slot moves, host killed) and unlike it in the
/// one that matters: the owner's decision on disk is left exactly as it was, so
/// the flag coming back brings remote access back. A trial in progress is not
/// carried over (the stored trial marker already keeps the next launch inert).
pub(super) fn suspend_for_feature_gate(core: &Arc<BridgeCore>) {
    if let Ok(mut held) = core.temporary_activation.lock() {
        *held = None;
    }
    if core.access_enabled.swap(false, Ordering::SeqCst) {
        core.suspended_by_feature_gate.store(true, Ordering::SeqCst);
    }
    let previous = {
        let Ok(mut slot) = core.slot.lock() else { return };
        if matches!(&*slot, Slot::Stopped { .. } | Slot::Disabled) {
            return;
        }
        core.start_generation.fetch_add(1, Ordering::SeqCst);
        Some(std::mem::replace(&mut *slot, Slot::Disabled))
    };
    core.reset_bound_host();
    core.kill_active_host();
    if let Some(Slot::Ready(mut published)) = previous {
        published.host.shutdown();
    }
    if let Ok(mut after) = core.restart_after.lock() {
        *after = None;
    }
    crate::logging::info(
        "mobile bridge suspended: phone companion feature is off",
        Some(json!({ "reason": crate::feature_flags::FEATURE_DISABLED_ERROR })),
    );
}

/// The phone companion flag came back ON: restore a DURABLE standing decision.
///
/// Only a durable decision returns (a trial does not survive a suspension, just
/// as it does not survive a restart), and it returns through the same start
/// path and supervisor as an explicit enable.
pub(super) fn resume_after_feature_gate(core: &Arc<BridgeCore>) {
    if core.stopping.load(Ordering::SeqCst) || !read_access_enabled(&core.settings_path) {
        return;
    }
    core.access_enabled.store(true, Ordering::SeqCst);
    let start = {
        let Ok(mut slot) = core.slot.lock() else { return };
        match &*slot {
            Slot::Disabled | Slot::Blocked { .. } => {
                let lease = core.open_attempt();
                *slot = Slot::Starting;
                Some(lease)
            }
            _ => None,
        }
    };
    if let Some(lease) = start {
        spawn_start(core, StartOrigin::Enable, lease);
    }
    spawn_supervisor(core);
}
