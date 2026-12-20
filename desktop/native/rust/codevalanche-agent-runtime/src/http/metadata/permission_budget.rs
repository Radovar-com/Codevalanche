//! The permission discovery's budgets (Ș5 FINAL-10, 28 Nov 2026).
//!
//! Handed the request's 15 s, the Codex or Claude CLI was cut off 123 times on
//! Maintainer's PC: time spent before it (resolving the binding, waiting behind
//! another probe) and a page that stopped waiting ended it before it answered,
//! and nothing was kept for the next try. A probe now has [`PROBE_BUDGET`] from
//! its own start, and its answer is cached even when its caller left.
use crate::{AgentError, AgentResult};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// What one permission probe (a CLI start and its answers) may take, counted
/// from its own start.
pub(super) const PROBE_BUDGET: Duration = Duration::from_secs(15);

pub(super) fn check_budget(cancelled: &AtomicBool, deadline: Instant) -> AgentResult<()> {
    if cancelled.load(Ordering::SeqCst) || Instant::now() >= deadline {
        Err(AgentError::new(
            503,
            "permission_discovery_cancelled",
            "permission_discovery_cancelled",
        ))
    } else {
        Ok(())
    }
}
