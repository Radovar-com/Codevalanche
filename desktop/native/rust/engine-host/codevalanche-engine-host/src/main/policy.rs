use super::*;

/// Chat roles that cross the wire (contract: `ENGINE_HOST_MESSAGE_ROLES`).
/// Anything else is refused, not remapped.
pub(super) const ENGINE_HOST_MESSAGE_ROLES: [&str; 3] = ["system", "user", "assistant"];

/// Wire dialects (contract: `ENGINE_HOST_WIRE_DIALECTS`). A host speaks
/// exactly one; the other dialect's route answers 404, never both.
pub(super) const ENGINE_HOST_WIRE_DIALECTS: [&str; 2] =
    ["codevalanche-native", "openai-compatible"];

/// Nominal backoff reported when a PROXY-mode backing engine is unreachable:
/// this host does not own that process, cannot respawn it, and therefore has
/// no respawn duration to measure — the contract still demands a concrete
/// positive delay with retryable:true. In self-managed mode this constant is
/// never used: the delay there is the MEASURED respawn duration.
pub(super) const BACKING_UNREACHABLE_RETRY_AFTER_MS: u64 = 1000;

/// Per-slot recovery policy. Rust is the sole authority: TypeScript only reads
/// these exact values from the terminal envelope and never computes a delay.
pub(super) const SLOT_CIRCUIT_BREAKER_FAILURE_THRESHOLD: u32 = 5;
pub(super) const SLOT_CIRCUIT_BREAKER_BACKOFF_BASE_MS: u64 = 250;
pub(super) const SLOT_CIRCUIT_BREAKER_BACKOFF_CAP_MS: u64 = 1000;
/// Keep refusing through the first minute. Only a later request can try again.
pub(super) const SLOT_CIRCUIT_BREAKER_QUIET_PERIOD: Duration = Duration::from_secs(60);

/// Maximum UTF-8 bytes carried in a backing-start diagnostic. The TypeScript
/// decoder applies the same numeric ceiling; truncation happens here first so
/// an overlong OS error never crosses the process boundary.
pub(super) const MAX_FAILURE_DIAGNOSTIC_BYTES: usize = 8192;

/// How long a spawned backing engine gets to become observably ready before
/// the spawn is declared failed and the child is killed.
pub(super) const BACKING_READY_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a `llama-server` may go without any sign of progress while it
/// reads the weights. It is NOT a limit on the load: a large model on a cold
/// disk may take many minutes, and an engine that is alive and still printing
/// its load progress is never failed for being slow. Only an engine that has
/// exited, or has been silent for this long, is declared failed.
pub(super) const LLAMA_SERVER_STALL_TIMEOUT: Duration = Duration::from_secs(120);

/// Decides whether a start that has not answered yet has failed. A fixed
/// engine gets one flat budget; a `llama-server` gets a stall budget that every
/// new byte of output renews.
pub(super) struct ReadyWatch {
    llama_dialect: bool,
    budget: Duration,
    started: std::time::Instant,
    last_progress: std::time::Instant,
    last_bytes: u64,
}

impl ReadyWatch {
    pub(super) fn new(llama_dialect: bool, now: std::time::Instant) -> Self {
        Self::with_budget(
            llama_dialect,
            if llama_dialect { LLAMA_SERVER_STALL_TIMEOUT } else { BACKING_READY_TIMEOUT },
            now,
        )
    }

    pub(super) fn with_budget(llama_dialect: bool, budget: Duration, now: std::time::Instant) -> Self {
        Self { llama_dialect, budget, started: now, last_progress: now, last_bytes: 0 }
    }

    /// True when the start has failed. `bytes` is the engine's output so far.
    pub(super) fn expired(&mut self, bytes: u64, now: std::time::Instant) -> bool {
        if !self.llama_dialect {
            return now.duration_since(self.started) > self.budget;
        }
        if bytes != self.last_bytes {
            self.last_bytes = bytes;
            self.last_progress = now;
        }
        now.duration_since(self.last_progress) > self.budget
    }
}

/// Spacing between readiness health polls. This is poll cadence, NOT the
/// readiness signal: ready means the backing /health ANSWERED over the socket.
pub(super) const BACKING_READY_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Transport timeout for backing health probes (readiness + death detection).
pub(super) const BACKING_HEALTH_PROBE_TIMEOUT: Duration = Duration::from_millis(500);

/// Bound silence on a backing connection without cutting off a progressing
/// generation. The default matches the control plane's long-prefill budget.
pub(super) fn upstream_idle_timeout() -> Duration {
    let ms = std::env::var("CODEVALANCHE_ENGINE_HOST_UPSTREAM_IDLE_TIMEOUT_MS")
        .ok().and_then(|value| value.parse::<u64>().ok())
        .filter(|ms| (100..=3_600_000).contains(ms)).unwrap_or(900_000);
    Duration::from_millis(ms)
}

pub(super) fn is_upstream_timeout(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut source = Some(error);
    while let Some(error) = source {
        if error.downcast_ref::<std::io::Error>().is_some_and(|error|
            matches!(error.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock)) {
            return true;
        }
        source = error.source();
    }
    false
}

pub(super) struct UpstreamIdleWatch {
    state: Arc<(Mutex<(Instant, bool, bool)>, std::sync::Condvar)>,
}
impl UpstreamIdleWatch {
    pub(super) fn new() -> Self {
        Self { state: Arc::new((Mutex::new((Instant::now(), false, false)), std::sync::Condvar::new())) }
    }
    pub(super) fn attach(&self, socket: std::net::TcpStream) {
        let state = Arc::clone(&self.state);
        let budget = upstream_idle_timeout();
        std::thread::spawn(move || {
            let (lock, changed) = &*state;
            let mut held = lock.lock().expect("upstream idle lock");
            while !held.1 {
                let remaining = budget.saturating_sub(held.0.elapsed());
                if remaining.is_zero() {
                    held.2 = true;
                    let _ = socket.shutdown(std::net::Shutdown::Both);
                    return;
                }
                held = changed.wait_timeout(held, remaining).expect("upstream idle wait").0;
            }
        });
    }
    pub(super) fn timed_out(&self) -> bool { self.state.0.lock().expect("upstream idle lock").2 }
    pub(super) fn reader(&self, reader: Box<dyn Read + Send + Sync>) -> Box<dyn Read + Send + Sync> {
        Box::new(IdleObservedReader { reader, state: Arc::clone(&self.state) })
    }
}
impl Drop for UpstreamIdleWatch {
    fn drop(&mut self) {
        self.state.0.lock().expect("upstream idle lock").1 = true;
        self.state.1.notify_all();
    }
}
struct IdleObservedReader {
    reader: Box<dyn Read + Send + Sync>,
    state: Arc<(Mutex<(Instant, bool, bool)>, std::sync::Condvar)>,
}
impl Read for IdleObservedReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        let result = self.reader.read(output);
        let mut state = self.state.0.lock().expect("upstream idle lock");
        if state.2 {
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "backing_engine_response_timeout"));
        }
        if matches!(result, Ok(n) if n > 0) { state.0 = Instant::now(); }
        result
    }
}

/// Default bound for the admission queue. A bound must exist: an unbounded
/// queue converts overload into unbounded latency and memory instead of a
/// typed refusal the caller can act on.
pub(super) const DEFAULT_QUEUE_DEPTH: usize = 16;

/// Nominal backoff advertised when admission refuses a request (queue full or
/// wait timeout). The host cannot MEASURE when a slot will free — that depends
/// on in-flight work it does not control — so this is an honest nominal hint,
/// not a claimed measurement. Respawn durations, by contrast, are always
/// measured.
pub(super) const QUEUE_REFUSAL_RETRY_AFTER_MS: u64 = 250;

/// How many retired request ids are remembered, so that cancelling a request
/// that ALREADY FINISHED is distinguishable from cancelling one that never
/// existed. Bounded by construction: remembering every id a caller ever sent
/// is an unbounded leak keyed on caller-supplied strings. When an id falls out
/// of this window a very late cancel for it is honestly reported as unknown
/// rather than guessed at.
pub(super) const FINISHED_REQUEST_MEMORY: usize = 256;

/// Longest accepted `requestId`. A cancellation handle becomes a key in a map
/// the caller controls, so it is bounded BEFORE it is stored.
pub(super) const MAX_REQUEST_ID_LEN: usize = 128;

/// The error a cancelled generation reports in its terminal frame.
///
/// It travels in a `retryable:false` envelope, and that is not a style choice —
/// it is the wire spelling of the product's ESTABLISHED rule for a stream cut
/// short, which this host follows rather than reinventing:
///   - `lib/ai/providers/retryPolicy.ts` maps the `aborted` failure class to
///     `{ retry: false, maxRetries: 0, delayMs: 0 }`;
///   - `lib/ai/textModelPartialOutputError.ts` states that "Aborted streams
///     expose the standard abort code and are likewise never retried";
///   - `lib/desktop/codevalancheDesktopLocalAiStreaming.ts` returns
///     `{ ok: false, text, error: "Local AI stream aborted" }` — the partial
///     text is KEPT and the run is surfaced as failed, never restarted.
///
/// So tokens already streamed stay streamed (this host never retracts them),
/// and this frame names the reason so the outcome reads as incomplete instead
/// of as a silent truncation or a silent restart.
pub(super) const CANCELLED_REQUEST_ERROR: &str = "request_cancelled";

#[cfg(test)]
mod ready_watch_tests {
    use super::ReadyWatch;
    use std::time::{Duration, Instant};

    #[test]
    fn a_llama_load_that_keeps_printing_progress_is_never_failed_for_being_slow() {
        let t0 = Instant::now();
        let mut watch = ReadyWatch::with_budget(true, Duration::from_secs(10), t0);
        // Ten times the stall budget has passed, but output grew at every look.
        for step in 1..=100u64 {
            let now = t0 + Duration::from_secs(step);
            assert!(!watch.expired(step * 64, now), "progress at {step}s must renew the budget");
        }
    }

    #[test]
    fn a_llama_load_that_goes_silent_fails_after_the_stall_budget() {
        let t0 = Instant::now();
        let mut watch = ReadyWatch::with_budget(true, Duration::from_secs(10), t0);
        assert!(!watch.expired(500, t0 + Duration::from_secs(5)));
        assert!(!watch.expired(500, t0 + Duration::from_secs(15)), "exactly one budget of silence is still allowed");
        assert!(watch.expired(500, t0 + Duration::from_secs(16)));
    }

    #[test]
    fn an_engine_that_never_printed_gets_one_budget_from_the_start() {
        let t0 = Instant::now();
        let mut watch = ReadyWatch::with_budget(true, Duration::from_secs(10), t0);
        assert!(!watch.expired(0, t0 + Duration::from_secs(10)));
        assert!(watch.expired(0, t0 + Duration::from_secs(11)));
    }

    #[test]
    fn the_flat_engine_keeps_its_fixed_budget_whatever_it_prints() {
        let t0 = Instant::now();
        let mut watch = ReadyWatch::with_budget(false, Duration::from_secs(10), t0);
        assert!(!watch.expired(1, t0 + Duration::from_secs(9)));
        assert!(watch.expired(2, t0 + Duration::from_secs(11)));
    }
}
