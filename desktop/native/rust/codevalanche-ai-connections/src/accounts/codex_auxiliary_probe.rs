#![cfg(test)]
// Compiled only for tests (`#[cfg(test)] mod auxiliary_probe` in account_process.rs); said here too, so the gates read it as test code.
use std::{
    cell::RefCell,
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

#[derive(Default)]
pub(crate) struct Timing {
    pub scans: usize,
    pub scan_time: Duration,
    pub before_child: Option<Duration>,
    pub child_exchange: Option<Duration>,
}

struct Probe {
    started: Instant,
    timing: Timing,
    rotation: Option<(PathBuf, PathBuf)>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(crate) fn measure<T>(
    rotation: Option<(PathBuf, PathBuf)>,
    run: impl FnOnce() -> T,
) -> (T, Timing) {
    ACTIVE.with_borrow_mut(|active| {
        assert!(active.is_none());
        *active = Some(Probe {
            started: Instant::now(),
            timing: Timing::default(),
            rotation,
        });
    });
    let outcome = run();
    let probe = ACTIVE.with_borrow_mut(|active| active.take().unwrap());
    assert!(probe.rotation.is_none(), "expected cache entry was not visited");
    (outcome, probe.timing)
}

pub(super) struct Scan(Option<Instant>);

impl Scan {
    pub(super) fn start() -> Self {
        Self(ACTIVE.with_borrow(|active| active.as_ref().map(|_| Instant::now())))
    }
}

impl Drop for Scan {
    fn drop(&mut self) {
        if let Some(started) = self.0 {
            ACTIVE.with_borrow_mut(|active| {
                let timing = &mut active.as_mut().unwrap().timing;
                timing.scans += 1;
                timing.scan_time += started.elapsed();
            });
        }
    }
}

pub(in crate::accounts) fn before_entry_stat(path: &Path) {
    ACTIVE.with_borrow_mut(|active| {
        if let Some(probe) = active {
            if probe.rotation.as_ref().is_some_and(|(old, _)| old == path) {
                let (old, new) = probe.rotation.take().unwrap();
                codevalanche_fs_atomic::atomic::move_entry(&old, &new).unwrap();
            }
        }
    });
}

pub(super) fn record_child_exchange(elapsed: Duration) {
    ACTIVE.with_borrow_mut(|active| {
        if let Some(probe) = active {
            probe.timing.child_exchange = Some(elapsed);
        }
    });
}

pub(super) fn record_child_start() {
    ACTIVE.with_borrow_mut(|active| {
        if let Some(probe) = active {
            probe.timing.before_child = Some(probe.started.elapsed());
        }
    });
}
