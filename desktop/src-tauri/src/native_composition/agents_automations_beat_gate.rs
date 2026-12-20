//! When a scheduler beat leaves the automations alone (split out of `agents_automations.rs`, by move only).
use super::{domain, COALESCE_WINDOW_MS};

/// `readCodevalancheDesktopSchedulerIdentityRefusal`.
pub fn identity_refusal(values: &std::collections::BTreeMap<String, String>) -> Option<&'static str> {
    if values.get("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH").map(String::as_str) == Some("1") {
        return Some("identity_accounts_mode_unsupported");
    }
    if !crate::native_composition::agents_upkeep::scheduler_identity(values) {
        return Some("identity_not_configured");
    }
    None
}

/// Why a beat leaves the automations alone, in Node's order: the coalescing
/// window (a tick from any driver under 45 s ago), the identity refusal,
/// then the boot window.
pub fn beat_skip(last_tick_at: Option<&str>, now_ms: i64, refusal: Option<&str>, in_startup_window: bool) -> Option<&'static str> {
    let since = last_tick_at.and_then(|at| domain::millis(at).ok()).map(|at| (now_ms - at).max(0));
    if since.is_some_and(|since| since < COALESCE_WINDOW_MS) {
        return Some("coalesced");
    }
    if refusal.is_some() {
        return Some("identity_refused");
    }
    if in_startup_window {
        return Some("boot_window");
    }
    None
}
