//! What one verification run works on.
use super::*;

/// What one verification run works on.
#[derive(Debug, Clone)]
pub(super) struct Ctx {
    pub(super) agent: Agent,
    pub(super) turn_no: Option<u64>,
    pub(super) run_id: Option<String>,
    pub(super) rev: u64,
    pub(super) covers: String,
    pub(super) note: String,
    pub(super) tests: Option<u64>,
    pub(super) check: CheckArg,
    /// The approved entry of `checks` used (command, recompute).
    pub(super) entry: Option<Value>,
    pub(super) round: u64,
    /// The agent's newest turn when the check started (a later one makes
    /// the result stale; one already there when it started does not).
    pub(super) seen_turn: Option<u64>,
    pub(super) report: Option<Value>,
    pub(super) failed_agent_test: bool,
    pub(super) observed_work: Option<Value>,
}
