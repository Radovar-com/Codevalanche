use super::*;

// ---------------------------------------------------------------------------
// The CLIENT PROTOCOL. One protocol, versioned — not a second one.
//
// Everything below is an EXTENSION of the surface this host already served
// (loopback HTTP + bearer + SSE). It is not a parallel stdio channel, because
// two channels is how a host acquires two answers to the same question.
//
// The extension is OPT-IN PER REQUEST: a chat body that states no
// `codevalancheProtocolVersion` is served byte-for-byte as before. A body that
// states one gets generation ATTRIBUTION and USAGE on its terminal frame, and
// a body that states a version this build does not implement is REFUSED before
// any admission, slot, or transport — never served as if it had said nothing.
// ---------------------------------------------------------------------------

/// The client-protocol version this build implements.
pub(super) const ENGINE_HOST_PROTOCOL_VERSION: i64 = 1;

/// Every version this build can serve, by MEMBERSHIP. A retired version
/// becomes unspeakable by leaving this list; a `<=` check would keep accepting
/// it forever, which is how a protocol stops being a protocol.
pub(super) const ENGINE_HOST_SUPPORTED_PROTOCOL_VERSIONS: [i64; 1] = [ENGINE_HOST_PROTOCOL_VERSION];

/// How a generation ENDED, on the attribution record. Three terminal facts, no
/// fourth: a run either ran to the engine's goodbye, was cancelled, or was cut
/// short. "Unknown" is not among them — a ledger that cannot tell a completed
/// generation from a truncated one is a ledger that bills for both the same.
pub(super) const GENERATION_FINISH_STOP: &str = "stop";
pub(super) const GENERATION_FINISH_CANCELLED: &str = "cancelled";
pub(super) const GENERATION_FINISH_TRUNCATED: &str = "truncated";

/// Where the usage numbers on an attribution record came from.
///
/// `engine` means the backing engine REPORTED them and this host relayed them
/// unchanged. `absent` means it did not, and the record says so instead of
/// carrying a plausible number this host computed for itself: a synthesized
/// token count is indistinguishable on the wire from a measured one, and a
/// usage ledger that cannot tell them apart is worse than one with a hole.
pub(super) const USAGE_SOURCE_ENGINE: &str = "engine";
pub(super) const USAGE_SOURCE_ABSENT: &str = "absent";

/// The `object` discriminator on the standalone attribution frame, so a reader
/// can tell it from a content delta without inspecting the payload.
pub(super) const GENERATION_FRAME_OBJECT: &str = "codevalanche.generation";

/// How long a reconfigure may wait to DRAIN every slot before it refuses.
///
/// Draining is not optional: swapping the weights under a generation already
/// streaming would hand a caller half an answer from each of two models, and
/// the attribution record would name whichever engine happened to be current
/// when the record was written. A reconfigure that cannot get the pool to
/// itself refuses, retryable — it never proceeds partially.
pub(super) const RECONFIGURE_DRAIN_TIMEOUT: Duration = Duration::from_secs(30);

/// Nominal backoff for a reconfigure refused because the pool was busy.
pub(super) const RECONFIGURE_BUSY_RETRY_AFTER_MS: u64 = 500;

/// Why a stated protocol version could not be honoured. Both are refusals; the
/// route that received them spells them with its own prefix so a caller can
/// tell a chat refusal from a reconfigure refusal without guessing.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum ProtocolRefusal {
    NotInteger,
    Unsupported,
}

/// What a chat request declared about the protocol.
///
/// `None` is a legacy caller and is served exactly as this host always served
/// it. `Some(v)` is a caller that asked for the extension and will be given
/// attribution; `v` is already known-supported by the time this exists.
pub(super) fn read_protocol_version(body: &Value) -> Result<Option<i64>, ProtocolRefusal> {
    match body.get("codevalancheProtocolVersion") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => {
            let version = match number.as_i64() {
                Some(version) => version,
                None => return Err(ProtocolRefusal::NotInteger),
            };
            if !ENGINE_HOST_SUPPORTED_PROTOCOL_VERSIONS.contains(&version) {
                return Err(ProtocolRefusal::Unsupported);
            }
            Ok(Some(version))
        }
        Some(_) => Err(ProtocolRefusal::NotInteger),
    }
}

/// What a cancel attempt did.
///
/// Every variant is a DEFINED, typed answer. There is no path where a cancel is
/// silently ignored and no path where it panics — an id this host does not know
/// is REFUSED, which is information, not a shrug.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum CancelOutcome {
    /// The request was in flight and is now marked cancelled. Because the mark
    /// and the request's own completion transition are taken under the SAME
    /// lock, this answer is a PROMISE: the caller will receive the
    /// cancellation envelope, never a normal `[DONE]` completion.
    Cancelled,
    /// Already cancelled and not yet retired. Idempotent and acknowledged: a
    /// second cancel is not an error, and it is not a second cancellation.
    AlreadyCancelling,
    /// The request completed before this cancel arrived. There is nothing left
    /// to stop, and the caller already has its answer.
    AlreadyFinished,
    /// No such in-flight request, and none retired recently enough to still be
    /// remembered.
    Unknown,
}

/// Why a chat request could not claim its cancellation handle.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum RegisterRefusal {
    /// Another IN-FLIGHT request already claims this id. Fail-closed: a cancel
    /// for an ambiguous id would stop an unknown one of them, so the second
    /// claimant is refused BEFORE it occupies a slot or reaches an engine.
    DuplicateId,
}

/// The live cancellation state of every in-flight request, plus a bounded
/// memory of recently retired ids.
///
/// One mutex guards the whole thing on purpose: it is the LINEARIZATION POINT
/// that makes cancellation race-safe. "Mark this request cancelled" and "retire
/// this request as finished" cannot interleave, so a `Cancelled` answer and a
/// `[DONE]` completion can never both happen for the same request.
pub(super) struct CancelRegistry {
    pub(super) state: Mutex<CancelRegistryState>,
}

pub(super) struct CancelRegistryState {
    /// In-flight request id -> has it been cancelled?
    pub(super) live: HashMap<String, LiveCancellation>,
    /// Retired ids, oldest first; bounded by `FINISHED_REQUEST_MEMORY`.
    pub(super) finished_order: VecDeque<String>,
    pub(super) finished: HashSet<String>,
    /// Source of registration generations: every claim gets a fresh one, so a
    /// guard can only ever retire the registration it made.
    pub(super) next_generation: u64,
}

pub(super) struct LiveCancellation {
    pub(super) cancelled: Arc<AtomicBool>,
    pub(super) upstream: Option<std::net::TcpStream>,
    pub(super) generation: u64,
}

impl CancelRegistry {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(CancelRegistryState {
                live: HashMap::new(),
                finished_order: VecDeque::new(),
                finished: HashSet::new(),
                next_generation: 0,
            }),
        }
    }

    /// The registry state, recovered when a panic elsewhere poisoned the lock.
    /// Every critical section below leaves the maps consistent, so Stop keeps
    /// answering instead of turning one panicked request into a dead host.
    fn locked(&self) -> std::sync::MutexGuard<'_, CancelRegistryState> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Claim an id for an in-flight request. Fail-closed on a duplicate.
    pub(super) fn register(&self, id: &str) -> Result<u64, RegisterRefusal> {
        let mut state = self.locked();
        if state.live.contains_key(id) {
            return Err(RegisterRefusal::DuplicateId);
        }
        // Re-using a retired id is legitimate (a caller may retry with the same
        // handle), so the id leaves the finished memory as it goes live again.
        state.finished.remove(id);
        state.finished_order.retain(|retired| retired != id);
        let generation = state.next_generation;
        state.next_generation = state.next_generation.wrapping_add(1);
        state.live.insert(
            id.to_string(),
            LiveCancellation {
                cancelled: Arc::new(AtomicBool::new(false)),
                upstream: None,
                generation,
            },
        );
        Ok(generation)
    }

    /// Has this in-flight request been cancelled? The cheap per-frame check.
    pub(super) fn is_cancelled(&self, id: &str) -> bool {
        let state = self.locked();
        state
            .live
            .get(id)
            .is_some_and(|live| live.cancelled.load(Ordering::Acquire))
    }

    pub(super) fn signal(&self, id: &str) -> Arc<AtomicBool> {
        let state = self.locked();
        state
            .live
            .get(id)
            .map(|live| Arc::clone(&live.cancelled))
            .unwrap_or_else(|| Arc::new(AtomicBool::new(false)))
    }

    pub(super) fn attach_upstream(&self, id: &str, socket: std::net::TcpStream) {
        let mut state = self.locked();
        if let Some(live) = state.live.get_mut(id) {
            if live.cancelled.load(Ordering::Acquire) {
                let result = socket.shutdown(std::net::Shutdown::Both);
                eprintln!("engine cancel request={id} attach_after_cancel shutdown={result:?}");
            }
            live.upstream = Some(socket);
        } else {
            let _ = socket.shutdown(std::net::Shutdown::Both);
        }
    }

    pub(super) fn cancel(&self, id: &str) -> CancelOutcome {
        let mut state = self.locked();
        if let Some(live) = state.live.get_mut(id) {
            let repeated = live.cancelled.swap(true, Ordering::AcqRel);
            if let Some(socket) = &live.upstream {
                let result = socket.shutdown(std::net::Shutdown::Both);
                eprintln!("engine cancel request={id} repeated={repeated} shutdown={result:?}");
            } else {
                eprintln!("engine cancel request={id} repeated={repeated} awaiting_upstream");
            }
            return if repeated {
                CancelOutcome::AlreadyCancelling
            } else {
                CancelOutcome::Cancelled
            };
        }
        if state.finished.contains(id) {
            return CancelOutcome::AlreadyFinished;
        }
        CancelOutcome::Unknown
    }

    /// Retire an in-flight request and report whether it had been cancelled.
    ///
    /// This is the linearization point named above: a cancel that wins the lock
    /// before this call is guaranteed to be OBSERVED here, so the terminal
    /// frame the caller receives always agrees with the answer its cancel got.
    /// Idempotent — the RAII guard calls it again on every exit path.
    pub(super) fn finish(&self, id: &str) -> bool {
        let mut state = self.locked();
        Self::retire_locked(&mut state, id)
    }

    /// Retire `id` only while it is still the registration with this
    /// `generation`. A request may retire itself early at a manual checkpoint
    /// and a caller may then retry with the same handle; the first request's
    /// guard, dropping later, must not take the retry's registration with it.
    pub(super) fn finish_registration(&self, id: &str, generation: u64) -> bool {
        let mut state = self.locked();
        if state.live.get(id).map(|live| live.generation) != Some(generation) {
            return false;
        }
        Self::retire_locked(&mut state, id)
    }

    pub(super) fn retire_locked(state: &mut CancelRegistryState, id: &str) -> bool {
        let Some(live) = state.live.remove(id) else {
            return false;
        };
        if state.finished.insert(id.to_string()) {
            state.finished_order.push_back(id.to_string());
            while state.finished_order.len() > FINISHED_REQUEST_MEMORY {
                if let Some(evicted) = state.finished_order.pop_front() {
                    state.finished.remove(&evicted);
                }
            }
        }
        live.cancelled.load(Ordering::Acquire)
    }
}

/// RAII claim on a request id: however the request exits — normal completion,
/// refusal, or panic unwinding — the id is retired, so a later cancel can never
/// receive a stale `Cancelled` for work that is already over.
pub(super) struct RequestRegistration<'registry> {
    pub(super) registry: &'registry CancelRegistry,
    pub(super) id: String,
    pub(super) generation: u64,
}

impl Drop for RequestRegistration<'_> {
    fn drop(&mut self) {
        self.registry.finish_registration(&self.id, self.generation);
    }
}
