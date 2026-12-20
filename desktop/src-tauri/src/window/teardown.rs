//! Ending the application on purpose, when it cannot go on.
//!
//! ## What was broken
//!
//! `HANDOFF-EXE-DEEP-BUGHUNT-20260902` item 14: "late boot failures can leave an
//! infinite splash and live processes. WebView/capability failures and a
//! never-finished `/studio` load lack bounded fatal teardown after runtime and
//! authorities are already alive."
//!
//! There were three of these, and they shared one shape. After the sidecar is
//! up and the authorities are registered, `open_studio` handled a bad startup
//! URL, a refused capability and a failed window build by advancing the splash
//! to `RuntimeFailed` and RETURNING. The Node sidecar, the engine children, the
//! PTY hosts and the mobile bridge all stayed running behind a splash that said
//! "something went wrong" forever, and the only way out was Task Manager.
//!
//! The fourth was worse because it looks like success: the Studio window is
//! created, the splash closes on `PageLoadEvent::Finished`, and if that event
//! never arrives — a payload that will not parse, a route that hangs — nothing
//! is watching. The splash spins until the machine is rebooted.
//!
//! ## The shape of a fatal teardown
//!
//! One-shot, ordered, and bounded:
//!
//! 1. **Say what happened**, on screen, in a code the log also carries.
//! 2. **Kill the children FIRST**, before the message has finished being read.
//!    This is the half that was missing entirely; a user who force-quits a
//!    wedged splash still leaves Node and the engine hosts behind, and this is
//!    what stops that.
//! 3. **Hold** the message on screen for a fixed, short time so it is readable.
//! 4. **Exit**, once.
//!
//! Every step is injected, so the ORDER — which is the part that matters — is
//! tested without a window, a sidecar or a process to kill.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// How long a fatal message stays on screen before the process goes.
///
/// The same four seconds `run()` already holds a boot failure for. Long enough
/// to read a short code, short enough that nobody thinks the app is still
/// trying.
pub const FATAL_MESSAGE_HOLD: Duration = Duration::from_secs(4);

/// How long the Studio has to finish loading before the shell calls it dead.
///
/// The measured cold `/studio` load is 2-3.6s. Two minutes is roughly thirty
/// times that, which is generous for a cold machine behind an AV filter and
/// still bounded — the alternative is the splash the audit found, which waits
/// forever.
pub const STUDIO_LOAD_DEADLINE: Duration = Duration::from_secs(120);

/// The one-shot teardown the shell installs once its runtime is alive.
pub struct FatalTeardown {
    steps: Mutex<Option<TeardownSteps>>,
    started: AtomicBool,
}

/// What a fatal teardown does, in the order it does it.
pub struct TeardownSteps {
    /// Put the failure on screen. Takes the code, not a sentence: the wording
    /// belongs to the document that shows it and the code to the shell.
    pub show_error: Box<dyn Fn(&'static str) + Send>,
    /// Stop every child this launch created: the sidecar tree, the engine
    /// hosts, the PTYs, the mobile bridge. Runs BEFORE the hold, so a user who
    /// closes the window early still leaves nothing behind.
    pub tear_down: Box<dyn FnOnce() + Send>,
    pub hold: Duration,
    /// End the process. Called exactly once.
    pub exit: Box<dyn FnOnce(i32) + Send>,
}

impl FatalTeardown {
    pub fn new(steps: TeardownSteps) -> Self {
        Self {
            steps: Mutex::new(Some(steps)),
            started: AtomicBool::new(false),
        }
    }

    /// Whether a teardown has already begun. A second fatal condition during a
    /// teardown is not a second teardown.
    pub fn is_started(&self) -> bool {
        self.started.load(Ordering::Acquire)
    }

    /// Run it OFF the calling thread, for callers that are on the UI thread.
    ///
    /// ## Why this is not an optimisation
    ///
    /// `trigger` sleeps for [`FATAL_MESSAGE_HOLD`] so the message can be read,
    /// and every one of its steps — showing the message, destroying auxiliary
    /// windows — is a message to the event loop. Called ON the main thread it
    /// blocks the loop that would deliver them, so the four seconds are spent
    /// showing the user whatever was on screen before the failure and the
    /// message appears only in the log. That was survivable while the surface
    /// was a splash already saying "starting"; under window-first the surface
    /// is a skeleton, and four seconds of a skeleton followed by a silent exit
    /// is indistinguishable from a crash.
    ///
    /// Every main-thread call site uses this. The order inside is unchanged and
    /// still the tested one.
    pub fn trigger_detached(self: &Arc<Self>, code: &'static str) {
        let teardown = self.clone();
        if std::thread::Builder::new()
            .name("codevalanche-fatal-teardown".to_owned())
            .spawn(move || teardown.trigger(code))
            .is_err()
        {
            // A process that cannot spawn a thread is in no state to be polite
            // about it: the synchronous path still tears the children down and
            // still exits, which is the guarantee that matters.
            self.trigger(code);
        }
    }

    /// Run it. Idempotent: the second caller returns immediately rather than
    /// racing the first one's exit.
    pub fn trigger(&self, code: &'static str) {
        if self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        let Some(steps) = self
            .steps
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        else {
            return;
        };
        crate::logging::boot_event(
            "main.fatal",
            "failed",
            Some(serde_json::json!({ "code": code })),
        );
        (steps.show_error)(code);
        // CHILDREN FIRST. The message can wait; a Node process that outlives the
        // application cannot.
        (steps.tear_down)();
        if !steps.hold.is_zero() {
            std::thread::sleep(steps.hold);
        }
        (steps.exit)(1);
    }
}

/// Watches for a `/studio` load that never finishes.
///
/// Armed when the window is created, disarmed when the page reports finished.
/// If the deadline passes with the flag still unset, the shell tears itself
/// down instead of leaving a splash that spins until reboot.
pub struct StudioLoadWatchdog {
    loaded: Arc<AtomicBool>,
}

impl StudioLoadWatchdog {
    /// Start watching. The returned handle's [`mark_loaded`](Self::mark_loaded)
    /// is what disarms it, and is safe to call more than once.
    pub fn start(deadline: Duration, on_timeout: impl FnOnce() + Send + 'static) -> Self {
        Self::watching(Arc::new(AtomicBool::new(false)), deadline, on_timeout)
    }

    /// Start watching a flag that already exists.
    ///
    /// WINDOW FIRST NEEDS THIS. The window is created before the runtime, so
    /// its page-load callback — which is what disarms the watchdog — is built
    /// long before there is a `/studio` to wait for. The flag is created with
    /// the window and the watchdog is armed around it later, at the moment the
    /// navigation is actually issued, so the deadline measures the Studio load
    /// and not the sidecar's boot on top of it.
    pub fn watching(
        loaded: Arc<AtomicBool>,
        deadline: Duration,
        on_timeout: impl FnOnce() + Send + 'static,
    ) -> Self {
        let watched = loaded.clone();
        // Sliced so a Studio that loads in a second does not leave a thread
        // parked for the whole deadline.
        let slice = Duration::from_millis(100).min(deadline);
        std::thread::Builder::new()
            .name("codevalanche-studio-load-watchdog".to_owned())
            .spawn(move || {
                let expires_at = std::time::Instant::now() + deadline;
                while std::time::Instant::now() < expires_at {
                    if watched.load(Ordering::Acquire) {
                        return;
                    }
                    std::thread::sleep(slice);
                }
                if !watched.load(Ordering::Acquire) {
                    on_timeout();
                }
            })
            .ok();
        Self { loaded }
    }

    /// The page finished loading. Disarms the watchdog.
    pub fn mark_loaded(&self) {
        self.loaded.store(true, Ordering::Release);
    }

    /// A handle that can disarm the watchdog from the page-load callback.
    pub fn disarm_handle(&self) -> Arc<AtomicBool> {
        self.loaded.clone()
    }
}

// ---------------------------------------------------------------------------
// The Windows session end
// ---------------------------------------------------------------------------

/// How long an orderly shutdown gets before the OS-level backstop takes over.
///
/// Windows gives an application a short, configurable grace after
/// `WM_QUERYENDSESSION` and then terminates it. Five seconds is inside every
/// default that grace has had, and it is the number
/// `AUDIT-LOCAL-AI-RESOURCES-20260902` names for reaping the engine children.
pub const SESSION_END_DEADLINE: Duration = Duration::from_secs(5);

/// What a bounded shutdown managed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownOutcome {
    /// Everything stopped inside the deadline.
    Complete,
    /// The deadline passed with a step still running. The children are then the
    /// OS's to reap — see the note on the job object below.
    DeadlineExceeded,
}

/// Run a shutdown sequence with a HARD deadline.
///
/// ## Why this is bounded and the ordinary teardown is not
///
/// A window the user closed can take as long as it takes. A session end cannot:
/// Windows has already decided the machine is going away and will terminate
/// this process when its grace expires, whatever it is in the middle of. A
/// shutdown that blocks on a wedged PTY host past that point does not get
/// MORE done — it gets less, because it is killed before it reaches the
/// sidecar.
///
/// ## The backstop, and why the guarantee still holds
///
/// The sidecar and everything it spawns — `engine-control`, the engine host,
/// the model runtimes — live inside a Windows job object created with
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (see
/// [`crate::contained_process`]). When this process dies, its handle to that
/// job closes, and the OS terminates every member. So the engine children are
/// reaped even if this function reports `DeadlineExceeded` and even if Windows
/// kills the shell without running any of it. This function is what makes the
/// shutdown ORDERLY — logs flushed, leases released, the LAN bridge socket
/// closed — not what makes it certain.
pub fn shutdown_within(
    deadline: Duration,
    steps: impl FnOnce() + Send + 'static,
) -> ShutdownOutcome {
    let (finished, done) = std::sync::mpsc::sync_channel::<()>(1);
    // Detached deliberately: if it is still running at the deadline, joining it
    // would reintroduce exactly the unbounded wait this exists to avoid.
    let spawned = std::thread::Builder::new()
        .name("codevalanche-session-end".to_owned())
        .spawn(move || {
            steps();
            let _ = finished.try_send(());
        });
    if spawned.is_err() {
        return ShutdownOutcome::DeadlineExceeded;
    }
    match done.recv_timeout(deadline) {
        Ok(()) => ShutdownOutcome::Complete,
        Err(_) => ShutdownOutcome::DeadlineExceeded,
    }
}

/// Tear down, then END THE PROCESS — W3-F3.
///
/// ## What was broken
///
/// Closing the Studio destroys the window, and destroying the window runs
/// `stop_everything`: the auxiliary windows go, the authorities shut down, the
/// runtime is dropped (which stops the proxy and closes the job object the
/// sidecar tree lives in), and the log worker is flushed. On a VISIBLE window
/// that was enough — Tauri's own event loop then ended and the shell exited in
/// 367 ms with every child gone.
///
/// With the main window HIDDEN it was not. Measured on the wave-3 acceptance
/// binary: WM_CLOSE tore down all sixteen children and llama-server within
/// 2,325 ms, the shell logged its normal clean path — "studio window destroyed;
/// stopping sidecar and proxy" and "session end shutdown outcome complete" —
/// and `Codevalanche.exe` itself was still alive after 30,013 ms, responding,
/// with 23 threads and zero children. A fully logged, complete session end that
/// leaves an orphan shell holding the profile.
///
/// The process exit was never an explicit step; it was a side effect of the
/// event loop noticing it had nothing left to show. This makes it a step.
///
/// ## Shape
///
/// The same bound the session end uses: a wedged child must not hold the exit
/// open, and the job object reaps the tree either way (see `shutdown_within`).
/// `exit` is called EXACTLY ONCE, with the outcome, whether the steps finished
/// or the deadline passed — an exit that only happens on the happy path is the
/// defect this closes, one level up.
pub fn shutdown_then_exit(
    deadline: Duration,
    steps: impl FnOnce() + Send + 'static,
    exit: impl FnOnce(ShutdownOutcome),
) -> ShutdownOutcome {
    let outcome = shutdown_within(deadline, steps);
    exit(outcome);
    outcome
}

/// Ask Windows not to end the session out from under a shutdown in progress.
///
/// `ShutdownBlockReasonCreate` is the documented way to extend the grace, and
/// it needs a window handle. It is deliberately NOT called here: taking it
/// would mean holding a block the shell must remember to release, and a block
/// left behind is a machine that will not shut down. The bounded shutdown above
/// plus the job object is the design; this note exists so the next person knows
/// the choice was made rather than missed.
///
/// UNPROVEN, and it cannot be proven from a test process: whether Windows'
/// actual grace on the reference system exceeds [`SESSION_END_DEADLINE`]. Needs
/// an installed EXE and a real log-off.
pub const SESSION_END_BLOCK_REASON_IS_DELIBERATELY_NOT_TAKEN: () = ();

/// Whether Windows is ending the session (log-off, shutdown, restart). Owner,
/// 10 Oct 2026: the install at quit is never started into a machine that is
/// going down; the window-destroyed exit asks this before launching it.
pub fn session_is_ending() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SHUTTINGDOWN};
        // SAFETY: `GetSystemMetrics` takes an index and touches no memory of ours.
        unsafe { GetSystemMetrics(SM_SHUTTINGDOWN) != 0 }
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Step {
        Shown(&'static str),
        TornDown,
        Exited(i32),
    }

    fn recording_teardown(hold: Duration) -> (FatalTeardown, Arc<Mutex<Vec<Step>>>) {
        let log: Arc<Mutex<Vec<Step>>> = Arc::new(Mutex::new(Vec::new()));
        let show = log.clone();
        let down = log.clone();
        let out = log.clone();
        let teardown = FatalTeardown::new(TeardownSteps {
            show_error: Box::new(move |code| {
                show.lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(Step::Shown(code));
            }),
            tear_down: Box::new(move || {
                down.lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(Step::TornDown);
            }),
            hold,
            exit: Box::new(move |code| {
                out.lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(Step::Exited(code));
            }),
        });
        (teardown, log)
    }

    /// THE ORDER IS THE FIX. The children die before the message is held, so a
    /// user who force-quits a wedged splash still leaves nothing running.
    #[test]
    fn a_fatal_teardown_shows_then_kills_then_exits() {
        let (teardown, log) = recording_teardown(Duration::ZERO);
        teardown.trigger("studio_window_failed");
        assert_eq!(
            *log.lock().unwrap_or_else(std::sync::PoisonError::into_inner),
            vec![
                Step::Shown("studio_window_failed"),
                Step::TornDown,
                Step::Exited(1),
            ]
        );
    }

    /// THE MAIN-THREAD CALL SITES MAY NOT BLOCK.
    ///
    /// `trigger` holds the message for four seconds, and showing that message
    /// under window-first means NAVIGATING the Studio window — a message to the
    /// event loop. Called inline from `attach_runtime`, which runs on the main
    /// thread, the hold would block the loop that has to deliver it, and the
    /// user would get four seconds of skeleton and then a silent exit.
    ///
    /// So: `trigger_detached` returns while the hold is still running, and the
    /// sequence it runs is the same ordered one.
    #[test]
    fn a_detached_teardown_returns_immediately_and_still_runs_in_order() {
        let (teardown, log) = recording_teardown(Duration::from_millis(200));
        let teardown = Arc::new(teardown);
        let started = std::time::Instant::now();
        teardown.trigger_detached("studio_capability_failed");
        let returned_after = started.elapsed();
        assert!(
            returned_after < Duration::from_millis(150),
            "trigger_detached blocked the caller for {returned_after:?}"
        );
        // It is genuinely running: the flag is set before the hold, so the
        // one-shot guard is in place even while the message is still up.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if log
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .len()
                == 3
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            *log.lock().unwrap_or_else(std::sync::PoisonError::into_inner),
            vec![
                Step::Shown("studio_capability_failed"),
                Step::TornDown,
                Step::Exited(1),
            ]
        );
    }

    /// A second fatal condition during a teardown is not a second teardown: the
    /// exit must happen once, and the children must not be reaped twice.
    #[test]
    fn a_second_trigger_does_nothing() {
        let (teardown, log) = recording_teardown(Duration::ZERO);
        assert!(!teardown.is_started());
        teardown.trigger("studio_capability_failed");
        assert!(teardown.is_started());
        teardown.trigger("studio_load_timeout");
        assert_eq!(
            log.lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .len(),
            3
        );
    }

    /// Concurrent triggers — a window failure and the load watchdog firing at
    /// the same moment — still produce exactly one teardown.
    #[test]
    fn concurrent_triggers_produce_one_teardown() {
        let (teardown, log) = recording_teardown(Duration::ZERO);
        let teardown = Arc::new(teardown);
        let workers: Vec<_> = (0..8)
            .map(|_| {
                let teardown = teardown.clone();
                std::thread::spawn(move || teardown.trigger("studio_load_timeout"))
            })
            .collect();
        for worker in workers {
            worker.join().expect("worker");
        }
        assert_eq!(
            log.lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .len(),
            3
        );
    }

    /// The hold really holds, so the message is readable — but it happens AFTER
    /// the children are gone.
    #[test]
    fn the_message_is_held_after_the_children_are_already_gone() {
        let log: Arc<Mutex<Vec<Step>>> = Arc::new(Mutex::new(Vec::new()));
        let down = log.clone();
        let observed_at_teardown = Arc::new(Mutex::new(None));
        let stamp = observed_at_teardown.clone();
        let out = log.clone();
        let teardown = FatalTeardown::new(TeardownSteps {
            show_error: Box::new(|_code| {}),
            tear_down: Box::new(move || {
                *stamp
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) =
                    Some(std::time::Instant::now());
                down.lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(Step::TornDown);
            }),
            hold: Duration::from_millis(60),
            exit: Box::new(move |code| {
                out.lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(Step::Exited(code));
            }),
        });
        let started = std::time::Instant::now();
        teardown.trigger("startup_failed");
        let total = started.elapsed();
        let torn_down_at = observed_at_teardown
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .expect("teardown ran");
        assert!(
            torn_down_at.duration_since(started) < Duration::from_millis(50),
            "the children waited for the message to be read"
        );
        assert!(total >= Duration::from_millis(60), "the message was not held");
    }

    /// THE FOURTH FAILURE, the one that looks like success: a window that was
    /// created and a page that never finished loading.
    #[test]
    fn a_studio_that_never_loads_fires_the_watchdog() {
        let (fired, timed_out) = mpsc::channel();
        let _watchdog = StudioLoadWatchdog::start(Duration::from_millis(30), move || {
            let _ = fired.send(());
        });
        timed_out
            .recv_timeout(Duration::from_secs(10))
            .expect("the watchdog never fired for a page that never loaded");
    }

    #[test]
    fn a_studio_that_loads_disarms_the_watchdog() {
        let (fired, timed_out) = mpsc::channel();
        let watchdog = StudioLoadWatchdog::start(Duration::from_millis(40), move || {
            let _ = fired.send(());
        });
        watchdog.mark_loaded();
        assert!(
            timed_out
                .recv_timeout(Duration::from_millis(300))
                .is_err(),
            "the watchdog tore down a Studio that had loaded"
        );
        // Disarming twice is a no-op, which matters because the page-load
        // callback can fire more than once across a reload.
        watchdog.mark_loaded();
    }

    /// The disarm handle is the same flag, so the page-load callback can hold
    /// it without holding the watchdog.
    #[test]
    fn the_disarm_handle_is_the_watchdogs_own_flag() {
        let (fired, timed_out) = mpsc::channel();
        let watchdog = StudioLoadWatchdog::start(Duration::from_millis(40), move || {
            let _ = fired.send(());
        });
        let handle = watchdog.disarm_handle();
        handle.store(true, Ordering::Release);
        assert!(timed_out.recv_timeout(Duration::from_millis(300)).is_err());
    }

    /// THE SESSION END. Windows has already decided the machine is going away;
    /// a shutdown that blocks past its grace gets LESS done, not more, because
    /// it is killed before it reaches the sidecar.
    #[test]
    fn an_orderly_shutdown_completes_inside_its_deadline() {
        let ran = Arc::new(AtomicBool::new(false));
        let flag = ran.clone();
        let started = std::time::Instant::now();
        assert_eq!(
            shutdown_within(Duration::from_secs(5), move || {
                flag.store(true, Ordering::Release);
            }),
            ShutdownOutcome::Complete
        );
        assert!(ran.load(Ordering::Acquire), "the shutdown never ran");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "a shutdown that finished immediately still waited for its deadline"
        );
    }

    #[test]
    fn a_wedged_step_does_not_hold_the_session_end_open() {
        let release = Arc::new(AtomicBool::new(false));
        let held = release.clone();
        let started = std::time::Instant::now();
        let outcome = shutdown_within(Duration::from_millis(60), move || {
            // A PTY host that will not answer. The real one is bounded, but the
            // whole point of the deadline is that this function does not have to
            // trust that.
            while !held.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        let elapsed = started.elapsed();
        release.store(true, Ordering::Release);
        assert_eq!(outcome, ShutdownOutcome::DeadlineExceeded);
        assert!(
            elapsed < Duration::from_secs(2),
            "the wedged step held the session end open for {elapsed:?}"
        );
    }

    /// The deadline is the one the audit named, and it is a bound rather than a
    /// hope: five seconds is inside every default Windows grace.
    #[test]
    fn the_session_end_deadline_is_the_five_seconds_the_audit_named() {
        assert_eq!(SESSION_END_DEADLINE, Duration::from_secs(5));
    }

    /// THE BACKSTOP, PINNED. Even a shutdown that never runs at all reaps the
    /// engine children, because the sidecar tree lives in a job object created
    /// with KILL_ON_JOB_CLOSE. If that policy ever changes, a session end stops
    /// being safe and this test is where it is noticed.
    #[cfg(windows)]
    #[test]
    fn the_sidecar_job_object_kills_its_tree_when_this_process_dies() {
        use windows_sys::Win32::System::JobObjects::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        let source = include_str!("../contained_process.rs");
        assert!(
            source.contains("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE"),
            "the sidecar containment no longer sets the policy that reaps its tree"
        );
        // And the flag is the one that means what the comment says it means.
        assert_eq!(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 0x0000_2000);
    }

    /// W3-F3. THE EXIT IS A STEP, not a side effect of an empty event loop.
    /// With the main window hidden the shell tore every child down, logged a
    /// complete session end, and then stayed alive for over 30 s with zero
    /// children.
    #[test]
    fn a_window_teardown_ends_the_process_after_the_children_are_gone() {
        let order: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
        let steps = order.clone();
        let exited = order.clone();
        let outcome = shutdown_then_exit(
            Duration::from_secs(5),
            move || {
                steps
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push("torn_down");
            },
            |result| {
                assert_eq!(result, ShutdownOutcome::Complete);
                exited
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push("exited");
            },
        );
        assert_eq!(outcome, ShutdownOutcome::Complete);
        assert_eq!(
            *order.lock().unwrap_or_else(std::sync::PoisonError::into_inner),
            vec!["torn_down", "exited"],
            "the process must not end before the teardown it is waiting on"
        );
    }

    /// A step that never finishes must not hold the exit open either: the whole
    /// point is that the process goes away. The children are still reaped —
    /// that is the job object's guarantee, pinned above.
    #[test]
    fn a_wedged_teardown_still_ends_the_process() {
        let release = Arc::new(AtomicBool::new(false));
        let held = release.clone();
        let exits = Arc::new(Mutex::new(Vec::new()));
        let recorded = exits.clone();
        let started = std::time::Instant::now();
        let outcome = shutdown_then_exit(
            Duration::from_millis(60),
            move || {
                while !held.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            },
            move |result| {
                recorded
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(result);
            },
        );
        let elapsed = started.elapsed();
        release.store(true, Ordering::Release);
        assert_eq!(outcome, ShutdownOutcome::DeadlineExceeded);
        assert_eq!(
            *exits.lock().unwrap_or_else(std::sync::PoisonError::into_inner),
            vec![ShutdownOutcome::DeadlineExceeded],
            "the exit runs exactly once, and it is told what it is exiting after"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "a wedged child held the exit open for {elapsed:?}"
        );
    }

    /// The deadline is bounded and generous, not infinite: the whole defect was
    /// a wait with no end.
    #[test]
    fn the_deadline_is_bounded_and_well_past_a_measured_cold_load() {
        const MEASURED_COLD_STUDIO_LOAD: Duration = Duration::from_millis(3_600);
        assert!(STUDIO_LOAD_DEADLINE > MEASURED_COLD_STUDIO_LOAD * 10);
        assert!(STUDIO_LOAD_DEADLINE <= Duration::from_secs(300));
        assert!(!FATAL_MESSAGE_HOLD.is_zero());
        assert!(FATAL_MESSAGE_HOLD <= Duration::from_secs(10));
    }
}
