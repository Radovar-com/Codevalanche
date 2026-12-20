//! One cancellation owner and one budget for a boot attempt.
//!
//! Ș5, 28 Nov 2026 (decided with the Coordinator): the budget is `idle` without
//! progress, not one absolute total. Each phase that starts for the first time
//! is progress and renews it, so a slow but moving boot (a profile on a slow
//! disk) is not killed as if it were hung; a phase that waits without moving
//! still ends at `idle`. A cap of three times `idle` from the start ends even a
//! boot that keeps moving, so the automatic return to the previous version
//! still sees a failed start. Time inside a step that cannot be checked
//! (opening the agents' journal) is moved past with `extended_by`.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How many `idle` budgets a boot may take in all, however much it moves.
const CAP_FACTOR: u32 = 3;

#[derive(Clone, Debug)]
pub struct BootPreparationScope {
    pub cancel: Arc<AtomicBool>,
    clock: Arc<Clock>,
}

#[derive(Debug)]
struct Clock {
    started: Instant,
    idle: Duration,
    /// Microseconds from `started` to the last progress and to the cap; both
    /// shift with `extended_by`.
    progress_us: AtomicU64,
    cap_us: AtomicU64,
    phases: Mutex<BTreeSet<String>>,
}

fn micros(duration: Duration) -> u64 {
    u64::try_from(duration.as_micros()).unwrap_or(u64::MAX)
}

impl BootPreparationScope {
    /// Call once before preparations. A restart must construct a fresh scope.
    pub fn new(idle: Duration) -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            clock: Arc::new(Clock {
                started: Instant::now(),
                idle,
                progress_us: AtomicU64::new(0),
                cap_us: AtomicU64::new(micros(idle.saturating_mul(CAP_FACTOR))),
                phases: Mutex::new(BTreeSet::new()),
            }),
        }
    }

    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::Release);
    }

    /// When the attempt ends if nothing moves from now on: the last progress
    /// plus `idle`, never past the cap. Later progress can move it later, so a
    /// copy taken now is a conservative bound.
    pub fn deadline(&self) -> Instant {
        let clock = &self.clock;
        let progress = Duration::from_micros(clock.progress_us.load(Ordering::Acquire));
        let cap = Duration::from_micros(clock.cap_us.load(Ordering::Acquire));
        let at = progress.saturating_add(clock.idle).min(cap);
        clock.started.checked_add(at).unwrap_or(clock.started)
    }

    /// Moves the deadline and the cap by `spent`, for every clone: for a step
    /// that cannot be cut short and is real work, not a hang, such as reading
    /// the agents' journal from a slow disk (231 s on a cold copy on D:). A hung
    /// step blocks the attempt whatever the budget says.
    pub fn extended_by(&self, spent: Duration) {
        let spent = micros(spent);
        let add = |v: u64| Some(v.saturating_add(spent));
        let _ = self.clock.progress_us.fetch_update(Ordering::AcqRel, Ordering::Acquire, add);
        let _ = self.clock.cap_us.fetch_update(Ordering::AcqRel, Ordering::Acquire, add);
    }

    /// The time left in `phase`. The first call for a phase name is progress:
    /// the earlier phases finished, so the budget starts again from now (up to
    /// the cap). Repeated calls in the same phase (a poll) do not renew it, and
    /// an attempt that already ran out stays out.
    pub fn remaining(&self, phase: &str) -> Result<Duration, String> {
        if self.cancel.load(Ordering::Acquire) {
            return Err(format!("boot_preparation_cancelled:{phase}"));
        }
        let remaining = self.deadline().saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("boot_preparation_timed_out:{phase}"));
        }
        let first = self
            .clock
            .phases
            .lock()
            .map(|mut seen| seen.insert(phase.to_owned()))
            .unwrap_or(false);
        if first {
            let now = micros(self.clock.started.elapsed());
            self.clock.progress_us.fetch_max(now, Ordering::AcqRel);
            return Ok(self.deadline().saturating_duration_since(Instant::now()));
        }
        Ok(remaining)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_reaches_captured_attempt_but_not_a_restart() {
        let old = BootPreparationScope::new(Duration::from_secs(1));
        let captured = old.clone();
        let restart = BootPreparationScope::new(Duration::from_secs(1));
        old.cancel();
        assert_eq!(
            captured.remaining("node"),
            Err("boot_preparation_cancelled:node".into())
        );
        assert!(restart.remaining("node").is_ok());
        assert!(!Arc::ptr_eq(&old.cancel, &restart.cancel));
    }

    // These two replace `later_phase_uses_the_same_deadline_without_a_new_budget`
    // (one absolute 60 s): a boot that keeps moving starts, a hung one stops.
    #[test]
    fn a_slow_boot_that_keeps_moving_through_its_phases_starts() {
        let scope = BootPreparationScope::new(Duration::from_millis(120));
        let captured = scope.clone();
        // A new phase every 90 ms: 270 ms in all, more than twice one idle
        // budget, but never 120 ms without moving (the cap is 360 ms).
        for phase in ["resolve_app_root", "prewarm_start", "native_runtime_start"] {
            assert!(scope.remaining(phase).is_ok(), "{phase} refused");
            std::thread::sleep(Duration::from_millis(90));
        }
        assert!(captured.remaining("proxy_attach").is_ok());
        assert_eq!(captured.deadline(), scope.deadline());
    }

    #[test]
    fn a_phase_that_does_not_move_stops_at_the_idle_budget_and_a_poll_does_not_renew_it() {
        let scope = BootPreparationScope::new(Duration::from_millis(80));
        assert!(scope.remaining("readiness").is_ok());
        let started = Instant::now();
        while scope.remaining("readiness").is_ok() {
            std::thread::sleep(Duration::from_millis(5));
            assert!(started.elapsed() < Duration::from_secs(2), "a poll renewed the budget");
        }
        assert!(started.elapsed() >= Duration::from_millis(60));
        assert_eq!(
            scope.remaining("readiness"),
            Err("boot_preparation_timed_out:readiness".into())
        );
        // A late new phase does not revive an attempt that already ran out.
        assert_eq!(
            scope.remaining("native_runtime_start"),
            Err("boot_preparation_timed_out:native_runtime_start".into())
        );
    }

    #[test]
    fn the_cap_ends_even_a_boot_that_keeps_moving() {
        let scope = BootPreparationScope::new(Duration::from_millis(60));
        let started = Instant::now();
        let mut phase = 0u32;
        while scope.remaining(&format!("phase_{phase}")).is_ok() {
            phase += 1;
            std::thread::sleep(Duration::from_millis(20));
            assert!(started.elapsed() < Duration::from_secs(2), "the cap did not hold");
        }
        assert!(started.elapsed() >= Duration::from_millis(170));
    }

    #[test]
    fn a_slow_uncancellable_step_does_not_spend_the_later_phases_budget() {
        let without = BootPreparationScope::new(Duration::from_millis(40));
        let with = BootPreparationScope::new(Duration::from_millis(40));
        assert!(without.remaining("window_prepare").is_ok());
        assert!(with.remaining("window_prepare").is_ok());
        let step = Instant::now();
        std::thread::sleep(Duration::from_millis(200)); // past idle and cap
        assert!(without.remaining("native_runtime_start").is_err());
        with.clone().extended_by(step.elapsed());
        assert!(with.remaining("native_runtime_start").unwrap() > Duration::from_millis(10));
        with.cancel();
        assert_eq!(
            with.remaining("native_runtime_start"),
            Err("boot_preparation_cancelled:native_runtime_start".into())
        );
    }
}
