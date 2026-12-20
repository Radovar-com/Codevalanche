use super::*;

#[derive(Default)]
pub(super) struct LeaseState {
    /// Requests that hold a live target right now. Published verbatim as
    /// `activeRequests`; the contract field used to be a hardcoded 0.
    pub(super) active: usize,
    /// Round claims survive the gaps between requests. IDs let an old guard
    /// release harmlessly after an explicit Stop invalidated its epoch.
    pub(super) rounds: std::collections::BTreeMap<
        String,
        std::collections::BTreeMap<u64, std::sync::Weak<std::sync::atomic::AtomicBool>>,
    >,
    pub(super) next_round_request: u64,
    pub(super) epoch: u64,
    /// True while a model switch is waiting for the ledger to drain. New
    /// leases WAIT rather than being refused, so a switch cannot be starved by
    /// a steady arrival of requests and no caller is turned away for asking at
    /// the wrong moment.
    pub(super) draining: bool,
    /// The last moment a request FINISHED (or, before any request, the moment
    /// the model became ready). Idleness is measured from completion, not from
    /// the start of a request — that off-by-one is what let the TTL ticker
    /// evict a model that was still writing tokens.
    pub(super) last_activity: Option<Instant>,
}

#[derive(Default)]
pub(super) struct Leases {
    pub(super) state: Mutex<LeaseState>,
    pub(super) changed: Condvar,
}

impl Leases {
    /// Take one lease, waiting out any switch that is currently draining.
    /// Bounded by the drain deadline the switch itself enforces, so this can
    /// never block longer than a switch can run.
    pub(super) fn acquire(self: &Arc<Self>) -> RequestLease {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while state.draining {
            state = self
                .changed
                .wait(state)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        state.active += 1;
        RequestLease {
            leases: Arc::clone(self),
            epoch: state.epoch,
            round_id: None,
            request_round: None,
        }
    }

    pub(super) fn try_acquire_idle(self: &Arc<Self>) -> Option<RequestLease> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.draining || state.active != 0 || !state.rounds.is_empty() {
            return None;
        }
        state.active += 1;
        Some(RequestLease {
            leases: Arc::clone(self),
            epoch: state.epoch,
            round_id: None,
            request_round: None,
        })
    }

    pub(super) fn active(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .active
    }

    pub(super) fn rounds(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .rounds
            .len()
    }

    pub(super) fn invalidate_rounds(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.epoch = state.epoch.wrapping_add(1);
        for requests in state.rounds.values() {
            for flag in requests.values().filter_map(std::sync::Weak::upgrade) {
                flag.store(true, std::sync::atomic::Ordering::Release);
            }
        }
        state.rounds.clear();
        self.changed.notify_all();
    }

    pub(super) fn touch(&self) {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .last_activity = Some(Instant::now());
    }

    /// Begin a switch: block new leases, then wait for the live ones to
    /// finish. Returns false when the deadline passed with work still in
    /// flight — the caller then REFUSES the switch rather than killing it.
    pub(super) fn begin_drain(&self, deadline: Duration) -> bool {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.draining = true;
        let started = Instant::now();
        while state.active > 0 || !state.rounds.is_empty() {
            let remaining = match deadline.checked_sub(started.elapsed()) {
                Some(remaining) if !remaining.is_zero() => remaining,
                _ => break,
            };
            let (next, _) = self
                .changed
                .wait_timeout(state, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state = next;
        }
        state.active == 0 && state.rounds.is_empty()
    }

    /// End a switch, whether it started a model or refused. Always paired with
    /// `begin_drain` through `DrainGuard` so an early return cannot leave the
    /// door shut.
    pub(super) fn end_drain(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.draining = false;
        self.changed.notify_all();
    }
}

/// Holds the drain open for exactly the scope of a switch.
pub(super) struct DrainGuard<'a> {
    pub(super) leases: &'a Arc<Leases>,
}

impl Drop for DrainGuard<'_> {
    fn drop(&mut self) {
        self.leases.end_drain();
    }
}

/// One in-flight request's claim on the loaded model (F-02).
///
/// RAII on purpose: a buffered reply, a streamed reply, a client that
/// disappeared mid-stream, a translation error and a panic all end the same
/// way — the value is dropped — so there is no exit from a request that can
/// forget to release the claim. Dropping also stamps the completion time, so
/// the idle clock measures silence rather than the start of a long generation.
pub struct RequestLease {
    pub(super) leases: Arc<Leases>,
    pub(super) epoch: u64,
    pub(super) round_id: Option<String>,
    pub(super) request_round: Option<(String, u64, Arc<std::sync::atomic::AtomicBool>)>,
}

/// Retain this claim in the run lifecycle, including between HTTP requests.
/// Drop it on completion, cancellation or error; viewers never own it.
pub struct RoundLease {
    pub(super) _claim: RequestLease,
}

impl RoundLease {
    /// Called only after the sole RPC custody registry has checked the token,
    /// exact model/artifact and instance binding for this round.
    pub fn request_lease(
        &self,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    ) -> Result<RequestLease, RuntimeRefusal> {
        let refused = || RuntimeRefusal {
            http_status: 409,
            code: "round_request_cancelled",
            message: "The round no longer authorizes this request.".into(),
        };
        let mut state = self
            ._claim
            .leases
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let id = self._claim.round_id.as_ref().ok_or_else(refused)?;
        if state.epoch != self._claim.epoch
            || !state.rounds.contains_key(id)
            || cancelled.load(std::sync::atomic::Ordering::Acquire)
        {
            return Err(refused());
        }
        let request = state
            .next_round_request
            .checked_add(1)
            .ok_or_else(|| RuntimeRefusal {
                http_status: 503,
                code: "round_request_counter_exhausted",
                message: "Round request registration capacity is exhausted.".into(),
            })?;
        state.next_round_request = request;
        state
            .rounds
            .get_mut(id)
            .expect("checked round")
            .insert(request, Arc::downgrade(&cancelled));
        // Existing-round work must pass a switch drain so the admitted run can
        // finish. New unrelated work still waits in Leases::acquire.
        state.active += 1;
        Ok(RequestLease {
            leases: Arc::clone(&self._claim.leases),
            epoch: self._claim.epoch,
            round_id: None,
            request_round: Some((id.clone(), request, cancelled)),
        })
    }
    /// The RPC publisher must validate this claim after its ready snapshot;
    /// an explicit Stop can invalidate it before another load becomes ready.
    pub fn is_valid(&self) -> bool {
        let state = self
            ._claim
            .leases
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.epoch == self._claim.epoch
            && self
                ._claim
                .round_id
                .as_ref()
                .is_some_and(|id| state.rounds.contains_key(id))
    }
}

impl RequestLease {
    pub fn has_round_authority(&self) -> bool {
        self.request_round.is_some()
    }

    /// Opaque server-minted identity, available only to a currently admitted
    /// request. An ordinary engine API key or a caller's ID alone is insufficient.
    #[allow(dead_code)] // Only the resident Messages adapter consumes this.
    pub(crate) fn authenticated_round(&self) -> Option<(&str, u64)> {
        let (id, request, cancelled) = self.request_round.as_ref()?;
        let state = self.leases.state.lock().ok()?;
        (state.epoch == self.epoch
            && !cancelled.load(std::sync::atomic::Ordering::Acquire)
            && state.rounds.get(id)?.contains_key(request))
            .then_some((id.as_str(), self.epoch))
    }
    /// A blocking worker needs custody after its facade returns cancellation.
    /// This hold grants no new round authority and does not bypass Stop epochs.
    pub(crate) fn retain_upstream(&self) -> Option<Self> {
        if !self.has_round_authority() {
            return None;
        }
        let mut state = self
            .leases
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.epoch != self.epoch {
            return None;
        }
        state.active += 1;
        Some(Self {
            leases: Arc::clone(&self.leases),
            epoch: self.epoch,
            round_id: None,
            request_round: None,
        })
    }
    /// Linearize publication against release/Stop. Once committed, a later
    /// round release cannot retroactively cancel already generated output.
    pub fn commit_round_authority(&mut self) -> Result<(), RuntimeRefusal> {
        let Some((id, request, flag)) = &self.request_round else {
            return Ok(());
        };
        let mut state = self
            .leases
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.epoch != self.epoch
            || flag.load(std::sync::atomic::Ordering::Acquire)
            || !state.rounds.contains_key(id)
        {
            return Err(RuntimeRefusal {
                http_status: 409,
                code: "round_request_cancelled",
                message: "The round was cancelled before output publication.".into(),
            });
        }
        state
            .rounds
            .get_mut(id)
            .expect("checked round")
            .remove(request);
        self.request_round = None;
        Ok(())
    }
    pub(super) fn into_round(mut self) -> Result<RoundLease, RuntimeRefusal> {
        {
            let mut state = self
                .leases
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.epoch != self.epoch {
                return Err(RuntimeRefusal {
                    http_status: 409,
                    code: crate::instance_binding::CHANGED,
                    message:
                        "The model was explicitly stopped before the round claim was committed."
                            .into(),
                });
            }
            let id = crate::mint_id("round");
            state.rounds.insert(id.clone(), Default::default());
            state.active -= 1;
            self.round_id = Some(id);
        }
        Ok(RoundLease { _claim: self })
    }
}

impl Drop for RequestLease {
    fn drop(&mut self) {
        let mut state = self
            .leases
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let released = if let Some(id) = &self.round_id {
            match state.rounds.remove(id) {
                Some(requests) => {
                    for flag in requests.values().filter_map(std::sync::Weak::upgrade) {
                        flag.store(true, std::sync::atomic::Ordering::Release);
                    }
                    true
                }
                None => false,
            }
        } else {
            if let Some((id, request, _)) = &self.request_round {
                if let Some(requests) = state.rounds.get_mut(id) {
                    requests.remove(request);
                }
            }
            state.active = state.active.saturating_sub(1);
            true
        };
        // A guard invalidated by explicit Stop belongs to the prior epoch;
        // its eventual drop must not postpone eviction of a later instance.
        if released && self.epoch == state.epoch {
            state.last_activity = Some(Instant::now());
        }
        self.leases.changed.notify_all();
    }
}
