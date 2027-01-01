pub struct RuntimeSupervisor {
    inner: Mutex<Inner>,
    /// The ACTIVE-WORK ledger, deliberately its own lock (F-02).
    ///
    /// It is separate from `inner` because a lease must be releasable while a
    /// switch holds nothing: `start()` waits for the ledger to drain WITHOUT
    /// holding the runtime lock, so the request finishing at that very moment
    /// can still record its completion. Lock order is one-way — a caller may
    /// take `leases` then `inner`, never the reverse while waiting.
    leases: Arc<Leases>,
    /// Serialises SWITCHES so two different tags cannot both be draining.
    switch_gate: Mutex<()>,
}

struct Inner {
    execution_receipt: Option<Value>,
    /// The capacity of every plan this supervisor committed as ready, kept
    /// across stops and evictions so a bound request can be re-admitted after
    /// a reload whose plan moved only in placement (D10 x Q2).
    published_capacities: crate::instance_binding::PublishedCapacities,
    child: Option<Child>,
    /// The kernel-held kill switch for the child TREE (WO-LOCAL-RUNTIME-BUS,
    /// Rust deepening): a Job Object with KILL_ON_JOB_CLOSE that the child is
    /// assigned to right after spawn. Held beside the child so that dropping
    /// it — the slot being reaped, or this process exiting and the kernel
    /// closing its handles — terminates the engine host AND the llama-server
    /// it supervises. This is what closes the orphaned-llama-server incident
    /// class even when engine-control dies without running a line of cleanup.
    job: Option<ContainmentJob>,
    /// Shared across processes with registry removal until the engine tree exits.
    artifact_lease: Option<codevalanche_engine_control::artifact_lease::LockLease>,
    /// The runtime pack the llama-server belongs to, held open for as long as
    /// the engine tree lives.
    runtime_lease: Option<Arc<codevalanche_engine_control::runtime_pack_lease::LeasedRuntimePack>>,
    host_port: u16,
    token: Option<String>,
    tag: Option<String>,
    applied_context: Option<AppliedModelContext>,
    /// What the held plan was computed FROM besides measured memory
    /// (`planning_key`: tag, artifact digest, the user's Default context), as
    /// read when this load began. A loaded model's window is fixed by the plan
    /// it accepted, so a changed Settings value says nothing about it until the
    /// model is planned again; this is what lets a run-start ask "was the held
    /// model planned from what the user asks for NOW?" without re-planning.
    /// `None` for a load that did not state its inputs (a test seam).
    planning_inputs: Option<String>,
    /// The identity of the CURRENT start/stop operation (D1, 14.1).
    ///
    /// It advances on every start and on every stop, so a result produced by a
    /// step that began earlier can be recognised as belonging to an operation
    /// that is over. This is what a late startup line is checked against before
    /// it may publish `Ready`, and what the idle evictor checks before it may
    /// act on an observation it took before winning the switch gate.
    operation: u64,
    /// Stop interrupts work done outside the lock by this operation alone.
    preparing: Option<Arc<std::sync::atomic::AtomicBool>>,
    phase: Phase,
    started_at: Option<String>,
    ready_at: Option<String>,
    stderr_tail: Arc<Mutex<Vec<String>>>,
    telemetry: Arc<Mutex<LiveTelemetry>>,
}

#[derive(Clone, Debug, Default)]
struct LiveTelemetry {
    last_prompt_tok_per_sec: Option<f64>,
    last_gen_tok_per_sec: Option<f64>,
    last_prompt_tokens: Option<u64>,
    last_cached_tokens: Option<u64>,
    kv_cache_hit_percent: Option<u64>,
    prefix_stabilizer_restores: u64,
    compacted_tool_outputs: u64,
    vram_dedicated_bytes: Option<u64>,
    vram_shared_bytes: Option<u64>,
}

#[derive(Clone, PartialEq)]
enum Phase {
    Stopped,
    Starting,
    Ready,
    Error { code: String, message: String },
}

/// The launch shape handed to `start_child`: what to run, and the locks that
/// keep the model bytes and the runtime pack from being removed or swapped
/// underneath it.
struct PreparedStart {
    command: Command,
    /// `None` only where there is no artifact to lock — a runtime test that
    /// spawns its own fake child. Production always carries the shared lease.
    artifact_lease: Option<codevalanche_engine_control::artifact_lease::LockLease>,
    runtime_lease: Option<Arc<codevalanche_engine_control::runtime_pack_lease::LeasedRuntimePack>>,
    applied_context: Option<AppliedModelContext>,
    /// Identity of the inputs this preparation actually consumed. None is
    /// unknown, never permission to reuse the earlier run-start observation.
    consumed_planning_inputs: Option<String>,
}

struct LoadObservation {
    equivalent_speed_key: Option<String>,
    gpu_profile: &'static str,
    auto_tuned: bool,
    #[cfg(windows)]
    adapter: Option<crate::hardware::windows_gpu::Adapter>,
    #[cfg(windows)]
    learning: Option<(PathBuf, String, String, u64)>,
}

struct AppliedModelContext {
    observation: Option<LoadObservation>,
    context_window_tokens: u64,
    kv_cache_type: String,
}

/// What a successful start did. Only `start_replanning` can report
/// `ReplanDeferred`; `start` never looks at planning inputs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartResult {
    /// The model asked for was already loaded and is kept as it is.
    AlreadyLoaded,
    /// A load ran (a switch, a cold start, or a replan) and is now ready.
    Loaded,
    /// The held model was planned from inputs that have since changed, but it
    /// was answering a request, so it was kept with its current window.
    ReplanDeferred,
}

#[derive(Debug)]
pub struct RuntimeRefusal {
    pub http_status: u16,
    pub code: &'static str,
    pub message: String,
}
