use super::*;

/// `CodevalancheDesktopHostSidecarState["status"]`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SidecarPhase {
    Starting,
    Healthy,
    Restarting,
    Dead,
    Stopped,
}

impl SidecarPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Healthy => "healthy",
            Self::Restarting => "restarting",
            Self::Dead => "dead",
            Self::Stopped => "stopped",
        }
    }

    pub(super) fn code(self) -> u8 {
        match self {
            Self::Starting => 0,
            Self::Healthy => 1,
            Self::Restarting => 2,
            Self::Dead => 3,
            Self::Stopped => 4,
        }
    }

    pub(super) fn from_code(code: u8) -> Self {
        match code {
            1 => Self::Healthy,
            2 => Self::Restarting,
            3 => Self::Dead,
            4 => Self::Stopped,
            _ => Self::Starting,
        }
    }
}

/// `CodevalancheDesktopHostSidecarState["reason"]`, restricted to the values a
/// supervisor can actually produce. `provider_secret_change` belongs to the
/// secrets reload seam and is deliberately absent here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SidecarReason {
    Startup,
    Ready,
    ProcessExit,
    RestartLimitReached,
    RestartFailed,
    Shutdown,
    RuntimeFailure,
}

impl SidecarReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Startup => "startup",
            Self::Ready => "ready",
            Self::ProcessExit => "process_exit",
            Self::RestartLimitReached => "restart_limit_reached",
            Self::RestartFailed => "restart_failed",
            Self::Shutdown => "shutdown",
            Self::RuntimeFailure => "runtime_failure",
        }
    }

    pub(super) fn code(self) -> u8 {
        match self {
            Self::Startup => 0,
            Self::Ready => 1,
            Self::ProcessExit => 2,
            Self::RestartLimitReached => 3,
            Self::RestartFailed => 4,
            Self::Shutdown => 5,
            Self::RuntimeFailure => 6,
        }
    }

    pub(super) fn from_code(code: u8) -> Self {
        match code {
            1 => Self::Ready,
            2 => Self::ProcessExit,
            3 => Self::RestartLimitReached,
            4 => Self::RestartFailed,
            5 => Self::Shutdown,
            6 => Self::RuntimeFailure,
            _ => Self::Startup,
        }
    }
}

/// One consistent read of the supervisor's public state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SidecarStatusSnapshot {
    pub phase: SidecarPhase,
    pub reason: SidecarReason,
    /// Restarts consumed INSIDE the current [`SIDECAR_RESTART_WINDOW`]. `0`
    /// when no window is open, which is the ordinary state of a healthy shell
    /// and of one whose last crash has aged out.
    pub restart_attempt: u32,
    pub max_restarts: u32,
    /// Every restart this launch actually made, never clamped and never reset.
    /// The windowed count answers "is this a loop?"; this one answers "has this
    /// machine been limping all day?", and an operator needs both. The pass
    /// that runs past the ceiling is refused rather than made, so it is not
    /// counted here.
    pub restarts_total: u32,
    /// When the window [`Self::restart_attempt`] is counted in opened, in Unix
    /// milliseconds. `None` while no window is open.
    pub budget_window_started_unix_ms: Option<i64>,
    /// Why the last child stopped being usable — `process_exit` for one that
    /// died, `restart_failed` for a replacement that never answered — or `None`
    /// if none has. The exit code alone cannot tell those two apart.
    pub last_death_reason: Option<SidecarReason>,
    /// The exit code of the LAST child that exited, or `None` if none has.
    pub last_exit_code: Option<u32>,
    /// The pid of the child that is currently supposed to be running. `0` while
    /// there is none.
    pub pid: u32,
}

impl SidecarStatusSnapshot {
    /// Whether a request that cannot reach the sidecar right now should wait
    /// for it rather than fail: the shell is actively bringing one back.
    pub fn is_recovering(&self) -> bool {
        matches!(
            self.phase,
            SidecarPhase::Restarting | SidecarPhase::Starting
        )
    }
}

/// Lock-free, shared, single source of truth for the sidecar's phase.
///
/// Every field is an atomic BY DESIGN: the proxy reads this on the request path
/// and `sidecar.getState` reads it from the renderer's thread, both while the
/// monitor may be mid-restart. A mutex here would put a UI read behind a
/// background worker, which is the shape of the incident this module documents
/// at the top.
#[derive(Clone, Copy, Debug)]
pub(crate) struct NativeSidecarLifecycleEvent {
    pub sequence: u64,
    pub ready: bool,
    pub process_identity: Option<uuid::Uuid>,
    pub containment: Option<crate::contained_process::ContainmentReceipt>,
}
pub(crate) type NativeSidecarLifecycleObserver =
    Arc<dyn Fn(NativeSidecarLifecycleEvent) + Send + Sync>;

/// The down→up edge of the ONE sidecar this shell owns: "the process that was
/// answering has been replaced by a different one".
///
/// WHY THIS EXISTS (H95, owner's installed 0.2.7774, 22 Sep 09:27–09:29). A
/// restarted sidecar is a FRESH Node process, and the account session the shell
/// established at boot is not only a signed cookie — it also names an entry in
/// the sidecar's own memory (`supabaseDesktopAccount.ts`, the
/// `globalThis.__supabaseDesktopTokens` map). The cookie survives a restart,
/// because it is signed with the per-install secret on disk and the shell's jar
/// still holds it; the entry does not, because it never left that process. So
/// every request to a restarted sidecar answered
/// `401 central-account-session-expired`: 21 of them across the three automatic
/// restarts, and 109 in the 55 s after the manual one, when the window landed on
/// the sign-in page of an account that had never signed out.
///
/// The remedy is to run the boot's own restore again for the new process, and
/// THAT needs exactly one thing the lifecycle stream does not state on its own:
/// which `ready` frame is a boot and which is a replacement. The boot's frame is
/// replayed to every observer that attaches, so "ready" alone would re-run the
/// restore on a sidecar that never died.
///
/// # THE IDENTITY IS THE ANSWER, NOT THE DOWN FRAME (follow-up 2, 0.2.7776)
///
/// The first cut of this decided a restart from a not-ready frame followed by a
/// ready one, and in the installed 0.2.7776 it never fired: on 22 Sep the owner
/// killed the sidecar by pid, `main.log` recorded `sidecar exited; restarting`
/// and `sidecar restarted {pid: 41648}`, and no restore line followed — the new
/// process answered `401 central-account-session-expired` 49 times in the next
/// minute, exactly as before.
///
/// The reason is that the shell's only observer of this stream —
/// `RegisteredAuthorities::backend_lifecycle_observer` — returns early on
/// `BackendLifecycleControl::observe_native_process_event`, and THAT call
/// answers the frame's own `ready` flag (`backend_lifecycle_control.rs`,
/// `observe_event`, whose last expression is `ready`). So every not-ready frame
/// was swallowed by the early return and the edge never learned the sidecar had
/// gone down; the ready frame that followed then looked exactly like a boot.
///
/// What the stream DOES carry, on every frame, is which process it is about:
/// `process_identity` is the Job object identity of the child, minted per spawn
/// (`ContainedChild`), and set on the status before `healthy` is published. A
/// ready frame naming a DIFFERENT process than the last ready frame is a
/// replacement, whatever happened in between and whoever else consumed the
/// stream first. That is the rule now, with the down frame kept only as a
/// fallback for a platform that has no containment identity.
///
/// The boot exclusion is unchanged and does not depend on either signal: the
/// FIRST ready frame this edge ever sees — which is the boot's, replayed the
/// moment an observer attaches — seeds the identity and reports nothing.
///
/// Exactly one `true` per restart: the sequence is monotonic, so a replayed or
/// stale frame decides nothing, and the several frames one restart publishes
/// resolve to the single ready one that names the new process.
#[derive(Debug, Default)]
pub(super) enum ReadyObservation {
    #[default]
    Unseen,
    Observed(Option<uuid::Uuid>),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum AvailabilityEdge {
    #[default]
    Ready,
    Down,
}

#[derive(Debug, Default)]
pub(super) struct BackendRestartEdgeState {
    /// The highest sequence this edge has already decided on. `0` before the
    /// first frame; `publish` numbers frames from 1.
    pub(super) sequence: u64,
    /// `Some` once a ready frame has been seen, holding the identity it named.
    /// The inner `Option` is the frame's own — a platform without containment
    /// reports `None` and is handled by `down` below.
    pub(super) ready_identity: ReadyObservation,
    /// A not-ready frame has arrived since the last ready one. Only load-bearing
    /// when the identity cannot answer.
    pub(super) availability: AvailabilityEdge,
}

#[derive(Debug, Default)]
pub struct BackendRestartEdge {
    pub(super) state: Mutex<BackendRestartEdgeState>,
}

impl BackendRestartEdge {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn observe(&self, event: NativeSidecarLifecycleEvent) -> bool {
        self.observe_frame(event.sequence, event.ready, event.process_identity)
    }

    /// `true` exactly once per restart. See the type's documentation.
    ///
    /// Takes the frame's three fields rather than the event so a test can state
    /// a stream in the terms the rule is written in.
    pub fn observe_frame(
        &self,
        sequence: u64,
        ready: bool,
        process_identity: Option<uuid::Uuid>,
    ) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        // A frame this edge has already decided on decides nothing a second
        // time: `set_native_lifecycle_observer` replays the latest event, and a
        // supervisor whose sequence has saturated republishes `u64::MAX`.
        if sequence <= state.sequence {
            return false;
        }
        state.sequence = sequence;
        if !ready {
            state.availability = AvailabilityEdge::Down;
            return false;
        }
        let previous = std::mem::replace(
            &mut state.ready_identity,
            ReadyObservation::Observed(process_identity),
        );
        let was_down = std::mem::replace(&mut state.availability, AvailabilityEdge::Ready)
            == AvailabilityEdge::Down;
        match previous {
            // The first ready frame is the boot, or the replay of it.
            ReadyObservation::Unseen => false,
            // A different process is answering — or, where the platform names
            // no process at all, one that came back from a death we saw.
            ReadyObservation::Observed(previous_identity) => {
                previous_identity != process_identity || was_down
            }
        }
    }
}

#[derive(Default)]
pub(super) struct NativeLifecycleNotice {
    pub(super) process_identity: Option<uuid::Uuid>,
    pub(super) sequence: u64,
    pub(super) latest: Option<NativeSidecarLifecycleEvent>,
    pub(super) observer: Option<NativeSidecarLifecycleObserver>,
}
impl std::fmt::Debug for NativeLifecycleNotice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("NativeLifecycleNotice")
    }
}

#[derive(Debug)]
pub struct SidecarStatus {
    pub(super) demand_readiness_epoch: OnceLock<Arc<std::sync::atomic::AtomicU64>>,
    pub(super) native_lifecycle: Mutex<NativeLifecycleNotice>,
    pub(super) phase: AtomicU8,
    pub(super) reason: AtomicU8,
    /// Restarts consumed inside the window `window_started_monotonic_ms` opens.
    pub(super) restart_attempt: AtomicU32,
    /// Lifetime restarts actually made. Never clamped, never reset — not even
    /// by a manual recovery, which buys the supervisor another life and does
    /// not rewrite its history.
    pub(super) restarts_total: AtomicU32,
    /// THE DECISION CLOCK. `-1` means no window is open; otherwise milliseconds
    /// since [`monotonic_base`]. Monotonic so the system clock cannot move it.
    pub(super) window_started_monotonic_ms: AtomicI64,
    /// THE REPORT CLOCK. `-1` means no window is open; otherwise Unix
    /// milliseconds, written once when the window opens. Nothing decides on
    /// this value, so a clock jump makes a log line odd and never a budget
    /// wrong.
    pub(super) window_started_unix_ms: AtomicI64,
    /// A [`SidecarReason`] code, or [`NO_DEATH_YET`].
    pub(super) last_death_reason: AtomicU8,
    /// `-1` means "no child has exited yet"; otherwise the u32 exit code.
    pub(super) last_exit_code: AtomicI64,
    pub(super) pid: AtomicU32,
}

/// `last_death_reason` before anything has died. Not a `SidecarReason` code, so
/// it cannot be mistaken for one: the codes run 0..=6.
pub(super) const NO_DEATH_YET: u8 = u8::MAX;

/// `window_started_*` while no window is open.
pub(super) const NO_WINDOW: i64 = -1;

impl Default for SidecarStatus {
    fn default() -> Self {
        Self {
            demand_readiness_epoch: OnceLock::new(),
            native_lifecycle: Mutex::new(NativeLifecycleNotice::default()),
            phase: AtomicU8::new(SidecarPhase::Starting.code()),
            reason: AtomicU8::new(SidecarReason::Startup.code()),
            restart_attempt: AtomicU32::new(0),
            restarts_total: AtomicU32::new(0),
            window_started_monotonic_ms: AtomicI64::new(NO_WINDOW),
            window_started_unix_ms: AtomicI64::new(NO_WINDOW),
            last_death_reason: AtomicU8::new(NO_DEATH_YET),
            last_exit_code: AtomicI64::new(-1),
            pid: AtomicU32::new(0),
        }
    }
}

impl SidecarStatus {
    /// A status pinned to one phase, with no supervisor behind it.
    ///
    /// Exists so the readers of this type — the proxy's availability
    /// classification above all — can be tested against every phase without
    /// having to drive a real process into it.
    pub fn pinned(phase: SidecarPhase, reason: SidecarReason) -> Self {
        let status = Self::default();
        status.publish(phase, reason);
        status
    }

    /// NO LOCK AND NO CLOCK. Both halves are load-bearing: the lock rule is the
    /// module header's, and the clock rule is what keeps this cheap enough for
    /// the proxy to call on a failed connect. The window's age is not reported
    /// here for the same reason it is not stored here — a field that changes on
    /// every read would make two snapshots of one state compare unequal, and
    /// this type is `Eq`.
    pub fn snapshot(&self) -> SidecarStatusSnapshot {
        let last_exit_code = self.last_exit_code.load(Ordering::Acquire);
        let window_started = self.window_started_unix_ms.load(Ordering::Acquire);
        let last_death_reason = self.last_death_reason.load(Ordering::Acquire);
        SidecarStatusSnapshot {
            phase: SidecarPhase::from_code(self.phase.load(Ordering::Acquire)),
            reason: SidecarReason::from_code(self.reason.load(Ordering::Acquire)),
            // Saturated at the ceiling: the renderer contract refuses a state
            // whose attempt count exceeds its own maximum, and a refused frame
            // would take the whole diagnostics surface down with it.
            restart_attempt: self
                .restart_attempt
                .load(Ordering::Acquire)
                .min(MAX_SIDECAR_RESTARTS),
            max_restarts: MAX_SIDECAR_RESTARTS,
            restarts_total: self.restarts_total.load(Ordering::Acquire),
            budget_window_started_unix_ms: (window_started != NO_WINDOW).then_some(window_started),
            last_death_reason: (last_death_reason != NO_DEATH_YET)
                .then(|| SidecarReason::from_code(last_death_reason)),
            last_exit_code: u32::try_from(last_exit_code).ok(),
            pid: self.pid.load(Ordering::Acquire),
        }
    }

    /// Record WHY the last child stopped being usable.
    ///
    /// `process_exit` for one that died on its own, `restart_failed` for a
    /// replacement that never answered. The exit code cannot tell those apart —
    /// a launch that never produced a process has no exit code at all — and
    /// "the sidecar keeps crashing" and "the sidecar will not start" are
    /// different incidents.
    pub(super) fn note_death(&self, reason: SidecarReason) {
        self.last_death_reason
            .store(reason.code(), Ordering::Release);
    }

    /// Open a window at `now`, discarding whatever the previous one counted.
    pub(super) fn open_window(&self, now: i64) {
        self.restart_attempt.store(0, Ordering::Release);
        // The report clock FIRST, the decision clock last: a reader that
        // catches the gap sees a window that is open with a start time already
        // in it, never one that is open with none.
        self.window_started_unix_ms
            .store(unix_millis(), Ordering::Release);
        self.window_started_monotonic_ms
            .store(now, Ordering::Release);
    }

    /// Give the budget back: no window, no attempts.
    pub(super) fn close_window(&self) {
        self.restart_attempt.store(0, Ordering::Release);
        self.window_started_monotonic_ms
            .store(NO_WINDOW, Ordering::Release);
        self.window_started_unix_ms
            .store(NO_WINDOW, Ordering::Release);
    }

    /// Spend one restart out of the budget and report how many the CURRENT
    /// window has now cost.
    ///
    /// Opens a fresh window when none is open or the open one has aged past
    /// `window`, which is the whole of the sliding behaviour: the caller's
    /// comparison against [`MAX_SIDECAR_RESTARTS`] is unchanged and still the
    /// thing that decides `dead`.
    ///
    /// Called ONLY from the monitor thread and from the manual recovery it
    /// spawns, one at a time, so the read-modify-write below has exactly one
    /// writer.
    pub(super) fn consume_attempt(&self, window: Duration) -> u32 {
        let now = monotonic_millis();
        let started = self.window_started_monotonic_ms.load(Ordering::Acquire);
        let width = i64::try_from(window.as_millis()).unwrap_or(i64::MAX);
        if started == NO_WINDOW || now.saturating_sub(started) >= width {
            self.open_window(now);
        }
        let attempt = self.restart_attempt.fetch_add(1, Ordering::AcqRel) + 1;
        // The pass that runs PAST the ceiling is refused, not made. Counting it
        // would put a restart that never happened into the number an operator
        // reads as "how many times has this sidecar been replaced today".
        if attempt <= MAX_SIDECAR_RESTARTS {
            self.restarts_total.fetch_add(1, Ordering::AcqRel);
        }
        attempt
    }

    /// The amnesty, evaluated while the sidecar is alive: a window that has
    /// aged out and actually cost something is closed, and `true` is returned
    /// so the caller can say so exactly once.
    ///
    /// A window that cost nothing is closed silently — there is nothing to
    /// announce and no reader whose picture changes.
    pub(super) fn expire_window_if_stale(&self, window: Duration) -> bool {
        let started = self.window_started_monotonic_ms.load(Ordering::Acquire);
        if started == NO_WINDOW {
            return false;
        }
        let width = i64::try_from(window.as_millis()).unwrap_or(i64::MAX);
        if monotonic_millis().saturating_sub(started) < width {
            return false;
        }
        let spent = self.restart_attempt.load(Ordering::Acquire) > 0;
        self.close_window();
        spent
    }

    /// Hand the whole budget back on request. See
    /// [`SidecarSupervisor::request_manual_restart`].
    pub(super) fn clear_restart_budget(&self) {
        self.close_window();
    }

    /// Native ownership signal, separate from the renderer-facing event stream.
    /// The monotonic sequence makes a late registration replay harmless when
    /// another transition wins before its callback runs.
    pub(crate) fn set_native_lifecycle_observer(
        &self,
        observer: NativeSidecarLifecycleObserver,
    ) -> bool {
        let latest = {
            let Ok(mut notice) = self.native_lifecycle.lock() else {
                return false;
            };
            notice.observer = Some(observer.clone());
            notice.latest
        };
        if let Some(event) = latest {
            observer(event);
        }
        true
    }

    pub(super) fn set_owned_process_identity(&self, identity: Option<uuid::Uuid>) {
        if let Ok(mut notice) = self.native_lifecycle.lock() {
            notice.process_identity = identity;
        }
    }
    pub(super) fn publish_containment(
        &self,
        receipt: crate::contained_process::ContainmentReceipt,
    ) {
        let publication = self.native_lifecycle.lock().ok().map(|mut notice| {
            notice.sequence = notice.sequence.saturating_add(1);
            let event = NativeSidecarLifecycleEvent {
                sequence: notice.sequence,
                ready: false,
                process_identity: Some(receipt.identity()),
                containment: Some(receipt),
            };
            notice.latest = Some(event);
            (notice.observer.clone(), event)
        });
        if let Some((Some(observer), event)) = publication {
            observer(event);
        }
    }

    pub(super) fn publish(&self, phase: SidecarPhase, reason: SidecarReason) {
        if let Some(epoch) = self.demand_readiness_epoch.get() {
            let _ = epoch.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| Some(n.saturating_add(1)));
        }
        // Reason first, phase last: a reader that catches the two stores in
        // between sees the OLD phase with the new reason, which is a stale
        // frame. The reverse order would show `healthy` with `process_exit`,
        // which is a contradictory one.
        self.reason.store(reason.code(), Ordering::Release);
        self.phase.store(phase.code(), Ordering::Release);
        let publication = self.native_lifecycle.lock().ok().map(|mut notice| {
            notice.sequence = notice.sequence.saturating_add(1);
            let event = NativeSidecarLifecycleEvent {
                sequence: notice.sequence,
                ready: phase == SidecarPhase::Healthy && notice.sequence < u64::MAX,
                process_identity: notice.process_identity,
                containment: None,
            };
            notice.latest = Some(event);
            (notice.observer.clone(), event)
        });
        // No native/control callback runs while a supervisor notice lock is held.
        if let Some((Some(observer), event)) = publication {
            observer(event);
        }
    }
}
