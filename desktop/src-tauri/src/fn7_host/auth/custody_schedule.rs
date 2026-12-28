//! Timing for one admitted generation. Wall time bounds the token lifetime.
//! A separate elapsed clock drives confirmation, retries and the idle watch.
use super::*;
use std::cell::Cell;

pub(crate) const IDLE_RECHECK: Duration = Duration::from_secs(5 * 60);
/// Work in progress renews this long before the 15 s window closes, so that a
/// streaming answer never waits for the account service.
pub(crate) const RENEWAL_LEAD_MS: f64 = 2_000.0;
pub(crate) const DEFERRED: &str = "background_deferred";

#[derive(Clone, Copy, PartialEq)]
enum Demand {
    Normal,
    Cached,
    Reconnected,
    /// The watch replaces a confirmation that still serves its readers.
    Renewal,
}
thread_local! { static DEMAND: Cell<Demand> = const { Cell::new(Demand::Normal) }; }

fn scoped<T>(value: Demand, work: impl FnOnce() -> T) -> T {
    struct Reset(Demand);
    impl Drop for Reset {
        fn drop(&mut self) {
            DEMAND.set(self.0)
        }
    }
    let _reset = Reset(DEMAND.replace(value));
    work()
}

pub(crate) fn with_background<T>(work: impl FnOnce() -> T) -> T {
    scoped(Demand::Cached, work)
}
pub(crate) fn with_reconnect<T>(work: impl FnOnce() -> T) -> T {
    if DEMAND.get() == Demand::Cached {
        return work();
    }
    scoped(Demand::Reconnected, work)
}

#[derive(Default)]
pub(super) struct Timing {
    verified: Option<f64>,
    retry_at: Option<f64>,
    limited_until: Option<f64>,
    /// When the service last failed to answer a check of a confirmed session.
    unreached: Option<f64>,
    failures: u32,
    reconnect: Option<f64>,
}

impl Timing {
    pub(super) fn confirmed(at: f64) -> Self {
        Self {
            verified: Some(at),
            ..Self::default()
        }
    }

    pub(super) fn success(&mut self, at: f64) {
        *self = Self {
            reconnect: self.reconnect,
            ..Self::confirmed(at)
        };
    }

    pub(super) fn failed(&mut self, at: f64, refused: bool, retry: Option<u64>) {
        self.verified = None;
        let delay = if refused {
            self.failures = 0;
            RECHECK_WINDOW_MS
        } else {
            let base = RECHECK_WINDOW_MS * (1u32 << self.failures.min(4)) as f64;
            self.failures = self.failures.saturating_add(1);
            let variation = (uuid::Uuid::new_v4().as_u128() % 1000) as f64 / 5000.;
            base * (1. + variation)
        };
        self.unreached = (!refused).then_some(at);
        self.limited_until = retry.map(|ms| Self::pause(at, ms));
        self.retry_at = Some((at + delay).max(self.limited_until.unwrap_or(at)));
    }

    /// The service may ask for a pause, never for more than an idle app takes.
    fn pause(at: f64, ms: u64) -> f64 {
        at + (ms as f64).min(IDLE_RECHECK.as_millis() as f64)
    }

    /// The last confirmation serves while the service cannot be reached, and
    /// for the trip of the check that asks it again.
    fn unreachable(&self, at: f64) -> bool {
        self.retry_at.is_some_and(|until| {
            let trip = if self.unreached.is_some() { 2. * SERVICE_TIMEOUT_MS as f64 } else { 0. };
            until + trip > at
        })
    }

    fn invalidate(&mut self, strikes: u32, at: f64) {
        self.verified = None;
        if strikes == 0 {
            self.limited_until = self.limited_until.filter(|until| *until > at);
            self.unreached = self.unreached.filter(|_| self.limited_until.is_some());
            self.retry_at = self.limited_until;
        }
    }

    /// A retry deadline is never brought forward, only the end of a confirmation.
    fn renewal_due(&self, at: f64) -> bool {
        let lead = if self.retry_at.is_some() { 0. } else { RENEWAL_LEAD_MS };
        self.due_in(at, true) <= lead
    }

    fn due_in(&self, at: f64, active: bool) -> f64 {
        if let Some(deadline) = self.retry_at {
            // Growing delays and a pause the service asks for spare an idle
            // app. Work in progress asks again after one window.
            let next = self.unreached.filter(|_| active)
                .map_or(deadline, |failed| (failed + RECHECK_WINDOW_MS).min(deadline));
            return next - at;
        }
        let Some(last) = self.verified else {
            return 0.0;
        };
        let period = if active {
            RECHECK_WINDOW_MS
        } else {
            IDLE_RECHECK.as_millis() as f64
        };
        if at < last {
            0.0
        } else {
            last + period - at
        }
    }
}

impl Entry {
    fn invalidate(&mut self, at: f64) {
        self.timing.invalidate(self.strikes, at);
        if let Some(flight) = &self.checking {
            flight
                .interrupted
                .store(true, std::sync::atomic::Ordering::Release);
        }
    }

    pub(super) fn usable(&self, wall: f64, at: f64) -> bool {
        self.fresh(wall, at)
            || (self.user.is_some()
                && self.strikes == 0
                && self.timing.unreachable(at))
    }
    /// The answer of a reader that a check during an outage must not hold.
    pub(super) fn unreached_answer(&self, wall: f64, at: f64) -> Option<Value> {
        let outage = self.timing.unreached.is_some() && self.usable(wall, at);
        self.user.clone().filter(|_| outage)
    }
    pub(super) fn fresh(&self, wall: f64, at: f64) -> bool {
        self.user.is_some()
            && self.strikes == 0
            && self.timing.verified.is_some()
            && self.timing.due_in(at, true) > 0.
            && self.last_verified_at.is_some_and(|last| wall >= last)
            && self.verified_until.is_some_and(|until| wall < until)
    }

    pub(super) fn cached_answer(
        &mut self,
        wall: f64,
        at: f64,
    ) -> Option<Result<Value, &'static str>> {
        if DEMAND.get() == Demand::Reconnected
            && self.timing.reconnect.is_none_or(|last| at - last >= 2_000.)
        {
            self.timing.reconnect = Some(at);
            self.invalidate(at);
        }
        let renewing =
            DEMAND.get() == Demand::Renewal && self.timing.renewal_due(at);
        if self.fresh(wall, at) && !renewing {
            return self.user.clone().map(Ok);
        }
        if DEMAND.get() == Demand::Cached {
            return Some(Err(DEFERRED));
        }
        if self.timing.retry_at.is_some() && self.timing.due_in(at, true) > 0. {
            if self.strikes != 0 {
                return Some(Err(codes::STATUS_UNAVAILABLE));
            }
            return self.user.clone().map(Ok);
        }
        None
    }
}

impl SupabaseCustody {
    /// Settle only this generation. The original access-token expiry remains
    /// authoritative even when a reply arrives after a long pause.
    pub(super) fn settle_recheck(
        &self,
        key: &str,
        generation: u64,
        mut outcome: Result<Value, &'static str>,
        retry: Option<u64>,
        flight: &Flight,
    ) {
        let mut state = self.lock();
        let now = self.now();
        let at = (self.elapsed)();
        state.prune(now);
        if let Some(entry) = state
            .entries
            .get_mut(key)
            .filter(|entry| entry.generation == generation)
        {
            entry.checking = None;
            if flight
                .interrupted
                .load(std::sync::atomic::Ordering::Acquire)
            {
                if let Some(ms) = retry {
                    let until = Timing::pause(at, ms).max(entry.timing.limited_until.unwrap_or(at));
                    entry.timing.limited_until = Some(until);
                    entry.timing.unreached = Some(at);
                    entry.timing.retry_at = Some(until.max(entry.timing.retry_at.unwrap_or(at)));
                    entry.timing.verified = None;
                    entry.verified_until = None;
                }
                outcome = Err(codes::STATUS_UNAVAILABLE);
            } else {
                match &outcome {
                    Ok(user) => {
                        entry.user = Some(user.clone());
                        entry.verified_until = Some(now + RECHECK_WINDOW_MS);
                        entry.last_verified_at = Some(now);
                        entry.timing.success(at);
                        entry.strikes = 0;
                    }
                    Err(reason) => {
                        let refused = *reason == codes::SESSION_REVOKED;
                        if refused {
                            entry.strikes += 1;
                        }
                        if identity_failure(reason)
                            || (refused
                                && (entry.user.is_none() || entry.strikes >= TOKEN_FAILURE_STRIKES))
                        {
                            state.entries.remove(key);
                        } else if let Some(user) = &entry.user {
                            entry.verified_until = None;
                            entry.timing.failed(at, refused, retry);
                            outcome = if entry.strikes > 0 {
                                Err(codes::STATUS_UNAVAILABLE)
                            } else {
                                Ok(user.clone())
                            };
                        }
                    }
                }
            }
        } else {
            outcome = Err(codes::SESSION_EXPIRED);
        }
        drop(state);
        flight.finish(outcome);
    }

    pub(crate) fn ready_for_delivery(&self, key: &str, subject: &str) -> bool {
        let wall = self.now();
        let at = (self.elapsed)();
        self.lock().entries.get(key).is_some_and(|entry| {
            entry.subject.as_deref() == Some(subject)
                && entry.expires > wall
                && entry.usable(wall, at)
        })
    }

    /// The first binding uses the grant's own online admission. Reinstalling
    /// the same reference under another jar generation starts a new check.
    pub(crate) fn bind_cookie(&self, key: &str, subject: &str, epoch: uuid::Uuid) {
        let mut state = self.lock();
        if let Some(entry) = state
            .entries
            .get_mut(key)
            .filter(|e| e.subject.as_deref() == Some(subject))
        {
            if entry
                .cookie
                .replace(epoch)
                .is_some_and(|previous| previous != epoch)
            {
                entry.invalidate((self.elapsed)());
            }
        }
    }

    pub(crate) fn invalidate_confirmations(&self) {
        let mut state = self.lock();
        let at = (self.elapsed)();
        for entry in state.entries.values_mut().filter(|e| e.subject.is_some()) {
            entry.invalidate(at);
        }
    }

    pub(crate) fn background_retry_seconds(&self) -> u64 {
        let at = (self.elapsed)();
        let wall = self.now();
        let wait = self
            .lock()
            .entries
            .values()
            .filter(|e| e.subject.is_some() && e.expires > wall)
            .map(|e| e.timing.due_in(at, false) as u64)
            .min()
            .unwrap_or_default();
        wait.div_ceil(1000).saturating_add(1)
    }

    /// The caller supplies only the current jar identity. Concurrent reads and
    /// the watch all acquire the same flight in verify_with.
    pub(crate) fn watch(self: &Arc<Self>, key: &str, subject: &str, active: impl FnOnce() -> bool) {
        let at = (self.elapsed)();
        let wall = self.now();
        let idle_due = {
            let state = self.lock();
            let Some(entry) = state.entries.get(key) else {
                return;
            };
            if entry.subject.as_deref() != Some(subject)
                || entry.expires <= wall
                || entry.checking.is_some()
                || !entry.timing.renewal_due(at)
            {
                return;
            }
            entry.timing.due_in(at, false) <= 0.
        };
        if idle_due || active() {
            let _ = traffic::during(traffic::Reason::Watch, || {
                scoped(Demand::Renewal, || self.verify_without_waiting(Some(key), subject))
            });
        }
    }
}
