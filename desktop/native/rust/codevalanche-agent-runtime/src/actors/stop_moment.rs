//! Tests only (debug builds): a Stop that arrives right after a chosen reading of it.
//!
//! An actor asks several times a round whether Stop was pressed. The reading a test names
//! answers what it saw, but only once the Stop behind it is in, so that a race of a few
//! instructions happens every time.
use std::{
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::{Duration, Instant},
};

const LIMIT: Duration = Duration::from_secs(5);
#[derive(Default)]
pub(super) struct StopMoment {
    left: AtomicUsize,
    made: AtomicBool,
}
fn within_limit(come: impl Fn() -> bool) -> bool {
    let until = Instant::now() + LIMIT;
    while !come() {
        if Instant::now() >= until { return false; }
        std::thread::yield_now();
    }
    true
}
impl StopMoment {
    /// Waits for the `reading`-th reading from now on, counted from 1; it answers after the Stop.
    pub(super) fn wait_for(&self, reading: usize) -> bool {
        self.made.store(false, Ordering::Release);
        self.left.store(reading, Ordering::Release);
        within_limit(|| self.made.load(Ordering::Acquire))
    }
    pub(super) fn read(&self, stop: &AtomicBool) -> bool {
        let seen = stop.load(Ordering::Acquire);
        let left = self.left.try_update(Ordering::AcqRel, Ordering::Acquire, |left| left.checked_sub(1));
        if left == Ok(1) {
            self.made.store(true, Ordering::Release);
            within_limit(|| stop.load(Ordering::Acquire));
        }
        seen
    }
}
