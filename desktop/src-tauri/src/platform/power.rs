//! Native power events and their platform-neutral interruption history.
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativePowerEvent {
    WillSleep,
    DidWake,
    SleepCancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Interruption {
    pub suspended_at_ms: u64,
    pub resumed_at_ms: u64,
    pub active_tasks: usize,
}

#[derive(Default)]
pub struct EventHistory {
    pending: Option<(u64, usize)>,
    last: Option<Interruption>,
}

impl EventHistory {
    pub fn native(
        &mut self,
        event: NativePowerEvent,
        at_ms: u64,
        active_tasks: usize,
    ) -> Option<Interruption> {
        match event {
            NativePowerEvent::WillSleep => {
                self.pending.get_or_insert((at_ms, active_tasks));
                None
            }
            NativePowerEvent::DidWake => {
                let (suspended_at_ms, active_tasks) = self.pending.take()?;
                self.publish(Interruption {
                    suspended_at_ms,
                    resumed_at_ms: at_ms,
                    active_tasks,
                })
            }
            NativePowerEvent::SleepCancelled => {
                self.pending = None;
                None
            }
        }
    }
    pub fn clock_gap(
        &mut self,
        suspended_at_ms: u64,
        resumed_at_ms: u64,
        active_tasks: usize,
    ) -> Option<Interruption> {
        let native_snapshot = self.pending.take();
        let (suspended_at_ms, active_tasks) = native_snapshot.unwrap_or((suspended_at_ms, active_tasks));
        let previous_native = self.last;
        let outcome = self.publish(Interruption {
            suspended_at_ms,
            resumed_at_ms,
            active_tasks,
        });
        // Clock-only fallback preserves its legacy behavior (including wall
        // clock corrections). Only native-derived intervals deduplicate it.
        if native_snapshot.is_none() { self.last = previous_native; }
        outcome
    }
    fn publish(&mut self, interruption: Interruption) -> Option<Interruption> {
        if self.last.is_some_and(|last| {
            interruption.suspended_at_ms <= last.resumed_at_ms
                && interruption.resumed_at_ms >= last.suspended_at_ms
        }) {
            return None;
        }
        self.last = Some(interruption);
        Some(interruption)
    }
}

pub type EventCallback = Arc<dyn Fn(NativePowerEvent) + Send + Sync>;

#[derive(Clone, Copy, Debug)]
pub enum JournalAction {
    Recover,
    Suspend { at_ms: u64, active_tasks: usize },
    Resume { at_ms: u64 },
    Cancel,
}
pub type JournalWriter = Arc<dyn Fn(JournalAction) -> bool + Send + Sync>;

/// The OS notification thread never waits indefinitely for a resident host.
/// A failed/unconfirmed exchange remains visible to the caller, while the OS
/// is allowed to sleep after the fixed acknowledgement budget.
pub struct JournalRecorder {
    writer: JournalWriter,
    queue: std::sync::OnceLock<
        Option<std::sync::mpsc::SyncSender<(JournalAction, std::sync::mpsc::SyncSender<bool>)>>,
    >,
}
impl JournalRecorder {
    pub fn new(writer: JournalWriter) -> Self {
        Self {
            writer,
            queue: std::sync::OnceLock::new(),
        }
    }
    pub fn record(&self, action: JournalAction, budget: std::time::Duration) -> bool {
        let queue = self.queue.get_or_init(|| {
            let writer = Arc::clone(&self.writer);
            let (queue, pending) = std::sync::mpsc::sync_channel::<(
                JournalAction,
                std::sync::mpsc::SyncSender<bool>,
            )>(16);
            std::thread::Builder::new()
                .name("codevalanche-power-journal".into())
                .spawn(move || {
                    while let Ok((action, finished)) = pending.recv() {
                        let _ = finished.send(writer(action));
                    }
                })
                .ok()
                .map(|_| queue)
        });
        let (finished, result) = std::sync::mpsc::sync_channel(1);
        if !queue
            .as_ref()
            .is_some_and(|queue| queue.try_send((action, finished)).is_ok())
        {
            return false;
        }
        result.recv_timeout(budget).unwrap_or(false)
    }
}

pub struct OrderedPowerDispatcher {
    queue:
        Option<std::sync::mpsc::SyncSender<(NativePowerEvent, std::sync::mpsc::SyncSender<bool>)>>,
}
impl OrderedPowerDispatcher {
    pub fn new(callback: EventCallback) -> Self {
        let (queue, pending) = std::sync::mpsc::sync_channel::<(
            NativePowerEvent,
            std::sync::mpsc::SyncSender<bool>,
        )>(16);
        let worker = std::thread::Builder::new()
            .name("codevalanche-power-notification".into())
            .spawn(move || {
                while let Ok((event, completed)) = pending.recv() {
                    let confirmed =
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(event)))
                            .is_ok();
                    let _ = completed.send(confirmed);
                }
            });
        Self {
            queue: worker.ok().map(|_| queue),
        }
    }
    pub fn dispatch(
        &self,
        event: NativePowerEvent,
        acknowledge: impl FnOnce(),
        budget: std::time::Duration,
    ) -> bool {
        let (completed, result) = std::sync::mpsc::sync_channel(1);
        let queued = self
            .queue
            .as_ref()
            .is_some_and(|queue| queue.try_send((event, completed)).is_ok());
        let confirmed = queued && result.recv_timeout(budget).unwrap_or(false);
        acknowledge();
        confirmed
    }
}

#[cfg(target_os = "macos")]
#[path = "power/macos.rs"]
mod implementation;
#[cfg(target_os = "macos")]
pub use implementation::{start_native_monitor, NativePowerMonitor};

#[cfg(not(target_os = "macos"))]
pub struct NativePowerMonitor;
#[cfg(not(target_os = "macos"))]
impl NativePowerMonitor {
    pub fn shutdown(&mut self) {}
}
#[cfg(not(target_os = "macos"))]
pub fn start_native_monitor(
    _callback: EventCallback,
    _initialize: impl FnOnce(),
) -> Option<NativePowerMonitor> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn non_mac_monitor_keeps_native_initialization_and_callbacks_inactive() {
        let initialized = std::cell::Cell::new(false);
        let callback = Arc::new(|_| panic!("native callbacks must remain inactive"));
        assert!(start_native_monitor(callback, || initialized.set(true)).is_none());
        assert!(!initialized.get());
    }

    #[test]
    fn clock_only_history_keeps_legacy_events_after_a_wall_clock_correction() {
        let mut history = EventHistory::default();
        assert!(history.clock_gap(1_000, 60_000, 4).is_some());
        assert!(history.clock_gap(2_000, 61_000, 4).is_some());
    }

    #[test]
    fn native_short_sleep_uses_the_count_captured_before_sleep() {
        let mut history = EventHistory::default();
        assert_eq!(history.native(NativePowerEvent::WillSleep, 1_000, 4), None);
        assert_eq!(
            history.native(NativePowerEvent::DidWake, 2_000, 0),
            Some(Interruption {
                suspended_at_ms: 1_000,
                resumed_at_ms: 2_000,
                active_tasks: 4
            })
        );
    }

    #[test]
    fn a_clock_gap_after_native_wake_does_not_report_the_same_sleep_twice() {
        let mut history = EventHistory::default();
        history.native(NativePowerEvent::WillSleep, 1_000, 4);
        history.native(NativePowerEvent::DidWake, 60_000, 0);
        assert_eq!(history.clock_gap(900, 60_100, 3), None);
    }

    #[test]
    fn fallback_keeps_native_snapshot_when_it_observes_wake_first() {
        let mut history = EventHistory::default();
        history.native(NativePowerEvent::WillSleep, 1_000, 4);
        assert_eq!(
            history.clock_gap(900, 60_000, 3),
            Some(Interruption {
                suspended_at_ms: 1_000,
                resumed_at_ms: 60_000,
                active_tasks: 4
            })
        );
        assert_eq!(history.native(NativePowerEvent::DidWake, 60_100, 0), None);
    }

    #[test]
    fn cancelled_sleep_and_unmatched_wake_do_not_create_an_interruption() {
        let mut history = EventHistory::default();
        history.native(NativePowerEvent::WillSleep, 1_000, 4);
        history.native(NativePowerEvent::SleepCancelled, 1_001, 4);
        assert_eq!(history.native(NativePowerEvent::DidWake, 2_000, 0), None);
    }

    #[test]
    fn sleep_snapshot_completes_before_a_confirmed_ack() {
        let state = Arc::new(std::sync::Mutex::new(EventHistory::default()));
        let worker_state = Arc::clone(&state);
        let dispatcher = OrderedPowerDispatcher::new(Arc::new(move |_| {
            worker_state
                .lock()
                .unwrap()
                .native(NativePowerEvent::WillSleep, 1_000, 4);
        }));
        assert!(dispatcher.dispatch(
            NativePowerEvent::WillSleep,
            || {
                assert_eq!(
                    state
                        .lock()
                        .unwrap()
                        .native(NativePowerEvent::DidWake, 2_000, 0)
                        .unwrap()
                        .active_tasks,
                    4
                );
            },
            std::time::Duration::from_secs(1)
        ));
    }

    #[test]
    fn a_stalled_activity_snapshot_cannot_hold_the_os_sleep_ack() {
        let (release, blocked) = std::sync::mpsc::channel();
        let blocked = std::sync::Mutex::new(blocked);
        let acknowledged = std::cell::Cell::new(false);
        let started = std::time::Instant::now();
        let dispatcher = OrderedPowerDispatcher::new(Arc::new(move |_| {
            let _ = blocked.lock().unwrap().recv();
        }));
        let confirmed = dispatcher.dispatch(
            NativePowerEvent::WillSleep,
            || acknowledged.set(true),
            std::time::Duration::from_millis(20),
        );
        assert!(!confirmed);
        assert!(acknowledged.get());
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        release.send(()).unwrap();
    }

    #[test]
    fn a_timed_out_sleep_snapshot_cannot_be_overtaken_by_the_wake_notification() {
        let (release, blocked) = std::sync::mpsc::channel();
        let blocked = std::sync::Mutex::new(blocked);
        let (observed, events) = std::sync::mpsc::channel();
        let dispatcher = OrderedPowerDispatcher::new(Arc::new(move |event| {
            if event == NativePowerEvent::WillSleep {
                blocked.lock().unwrap().recv().unwrap();
            }
            observed.send(event).unwrap();
        }));
        let first_confirmed = dispatcher.dispatch(
            NativePowerEvent::WillSleep,
            || {},
            std::time::Duration::from_millis(20),
        );
        // Wake arrives after the OS has received the bounded sleep ack, while
        // the earlier snapshot still waits. It must remain queued behind it.
        let _ = dispatcher.dispatch(
            NativePowerEvent::DidWake,
            || {},
            std::time::Duration::from_millis(20),
        );
        release.send(()).unwrap();
        let first = events
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap();
        let second = events
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap();
        assert!(!first_confirmed);
        assert_eq!(
            [first, second],
            [NativePowerEvent::WillSleep, NativePowerEvent::DidWake]
        );
    }
}
