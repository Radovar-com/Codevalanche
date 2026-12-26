//! L5c: the engine-control starter. Starts `codevalanche-engine-control` on
//! demand, the process Node's sidecar starts
//! (`codevalancheDesktopManagedLocalEngineSidecar.ts`,
//! `codevalancheDesktopManagedLocalEngine.ts`): the same binary, the same
//! environment, the same control plane on the same port, the same lock.
//!
//! - **On demand, single instance.** `ensure_started` adopts an endpoint that
//!   proves it is the lock's owner; otherwise it reclaims a lock whose owner is
//!   provably gone and starts one control plane. Concurrent callers wait for
//!   the one start (`state.startPromise`). A second process losing the bind
//!   race to a trusted occupant adopts it.
//! - **Readiness** is the lock write plus the trust probe's adoption, polled
//!   every 250 ms for 20 s; a child that exits stops the wait at once.
//! - **Crash.** Nothing restarts on its own (Node's exit listener only clears
//!   the state); the next `ensure_started` reclaims the dead owner's lock and
//!   starts a replacement. `recover_after_crash` is the explicit recovery.
//! - **App exit.** `shutdown` stops the control plane this process started:
//!   the authenticated `/shutdown` (it reaps its host and llama-server), then
//!   the process group, then a kill. An engine it adopted is not its to stop.
use super::{endpoint_trusted, read_lock, Lock};
use codevalanche_loopback_http::proof;
pub use super::super::env::Env;
use codevalanche_ai_connections::HttpTransport;
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub mod child_env;
pub mod process;

pub use process::{ControlChild, Liveness, Spawner, StdSpawner};

/// ECMAScript `String.prototype.trim`.
pub fn js_trim(value: &str) -> &str {
    codevalanche_ai_connections::trim_ecma(value)
}

pub const EXECUTABLE_ENV: &str = "CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE";
/// `CODEVALANCHE_MANAGED_ENGINE_SIDECAR_READY_TIMEOUT_MS`.
pub const READY_TIMEOUT_MS: u64 = 20_000;
pub const READY_POLL_MS: u64 = 250;

// ---------------------------------------------------------------------------
// Where the binary is.
// ---------------------------------------------------------------------------

/// `CodevalancheEngineControlExecutableResolution`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolution {
    pub executable: Option<PathBuf>,
    pub searched: Vec<PathBuf>,
}

/// `resolveCodevalancheEngineControlExecutable(env, { cwd })`: the declared
/// path first (verbatim), the packaged payload, then a checkout's release and
/// debug builds. The first that exists wins; every candidate is named.
pub fn resolve_executable(env: &Env, cwd: &Path, exists: &dyn Fn(&Path) -> bool) -> Resolution {
    let name = child_env::executable_name("codevalanche-engine-control");
    let mut searched = Vec::new();
    if let Some(declared) = env.get(EXECUTABLE_ENV).map(|v| js_trim(v)).filter(|v| !v.is_empty()) {
        searched.push(PathBuf::from(declared));
    }
    if let Some(resources) = child_env::resources_path(env) {
        searched.push(resources.join("runtime").join("engine-control").join(&name));
    }
    for profile in ["release", "debug"] {
        searched.push(cwd.join("desktop").join("native").join("rust").join("engine-host").join("target").join(profile).join(&name));
    }
    Resolution { executable: searched.iter().find(|candidate| exists(candidate)).cloned(), searched }
}

/// The refusal when no candidate exists.
pub fn missing_executable_message(searched: &[PathBuf]) -> String {
    let list: Vec<String> = searched.iter().map(|candidate| format!("  - {}", candidate.display())).collect();
    format!(
        "The Rust engine control plane was selected but its executable is not present. Searched:\n{}\nBuild it with `cargo build --release -p codevalanche-engine-control` in desktop/native/rust/engine-host, or set {EXECUTABLE_ENV}.",
        list.join("\n")
    )
}

/// The refusal when the child died or never became ready.
pub fn start_failure_message(exit_description: Option<&str>, stderr_tail: &[String]) -> String {
    let detail = if stderr_tail.is_empty() {
        String::new()
    } else {
        let joined = stderr_tail.join(" | ");
        format!(" Last error output: {}", js_slice_utf16(&joined, 600))
    };
    match exit_description {
        Some(exit) => format!("The Rust engine control plane crashed on start ({exit}).{detail}"),
        None => format!("The Rust engine control plane did not become ready.{detail}"),
    }
}

/// `text.slice(0, n)` in UTF-16 code units.
fn js_slice_utf16(text: &str, units: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in text.chars() {
        used += c.len_utf16();
        if used > units {
            break;
        }
        out.push(c);
    }
    out
}

// ---------------------------------------------------------------------------
// Who owns the lock.
// ---------------------------------------------------------------------------

/// `CodevalancheManagedLocalEngineExecutableFingerprint`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fingerprint {
    Match,
    Mismatch,
    Unknown,
}
impl Fingerprint {
    pub fn as_str(self) -> &'static str {
        match self {
            Fingerprint::Match => "match",
            Fingerprint::Mismatch => "mismatch",
            Fingerprint::Unknown => "unknown",
        }
    }
}

/// `readCodevalancheManagedLocalEngineExecutableFingerprint`: `<size>:<floor(mtimeMs)>`
/// of the named file; a missing file is a mismatch, an unreadable one unknown.
pub fn executable_fingerprint(lock: &Lock) -> Fingerprint {
    if js_trim(&lock.executable).is_empty() || lock.executable_identity == "unavailable" {
        return Fingerprint::Unknown;
    }
    let metadata = match std::fs::metadata(&lock.executable) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Fingerprint::Mismatch,
        Err(_) => return Fingerprint::Unknown,
    };
    let Some(mtime_ms) = metadata.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis()) else {
        return Fingerprint::Unknown;
    };
    if format!("{}:{mtime_ms}", metadata.len()) == lock.executable_identity { Fingerprint::Match } else { Fingerprint::Mismatch }
}

/// `CodevalancheManagedLocalEngineLockOwnership`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ownership {
    Absent,
    Held,
    Reclaimable { reason: &'static str, spawnable: bool },
    Undecidable { reason: &'static str },
}
impl Ownership {
    pub fn state(&self) -> &'static str {
        match self {
            Ownership::Absent => "absent",
            Ownership::Held => "held",
            Ownership::Reclaimable { .. } => "reclaimable",
            Ownership::Undecidable { .. } => "undecidable",
        }
    }
    pub fn reason(&self) -> &'static str {
        match self {
            Ownership::Absent => "no_lock",
            Ownership::Held => "endpoint_proved_owner",
            Ownership::Reclaimable { reason, .. } | Ownership::Undecidable { reason } => reason,
        }
    }
    /// `describeCodevalancheManagedLocalEngineLockOwnership`.
    pub fn describe(&self) -> &'static str {
        match self.reason() {
            "no_lock" => "No local engine is registered on this profile.",
            "endpoint_proved_owner" => "The Codevalanche local engine is running and holds its lock.",
            "owner_pid_gone" => "The Codevalanche local engine process is gone; its stale lock was reclaimed.",
            "owner_start_fingerprint_mismatch" => "The lock names an engine binary that is no longer installed; its stale lock was reclaimed.",
            "owner_pid_running_but_endpoint_untrusted" => "A process still holds the local engine's lock but will not identify itself, so it was left alone.",
            _ => "Whether the local engine process is still running could not be determined, so its lock was left alone.",
        }
    }
}

/// `decideCodevalancheManagedLocalEngineLockOwnership`.
pub fn decide_ownership(lock_present: bool, endpoint_trusted: bool, liveness: Liveness, fingerprint: Fingerprint) -> Ownership {
    if !lock_present {
        return Ownership::Absent;
    }
    if endpoint_trusted {
        return Ownership::Held;
    }
    if liveness == Liveness::Dead {
        return Ownership::Reclaimable { reason: "owner_pid_gone", spawnable: true };
    }
    if fingerprint == Fingerprint::Mismatch {
        return Ownership::Reclaimable { reason: "owner_start_fingerprint_mismatch", spawnable: liveness != Liveness::Alive };
    }
    Ownership::Undecidable {
        reason: if liveness == Liveness::Alive { "owner_pid_running_but_endpoint_untrusted" } else { "owner_liveness_unknown" },
    }
}

/// `buildCodevalancheManagedLocalEngineLockReclaimMarker`.
pub fn reclaim_marker(previous_generation: Option<u64>, reason: &str, reclaimed_at: &str) -> String {
    let mut marker = json!({"reclaimed": true, "reason": reason, "reclaimedAt": reclaimed_at});
    if let Some(generation) = previous_generation {
        marker["generation"] = json!(generation);
    }
    format!("{}\n", serde_json::to_string_pretty(&marker).expect("a json value serializes"))
}

/// `CodevalancheManagedLocalEngineLockReclamation`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reclamation {
    pub ownership: Ownership,
    pub reclaimed: bool,
    pub spawnable: bool,
    pub removal_error: Option<String>,
    pub next_generation: Option<u64>,
}

/// The evidence a reclaim gathers, injectable for a test.
pub struct ReclaimDeps<'a> {
    pub read_lock: &'a dyn Fn() -> Option<Lock>,
    pub endpoint_trusted: &'a dyn Fn() -> bool,
    pub liveness: &'a dyn Fn(&Lock) -> Liveness,
    pub fingerprint: &'a dyn Fn(&Lock) -> Fingerprint,
    pub remove_lock: &'a dyn Fn() -> Result<(), String>,
    pub write_marker: &'a dyn Fn(&str) -> Result<(), String>,
    pub now_iso: &'a dyn Fn() -> String,
}

/// `reclaimCodevalancheManagedLocalEngineStaleLock`: never fails; only proof
/// that the owner is gone removes (or replaces) the lock.
pub fn reclaim(deps: &ReclaimDeps<'_>) -> Reclamation {
    let lock = (deps.read_lock)();
    let trusted = lock.is_some() && (deps.endpoint_trusted)();
    let ownership = decide_ownership(
        lock.is_some(),
        trusted,
        lock.as_ref().map_or(Liveness::Unknown, |lock| (deps.liveness)(lock)),
        lock.as_ref().map_or(Fingerprint::Unknown, |lock| (deps.fingerprint)(lock)),
    );
    let Ownership::Reclaimable { reason, spawnable } = ownership else {
        return Reclamation { ownership, reclaimed: false, spawnable: ownership == Ownership::Absent, removal_error: None, next_generation: None };
    };
    let previous = lock.as_ref().map(|lock| lock.generation).filter(|g| g.fract() == 0.0 && *g > 0.0 && *g <= 9_007_199_254_740_991.0).map(|g| g as u64);
    let result = match previous {
        None => (deps.remove_lock)(),
        Some(generation) => (deps.write_marker)(&reclaim_marker(Some(generation), reason, &(deps.now_iso)())),
    };
    match result {
        Ok(()) => Reclamation { ownership, reclaimed: true, spawnable, removal_error: None, next_generation: previous.map(|g| g + 1) },
        Err(error) => Reclamation { ownership, reclaimed: false, spawnable, removal_error: Some(error), next_generation: None },
    }
}

/// `new Date().toISOString()`.
pub fn iso_now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

// ---------------------------------------------------------------------------
// The owner.
// ---------------------------------------------------------------------------

/// What the starter is built from: the sidecar's environment (the packaged
/// projection and the user data root included), the working directory, the
/// loopback transport, how to spawn, and where its lines go.
pub struct ControlConfig {
    pub env: Env,
    pub cwd: PathBuf,
    pub transport: Arc<dyn HttpTransport>,
    pub spawner: Arc<dyn Spawner>,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    /// The profile the runtime packs are resolved in (win32-x64 llama-server).
    pub profile: Option<codevalanche_ai_connections::Context>,
    pub ready_timeout: Duration,
    pub ready_poll: Duration,
    /// How long `shutdown` waits after each step before the next one.
    pub stop_grace: Duration,
}

/// The engine-control log line as printed: a start failure can quote the
/// engine command line or answer, so catalogued credentials are masked (P24).
pub fn log_line(line: &str) -> String {
    codevalanche_redaction::mask(line)
}

impl ControlConfig {
    pub fn new(env: Env, cwd: PathBuf, transport: Arc<dyn HttpTransport>) -> Self {
        Self {
            env,
            cwd,
            transport,
            spawner: Arc::new(StdSpawner),
            log: Arc::new(|line: &str| eprintln!("{}", log_line(line))),
            profile: None,
            ready_timeout: Duration::from_millis(READY_TIMEOUT_MS),
            ready_poll: Duration::from_millis(READY_POLL_MS),
            stop_grace: Duration::from_millis(2_000),
        }
    }
}

/// `getManagedEngineState()`: the child this process started and whether an
/// engine was last seen trusted.
#[derive(Default)]
struct State {
    child: Option<Box<dyn ControlChild>>,
    external_available: bool,
}

/// `recoverCodevalancheManagedLocalEngineAfterCrash`'s answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recovery {
    pub recovered: bool,
    pub reclamation: Reclamation,
    pub message: String,
    pub error: Option<&'static str>,
    pub status: u16,
}

/// The recovery's answer for a reclaim and, when it was spawnable, the start.
pub fn recovery_outcome(reclamation: Reclamation, started: Option<Result<(), String>>) -> Recovery {
    match started {
        None => Recovery {
            message: reclamation.ownership.describe().into(),
            recovered: false,
            reclamation,
            status: 409,
            error: Some("codevalanche_local_engine_lock_owner_unresolved"),
        },
        Some(Ok(())) => Recovery {
            recovered: true,
            message: if reclamation.reclaimed {
                "The Codevalanche local engine had stopped; its stale lock was reclaimed and it was restarted. Start the model to use it again.".into()
            } else {
                "The Codevalanche local engine was restarted. Start the model to use it again.".into()
            },
            reclamation,
            status: 200,
            error: None,
        },
        Some(Err(message)) => Recovery { recovered: false, reclamation, message, status: 503, error: Some("codevalanche_local_engine_unreachable") },
    }
}

/// The process-wide starter (one per process, as Node's state cell).
pub struct EngineControl {
    config: ControlConfig,
    state: Mutex<State>,
    restart: (Mutex<RestartFlight>, std::sync::Condvar),
}

/// `state.restartPromise`: a refresh in flight, and the last one's outcome.
#[derive(Default)]
struct RestartFlight {
    running: bool,
    finished: u64,
    outcome: Option<Result<(), String>>,
}

impl EngineControl {
    pub fn new(config: ControlConfig) -> Self {
        Self { config, state: Mutex::new(State::default()), restart: Default::default() }
    }

    pub fn base_url(&self) -> String {
        super::base_url(&self.config.env)
    }
    pub fn engine_root(&self) -> Option<PathBuf> {
        super::engine_root(&self.config.env)
    }

    /// `isCodevalancheManagedLocalEngineEndpointTrusted`.
    pub fn trusted(&self) -> bool {
        self.engine_root().is_some_and(|root| endpoint_trusted(self.config.transport.as_ref(), &self.base_url(), &root))
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The exit listener, observed: a child that is gone is forgotten.
    fn observe_exit(state: &mut State) {
        if state.child.as_mut().is_some_and(|child| child.exit_description().is_some()) {
            state.child = None;
            state.external_available = false;
        }
    }

    /// The pid of the control plane this process started, while it runs.
    pub fn owned_pid(&self) -> Option<u32> {
        let mut state = self.lock_state();
        Self::observe_exit(&mut state);
        state.child.as_ref().map(|child| child.pid())
    }

    /// `ensureCodevalancheManagedLocalEngineStarted`.
    pub fn ensure_started(&self) -> Result<(), String> {
        // Holding the state for the whole start is `state.startPromise`: a
        // concurrent caller waits for this start and then sees its outcome.
        let mut state = self.lock_state();
        Self::observe_exit(&mut state);
        if state.external_available {
            if self.trusted() {
                return Ok(());
            }
            state.external_available = false;
        }
        self.maybe_start(&mut state)
    }

    /// `maybeStartCodevalancheManagedLocalEngineSidecar`.
    fn maybe_start(&self, state: &mut State) -> Result<(), String> {
        if self.trusted() {
            state.external_available = true;
            return Ok(());
        }
        let reclamation = self.reclaim_stale_lock();
        if reclamation.reclaimed {
            (self.config.log)(&format!(
                "[codevalanche-engine-control] reclaimed a stale engine.lock ({}) before starting a replacement",
                reclamation.ownership.reason()
            ));
        }
        self.start(state)
    }

    /// The reclaim over this profile's lock and the live probes.
    pub fn reclaim_stale_lock(&self) -> Reclamation {
        let Some(engine_root) = self.engine_root() else {
            return Reclamation { ownership: Ownership::Absent, reclaimed: false, spawnable: true, removal_error: None, next_generation: None };
        };
        let lock_path = engine_root.join("engine.lock");
        reclaim(&ReclaimDeps {
            read_lock: &|| read_lock(&engine_root),
            endpoint_trusted: &|| self.trusted(),
            liveness: &process::owner_liveness,
            fingerprint: &executable_fingerprint,
            remove_lock: &|| match std::fs::remove_file(&lock_path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error.to_string()),
            },
            write_marker: &|contents| codevalanche_fs_journal::atomic::replace_file(&lock_path, contents.as_bytes()).map_err(|error| error.to_string()),
            now_iso: &iso_now,
        })
    }

    /// The child's environment (`startCodevalancheManagedRustEngineControl`,
    /// everything before the spawn).
    pub fn child_environment(&self) -> Result<Env, String> {
        let source = &self.config.env;
        let mut child = child_env::sidecar_env(source);
        if let Some(host) = child_env::host_executable(source, &self.config.cwd) {
            child.insert(child_env::HOST_EXECUTABLE_ENV.into(), host.to_string_lossy().into_owned());
        }
        if let Some((executable, activation)) = child_env::llama_server_identity(source, self.config.profile.as_ref()) {
            child.insert(child_env::LLAMA_SERVER_EXECUTABLE_ENV.into(), executable);
            if let Some(activation) = activation {
                child.insert(child_env::LLAMA_RUNTIME_ACTIVATION_ENV.into(), activation);
            }
        }
        let resources = child_env::resources_path(source);
        if let Some(dir) = child_env::chat_template_dir(source, resources.as_deref(), &self.config.cwd) {
            child.insert(child_env::CHAT_TEMPLATE_DIR_ENV.into(), dir.to_string_lossy().into_owned());
        }
        child.insert(child_env::LLAMA_SERVER_PORT_ENV.into(), child_env::llama_server_port(source).to_string());
        child_env::apply_runtime_knobs(&mut child, source);
        child_env::apply_diagnostics(&mut child, source);
        Ok(child)
    }

    /// `startCodevalancheManagedRustEngineControl`.
    fn start(&self, state: &mut State) -> Result<(), String> {
        let resolution = resolve_executable(&self.config.env, &self.config.cwd, &|path| path.exists());
        let Some(executable) = resolution.executable else {
            return Err(missing_executable_message(&resolution.searched));
        };
        let mut environment = self.child_environment()?;
        // The identity proof's key: random, per launch, held here and in the
        // child's environment only (the child takes it out at once). It is not
        // the engine token and `engine.lock` never carries it.
        let port = super::port(&self.config.env);
        let key = random_key();
        environment.insert(proof::KEY_ENV.into(), key.clone());
        // An engine this process started earlier may still hold the port (its
        // identity probes only missed their deadline). Its key is kept aside:
        // a replacement that never becomes ready hands it back, so that engine
        // can still prove itself instead of being stranded until app restart.
        let previous = proof::key_for(port);
        let restore = || match previous.as_deref() {
            Some(previous) => proof::register_key(port, previous),
            None => proof::forget_key(port),
        };
        proof::register_key(port, &key);
        let mut child = match self.config.spawner.spawn(&executable, &self.config.cwd, &environment) {
            Ok(child) => child,
            Err(error) => {
                restore();
                return Err(start_failure_message(Some(&format!("could not start: {error}")), &[]));
            }
        };
        let started = Instant::now();
        let ready = loop {
            if self.trusted() {
                break true;
            }
            // A dead child can never become ready; the probe above still ran
            // once, so a trusted occupant that won the bind race is adopted.
            if child.exit_description().is_some() || started.elapsed() >= self.config.ready_timeout {
                break false;
            }
            std::thread::sleep(self.config.ready_poll);
        };
        if !ready {
            let exit = child.exit_description();
            let tail = child.stderr_tail();
            child.terminate();
            restore();
            return Err(start_failure_message(exit.as_deref(), &tail));
        }
        // A trusted occupant that is not our child (we lost the bind race):
        // our child exits on its own; keep it only while it runs.
        state.child = Some(child);
        Self::observe_exit(state);
        state.external_available = true;
        Ok(())
    }

    /// `recoverCodevalancheManagedLocalEngineAfterCrash`.
    pub fn recover_after_crash(&self) -> Recovery {
        let reclamation = self.reclaim_stale_lock();
        if !reclamation.spawnable {
            return recovery_outcome(reclamation, None);
        }
        {
            let mut state = self.lock_state();
            state.external_available = false;
            state.child = None;
        }
        let started = self.ensure_started();
        recovery_outcome(reclamation, Some(started))
    }

    /// `restartCodevalancheManagedLocalEngineForInferenceRuntime`: replace the
    /// control plane so its immutable child environment picks up the runtime
    /// pack. Single flight: a caller arriving during a refresh shares its outcome.
    pub fn restart_for_inference_runtime(&self) -> Result<(), String> {
        let (flight, finished) = &self.restart;
        let mut guard = flight.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.running {
            let joined = guard.finished;
            while guard.finished == joined {
                guard = finished.wait(guard).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            return guard.outcome.clone().unwrap_or(Ok(()));
        }
        guard.running = true;
        drop(guard);
        let outcome = self.refresh();
        let mut guard = flight.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.running = false;
        guard.finished += 1;
        guard.outcome = Some(outcome.clone());
        finished.notify_all();
        outcome
    }

    /// `runCodevalancheManagedLocalEngineRuntimeRefresh`.
    fn refresh(&self) -> Result<(), String> {
        let mut state = self.lock_state();
        Self::observe_exit(&mut state);
        if self.trusted() {
            let root = self.engine_root().unwrap_or_default();
            let shutdown = super::send_action(self.config.transport.as_ref(), &self.base_url(), &root, "shutdown", &json!({}));
            if !shutdown.ok {
                return Err(shutdown
                    .message
                    .filter(|message| !message.is_empty())
                    .unwrap_or_else(|| "The native engine control plane refused shutdown, so it was not replaced.".into()));
            }
        } else if state.child.is_some() {
            return Err("The native engine control plane is live but cannot be authenticated, so it was not replaced.".into());
        }
        // The replaced child is given its grace to release the port before the
        // replacement binds it (Node starts at once and may lose that race).
        if let Some(mut child) = state.child.take() {
            let until = Instant::now() + self.config.stop_grace;
            while child.exit_description().is_none() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(25));
            }
            if child.exit_description().is_none() {
                child.terminate();
            }
        }
        state.external_available = false;
        self.maybe_start(&mut state)
    }

    /// App exit: stop the control plane this process started, and only that one.
    pub fn shutdown(&self) {
        let mut state = self.lock_state();
        Self::observe_exit(&mut state);
        state.external_available = false;
        let Some(mut child) = state.child.take() else { return };
        let wait = |child: &mut Box<dyn ControlChild>, grace: Duration| {
            let until = Instant::now() + grace;
            while child.exit_description().is_none() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(25));
            }
            child.exit_description().is_some()
        };
        // The authenticated door, addressed by the lock's token, and only when
        // the lock is our own child's.
        if let Some(root) = self.engine_root() {
            // The token goes only to the child this process started, and only
            // once the occupant of the port proves it holds that child's key.
            let proven = super::identity_proven(self.config.transport.as_ref(), &self.base_url());
            if let Some(lock) = read_lock(&root).filter(|lock| proven && lock.pid == f64::from(child.pid())) {
                let _ = super::post(
                    self.config.transport.as_ref(),
                    &format!("{}/shutdown", self.base_url()),
                    super::auth(&lock.token),
                    &json!({}),
                    self.config.stop_grace.as_millis() as u64,
                );
                if wait(&mut child, self.config.stop_grace) {
                    return;
                }
            }
        }
        child.terminate();
        if wait(&mut child, self.config.stop_grace) {
            return;
        }
        child.kill();
        wait(&mut child, self.config.stop_grace);
    }
}

impl super::EngineStarter for EngineControl {
    /// The run's start: its failure is logged and the lock read decides.
    fn ensure_started(&self, _base: &str, _engine_root: &Path) {
        if let Err(message) = EngineControl::ensure_started(self) {
            (self.config.log)(&format!("[codevalanche-engine-control] {message}"));
        }
    }
    fn recover_after_crash(&self) -> Recovery {
        EngineControl::recover_after_crash(self)
    }
    fn restart_for_inference_runtime(&self) -> Result<(), String> {
        EngineControl::restart_for_inference_runtime(self)
    }
}

/// 256 random bits, hex: the per-launch identity key.
fn random_key() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `resolveCodevalancheManagedLocalEnginePaths(env).modelStoreRoot`.
pub fn model_store_root(env: &Env, user_data_root: &Path) -> PathBuf {
    match super::engine_env(env, "CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE") {
        Some(store) => {
            let store = Path::new(store);
            if store.is_absolute() {
                child_env::normalize(store)
            } else {
                std::env::current_dir().map(|cwd| child_env::normalize(&cwd.join(store))).unwrap_or_else(|_| store.to_path_buf())
            }
        }
        None => user_data_root.join("codevalanche-models"),
    }
}
