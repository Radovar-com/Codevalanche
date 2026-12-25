//! Where a new Codex failed its trial start, for the log on this computer: the
//! person and the caller get one answer for every step.
use codevalanche_process_supervisor::bounded_probe::ProbeError;
use std::time::{Duration, Instant};

/// For every program start and answer of the trial together.
pub(super) const LIMIT: Duration = Duration::from_secs(30);

pub use codevalanche_ai_transport::CodexTrialFailure;

pub(super) struct Trial {
    limit: Duration,
    step: &'static str,
    step_at: Instant,
    begun: Instant,
}
impl Trial {
    pub(super) fn new(limit: Duration) -> Self {
        let now = Instant::now();
        Self { limit, step: "prepare", step_at: now, begun: now }
    }
    /// The first program is about to start: the limit counts from here.
    pub(super) fn start(&mut self, step: &'static str) {
        self.next(step);
        self.begun = self.step_at;
    }
    pub(super) fn next(&mut self, step: &'static str) {
        self.step = step;
        self.step_at = Instant::now();
    }
    pub(super) fn remaining(&self) -> Duration {
        self.limit.saturating_sub(self.begun.elapsed())
    }
    pub(super) fn failure(&self, code: String) -> CodexTrialFailure {
        let ms = |time: Duration| time.as_millis() as u64;
        CodexTrialFailure { step: self.step, code, step_ms: ms(self.step_at.elapsed()), trial_ms: ms(self.begun.elapsed()), limit_ms: ms(self.limit) }
    }
}

pub(super) fn ran_out_of_time(code: &str) -> bool {
    matches!(code, "timed_out" | "codex_metadata_timeout")
}

pub(super) fn probe_code(error: ProbeError) -> &'static str {
    match error {
        ProbeError::Unsupported => "unsupported",
        ProbeError::Containment => "containment_failed",
        ProbeError::Spawn => "spawn_failed",
        ProbeError::Io => "io_failed",
        ProbeError::TimedOut => "timed_out",
        ProbeError::Cancelled => "cancelled",
        ProbeError::OutputLimit => "output_too_large",
    }
}

#[cfg(all(test, unix))]
#[path = "codex_trial_tests.rs"]
mod tests;
