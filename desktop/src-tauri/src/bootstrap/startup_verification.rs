//! Starts full journal verification only after the shell has shown its first
//! frame. Callbacks must only signal their owned workers; no I/O or joins here.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex, OnceLock,
};
use std::time::{Duration, Instant};
type Signal = Arc<dyn Fn() + Send + Sync>;
#[derive(Default)]
struct State {
    visible: bool,
    stopped: bool,
    jobs: Vec<(Signal, Signal)>,
}
#[derive(Default)]
struct Coordinator {
    state: Mutex<State>,
    changed: Condvar,
}
impl Coordinator {
    fn register(&self, start: Signal, cancel: Signal) {
        let (visible, stopped) = {
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if !state.stopped {
                state.jobs.push((start.clone(), cancel.clone()));
            }
            (state.visible, state.stopped)
        };
        if stopped {
            cancel();
        } else if visible {
            start();
        }
    }
    fn first_frame_visible(&self) {
        let jobs = {
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.visible || state.stopped {
                return;
            }
            state.visible = true;
            self.changed.notify_all();
            state.jobs.clone()
        };
        for (start, _) in jobs {
            start();
        }
    }
    fn shutdown(&self) {
        let jobs = {
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.stopped {
                return;
            }
            state.stopped = true;
            self.changed.notify_all();
            std::mem::take(&mut state.jobs)
        };
        for (_, cancel) in jobs {
            cancel();
        }
    }
    /// `Ok(true)` once the frame is on screen, `Ok(false)` when it is still not
    /// there at `until`: a late frame is a slow WebView (a profile on a slow
    /// disk took 73 s to paint), not a failed boot, so the boot goes on instead
    /// of dying. Only a stop or a cancellation is an error.
    fn wait(&self, cancel: &AtomicBool, until: Instant) -> Result<bool, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "startup_verification_unavailable")?;
        loop {
            if state.stopped || cancel.load(Ordering::Acquire) {
                return Err("startup_verification_cancelled".into());
            }
            if state.visible {
                return Ok(true);
            }
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(false);
            }
            state = self
                .changed
                .wait_timeout(state, remaining.min(Duration::from_millis(25)))
                .map_err(|_| "startup_verification_unavailable")?
                .0;
        }
    }
}
fn coordinator() -> &'static Coordinator {
    static COORDINATOR: OnceLock<Coordinator> = OnceLock::new();
    COORDINATOR.get_or_init(Coordinator::default)
}
pub fn register(start: Signal, cancel: Signal) {
    coordinator().register(start, cancel);
}
pub fn first_frame_visible() {
    coordinator().first_frame_visible();
}
pub fn shutdown() {
    coordinator().shutdown();
}
/// Bootstrap worker only: also orders a required cache-miss/full replay after
/// visibility, for at most until `until`. Returns whether the frame came; a
/// late one lets the boot go on (the full verification itself still starts
/// only on the frame, through `register`). The boot's cancellation and its own
/// deadline remain authoritative for every later phase.
pub fn wait_for_first_frame(cancel: &AtomicBool, until: Instant) -> Result<bool, String> {
    coordinator().wait(cancel, until)
}

/// How long the boot holds its journal composition for the first frame. A
/// normal frame is on screen in 0.25–0.35 s (2.4 s on the slowest real start,
/// with compilers running); past this the boot goes on without it.
const FIRST_FRAME_GRACE: Duration = Duration::from_secs(10);

/// Ș5, 28 Nov 2026: wait for the frame only a little. A WebView that paints
/// late (73 s on a profile on a slow disk) is not a failed boot: it used to
/// spend the whole 60 s budget here and end in `main.fatal`. Past the grace
/// the boot goes on; the full journal verification still waits for the
/// frame (it starts from [`register`]).
pub fn wait_for_first_frame_briefly(cancel: &AtomicBool, deadline: Instant) -> Result<(), String> {
    if !wait_for_first_frame(cancel, deadline.min(Instant::now() + FIRST_FRAME_GRACE))? {
        crate::logging::boot_event("startup.first-frame-late", "late", Some(serde_json::json!({ "graceMs": FIRST_FRAME_GRACE.as_millis() as u64 })));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[test]
    fn first_frame_precedes_full_verification_without_losing_late_registration() {
        let gate = Coordinator::default();
        let starts = Arc::new(AtomicUsize::new(0));
        let started = starts.clone();
        gate.register(
            Arc::new(move || {
                started.fetch_add(1, Ordering::SeqCst);
            }),
            Arc::new(|| {}),
        );
        assert_eq!(starts.load(Ordering::SeqCst), 0);
        gate.first_frame_visible();
        gate.first_frame_visible();
        assert_eq!(starts.load(Ordering::SeqCst), 1);
        let started = starts.clone();
        gate.register(
            Arc::new(move || {
                started.fetch_add(1, Ordering::SeqCst);
            }),
            Arc::new(|| {}),
        );
        assert_eq!(starts.load(Ordering::SeqCst), 2);
    }
    #[test]
    fn shutdown_before_first_frame_cancels_without_starting_work() {
        let gate = Coordinator::default();
        let starts = Arc::new(AtomicUsize::new(0));
        let cancels = Arc::new(AtomicUsize::new(0));
        let started = starts.clone();
        let cancelled = cancels.clone();
        gate.register(
            Arc::new(move || {
                started.fetch_add(1, Ordering::SeqCst);
            }),
            Arc::new(move || {
                cancelled.fetch_add(1, Ordering::SeqCst);
            }),
        );
        gate.shutdown();
        gate.shutdown();
        gate.first_frame_visible();
        assert_eq!(starts.load(Ordering::SeqCst), 0);
        assert_eq!(cancels.load(Ordering::SeqCst), 1);
    }
    #[test]
    fn full_replay_waits_for_frame_and_shutdown_releases_waiter() {
        let gate = Arc::new(Coordinator::default());
        let waiting = gate.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            tx.send(waiting.wait(
                &AtomicBool::new(false),
                Instant::now() + Duration::from_secs(2),
            ))
            .unwrap();
        });
        assert!(rx.recv_timeout(Duration::from_millis(20)).is_err());
        gate.shutdown();
        assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_err());
        worker.join().unwrap();
    }
    // Ș5, 28 Nov 2026: on a profile on a slow disk the first frame came at 73 s
    // and the boot had already died at 60 s (`startup_first_frame_timed_out`,
    // then `main.fatal`). A late frame must let the boot go on.
    #[test]
    fn a_late_first_frame_lets_the_boot_go_on_instead_of_failing_it() {
        let gate = Coordinator::default();
        let late = gate.wait(&AtomicBool::new(false), Instant::now() + Duration::from_millis(30));
        assert_eq!(late, Ok(false));
        gate.first_frame_visible();
        assert_eq!(gate.wait(&AtomicBool::new(false), Instant::now()), Ok(true));
        assert!(gate.wait(&AtomicBool::new(true), Instant::now() + Duration::from_secs(1)).is_err());
    }
}
