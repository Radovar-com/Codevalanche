use super::*;

/// How the backing engine is addressed.
pub(super) enum Backing {
    /// External process: the host only connects, never starts it.
    Proxy { chat_url: String },
    /// Self-managed slot pool: the host owns start/restart/stop of every slot.
    Managed(ManagedPool),
}

/// M self-managed engine slots plus the scheduler that leases them out.
pub(super) struct ManagedPool {
    /// One spawned engine per slot. Each slot has its OWN mutex so recovering
    /// one slot never blocks traffic (or recovery) on any other slot.
    pub(super) slots: Vec<Mutex<ResidentSlot<ManagedBacking>>>,
    pub(super) scheduler: Scheduler,
    /// Optional idle residency policy. Omitted on the command line means
    /// `None`: no reaper thread and therefore no default behavior change.
    pub(super) idle_evict: Option<Duration>,
}

pub(super) fn slot_circuit_backoff_ms(consecutive_failures: u32) -> u64 {
    let shift = consecutive_failures.saturating_sub(1).min(63);
    SLOT_CIRCUIT_BREAKER_BACKOFF_BASE_MS
        .saturating_mul(1_u64 << shift)
        .min(SLOT_CIRCUIT_BREAKER_BACKOFF_CAP_MS)
}

#[derive(Clone)]
pub(super) struct SlotCircuitFailure {
    pub(super) slot: usize,
    pub(super) consecutive_failures: u32,
    pub(super) open: bool,
    pub(super) retry_after_ms: Option<u64>,
    pub(super) diagnostic: String,
}

impl SlotCircuitFailure {
    pub(super) fn envelope(&self) -> Value {
        json!({
            "error": if self.open {
                "backing_engine_circuit_open"
            } else {
                "backing_engine_start_failed"
            },
            "done": true,
            "retryable": !self.open,
            "retryAfterMs": self.retry_after_ms,
            "detail": self.diagnostic,
            "circuitBreaker": {
                "slot": self.slot,
                "state": if self.open { "open" } else { "closed" },
                "consecutiveFailures": self.consecutive_failures,
                "failureThreshold": SLOT_CIRCUIT_BREAKER_FAILURE_THRESHOLD,
                "backoffBaseMs": SLOT_CIRCUIT_BREAKER_BACKOFF_BASE_MS,
                "backoffCapMs": SLOT_CIRCUIT_BREAKER_BACKOFF_CAP_MS,
            },
        })
    }
}

pub(super) struct SlotCircuitBreaker {
    pub(super) consecutive_failures: u32,
    pub(super) retry_not_before: Option<Instant>,
    pub(super) open: bool,
    pub(super) diagnostic: Option<String>,
}

impl SlotCircuitBreaker {
    pub(super) fn new() -> Self {
        Self {
            consecutive_failures: 0,
            retry_not_before: None,
            open: false,
            diagnostic: None,
        }
    }

    pub(super) fn is_degraded(&self) -> bool {
        self.consecutive_failures > 0
    }

    pub(super) fn reset(&mut self) {
        self.consecutive_failures = 0;
        self.retry_not_before = None;
        self.open = false;
        self.diagnostic = None;
    }

    pub(super) fn snapshot(&self, slot: usize) -> SlotCircuitFailure {
        SlotCircuitFailure {
            slot,
            consecutive_failures: self.consecutive_failures,
            open: self.open,
            retry_after_ms: if self.open {
                None
            } else {
                Some(slot_circuit_backoff_ms(self.consecutive_failures))
            },
            diagnostic: self
                .diagnostic
                .clone()
                .unwrap_or_else(|| "backing_engine_start_failed".to_string()),
        }
    }

    pub(super) fn refusal(&self, slot: usize, now: Instant) -> Option<SlotCircuitFailure> {
        // The slot mutex covers this decision through install or record_failure.
        // An open circuit never schedules a retry on behalf of the failed request.
        if self.retry_not_before.is_some_and(|until| now < until || (self.open && now == until)) {
            return Some(self.snapshot(slot));
        }
        None
    }

    pub(super) fn record_failure(
        &mut self,
        slot: usize,
        now: Instant,
        diagnostic: String,
    ) -> SlotCircuitFailure {
        self.consecutive_failures = self
            .consecutive_failures
            .saturating_add(1)
            .min(SLOT_CIRCUIT_BREAKER_FAILURE_THRESHOLD);
        self.diagnostic = Some(diagnostic);
        self.open = self.consecutive_failures >= SLOT_CIRCUIT_BREAKER_FAILURE_THRESHOLD;
        self.retry_not_before = if self.open {
            Some(now + SLOT_CIRCUIT_BREAKER_QUIET_PERIOD)
        } else {
            Some(now + Duration::from_millis(slot_circuit_backoff_ms(self.consecutive_failures)))
        };
        self.snapshot(slot)
    }
}

pub(super) enum ManagedSlotFailure {
    Circuit(SlotCircuitFailure),
    Internal(String),
}

impl ManagedSlotFailure {
    pub(super) fn envelope(&self) -> Value {
        match self {
            Self::Circuit(failure) => failure.envelope(),
            Self::Internal(detail) => {
                refusal_envelope_with_detail("backing_engine_start_failed", detail)
            }
        }
    }

    pub(super) fn status(&self) -> u16 {
        match self {
            Self::Circuit(_) => 503,
            Self::Internal(_) => 500,
        }
    }
}

/// A backing process plus the last time its slot completed admitted work.
///
/// The process is optional because eviction releases weights while retaining
/// the Rust host, its port, token, plan and generation identity. The generic
/// keeps the state transition independently unit-testable without fabricating
/// an operating-system `Child` handle.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ResidencyState {
    Cold,
    Loading,
    Warm,
    Busy,
    Evicting,
    Failed,
}

impl ResidencyState {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Cold => "cold",
            Self::Loading => "loading",
            Self::Warm => "warm",
            Self::Busy => "busy",
            Self::Evicting => "evicting",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ResidencyProtection {
    Active,
    Pinned,
    CleanupUnconfirmed,
}

#[derive(Clone, Debug)]
pub(super) struct ResidencyTransitionReceipt {
    pub(super) sequence: u64,
    pub(super) from: ResidencyState,
    pub(super) to: ResidencyState,
    pub(super) reason: String,
}

impl ResidencyTransitionReceipt {
    pub(super) fn document(&self) -> Value {
        json!({
            "sequence": self.sequence,
            "from": self.from.as_str(),
            "to": self.to.as_str(),
            "reason": self.reason,
        })
    }
}

pub(super) struct ResidentSlot<T> {
    pub(super) backing: Option<T>,
    pub(super) last_used: Instant,
    pub(super) circuit_breaker: SlotCircuitBreaker,
    pub(super) residency_state: ResidencyState,
    pub(super) pinned: bool,
    pub(super) active: bool,
    pub(super) transition_sequence: u64,
    pub(super) last_transition: ResidencyTransitionReceipt,
}

impl<T> ResidentSlot<T> {
    pub(super) fn new(backing: T, last_used: Instant) -> Self {
        Self {
            backing: Some(backing),
            last_used,
            circuit_breaker: SlotCircuitBreaker::new(),
            residency_state: ResidencyState::Warm,
            pinned: false,
            active: false,
            transition_sequence: 1,
            last_transition: ResidencyTransitionReceipt {
                sequence: 1,
                from: ResidencyState::Cold,
                to: ResidencyState::Warm,
                reason: "startup_prewarm".to_string(),
            },
        }
    }

    pub(super) fn cold(last_used: Instant) -> Self {
        Self {
            backing: None,
            last_used,
            circuit_breaker: SlotCircuitBreaker::new(),
            residency_state: ResidencyState::Cold,
            pinned: false,
            active: false,
            transition_sequence: 0,
            last_transition: ResidencyTransitionReceipt {
                sequence: 0,
                from: ResidencyState::Cold,
                to: ResidencyState::Cold,
                reason: "budget_deferred".to_string(),
            },
        }
    }

    pub(super) fn transition(&mut self, to: ResidencyState, reason: &str) {
        let from = self.residency_state;
        if from == to {
            return;
        }
        self.transition_sequence = self.transition_sequence.saturating_add(1);
        self.residency_state = to;
        self.last_transition = ResidencyTransitionReceipt {
            sequence: self.transition_sequence,
            from,
            to,
            reason: reason.to_string(),
        };
    }

    pub(super) fn is_resident(&self) -> bool {
        self.backing.is_some()
    }

    pub(super) fn last_used(&self) -> Instant {
        self.last_used
    }

    pub(super) fn mark_used(&mut self, used_at: Instant) {
        self.last_used = used_at;
    }

    pub(super) fn install(&mut self, backing: T, used_at: Instant) {
        self.backing = Some(backing);
        self.last_used = used_at;
        self.circuit_breaker.reset();
        self.transition(
            if self.active {
                ResidencyState::Busy
            } else {
                ResidencyState::Warm
            },
            "prewarm_ready",
        );
    }

    pub(super) fn evict(&mut self) -> Option<T> {
        self.backing.as_ref()?;
        self.transition(ResidencyState::Evicting, "forced_cleanup");
        let backing = self.backing.take();
        self.transition(ResidencyState::Cold, "cleanup_completed");
        backing
    }

    pub(super) fn begin_load(&mut self, reason: &str) {
        if self.backing.is_none() {
            self.transition(ResidencyState::Loading, reason);
        }
    }

    pub(super) fn mark_failed(&mut self, reason: &str) {
        self.backing = None;
        self.transition(ResidencyState::Failed, reason);
    }

    pub(super) fn set_active(&mut self, active: bool, reason: &str) {
        self.active = active;
        if self.backing.is_some() {
            self.transition(
                if active {
                    ResidencyState::Busy
                } else {
                    ResidencyState::Warm
                },
                reason,
            );
        }
    }

    pub(super) fn set_pinned(&mut self, pinned: bool, reason: &str) {
        if self.pinned == pinned {
            return;
        }
        self.pinned = pinned;
        self.transition_sequence = self.transition_sequence.saturating_add(1);
        self.last_transition = ResidencyTransitionReceipt {
            sequence: self.transition_sequence,
            from: self.residency_state,
            to: self.residency_state,
            reason: reason.to_string(),
        };
    }

    pub(super) fn begin_evict(&mut self, reason: &str) -> Result<Option<T>, ResidencyProtection> {
        if self.active {
            return Err(ResidencyProtection::Active);
        }
        if self.pinned {
            return Err(ResidencyProtection::Pinned);
        }
        if self.backing.is_none() {
            return Ok(None);
        }
        self.transition(ResidencyState::Evicting, reason);
        let backing = self.backing.take();
        self.transition(ResidencyState::Cold, "eviction_completed");
        Ok(backing)
    }

    pub(super) fn idle_expired(&self, now: Instant, timeout: Duration) -> bool {
        self.is_resident()
            && !self.active
            && !self.pinned
            && now.saturating_duration_since(self.last_used) >= timeout
    }

    pub(super) fn is_degraded(&self) -> bool {
        self.circuit_breaker.is_degraded()
    }

    pub(super) fn residency_document_fields(&self) -> Value {
        json!({
            "residencyState": self.residency_state.as_str(),
            "pinned": self.pinned,
            "active": self.active,
            "transitionReceipt": self.last_transition.document(),
        })
    }
}

/// After a transport failure on ONE slot in self-managed mode: decide whether
/// that slot's engine actually died, and if so reap+respawn IT ALONE. Returns
/// `Ok(Some(measured_ms))` when a respawn happened (the ACTUAL respawn
/// duration), `Ok(None)` when the slot's engine still answers health (the
/// failure was transient), `Err` when the respawn itself failed. Only the
/// affected slot's mutex is held: every other slot keeps serving — and can
/// even recover — concurrently.
pub(super) fn prewarm_managed_slot(
    config: &HostConfig,
    slot: usize,
    verify_resident_health: bool,
    restart_unresponsive: bool,
) -> Result<Option<u64>, ManagedSlotFailure> {
    // Lock ORDER: plan first, then the slot.
    let plan_guard = config.spawn_plan.lock().expect("spawn plan mutex poisoned");
    let (pool, plan) = match (&config.backing, plan_guard.as_ref()) {
        (Backing::Managed(pool), Some(plan)) => (pool, plan),
        _ => {
            return Err(ManagedSlotFailure::Internal(
                "backing_not_managed".to_string(),
            ))
        }
    };
    let mut resident = pool.slots[slot].lock().expect("slot mutex poisoned");
    if let Some(managed) = resident.backing.as_ref() {
        if !restart_unresponsive && (!verify_resident_health || managed_health_answers(managed)) {
            resident.circuit_breaker.reset();
            return Ok(None);
        }
    }
    // Death confirmed over the real socket: reap the corpse AND anything it
    // started, then respawn. A crashed engine can leave a helper process still
    // holding the port and the weights, and respawning on top of one is how a
    // recovery quietly turns into two engines.
    if let Some(stale) = resident.backing.as_mut() {
        kill_backing_tree(&mut stale.child).map_err(ManagedSlotFailure::Internal)?;
    }
    drop(resident.evict());
    if let Some(failure) = resident.circuit_breaker.refusal(slot, Instant::now()) {
        return Err(ManagedSlotFailure::Circuit(failure));
    }
    resident.begin_load("automatic_prewarm");
    match spawn_backing_engine(plan, &config.dialect) {
        Ok((fresh, measured_ms)) => {
            resident.install(fresh, Instant::now());
            Ok(Some(measured_ms))
        }
        Err(error) => {
            let diagnostic = bounded_redacted_diagnostic(&error, plan.credential_secret());
            let failure = resident
                .circuit_breaker
                .record_failure(slot, Instant::now(), diagnostic);
            resident.mark_failed("prewarm_failed");
            Err(ManagedSlotFailure::Circuit(failure))
        }
    }
}

pub(super) fn recover_managed_slot(
    config: &HostConfig,
    slot: usize,
    restart_unresponsive: bool,
) -> Result<Option<u64>, ManagedSlotFailure> {
    prewarm_managed_slot(config, slot, true, restart_unresponsive)
}

pub(super) fn managed_slot_transport(
    config: &HostConfig,
    slot: usize,
) -> Result<(String, Option<String>), ManagedSlotFailure> {
    use codevalanche_loopback_http::port_owner::Ownership;

    let Backing::Managed(pool) = &config.backing else {
        return Err(ManagedSlotFailure::Internal(
            "backing_not_managed".to_string(),
        ));
    };
    // A resident can disappear between requests, before any upstream call
    // could trigger recovery. Recheck that resident once under the normal
    // plan-then-slot locks. Never retry a fresh launch or replay a request.
    for verify_resident_health in [false, true] {
        let started = prewarm_managed_slot(config, slot, verify_resident_health, false)?;
        let resident = pool.slots[slot].lock().expect("slot mutex poisoned");
        let managed = resident
            .backing
            .as_ref()
            .ok_or_else(|| ManagedSlotFailure::Internal("backing_not_resident".to_string()))?;
        match backing_port_ownership(managed.pid, managed.port, managed.upstream_auth.as_deref()) {
            Ownership::Owned => {
                return Ok((managed.chat_url.clone(), managed.upstream_auth.clone()));
            }
            Ownership::Unobservable => break,
            Ownership::NotListening | Ownership::Foreign => {
                if started.is_some() {
                    break;
                }
            }
        }
    }
    Err(ManagedSlotFailure::Internal("backing_port_not_owned".to_string()))
}

/// The terminal envelope for a failed backing transport. In self-managed mode
/// the retry delay is the MEASURED respawn duration from `recover_managed_slot`
/// — never a nominal constant — and only the failing request's slot is
/// recovered. In proxy mode the host owns no process to respawn, so the
/// nominal constant is honest there.
pub(super) fn backing_failure_envelope(
    config: &HostConfig,
    slot: Option<usize>,
    error: &str,
) -> Value {
    match (&config.backing, slot) {
        (Backing::Proxy { .. }, _) => retryable_envelope(error, BACKING_UNREACHABLE_RETRY_AFTER_MS),
        (Backing::Managed(_), None) => refusal_envelope(&format!("{error}; backing_slot_unknown")),
        (Backing::Managed(_), Some(slot)) => match recover_managed_slot(config, slot, error.contains("backing_engine_response_timeout")) {
            Ok(Some(measured_respawn_ms)) => retryable_envelope(
                &format!("{error}; backing_engine_respawned"),
                measured_respawn_ms,
            ),
            // The engine still answers health: nothing was respawned, so no
            // respawn duration exists to advertise. The minimal legal delay is
            // a floor, not a claimed measurement.
            Ok(None) => retryable_envelope(&format!("{error}; backing_engine_alive"), 1),
            Err(failure) => failure.envelope(),
        },
    }
}
