//! Observe the listener that actually serves the native engine, not the
//! optional sidecar. One capacity-one signal is enough. Never open a socket,
//! create a task, inspect a request or hold a launch/session capability.
use super::http_ingress::live_state::LiveStateRegister;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};

const LIMIT: Duration = Duration::from_secs(15);
const MAX_GAP: Duration = Duration::from_secs(8);

#[derive(Clone)]
pub(crate) struct EngineLink {
    pub(super) ping: mpsc::Sender<()>,
    stop: watch::Receiver<bool>,
    publisher: Weak<LiveStateRegister>,
    last_check: Option<Instant>,
    listener_failure: Option<Failure>,
    publisher_failure: Option<Failure>,
}

#[derive(Clone, Copy)]
struct Failure {
    observed: Duration,
    stage: &'static str,
    reported: bool,
}

impl EngineLink {
    pub(super) fn new(register: &Arc<LiveStateRegister>, stop: watch::Receiver<bool>) -> (Self, mpsc::Receiver<()>) {
        let (ping, receiver) = mpsc::channel(1);
        (Self {
            ping,
            stop,
            publisher: Arc::downgrade(register),
            last_check: None,
            listener_failure: None,
            publisher_failure: None,
        }, receiver)
    }

    pub(crate) fn observe(&mut self, now: Instant, active: bool) {
        if *self.stop.borrow() || self.stop.has_changed().is_err() {
            self.last_check = None;
            self.listener_failure = None;
            self.publisher_failure = None;
            return;
        }
        let interval = self.last_check.take()
            .map(|last| now.saturating_duration_since(last))
            .filter(|elapsed| *elapsed <= MAX_GAP);
        if !active || interval.is_none() {
            // Forget unconfirmed suspicions. Keep a confirmed incident open
            // until a real reply, without counting time away from the screen.
            self.listener_failure = self.listener_failure.filter(|failure| failure.reported);
            self.publisher_failure = self.publisher_failure.filter(|failure| failure.reported);
        }
        if !active { return; }
        self.last_check = Some(now);
        let listener = match self.ping.try_send(()) {
            Err(mpsc::error::TrySendError::Closed(_)) => Some("listener_closed"),
            Err(mpsc::error::TrySendError::Full(_)) => Some("listener"),
            Ok(()) => None,
        };
        // A first probe or one after a long gap cannot prove liveness.
        let Some(elapsed) = interval else { return };
        Self::sample(&mut self.listener_failure, listener, elapsed);
        // A full ping queue says nothing about published state. Once the
        // listener is gone, however, its register is no longer being served.
        if listener == Some("listener_closed") { return; }
        if let Some(expired) = self.publisher.upgrade().and_then(|p| p.publisher_expired(now)) {
            Self::sample(&mut self.publisher_failure, expired.then_some("publisher"), elapsed);
        } else {
            // An empty generation or busy register cannot confirm recovery.
            self.publisher_failure = self.publisher_failure.filter(|f| f.reported);
        }
    }

    fn sample(failure: &mut Option<Failure>, stage: Option<&'static str>, elapsed: Duration) {
        let Some(stage) = stage else {
            if let Some(resolved) = failure.take().filter(|f| f.reported) {
                record("engine_link_recovered", resolved);
            }
            return;
        };
        match failure {
            Some(f) if f.stage == stage || f.reported => {
                f.observed = f.observed.saturating_add(elapsed);
                if !f.reported && f.observed >= LIMIT {
                    f.reported = true;
                    record("engine_link_stall", *f);
                }
            }
            // Two different short delays cannot add up to a confirmed stall.
            _ => *failure = Some(Failure { observed: Duration::ZERO, stage, reported: false }),
        }
    }
}

fn record(reason: &'static str, failure: Failure) {
    let detail = detail(failure.stage, failure.observed);
    crate::logging::info(reason, Some(detail.clone()));
    crate::server_error_journal::crash_box::note_stall(reason, detail);
}

pub(crate) fn detail(stage: &'static str, duration: Duration) -> serde_json::Value {
    serde_json::json!({ "stage": stage, "silentMs": duration.as_millis() as u64 })
}
