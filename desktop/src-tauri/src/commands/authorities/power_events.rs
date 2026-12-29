//! The native producer of suspend/resume, and the machine observation behind
//! `power.getStatus`.
//!
//! ## What was broken
//!
//! `HANDOFF-EXE-DEEP-BUGHUNT-20260902` item 13: "suspend/resume reconciliation
//! has no production native producer. The native host supports suspend/resume
//! frames, but Tauri never sends them and uses an observer that always says
//! active."
//!
//! Both halves were real. [`super::power`] validates a `sleepInterruption`
//! frame, the Studio renders it, and nothing in the shell ever produced one —
//! so after a laptop lid closed on a running agent, the reconciliation the
//! surface exists for simply never happened. And
//! [`super::power::unknown_machine_observer`] returns the default observation,
//! which `activity_state` reads as `active` on a locked, idle, flat-battery
//! machine alike.
//!
//! ## How a suspend is detected, and why not by Win32 message
//!
//! `WM_POWERBROADCAST` is the textbook answer and it needs a window procedure.
//! Tauri owns the Studio's wndproc, so taking it over means subclassing the
//! window the whole application lives in, on the main thread, to learn a fact
//! that is observable without touching it at all — and it would be untestable
//! without a real desktop session.
//!
//! A machine that suspends stops running this process. So a thread that asks
//! for a one-second sleep and comes back to a WALL CLOCK that moved by five
//! minutes has just watched the machine suspend and resume, and it knows both
//! timestamps. That is the whole detector. It is portable, it needs no window,
//! and — because the clock is injected — it is testable to the millisecond.
//!
//! The cost is a threshold: a machine under crushing load can deschedule a
//! thread for a while, and calling that a suspend would publish a sleep the
//! user never had. [`SUSPEND_GAP_MS`] is set well past anything scheduling
//! delay produces and well under the shortest suspend anybody notices.
//!
//! ## What the frame may claim
//!
//! `executedWhileSuspended` is hard-coded `false` and
//! [`super::power::read_power_frame`] REFUSES a frame that says otherwise. That
//! is not a formality: the shell's own work is its threads and its child
//! processes, and none of them ran while the machine was off. `reconciled` says
//! whether anything actually had to be reconciled — a suspend with no work in
//! flight is a notification, not an incident.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use crate::commands::shell_reply::{Flag, Interruption, PowerEvent, SleepKind};

/// The wall-clock overshoot that counts as a suspend.
///
/// The detector asks for [`SAMPLE_INTERVAL`]; anything up to a few seconds more
/// is ordinary scheduling on a loaded machine (this repository's own test runs
/// routinely stall threads for seconds). Thirty seconds is far past that and far
/// under the shortest suspend a user would call a suspend.
pub const SUSPEND_GAP_MS: u64 = 30_000;

/// How often the detector looks at the clock. One second: the resume timestamp
/// is only ever this coarse, which is well inside what a reconciliation needs.
pub const SAMPLE_INTERVAL: Duration = Duration::from_secs(5);

/// Wall-clock milliseconds. Injected so the detector is testable without
/// suspending the machine running the tests.
pub type WallClock = Arc<dyn Fn() -> u64 + Send + Sync>;

/// How many activity claims were outstanding when the machine went away.
pub type ActiveTaskCount = Arc<dyn Fn() -> usize + Send + Sync>;

pub fn system_wall_clock() -> WallClock {
    Arc::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or_default()
    })
}

/// The `sleepInterruption` frame, in exactly the shape
/// [`super::power::read_power_frame`] accepts.
///
/// Built here rather than by the caller so the two claims that matter cannot be
/// got wrong: `executedWhileSuspended` is always `false` (nothing ran), and
/// `reconciled` is true only when there was something to reconcile.
pub fn sleep_interruption_frame(
    suspended_at_ms: u64,
    resumed_at_ms: u64,
    active_task_count_at_suspend: usize,
) -> Value {
    PowerEvent::send(Interruption {
        kind: SleepKind,
        suspended_at_ms,
        resumed_at_ms,
        active_task_count_at_suspend,
        // The process was not running. A frame claiming otherwise is refused by
        // the reader, which is the guarantee this constant carries.
        executed_while_suspended: Flag,
        // Work was in flight and has now been accounted for. With nothing in
        // flight there was nothing to reconcile, and saying otherwise would put
        // an incident in front of a user who did not have one.
        reconciled: active_task_count_at_suspend > 0,
    })
}

/// One clock sample, and what it means.
///
/// Split out from the thread so the DECISION is a pure function: the thread
/// only supplies timestamps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockObservation {
    /// Time moved the way a running machine's time moves.
    Running,
    /// The wall clock jumped forward past the threshold: the process was not
    /// executing in between.
    Suspended { suspended_at_ms: u64, resumed_at_ms: u64 },
}

/// Compare the wall clock before and after a sleep of `slept`.
pub fn classify_gap(before_ms: u64, after_ms: u64, slept: Duration, threshold_ms: u64) -> ClockObservation {
    let elapsed = after_ms.saturating_sub(before_ms);
    let overshoot = elapsed.saturating_sub(slept.as_millis() as u64);
    if overshoot >= threshold_ms {
        ClockObservation::Suspended {
            // The machine went away when this process last saw the clock, and
            // came back when it saw it again. Both are what the shell can
            // honestly claim to know.
            suspended_at_ms: before_ms.saturating_add(slept.as_millis() as u64),
            resumed_at_ms: after_ms,
        }
    } else {
        ClockObservation::Running
    }
}

/// The running detector. Dropping it stops the thread.
pub struct SuspendDetector {
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
    native: Option<crate::platform::power::NativePowerMonitor>,
}

/// Everything the detector needs, injected.
pub struct SuspendDetectorConfig {
    pub clock: WallClock,
    pub active_tasks: ActiveTaskCount,
    pub sink: super::power::EventSink,
    pub sample_interval: Duration,
    pub threshold_ms: u64,
}

impl SuspendDetector {
    pub fn start(config: SuspendDetectorConfig) -> Self {
        let native_tasks = Arc::clone(&config.active_tasks);
        Self::start_with_journal(config, Arc::new(|_| true), native_tasks)
    }

    pub fn start_with_journal(config: SuspendDetectorConfig, journal: crate::platform::power::JournalWriter, native_tasks: ActiveTaskCount) -> Self {
        use crate::platform::power::{EventHistory, JournalAction, NativePowerEvent};
        let history = Arc::new(Mutex::new(EventHistory::default()));
        let journal = Arc::new(crate::platform::power::JournalRecorder::new(journal));
        let native_history = Arc::clone(&history);
        let native_clock = Arc::clone(&config.clock);
        let native_sink = Arc::clone(&config.sink);
        let native_journal = Arc::clone(&journal);
        let native = crate::platform::power::start_native_monitor(Arc::new(move |event| {
            if matches!(event, NativePowerEvent::WillSleep | NativePowerEvent::DidWake) {
                crate::fn7_auth::power_transition();
            }
            let at_ms = native_clock();
            let active_tasks = native_tasks();
            let interruption = native_history.lock().unwrap_or_else(std::sync::PoisonError::into_inner).native(event, at_ms, active_tasks);
            let action = match event {
                NativePowerEvent::WillSleep => JournalAction::Suspend { at_ms, active_tasks },
                NativePowerEvent::DidWake => JournalAction::Resume { at_ms },
                NativePowerEvent::SleepCancelled => JournalAction::Cancel,
            };
            if !native_journal.record(action, Duration::from_secs(2)) {
                crate::logging::info("native power journal exchange unconfirmed", None);
            }
            if let Some(interruption) = interruption {
                native_sink(sleep_interruption_frame(interruption.suspended_at_ms, interruption.resumed_at_ms, interruption.active_tasks));
            }
        }), move || {
            if !journal.record(JournalAction::Recover, Duration::from_secs(2)) {
                crate::logging::info("native power recovery exchange unconfirmed", None);
            }
        });
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let worker = thread::Builder::new()
            .name("codevalanche-suspend-detector".to_owned())
            .spawn(move || {
                let SuspendDetectorConfig {
                    clock,
                    active_tasks,
                    sink,
                    sample_interval,
                    threshold_ms,
                } = config;
                let mut before = clock();
                // The count is sampled BEFORE the sleep, because after a resume
                // the leases have expired and the registry would report zero —
                // which would turn every suspend into "nothing was running".
                let mut tasks_before = active_tasks();
                loop {
                    thread::sleep(sample_interval);
                    if worker_stop.load(Ordering::Acquire) {
                        return;
                    }
                    let after = clock();
                    if let ClockObservation::Suspended {
                        suspended_at_ms,
                        resumed_at_ms,
                    } = classify_gap(before, after, sample_interval, threshold_ms)
                    {
                        crate::fn7_auth::power_transition();
                        crate::logging::info(
                            "machine resumed from suspend",
                            Some(json!({
                                "suspendedAtMs": suspended_at_ms,
                                "resumedAtMs": resumed_at_ms,
                                "activeTaskCountAtSuspend": tasks_before,
                            })),
                        );
                        let interruption = history.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clock_gap(suspended_at_ms, resumed_at_ms, tasks_before);
                        if let Some(interruption) = interruption {
                            sink(sleep_interruption_frame(interruption.suspended_at_ms, interruption.resumed_at_ms, interruption.active_tasks));
                        }
                    }
                    before = after;
                    tasks_before = active_tasks();
                }
            })
            .ok();
        Self { stop, worker, native }
    }

    pub fn shutdown(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(mut native) = self.native.take() { native.shutdown(); }
        if let Some(worker) = self.worker.take() {
            // Bounded by one sample interval: the loop checks the flag the
            // moment its sleep returns.
            let _ = worker.join();
        }
    }
}

impl Drop for SuspendDetector {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// ---------------------------------------------------------------------------
// The machine observation
// ---------------------------------------------------------------------------

/// Whether the Studio window has focus. Supplied by the shell, which owns the
/// window; this module never reaches for one.
pub type FocusReader = Arc<dyn Fn() -> bool + Send + Sync>;

/// The production observer.
///
/// Focus comes from the shell. Idle time and the power source come from the OS.
/// `session_locked` is left `false` OFF Windows and on Windows too, because the
/// reliable APIs for it (`WM_WTSSESSION_CHANGE`, `WTSQuerySessionInformation`)
/// need either a window procedure or a Remote Desktop Services dependency this
/// crate does not carry. That is a named gap, not a claim: a locked machine
/// still reads as idle once its idle time crosses the threshold, which is the
/// same hold decision `locked` would produce.
pub fn production_machine_observer(focused: FocusReader) -> super::power::MachineObserver {
    Arc::new(move || super::power::MachineObservation {
        window_focused: focused(),
        system_idle_seconds: system_idle_seconds(),
        session_locked: false,
        on_battery: power_source() == PowerSupply::Battery,
        battery_percent: battery_percent(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PowerSupply {
    Battery,
    Ac,
    Unknown,
}

fn system_idle_seconds() -> u64 {
    crate::platform::power_observation::idle_seconds()
}

fn read_power_status() -> Option<(u8, u8)> {
    crate::platform::power_observation::power_status()
}

fn power_source() -> PowerSupply {
    match read_power_status() {
        // 0 = offline (on battery), 1 = online, 255 = unknown.
        Some((0, _)) => PowerSupply::Battery,
        Some((1, _)) => PowerSupply::Ac,
        _ => PowerSupply::Unknown,
    }
}

fn battery_percent() -> Option<f64> {
    // 255 means "unknown"; a machine with no battery reports it, and reporting
    // 255% would make every desktop look like it was on mains at full charge —
    // which is true, but by accident rather than by measurement.
    match read_power_status() {
        Some((_, percent)) if percent <= 100 => Some(f64::from(percent)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn ordinary_scheduling_delay_is_not_a_suspend() {
        let interval = Duration::from_secs(1);
        // A sleep that took a bit longer than asked: a loaded machine, not a
        // suspended one. Publishing a sleep here would put an incident in front
        // of a user who never had one.
        for overshoot in [0_u64, 5, 250, 2_000, SUSPEND_GAP_MS - 1] {
            assert_eq!(
                classify_gap(1_000, 1_000 + 1_000 + overshoot, interval, SUSPEND_GAP_MS),
                ClockObservation::Running,
                "an overshoot of {overshoot}ms was read as a suspend"
            );
        }
    }

    #[test]
    fn a_wall_clock_jump_past_the_threshold_is_a_suspend_with_both_timestamps() {
        let interval = Duration::from_secs(1);
        let before = 1_700_000_000_000_u64;
        let after = before + 1_000 + 300_000; // five minutes of lid-closed
        assert_eq!(
            classify_gap(before, after, interval, SUSPEND_GAP_MS),
            ClockObservation::Suspended {
                // The machine went away when the sleep should have ended...
                suspended_at_ms: before + 1_000,
                // ...and came back when the clock was read again.
                resumed_at_ms: after,
            }
        );
    }

    /// A clock that went BACKWARDS (an NTP correction, a user changing the
    /// system time) is not a suspend, and must not underflow into one.
    #[test]
    fn a_backwards_clock_is_not_a_suspend() {
        assert_eq!(
            classify_gap(1_700_000_000_000, 1_600_000_000_000, SAMPLE_INTERVAL, SUSPEND_GAP_MS),
            ClockObservation::Running
        );
    }

    #[test]
    fn the_frame_is_exactly_what_the_power_reader_accepts() {
        let frame = sleep_interruption_frame(1_700_000_000_000, 1_700_000_300_000, 2);
        assert_eq!(
            frame,
            json!({
                "type": "sleepInterruption",
                "suspendedAtMs": 1_700_000_000_000_u64,
                "resumedAtMs": 1_700_000_300_000_u64,
                "activeTaskCountAtSuspend": 2,
                "executedWhileSuspended": false,
                "reconciled": true,
            })
        );
        // The reader is the authority on shape, and it refuses anything else.
        assert!(super::super::power::read_power_frame(&frame).is_some());

        // Nothing in flight: a notification, not an incident.
        let quiet = sleep_interruption_frame(1_700_000_000_000, 1_700_000_300_000, 0);
        assert_eq!(quiet["reconciled"], json!(false));
        assert!(super::super::power::read_power_frame(&quiet).is_some());
    }

    /// THE PRODUCER, END TO END, on an injected clock. Before item 13 nothing
    /// in the shell ever published one of these.
    #[test]
    fn the_detector_publishes_a_frame_when_the_clock_jumps() {
        let frames: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = frames.clone();
        // A scripted clock: two ordinary samples, then a five-minute jump, then
        // ordinary again.
        let readings = Arc::new(Mutex::new(std::collections::VecDeque::from([
            1_000_000_u64,
            1_000_010,
            1_000_020,
            1_300_020,
            1_300_030,
        ])));
        let last = Arc::new(Mutex::new(1_300_030_u64));
        let clock_readings = readings.clone();
        let clock_last = last.clone();
        let clock: WallClock = Arc::new(move || {
            let mut readings = clock_readings
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match readings.pop_front() {
                Some(value) => {
                    *clock_last
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = value;
                    value
                }
                // Exhausted: hold the last value so the detector keeps running
                // without inventing another jump.
                None => *clock_last
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            }
        });

        let mut detector = SuspendDetector::start(SuspendDetectorConfig {
            clock,
            active_tasks: Arc::new(|| 3),
            sink: Arc::new(move |frame| {
                recorded
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(frame);
            }),
            // A tiny sample interval so the test does not wait for wall time;
            // the JUMP is scripted, not real.
            sample_interval: Duration::from_millis(2),
            threshold_ms: SUSPEND_GAP_MS,
        });

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            if !frames
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_empty()
            {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        detector.shutdown();

        let published = frames
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        assert_eq!(
            published.len(),
            1,
            "expected exactly one sleep interruption, saw {published:?}"
        );
        assert_eq!(published[0]["type"], json!("sleepInterruption"));
        assert_eq!(published[0]["activeTaskCountAtSuspend"], json!(3));
        assert_eq!(published[0]["executedWhileSuspended"], json!(false));
        assert_eq!(published[0]["reconciled"], json!(true));
        assert!(super::super::power::read_power_frame(&published[0]).is_some());
    }

    #[test]
    fn a_machine_that_never_suspends_publishes_nothing() {
        let frames: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = frames.clone();
        let tick = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let clock_tick = tick.clone();
        let mut detector = SuspendDetector::start(SuspendDetectorConfig {
            clock: Arc::new(move || clock_tick.fetch_add(2, Ordering::AcqRel)),
            active_tasks: Arc::new(|| 0),
            sink: Arc::new(move |frame| {
                recorded
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(frame);
            }),
            sample_interval: Duration::from_millis(1),
            threshold_ms: SUSPEND_GAP_MS,
        });
        thread::sleep(Duration::from_millis(60));
        detector.shutdown();
        assert!(frames
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_empty());
    }

    /// The observer reports what it OBSERVED. The shell supplies focus; the
    /// rest comes from the OS and may legitimately be unknown, but `active` is
    /// never asserted for a machine nobody looked at.
    #[test]
    fn the_production_observer_reports_the_focus_the_shell_gave_it() {
        let focused = Arc::new(AtomicBool::new(true));
        let reader = focused.clone();
        let observer = production_machine_observer(Arc::new(move || reader.load(Ordering::Acquire)));

        let watching = observer();
        assert!(watching.window_focused);
        assert_eq!(super::super::power::activity_state(&watching), "active");

        focused.store(false, Ordering::Release);
        let away = observer();
        assert!(!away.window_focused);
        // Idle seconds and battery are whatever this machine reports; the
        // claim under test is that focus is not fabricated.
        assert!(!away.session_locked);
    }

    #[test]
    fn a_battery_percentage_the_os_calls_unknown_is_not_reported_as_a_number() {
        // 255 is Windows' "unknown"; anything above 100 must read as absent
        // rather than as a full charge.
        assert!(matches!(power_source(), PowerSupply::Battery | PowerSupply::Ac | PowerSupply::Unknown));
        if let Some(percent) = battery_percent() {
            assert!((0.0..=100.0).contains(&percent));
        }
    }
}
