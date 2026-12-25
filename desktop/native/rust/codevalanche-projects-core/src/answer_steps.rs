//! How long each step of one answer took, for the shell's slow-answer line.
//!
//! 28 Nov 2026: a project deletion held the app for 54 s and `main.log` said
//! only the total, so nobody could tell which step held it. A route times its
//! steps with [`Laps`]; `codevalanche_projects::http::dispatch` collects them into
//! [`STEPS_HEADER`], which the shell writes into `proxy_answer_slow` and
//! removes before the answer leaves. Step names are fixed words: never a
//! path, an id or a user's text.
use std::cell::RefCell;
use std::time::Instant;

/// See the module comment.
pub const STEPS_HEADER: &str = "x-codevalanche-steps";

thread_local! {
    static STEPS: RefCell<Option<Vec<(&'static str, u64)>>> = const { RefCell::new(None) };
}

/// Starts collecting for the answer this thread is about to compute.
pub fn begin() {
    STEPS.with(|steps| *steps.borrow_mut() = Some(Vec::new()));
}

/// The steps recorded since [`begin`], as `name:ms` joined by commas, or
/// `None` when the route timed none. Collecting stops.
pub fn finish() -> Option<String> {
    let steps = STEPS.with(|steps| steps.borrow_mut().take())?;
    (!steps.is_empty()).then(|| {
        steps.iter().map(|(name, ms)| format!("{name}:{ms}")).collect::<Vec<_>>().join(",")
    })
}

/// A route's stopwatch: each [`Laps::lap`] records the time since the last.
pub struct Laps(Instant);
impl Laps {
    pub fn start() -> Self {
        Self(Instant::now())
    }
    pub fn lap(&mut self, name: &'static str) {
        let now = Instant::now();
        let ms = now.duration_since(self.0).as_millis() as u64;
        self.0 = now;
        STEPS.with(|steps| {
            if let Some(steps) = steps.borrow_mut().as_mut() {
                steps.push((name, ms));
            }
        });
    }
}

/// Takes `lock`, recording the wait for it as the step `name`.
pub fn lock_timed<'a, T>(lock: &'a std::sync::Mutex<T>, name: &'static str) -> std::sync::LockResult<std::sync::MutexGuard<'a, T>> {
    let mut laps = Laps::start();
    let guard = lock.lock();
    laps.lap(name);
    guard
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn laps_are_kept_only_while_an_answer_collects_them() {
        Laps::start().lap("before");
        begin();
        let mut laps = Laps::start();
        laps.lap("first");
        laps.lap("second");
        let line = finish().expect("two steps");
        assert!(line.starts_with("first:") && line.contains(",second:"), "{line}");
        assert_eq!(finish(), None, "collecting stopped");
        begin();
        assert_eq!(finish(), None, "a route that timed nothing adds nothing");
        begin();
        let lock = std::sync::Mutex::new(());
        drop(lock_timed(&lock, "lock").expect("free lock"));
        assert!(finish().expect("the wait is a step").starts_with("lock:"));
    }
}
