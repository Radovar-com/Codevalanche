//! One native owner for manual cleanup, its report, and scheduled cleanup.

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const HOOK_DELAY_MS: u64 = 5_000;
const FIRST_RUN_MS: u64 = 45_000;
const CEILING_MS: u64 = 120_000;
const INTERVAL_MS: u64 = 6 * 60 * 60 * 1_000;
const BUSY_RETRY_MS: u64 = 5 * 60 * 1_000;

/// The shell supplies current native observations, including the verified
/// remote kill switch. Reading these must not invoke a sidecar.
pub trait CleanupSignals: Send + Sync + 'static {
    fn enabled(&self) -> bool;
    fn interactive(&self) -> bool;
    fn requests_in_flight(&self) -> u64;
}

#[derive(Debug, PartialEq, Eq)]
pub enum ScheduleDecision {
    WaitUntil(u64),
    Run,
}

pub struct CleanupSchedule {
    due: u64,
    ceiling: u64,
    waiting_for_studio: bool,
}
impl CleanupSchedule {
    pub fn after_boot(boot_ms: u64) -> Self {
        Self {
            due: boot_ms.saturating_add(HOOK_DELAY_MS + FIRST_RUN_MS),
            ceiling: boot_ms.saturating_add(HOOK_DELAY_MS + CEILING_MS),
            waiting_for_studio: true,
        }
    }
    pub fn poll(&mut self, now_ms: u64, interactive: bool, requests: u64) -> ScheduleDecision {
        if now_ms < self.due {
            return ScheduleDecision::WaitUntil(self.due);
        }
        if self.waiting_for_studio && !interactive && now_ms < self.ceiling {
            return ScheduleDecision::WaitUntil(self.ceiling);
        }
        self.waiting_for_studio = false;
        if requests > 0 {
            self.due = now_ms.saturating_add(BUSY_RETRY_MS);
            return ScheduleDecision::WaitUntil(self.due);
        }
        ScheduleDecision::Run
    }
    pub fn finished(&mut self, now_ms: u64) {
        self.due = now_ms.saturating_add(INTERVAL_MS);
    }
}

pub struct CleanupService {
    root: PathBuf,
    signals: Arc<dyn CleanupSignals>,
    running: AtomicBool,
    scheduled: AtomicBool,
    last: Mutex<Option<Value>>,
}

impl CleanupService {
    pub fn new(root: PathBuf, signals: Arc<dyn CleanupSignals>) -> Result<Self, &'static str> {
        if !root.is_absolute() {
            return Err("disk_cleanup_root_unavailable");
        }
        Ok(Self {
            root,
            signals,
            running: AtomicBool::new(false),
            scheduled: AtomicBool::new(false),
            last: Mutex::new(None),
        })
    }
    /// The live gate the manual route reports as `enabled`.
    pub fn enabled(&self) -> bool {
        self.signals.enabled()
    }
    /// The usage the manual route shows: the same core as a run, in dry-run
    /// mode and outside the running latch, as Node's GET measures it.
    pub fn usage(&self, now_ms: i64) -> Option<Value> {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            codevalanche_native_host::desktop_disk_cleanup::execute(
                &json!({"root":self.root,"nowMs":now_ms,"dryRun":true}),
            )
        }))
        .ok()
    }
    pub fn last_report(&self) -> Option<Value> {
        self.last.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    pub fn run_now(&self, now_ms: i64) -> Option<Value> {
        if !self.signals.enabled()
            || self
                .running
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
        {
            return None;
        }
        struct Running<'a>(&'a AtomicBool);
        impl Drop for Running<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        let _running = Running(&self.running);
        let report = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            codevalanche_native_host::desktop_disk_cleanup::execute(
                &json!({"root":self.root,"nowMs":now_ms,"dryRun":false}),
            )
        }))
        .ok()?;
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(report.clone());
        Some(report)
    }
    /// The returned guard belongs to the shell lifecycle. Dropping it wakes and
    /// joins the worker; no timer or background process survives the shell.
    pub fn start(self: &Arc<Self>) -> Result<CleanupWorker, &'static str> {
        if !self.signals.enabled() {
            return Err("disabled");
        }
        if self
            .scheduled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err("already-scheduled");
        }
        let stop = Arc::new((Mutex::new(false), Condvar::new()));
        let thread_stop = stop.clone();
        let owner = self.clone();
        let join = std::thread::Builder::new()
            .name("desktop-disk-cleanup".into())
            .spawn(move || {
                let clock = Instant::now();
                let mut schedule = CleanupSchedule::after_boot(0);
                loop {
                    let now = clock.elapsed().as_millis().min(u64::MAX as u128) as u64;
                    let decision = schedule.poll(
                        now,
                        owner.signals.interactive(),
                        owner.signals.requests_in_flight(),
                    );
                    let delay = match decision {
                        ScheduleDecision::Run => {
                            let wall_now = SystemTime::now()
                                .duration_since(UNIX_EPOCH)
                                .unwrap_or_default()
                                .as_millis()
                                .min(i64::MAX as u128)
                                as i64;
                            owner.run_now(wall_now);
                            schedule
                                .finished(clock.elapsed().as_millis().min(u64::MAX as u128) as u64);
                            Duration::ZERO
                        }
                        ScheduleDecision::WaitUntil(due) => {
                            let delay = due.saturating_sub(now);
                            Duration::from_millis(
                                if schedule.waiting_for_studio
                                    && now >= HOOK_DELAY_MS + FIRST_RUN_MS
                                {
                                    delay.min(250)
                                } else {
                                    delay
                                },
                            )
                        }
                    };
                    let (mutex, wake) = &*thread_stop;
                    let guard = mutex.lock().unwrap_or_else(|e| e.into_inner());
                    if *guard {
                        break;
                    }
                    let (guard, _) = wake
                        .wait_timeout(guard, delay)
                        .unwrap_or_else(|e| e.into_inner());
                    if *guard {
                        break;
                    }
                }
            })
            .map_err(|_| {
                self.scheduled.store(false, Ordering::Release);
                "disk_cleanup_worker_unavailable"
            })?;
        Ok(CleanupWorker {
            stop,
            join: Some(join),
        })
    }
}

pub struct CleanupWorker {
    stop: Arc<(Mutex<bool>, Condvar)>,
    join: Option<JoinHandle<()>>,
}
impl Drop for CleanupWorker {
    fn drop(&mut self) {
        let (mutex, wake) = &*self.stop;
        *mutex.lock().unwrap_or_else(|e| e.into_inner()) = true;
        wake.notify_all();
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}
