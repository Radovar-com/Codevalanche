//! Bounded restart for the one sidecar this shell owns.
//!
//! ## What was broken
//!
//! `HANDOFF-EXE-DEEP-BUGHUNT-20260902` item 11: the shell spawned exactly one
//! immutable sidecar child, reported `maxRestarts: 0`, never wired the declared
//! `sidecar.onEvent` subscription, and the loopback proxy answered
//! `sidecar_unavailable` for every request from the moment Node died until the
//! user relaunched the application. One crash bricked the running app.
//!
//! ## The shape of the fix
//!
//! A monitor thread watches the contained child. When it exits WITHOUT being
//! asked to, the supervisor:
//!
//! 1. publishes `restarting` / `process_exit` (visible in `sidecar.getState`
//!    and pushed on `sidecar.onEvent`),
//! 2. waits out an exponential backoff,
//! 3. launches a replacement **on the same port**, so the proxy in front of it
//!    needs no new address and every capability stays bound to one origin, and
//! 4. publishes `healthy` / `ready`, or gives up at
//!    [`MAX_SIDECAR_RESTARTS`] with `dead` / `restart_limit_reached`.
//!
//! ## WHAT HAPPENS WHEN IT GIVES UP (F-11)
//!
//! `WORKER2-ACCEPTANCE-E2E-20260903.md` Case 4a measured the end of that list
//! on the real binary: a fourth kill logged *"sidecar restart limit reached; the
//! application will not recover on its own"* and then the shell **kept running**
//! with zero `node.exe` children and the sidecar port refusing connections. A
//! window over a dead application is the worst of the three possible endings:
//! every request 502s or 503s forever, nothing tells the user, and the only way
//! out is Task Manager.
//!
//! So the supervisor now has ONE terminal event, published exactly once, to a
//! handler the shell wires: [`SidecarSupervisor::set_terminal_handler`]. The
//! ending is a stated one instead of a zombie.
//!
//! WHAT "STATED" MEANS CHANGED ON 2026-09-21, AND ONLY OUTSIDE THIS MODULE.
//! The shell used to hand this event the bounded fatal teardown
//! `window::teardown` runs for a wedged boot — say what happened, kill the
//! children, hold the message long enough to read, exit. Owner decision
//! (approved): the application now STAYS OPEN. The window shows what happened
//! and Help ▸ Restart Sidecar is still there to press, which is the affordance
//! the four-second exit used to take away at the exact moment it became
//! useful. See `window::ServiceStoppedSurface`. Nothing in this module moved:
//! the supervisor still publishes one terminal edge and still knows nothing
//! about what the shell does with it.
//!
//! Two properties this must have, and both are tested:
//!
//! * **Exactly once.** Both terminal branches (the budget being exhausted and a
//!   final launch refusal) route through one place, and a handler wired twice or
//!   a supervisor that reaches the state twice still fires one teardown.
//! * **No lost edge.** The handler is wired when the Studio window exists, which
//!   is LATER than the supervisor starts. A supervisor that died before the
//!   handler arrived fires on arrival rather than staying silent — the same
//!   rule [`SidecarSupervisor::set_event_sink`] already follows for state.
//!
//! The proxy's half of this is `classify_unreachable` in [`crate::proxy`],
//! which answers `503 sidecar_restart_limit_reached` for the `dead` phase: a
//! typed terminal state a renderer can act on, never a 502 to poll forever.
//!
//! ## THE BUDGET IS A WINDOW, NOT A LIFETIME (ZCode audit, 2026-09-21)
//!
//! The first cut counted [`MAX_SIDECAR_RESTARTS`] over the whole life of the
//! process. The counter only ever went up, so three crashes at 09:00, 14:00 and
//! 23:00 — three unrelated failures, each one individually recovered, with
//! hours of healthy service between them — left the application one exit away
//! from the terminal ending, and the fourth one took it there. That is not a
//! crash loop; it is a long uptime.
//!
//! The intent of the ceiling was right and the accounting was wrong, so the
//! budget now lives in a SLIDING WINDOW of [`SIDECAR_RESTART_WINDOW`]:
//!
//! * a death opens a window if none is open, or if the open one has aged out;
//! * [`MAX_SIDECAR_RESTARTS`] restarts are granted INSIDE that window, and the
//!   exit that would need one more is the terminal one — `dead` is reachable
//!   for a genuine loop exactly as it was before;
//! * a sidecar that simply stays healthy for a whole window gives the budget
//!   back, without anyone asking, and the snapshot says so.
//!
//! Two clocks, on purpose. The DECISION runs on a monotonic
//! [`std::time::Instant`] base, so moving the system clock cannot widen the
//! window or collapse it. The REPORT (`budget_window_started_unix_ms`) is
//! wall-clock, written once when a window opens, so an operator reading a
//! snapshot or a log line can say *when* — and so [`SidecarStatus::snapshot`]
//! stays free of any clock call at all, which is what keeps it cheap enough for
//! the proxy's request path.
//!
//! The renderer frame cannot carry any of this: `sidecar.getState` and
//! `sidecar.onEvent` are validated as an EXACT seven-key object on both sides
//! of the bridge (`crate::commands::security_state` and
//! `codevalancheDesktopHostSecurityStateSchemas.ts`), so the budget reaches its
//! readers through [`SidecarStatusSnapshot`] and the `main.log` payloads. The
//! one number that does cross, `restartAttempt`, is now the count INSIDE the
//! window — which is the number the ceiling actually governs, and the only one
//! for which `restartAttempt <= maxRestarts` was ever true without clamping.
//!
//! ## THE LOCK RULES, WHICH ARE THE POINT
//!
//! A previous incident (Studio recovery, 2026-09-01) was a race on the kernel
//! lock during durability recovery: a background worker held a lock a UI read
//! also needed, and the Studio came apart with React #441. Nothing here may
//! reproduce that, so:
//!
//! * **The status is atomics, not a lock.** [`SidecarStatus::snapshot`] takes no
//!   mutex at all, so `sidecar.getState`, the proxy's availability check and the
//!   Studio can read the phase while the monitor is mid-restart. This is proven
//!   by `the_status_is_readable_while_the_supervisor_holds_its_child_lock`.
//! * **The child-slot mutex** is held only long enough to read an exit code or
//!   swap a handle, never across backoff, spawn or readiness. The optional
//!   demand mode also fences process-transition ownership; no UI reader takes
//!   that fence, and reentrant idle cuts use try_lock rather than waiting.
//! * **The monitor never touches shell state.** It has no `AppHandle`, no
//!   `ShellState`, no runtime lock and no kernel handle. It cannot take a lock
//!   the durability recovery path also takes, because it holds none of them.
//! * **The event sink is cloned out from under its lock** before it is called,
//!   so a slow subscriber cannot block the restart.

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{json, Value};

/// How many unrequested exits this shell will recover from INSIDE ONE
/// [`SIDECAR_RESTART_WINDOW`] before it stops.
///
/// Three, not "unlimited": a sidecar that dies four times in a row is failing
/// for a reason a fourth process will not fix, and an endless restart loop is a
/// worse failure than a stated one — it burns the machine and hides the cause.
/// The renderer contract bounds this at 100 and requires
/// `restartAttempt <= maxRestarts`, which is why the attempt counter saturates
/// rather than running past the ceiling.
///
/// "In a row" is the part the first cut got wrong; see
/// [`SIDECAR_RESTART_WINDOW`].
pub const MAX_SIDECAR_RESTARTS: u32 = 3;

/// The width of the sliding window [`MAX_SIDECAR_RESTARTS`] is counted in.
///
/// Ten minutes, and the number comes from the backoff ladder rather than from
/// taste: [`RESTART_BACKOFF`] totals 500ms + 1.5s + 4s = SIX SECONDS, so a real
/// crash loop spends the whole budget in well under a minute. Ten minutes is a
/// hundred times that — nothing that needs ten minutes to die three times is a
/// loop, and a sidecar that has served for ten minutes has already proved that
/// a replacement helps.
///
/// It is also the amnesty: a death older than this is not evidence about the
/// process running now, so it stops counting against it.
pub const SIDECAR_RESTART_WINDOW: Duration = Duration::from_secs(600);

/// The monotonic origin every window timestamp is measured from.
///
/// [`Instant`] has no epoch and no representation an atomic can hold, so the
/// window start is stored as milliseconds since the first call to this — which
/// happens at supervisor construction, long before any window opens. Monotonic
/// BY CONSTRUCTION: the decision cannot be moved by the system clock, which a
/// `SystemTime` difference would be.
fn monotonic_base() -> Instant {
    static BASE: OnceLock<Instant> = OnceLock::new();
    *BASE.get_or_init(Instant::now)
}

/// Milliseconds since [`monotonic_base`]. Saturating, so a process that somehow
/// runs for 292 million years reports a clamped age instead of wrapping.
fn monotonic_millis() -> i64 {
    i64::try_from(monotonic_base().elapsed().as_millis()).unwrap_or(i64::MAX)
}

/// Wall-clock milliseconds, for the half of the window state an operator reads.
/// `0` if the clock is before the Unix epoch, which is a broken machine rather
/// than a case to model.
fn unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or_default()
}

/// Backoff before each attempt, indexed by attempt number (1-based).
///
/// The first retry is quick because the common crash is an unhandled rejection
/// that a fresh process simply does not repeat. The later ones widen so a
/// systematic failure (a port that will not rebind, a corrupt payload) is not
/// hammered.
const RESTART_BACKOFF: [Duration; MAX_SIDECAR_RESTARTS as usize] = [
    Duration::from_millis(500),
    Duration::from_millis(1_500),
    Duration::from_millis(4_000),
];

/// How often the monitor asks the child whether it is still alive.
///
/// Polling rather than waiting on the handle because the Windows containment
/// object already owns the process handle and a second waiter on it would be a
/// second lifetime to reason about. 250ms is far below any human perception of
/// "the app stopped answering" and costs one `GetExitCodeProcess` per quarter
/// second.
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(250);

/// The process the supervisor watches.
///
/// A trait rather than [`crate::contained_process::ContainedChild`] directly, so
/// the restart POLICY can be tested against a fake process: the tests below run
/// the real monitor loop, the real backoff and the real ceiling without Node,
/// without a port and without a job object.
pub trait SupervisedChild: Send {
    fn containment_identity(&self) -> Option<uuid::Uuid> {
        None
    }
    fn terminate_and_confirm_empty(
        &mut self,
        _timeout: Duration,
    ) -> Result<
        crate::contained_process::ContainmentReceipt,
        crate::contained_process::ContainmentVerificationError,
    > {
        Err(crate::contained_process::ContainmentVerificationError::Unsupported)
    }
    fn pid(&self) -> u32;
    /// `None` while the process is still running.
    fn exit_code(&self) -> Option<u32>;
    /// End the process now, WITHOUT waiting for it to go. L2-E: the one caller
    /// is [`SidecarSupervisor::request_restart_while_healthy`], a restart the
    /// person confirmed. The monitor then observes the exit exactly as it
    /// observes a crash, so nothing about the replacement is special-cased.
    ///
    /// `false` means this child cannot be ended this way and nothing happened —
    /// the default, so a child type that never opted in is never reported as
    /// restarting when it is not.
    fn request_exit(&mut self) -> bool {
        false
    }
}

impl SupervisedChild for crate::contained_process::ContainedChild {
    fn containment_identity(&self) -> Option<uuid::Uuid> {
        Some(self.identity())
    }
    fn terminate_and_confirm_empty(
        &mut self,
        timeout: Duration,
    ) -> Result<
        crate::contained_process::ContainmentReceipt,
        crate::contained_process::ContainmentVerificationError,
    > {
        crate::contained_process::ContainedChild::terminate_and_confirm_empty(self, timeout)
    }
    fn pid(&self) -> u32 {
        self.pid
    }

    fn exit_code(&self) -> Option<u32> {
        crate::contained_process::ContainedChild::exit_code(self)
    }

    /// `TerminateJobObject` on the child's own job: the whole sidecar tree goes,
    /// and the call returns without waiting. The monitor's next poll reaps the
    /// job and confirms it empty (`terminate_and_confirm_empty`) before any
    /// replacement is admitted, exactly as after a crash.
    fn request_exit(&mut self) -> bool {
        crate::contained_process::ContainedChild::terminate(self);
        true
    }
}

/// Spawns a replacement sidecar and waits for it to answer.
///
/// The `&AtomicBool` is the shutdown flag: a launcher that polls readiness MUST
/// abandon the wait when it is set, or `Drop` would block for the length of a
/// readiness timeout while the user waits for the window to close.
pub type SidecarLaunch =
    Arc<dyn Fn(&AtomicBool) -> Result<Box<dyn SupervisedChild>, String> + Send + Sync>;

/// Publishes a `sidecar.onEvent` frame. Wired by the shell once the Studio
/// window exists; before that the supervisor simply has nowhere to publish.
pub type SidecarEventSink = Arc<dyn Fn(Value) + Send + Sync>;

/// Called at most ONCE, when the supervisor has given up on the sidecar.
///
/// The shell wires this to its bounded fatal teardown. It is deliberately not a
/// second event sink: `sidecar.onEvent` is a stream a renderer may miss, join
/// late or ignore, and the one transition that must never be missed is the one
/// that ends the application.
pub type SidecarTerminalHandler = Arc<dyn Fn(SidecarStatusSnapshot) + Send + Sync>;

/// Everything about the supervisor a test needs to change.
#[derive(Clone, Copy, Debug)]
pub struct SupervisorPolicy {
    pub poll_interval: Duration,
    pub backoff: [Duration; MAX_SIDECAR_RESTARTS as usize],
    /// The sliding window the budget is counted in. Injected for the same
    /// reason the backoff is: a test that had to wait out the shipped ten
    /// minutes would not be written, and an untested window is an unenforced
    /// one.
    pub restart_window: Duration,
}

impl Default for SupervisorPolicy {
    fn default() -> Self {
        Self {
            poll_interval: EXIT_POLL_INTERVAL,
            backoff: RESTART_BACKOFF,
            restart_window: SIDECAR_RESTART_WINDOW,
        }
    }
}

/// What a manual "restart the sidecar" request did. See
/// [`SidecarSupervisor::request_manual_restart`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ManualRestartOutcome {
    /// The budget was cleared and a replacement is being launched. The result
    /// lands on the phase, like every other transition: `restarting` and then
    /// `healthy`, or back to `dead` if the launch is refused.
    Accepted,
    /// Nothing to recover: a sidecar is running, or one is already coming back,
    /// or a manual restart is already in flight. Deliberately not a second
    /// child.
    AlreadyRunning,
    /// The supervisor is shut down, or this process can no longer spawn the
    /// thread the recovery needs. Either way the application is going away and
    /// there is nothing to recover.
    Stopped,
}

pub struct SidecarSupervisor {
    status: Arc<SidecarStatus>,
    /// THE ONLY MUTEX. Held to read an exit code or swap a handle, never across
    /// a sleep, a spawn or a readiness wait.
    child: Arc<Mutex<Option<Box<dyn SupervisedChild>>>>,
    stop: Arc<AtomicBool>,
    events: Arc<Mutex<Option<SidecarEventSink>>>,
    /// The once-only "this application cannot go on" edge. See [`TerminalNotice`].
    terminal: Arc<TerminalNotice>,
    /// Kept so a manual recovery can launch a replacement and start a new
    /// monitor for it; the monitor that gave up has already returned.
    launch: SidecarLaunch,
    policy: SupervisorPolicy,
    /// Behind an `Arc<Mutex<..>>` and not an `Option` field, because
    /// [`Self::request_manual_restart`] takes `&self` and has to replace it:
    /// the thread it revives is a new monitor, not the dead one.
    monitor: Arc<Mutex<Option<thread::JoinHandle<()>>>>,
    /// The manual recovery in flight, joined by [`Self::shutdown`] so no
    /// launcher outlives the supervisor that asked for it.
    recovery: Arc<Mutex<Option<thread::JoinHandle<()>>>>,
    /// One manual recovery at a time. Two would race for the child slot.
    recovering: Arc<AtomicBool>,
    /// Present only for the explicit internal opt-in. Legacy supervision has
    /// no demand gate and keeps its original launch/restart behavior.
    demand: Option<Arc<demand::NodeDemand>>,
    demand_monitor: Option<thread::JoinHandle<()>>,
    /// Opt-in ownership fence for crash recovery and intentional residency
    /// transitions. No UI/status reader takes it and the child-slot mutex is
    /// still never held across launch/readiness/containment waits.
    demand_transition: Option<Arc<Mutex<()>>>,
}

#[path = "sidecar_supervisor/automation_clock.rs"]
pub mod automation_clock;
#[path = "sidecar_supervisor/demand.rs"]
pub mod demand;
#[path = "sidecar_supervisor/demand_lifecycle.rs"]
mod demand_lifecycle;
#[path = "sidecar_supervisor/demand_observation.rs"]
pub mod demand_observation;
#[path = "sidecar_supervisor/demand_registry.rs"]
pub mod demand_registry;

#[path = "sidecar_supervisor/notice.rs"]
mod notice;
#[path = "sidecar_supervisor/status.rs"]
mod status;
use notice::*;
#[path = "sidecar_supervisor/events.rs"]
mod events;
#[path = "sidecar_supervisor/monitor.rs"]
mod monitor;
#[path = "sidecar_supervisor/supervision.rs"]
mod supervision;
use monitor::*;
#[cfg(test)]
#[path = "sidecar_supervisor/checks.rs"]
mod checks;

#[cfg(all(test, target_os = "linux"))]
#[path = "sidecar_supervisor_idle_tests.rs"]
mod idle_tests;
#[cfg(test)]
#[path = "sidecar_supervisor/astra129_tests/mod.rs"]
mod astra129_tests;

pub use status::*;

pub use events::*;
