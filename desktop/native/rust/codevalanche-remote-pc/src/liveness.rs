//! The four states a paired PC is shown in, plus the
//! messages that end a pairing (§9). Pure: the caller reports what each
//! attempt answered and asks for the state at a given time.
//!
//! | State | When |
//! |---|---|
//! | Connected | the last signed read succeeded within 15 s |
//! | Reconnecting | lost less than 60 s ago, retrying |
//! | Offline | unreachable for 60 s or more |
//! | Waiting for approval | paired, the host has not answered Allow |
//!
//! Retries back off with the relay's own policy (`relay::reconnect`): 1 s
//! doubling to 5 min with jitter, starting over after 30 s connected.
use codevalanche_phone_bridge::relay::reconnect::{system_random, Clock, Random, ReconnectBackoff, MAX_DELAY_MS, MIN_DELAY_MS, STABLE_RESET_MS};
use serde::Serialize;

pub const CONNECTED_FRESH_MS: u64 = 15_000;
pub const OFFLINE_AFTER_MS: u64 = 60_000;
/// While waiting for approval, one cheap signed read this often.
pub const APPROVAL_POLL_MS: u64 = 3_000;

/// How the other PC was reached.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Route {
    /// The LAN endpoint answered (home network).
    Home,
    /// Through the companion relay (internet).
    Internet,
}

/// What a UI row shows. Carries no secret, id or error code.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum PcState {
    #[serde(rename_all = "camelCase")]
    WaitingForApproval { match_number: String },
    #[serde(rename_all = "camelCase")]
    Connected { route: Route },
    #[serde(rename_all = "camelCase")]
    Reconnecting { lost_at: u64 },
    #[serde(rename_all = "camelCase")]
    Offline { last_seen_at: Option<u64> },
    /// The other PC removed this one ("Removed by <name>"). The secret is gone.
    Revoked,
    /// The other PC refused, or the window ran out ("Not approved").
    NotApproved,
    /// The other PC runs a Codevalanche without PC pairing.
    UpdateHost,
    /// Signatures are outside ±120 s ("Clocks differ by more than 2 minutes").
    ClockSkew,
    /// The other PC has PC access switched off (`remotePcs`); nothing is
    /// forgotten, it comes back when switched on.
    TurnedOffOnHost,
}

/// What one attempt (a `/health` pick plus a signed read) answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// 200 on a signed read.
    Answered(Route),
    /// 403 `device_pending_approval`.
    Pending,
    /// No endpoint answered over the pinned socket.
    Unreachable,
    /// 401 `unauthorized` after approval: revoked.
    Revoked,
    /// 401 `unauthorized` while waiting: refused (the host dropped the record).
    Refused,
    /// 401 `timestamp_out_of_tolerance`.
    ClockSkew,
    /// 403 `device_kind_disabled`: the host's `remotePcs` switch is off.
    TurnedOff,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ending {
    Revoked,
    NotApproved,
    UpdateHost,
}

pub struct Liveness {
    match_number: Option<String>,
    pending: bool,
    clock_skew: bool,
    turned_off: bool,
    ending: Option<Ending>,
    route: Option<Route>,
    last_success: Option<u64>,
    failing_since: Option<u64>,
    backoff: ReconnectBackoff,
    now: Clock,
}

impl Liveness {
    /// A PC just paired: waiting, with the number both screens show.
    pub fn waiting(match_number: String, now: Clock) -> Self {
        Self::with_random(Some(match_number), true, now, system_random())
    }

    /// A PC loaded from disk, approved earlier; nothing read yet.
    pub fn approved(now: Clock) -> Self {
        Self::with_random(None, false, now, system_random())
    }

    pub fn with_random(match_number: Option<String>, pending: bool, now: Clock, random: Random) -> Self {
        let backoff = ReconnectBackoff::new(MIN_DELAY_MS, MAX_DELAY_MS, STABLE_RESET_MS, random, now.clone());
        Self { match_number, pending, clock_skew: false, turned_off: false, ending: None, route: None, last_success: None, failing_since: None, backoff, now }
    }

    pub fn update_host(&mut self) {
        self.ending = Some(Ending::UpdateHost);
    }

    /// Record an attempt. Returns the delay (ms) before the next try, if any:
    /// `None` once the pairing has ended.
    pub fn record(&mut self, outcome: Outcome) -> Option<u64> {
        if self.ending.is_some() {
            return None;
        }
        let now = (self.now)();
        self.clock_skew = false;
        self.turned_off = false;
        match outcome {
            Outcome::Answered(route) => {
                self.pending = false;
                self.route = Some(route);
                self.last_success = Some(now);
                self.failing_since = None;
                self.backoff.connected();
                Some(CONNECTED_FRESH_MS / 3)
            }
            Outcome::Pending => {
                self.pending = true;
                self.last_success = Some(now);
                self.failing_since = None;
                Some(APPROVAL_POLL_MS)
            }
            Outcome::Revoked => {
                self.ending = Some(if self.pending { Ending::NotApproved } else { Ending::Revoked });
                None
            }
            Outcome::Refused => {
                self.ending = Some(Ending::NotApproved);
                None
            }
            Outcome::ClockSkew => {
                self.clock_skew = true;
                Some(self.backoff.next_delay())
            }
            Outcome::TurnedOff => {
                self.turned_off = true;
                Some(self.backoff.next_delay())
            }
            Outcome::Unreachable => {
                self.failing_since.get_or_insert(now);
                Some(self.backoff.next_delay())
            }
        }
    }

    pub fn state(&self) -> PcState {
        match self.ending {
            Some(Ending::Revoked) => return PcState::Revoked,
            Some(Ending::NotApproved) => return PcState::NotApproved,
            Some(Ending::UpdateHost) => return PcState::UpdateHost,
            None => {}
        }
        if self.clock_skew {
            return PcState::ClockSkew;
        }
        if self.turned_off {
            return PcState::TurnedOffOnHost;
        }
        if self.pending {
            return PcState::WaitingForApproval { match_number: self.match_number.clone().unwrap_or_default() };
        }
        let now = (self.now)();
        let fresh = self.last_success.is_some_and(|at| now.saturating_sub(at) < CONNECTED_FRESH_MS);
        if fresh && self.failing_since.is_none() {
            return PcState::Connected { route: self.route.unwrap_or(Route::Home) };
        }
        // Lost when the first attempt failed, or when the last success went stale.
        let lost_at = match (self.failing_since, self.last_success) {
            (Some(failing), _) => failing,
            (None, Some(success)) => success + CONNECTED_FRESH_MS,
            (None, None) => now,
        };
        if now.saturating_sub(lost_at) < OFFLINE_AFTER_MS {
            PcState::Reconnecting { lost_at }
        } else {
            PcState::Offline { last_seen_at: self.last_success }
        }
    }

    pub fn has_ended(&self) -> bool {
        self.ending.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    fn fixture(pending: bool) -> (Liveness, Arc<AtomicU64>) {
        let time = Arc::new(AtomicU64::new(1_000_000));
        let clock_time = Arc::clone(&time);
        let clock: Clock = Arc::new(move || clock_time.load(Ordering::SeqCst));
        (Liveness::with_random(Some("4821".into()), pending, clock, Arc::new(|| 0.5)), time)
    }

    #[test]
    fn waiting_then_approved_then_lost_reconnecting_and_offline_on_the_note_timings() {
        let (mut live, time) = fixture(true);
        assert_eq!(live.state(), PcState::WaitingForApproval { match_number: "4821".into() });
        assert_eq!(live.record(Outcome::Pending), Some(APPROVAL_POLL_MS));
        assert_eq!(live.record(Outcome::Answered(Route::Home)), Some(5_000));
        assert_eq!(live.state(), PcState::Connected { route: Route::Home });

        time.fetch_add(14_999, Ordering::SeqCst);
        assert_eq!(live.state(), PcState::Connected { route: Route::Home });
        time.fetch_add(1, Ordering::SeqCst);
        assert!(matches!(live.state(), PcState::Reconnecting { .. }), "a read older than 15 s is not Connected");

        // Back off with the relay's policy: 1 s, 2 s, 4 s (jitter 0.5 = none).
        assert_eq!(live.record(Outcome::Unreachable), Some(1_000));
        assert_eq!(live.record(Outcome::Unreachable), Some(2_000));
        assert_eq!(live.record(Outcome::Unreachable), Some(4_000));
        time.fetch_add(59_999, Ordering::SeqCst);
        assert!(matches!(live.state(), PcState::Reconnecting { .. }));
        time.fetch_add(1, Ordering::SeqCst);
        assert_eq!(live.state(), PcState::Offline { last_seen_at: Some(1_000_000) });

        assert_eq!(live.record(Outcome::Answered(Route::Home)), Some(5_000));
        assert_eq!(live.state(), PcState::Connected { route: Route::Home });
    }

    #[test]
    fn a_401_while_waiting_is_not_approved_and_after_approval_is_removed_and_both_stop_retrying() {
        let (mut waiting, _) = fixture(true);
        assert_eq!(waiting.record(Outcome::Revoked), None);
        assert_eq!(waiting.state(), PcState::NotApproved);
        assert_eq!(waiting.record(Outcome::Answered(Route::Home)), None, "an ended pairing never comes back by itself");

        let (mut approved, _) = fixture(true);
        approved.record(Outcome::Answered(Route::Home));
        assert_eq!(approved.record(Outcome::Revoked), None);
        assert_eq!(approved.state(), PcState::Revoked);
    }

    #[test]
    fn a_clock_difference_is_its_own_message_and_does_not_unpair() {
        let (mut live, _) = fixture(false);
        assert!(live.record(Outcome::ClockSkew).is_some());
        assert_eq!(live.state(), PcState::ClockSkew);
        assert!(!live.has_ended());
        live.record(Outcome::Answered(Route::Home));
        assert_eq!(live.state(), PcState::Connected { route: Route::Home });
    }

    #[test]
    fn pc_access_switched_off_on_the_host_is_a_message_not_an_ending() {
        let (mut live, _) = fixture(false);
        assert_eq!(live.record(Outcome::TurnedOff), Some(1_000));
        assert_eq!(live.state(), PcState::TurnedOffOnHost);
        assert!(!live.has_ended());
        live.record(Outcome::Answered(Route::Home));
        assert_eq!(live.state(), PcState::Connected { route: Route::Home });
    }
}
