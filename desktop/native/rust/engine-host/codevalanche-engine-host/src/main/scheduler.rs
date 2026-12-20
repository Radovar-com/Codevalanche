use super::*;

/// Why admission refused a request. Both variants are typed refusals, never
/// silent drops.
#[derive(Debug)]
pub(super) enum SlotRefusal {
    /// The bounded queue is at capacity: fail-closed, refuse immediately.
    QueueFull,
    /// The request was queued but no slot freed within the safety timeout.
    WaitTimeout,
}

/// FIFO slot scheduler: N concurrent requests over M slots with a BOUNDED
/// wait queue. Pure bookkeeping over slot indices — it owns no processes — so
/// its admission/fairness semantics are unit-pinned without spawning anything.
pub(super) struct Scheduler {
    pub(super) state: Mutex<SchedulerState>,
    pub(super) freed: Condvar,
    pub(super) queue_depth: usize,
}

pub(super) struct SchedulerState {
    /// Indices of slots nobody is using right now.
    pub(super) free_slots: Vec<usize>,
    /// Tickets of requests waiting for a slot, in arrival order. Only the
    /// FRONT ticket may take a freed slot: arrival order is service order.
    pub(super) queue: VecDeque<u64>,
    pub(super) next_ticket: u64,
}

impl Scheduler {
    pub(super) fn new(slot_count: usize, queue_depth: usize) -> Self {
        Self {
            state: Mutex::new(SchedulerState {
                // Reversed so slot 0 is handed out first (pop takes the tail).
                free_slots: (0..slot_count).rev().collect(),
                queue: VecDeque::new(),
                next_ticket: 0,
            }),
            freed: Condvar::new(),
            queue_depth,
        }
    }

    /// Admit a request: a free slot is leased immediately ONLY when no earlier
    /// request is still waiting (no barging past the queue); otherwise the
    /// request queues if the bounded queue has room, and is refused typed if
    /// it does not. Queued requests are served strictly in arrival order.
    pub(super) fn acquire(&self, timeout: Duration) -> Result<usize, SlotRefusal> {
        self.acquire_cancellable(timeout, None)
            .map(|slot| slot.expect("maintenance admission is never cancelled"))
    }

    pub(super) fn acquire_cancellable(
        &self,
        timeout: Duration,
        cancelled: Option<&dyn Fn() -> bool>,
    ) -> Result<Option<usize>, SlotRefusal> {
        let mut state = self.locked();
        if cancelled.is_some_and(|check| check()) {
            return Ok(None);
        }
        if state.queue.is_empty() {
            if let Some(slot) = state.free_slots.pop() {
                return Ok(Some(slot));
            }
        }
        if state.queue.len() >= self.queue_depth {
            // Fail-closed: the bound is the whole point. Refusing here is what
            // keeps overload a typed, retryable event instead of an unbounded
            // latency cliff.
            return Err(SlotRefusal::QueueFull);
        }
        let ticket = state.next_ticket;
        state.next_ticket += 1;
        state.queue.push_back(ticket);
        let deadline = Instant::now() + timeout;
        loop {
            if cancelled.is_some_and(|check| check()) {
                state.queue.retain(|queued| *queued != ticket);
                self.freed.notify_all();
                return Ok(None);
            }
            if state.queue.front() == Some(&ticket) {
                if let Some(slot) = state.free_slots.pop() {
                    state.queue.pop_front();
                    // More slots may be free: let the new front waiter check.
                    self.freed.notify_all();
                    return Ok(Some(slot));
                }
            }
            let now = Instant::now();
            if now >= deadline {
                state.queue.retain(|queued| *queued != ticket);
                self.freed.notify_all();
                return Err(SlotRefusal::WaitTimeout);
            }
            let (reacquired, _timed_out) = self
                .freed
                .wait_timeout(
                    state,
                    if cancelled.is_some() {
                        (deadline - now).min(Duration::from_millis(50))
                    } else {
                        deadline - now
                    },
                )
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state = reacquired;
        }
    }

    /// Return a leased slot to the free pool and wake the front waiter.
    pub(super) fn release(&self, slot: usize) {
        self.release_with_priority(slot, false);
    }

    /// A degraded slot remains claimable by explicit maintenance, but ordinary
    /// chat admission selects every healthy free slot before it. Inserting at
    /// the front matters because `acquire` pops from the tail.
    pub(super) fn release_with_priority(&self, slot: usize, deprioritized: bool) {
        let mut state = self.locked();
        if deprioritized {
            state.free_slots.insert(0, slot);
        } else {
            state.free_slots.push(slot);
        }
        self.freed.notify_all();
    }

    /// Claim one particular slot only when it is currently free and nobody is
    /// queued ahead of us. The idle reaper uses this instead of `acquire`: it
    /// may inspect a free slot, but it may never barge ahead of admitted work
    /// or touch a slot leased by an in-flight generation.
    pub(super) fn try_acquire_specific(&self, slot: usize) -> bool {
        let mut state = self.locked();
        if !state.queue.is_empty() {
            return false;
        }
        let Some(position) = state.free_slots.iter().position(|free| *free == slot) else {
            return false;
        };
        state.free_slots.swap_remove(position);
        true
    }

    /// Wait for one named slot without leasing any healthy peer while this one
    /// starts. Ordinary queued work keeps priority; this bounded maintenance
    /// wait never barges and never turns one slot's readiness timeout into a
    /// pool-wide outage.
    pub(super) fn acquire_specific(
        &self,
        slot: usize,
        timeout: Duration,
    ) -> Result<(), SlotRefusal> {
        let deadline = Instant::now() + timeout;
        let mut state = self.locked();
        loop {
            if state.queue.is_empty() {
                if let Some(position) = state.free_slots.iter().position(|free| *free == slot) {
                    state.free_slots.swap_remove(position);
                    return Ok(());
                }
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(SlotRefusal::WaitTimeout);
            }
            let (reacquired, _timed_out) = self
                .freed
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state = reacquired;
        }
    }

    #[cfg(test)]
    pub(super) fn queued_len(&self) -> usize {
        self.locked().queue.len()
    }

    /// The queue state, recovered when a panic elsewhere poisoned the lock.
    /// Every critical section above leaves the slot and ticket lists
    /// consistent, and a lease releases its slot while unwinding, where a
    /// second panic would abort the host and every queued request with it.
    fn locked(&self) -> std::sync::MutexGuard<'_, SchedulerState> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LeasePurpose {
    Maintenance,
    Chat,
}

/// RAII lease of one slot: dropping it releases the slot no matter which exit
/// path the request took (success, refusal, panic unwinding included).
pub(super) struct SlotLease<'pool> {
    pub(super) pool: &'pool ManagedPool,
    pub(super) slot: usize,
    pub(super) purpose: LeasePurpose,
}

impl<'pool> SlotLease<'pool> {
    pub(super) fn maintenance(pool: &'pool ManagedPool, slot: usize) -> Self {
        Self {
            pool,
            slot,
            purpose: LeasePurpose::Maintenance,
        }
    }

    pub(super) fn chat(pool: &'pool ManagedPool, slot: usize) -> Self {
        lock_leased_slot(&pool.slots[slot]).set_active(true, "chat_admitted");
        Self {
            pool,
            slot,
            purpose: LeasePurpose::Chat,
        }
    }
}

impl Drop for SlotLease<'_> {
    fn drop(&mut self) {
        let deprioritized = settle_returned_slot(&self.pool.slots[self.slot], self.purpose);
        self.pool
            .scheduler
            .release_with_priority(self.slot, deprioritized);
    }
}

/// A leased slot's residency record, recovered when a panic elsewhere poisoned
/// its lock. The lease runs while a panicking request unwinds, where a second
/// panic would abort the host and every queued request (Stop included) with
/// it; the record's fields are plain flags and timestamps, never half-written.
pub(super) fn lock_leased_slot<T>(slot: &Mutex<ResidentSlot<T>>) -> std::sync::MutexGuard<'_, ResidentSlot<T>> {
    slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Book a returned lease on its slot and say whether the slot should go to the
/// back of the free list (degraded slots are offered last).
pub(super) fn settle_returned_slot<T>(slot: &Mutex<ResidentSlot<T>>, purpose: LeasePurpose) -> bool {
    let mut resident = lock_leased_slot(slot);
    resident.mark_used(Instant::now());
    if purpose == LeasePurpose::Chat {
        resident.set_active(false, "chat_finished");
    }
    resident.is_degraded()
}
