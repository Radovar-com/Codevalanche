//! `acquireCodevalancheLocalEngineModel`: one observation per engine and model
//! tag, joined by every requester that arrives while it runs. The first
//! requester opens it on its own thread; each requester waits for its outcome
//! or gives up alone. Giving up is not cancellation: the last requester to
//! leave stops the observation, never the load, and nothing is sent to the
//! engine. A requester preparing a new run (`replan_if_stale`) never joins, and
//! is never joined by, a plain one.
use super::{lifecycle::LiveLifecycle, wait_model_ready, EngineStarter, LiveReady, Ready, ReadyDeps, ReadyInput, RuntimeState, StartOutcome, StatusRead};
use crate::provider_routes::env::Env;
use codevalanche_ai_connections::{Context, HttpTransport};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

/// The wait's dependencies, owned by the observation's thread. `abandoned` is
/// the observation's own cancellation: set when its last requester leaves.
pub type OwnedDeps = Box<dyn ReadyDeps + Send>;

struct Operation {
    id: u64,
    state: Mutex<Joined>,
    settled: Condvar,
    abandoned: Arc<AtomicBool>,
}
#[derive(Default)]
struct Joined {
    requesters: usize,
    outcome: Option<Ready>,
    /// Every observation the wait made, in order (`publishAcquisitionProgress`).
    progress: Vec<Progress>,
}

/// One observation of the engine while a model is acquired
/// (`CodevalancheLocalEngineModelAcquisitionProgress`): what a status read
/// answered, `elapsed_ms` after the acquisition opened.
#[derive(Clone, Debug, PartialEq)]
pub struct Progress {
    pub status_read: StatusRead,
    pub status: String,
    pub tag: Option<String>,
    /// Turns holding the engine at this read (another model's turn makes this run wait).
    pub active_rounds: u64,
    pub elapsed_ms: u64,
}
impl Progress {
    fn of(runtime: &RuntimeState, elapsed_ms: u64) -> Self {
        Self { status_read: runtime.status_read, status: runtime.status.clone(), tag: runtime.tag.clone(), active_rounds: runtime.active_rounds, elapsed_ms }
    }
}

/// The wait's dependencies seen through the operation: every read and every
/// start's answer is an observation its requesters may be told about.
struct Observing {
    inner: OwnedDeps,
    operation: Arc<Operation>,
}
impl Observing {
    fn publish(&self, runtime: &RuntimeState) {
        lock(&self.operation.state).progress.push(Progress::of(runtime, self.inner.now_ms()));
        self.operation.settled.notify_all();
    }
}
impl ReadyDeps for Observing {
    fn read(&self) -> RuntimeState {
        let runtime = self.inner.read();
        self.publish(&runtime);
        runtime
    }
    fn start(&self, model_id: &str, replan: bool) -> StartOutcome {
        let started = self.inner.start(model_id, replan);
        self.publish(&started.runtime);
        started
    }
    fn sleep(&self, ms: u64) {
        self.inner.sleep(ms)
    }
    fn now_ms(&self) -> u64 {
        self.inner.now_ms()
    }
    fn cancelled(&self) -> bool {
        self.inner.cancelled()
    }
}

/// The live engine as an observation's thread owns it: the run's Start with
/// its checks, a clock from when the observation opened, and `abandoned` (its
/// last requester left) as the wait's cancellation.
pub struct OwnedReady {
    pub transport: Arc<dyn HttpTransport>,
    pub base: String,
    pub engine_root: PathBuf,
    pub env: Env,
    pub ctx: Context,
    pub starter: Arc<dyn EngineStarter>,
    pub started: Instant,
    pub abandoned: Arc<AtomicBool>,
}
impl OwnedReady {
    fn live<R>(&self, then: impl FnOnce(&LiveReady<'_>) -> R) -> R {
        let abandoned = || self.abandoned.load(Ordering::SeqCst);
        let lifecycle = LiveLifecycle {
            transport: self.transport.as_ref(),
            base: &self.base,
            engine_root: &self.engine_root,
            env: &self.env,
            ctx: &self.ctx,
            starter: self.starter.as_ref(),
        };
        then(&LiveReady {
            transport: self.transport.as_ref(),
            base: &self.base,
            engine_root: &self.engine_root,
            lifecycle: &lifecycle,
            started: self.started,
            cancelled: &abandoned,
        })
    }
}
impl ReadyDeps for OwnedReady {
    fn read(&self) -> RuntimeState {
        self.live(|live| live.read())
    }
    fn start(&self, model_id: &str, replan: bool) -> StartOutcome {
        self.live(|live| live.start(model_id, replan))
    }
    fn sleep(&self, ms: u64) {
        self.live(|live| live.sleep(ms))
    }
    fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
    fn cancelled(&self) -> bool {
        self.abandoned.load(Ordering::SeqCst)
    }
}

fn registry() -> &'static Mutex<HashMap<String, Arc<Operation>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<Operation>>>> = OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The owned copy of a wait's input, for the observation's thread.
#[derive(Clone)]
struct Owned {
    model_id: String,
    model_tag: String,
    model_label: String,
    replan_if_stale: bool,
    timeout_ms: u64,
    poll_ms: u64,
}

fn aborted(label: &str) -> Ready {
    Ready::Failed { code: "local_engine_model_wait_aborted".into(), message: format!("The run was cancelled while {label} was loading.") }
}

/// A new observation with its first requester, on its own thread.
fn open(key: &str, input: &ReadyInput<'_>, deps: impl FnOnce(Arc<AtomicBool>) -> OwnedDeps) -> Arc<Operation> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let opened = Arc::new(Operation {
        id: NEXT.fetch_add(1, Ordering::Relaxed),
        state: Mutex::new(Joined { requesters: 1, outcome: None, progress: Vec::new() }),
        settled: Condvar::new(),
        abandoned: Arc::new(AtomicBool::new(false)),
    });
    let owned = Owned {
        model_id: input.model_id.to_owned(),
        model_tag: input.model_tag.to_owned(),
        model_label: input.model_label.to_owned(),
        replan_if_stale: input.replan_if_stale,
        timeout_ms: input.timeout_ms,
        poll_ms: input.poll_ms,
    };
    let observer = Observing { inner: deps(Arc::clone(&opened.abandoned)), operation: Arc::clone(&opened) };
    let running = Arc::clone(&opened);
    let key = key.to_owned();
    std::thread::spawn(move || {
        let input = ReadyInput {
            model_id: &owned.model_id,
            model_tag: &owned.model_tag,
            model_label: &owned.model_label,
            replan_if_stale: owned.replan_if_stale,
            timeout_ms: owned.timeout_ms,
            poll_ms: owned.poll_ms,
        };
        let outcome = wait_model_ready(&input, &observer);
        let mut registry = lock(registry());
        if registry.get(&key).is_some_and(|current| current.id == running.id) {
            registry.remove(&key);
        }
        drop(registry);
        lock(&running.state).outcome = Some(outcome);
        running.settled.notify_all();
    });
    opened
}

/// Join the observation of `surface` (the engine's endpoint and root) and
/// `input.model_tag`, or open one with `deps(abandoned)`. Returns this
/// requester's outcome: the shared one, or its own abandonment.
pub fn acquire(surface: &str, input: &ReadyInput<'_>, deps: impl FnOnce(Arc<AtomicBool>) -> OwnedDeps, cancelled: &dyn Fn() -> bool) -> Ready {
    acquire_observed(surface, input, deps, cancelled, &mut |_| {})
}

/// [`acquire`], telling `on_progress` what the engine answered while this
/// requester waits. A requester that joins an observation already under way is
/// told its latest observation first (`onProgress` of a joiner).
pub fn acquire_observed(
    surface: &str,
    input: &ReadyInput<'_>,
    deps: impl FnOnce(Arc<AtomicBool>) -> OwnedDeps,
    cancelled: &dyn Fn() -> bool,
    on_progress: &mut dyn FnMut(&Progress),
) -> Ready {
    // A requester that has already given up opens nothing.
    if cancelled() {
        return aborted(input.model_label);
    }
    let key = format!("{surface}::{}{}", input.model_tag, if input.replan_if_stale { "::replan" } else { "" });
    let mut joined_late = false;
    let operation = {
        let mut registry = lock(registry());
        // An observation whose last requester has just left is not joined:
        // it is ending, and this requester observes afresh.
        let running = registry.get(&key).filter(|running| {
            let mut joined = lock(&running.state);
            let live = !running.abandoned.load(Ordering::SeqCst);
            if live {
                joined.requesters += 1;
            }
            live
        });
        match running {
            Some(running) => {
                joined_late = true;
                Arc::clone(running)
            }
            None => {
                let opened = open(&key, input, deps);
                registry.insert(key.clone(), Arc::clone(&opened));
                opened
            }
        }
    };
    let mut joined = lock(&operation.state);
    let mut told = if joined_late { joined.progress.len().saturating_sub(1) } else { 0 };
    loop {
        while told < joined.progress.len() {
            let progress = joined.progress[told].clone();
            told += 1;
            // A handler runs outside the operation's lock.
            drop(joined);
            on_progress(&progress);
            joined = lock(&operation.state);
        }
        if let Some(outcome) = joined.outcome.clone() {
            joined.requesters = joined.requesters.saturating_sub(1);
            return outcome;
        }
        if cancelled() {
            joined.requesters = joined.requesters.saturating_sub(1);
            if joined.requesters == 0 {
                // The last requester left: stop observing. The engine keeps
                // whatever it is doing, and a later requester observes afresh.
                operation.abandoned.store(true, Ordering::SeqCst);
                drop(joined);
                let mut registry = lock(registry());
                if registry.get(&key).is_some_and(|current| current.id == operation.id) {
                    registry.remove(&key);
                }
            }
            return aborted(input.model_label);
        }
        joined = operation.settled.wait_timeout(joined, Duration::from_millis(50)).map(|(guard, _)| guard).unwrap_or_else(|poisoned| poisoned.into_inner().0);
    }
}
