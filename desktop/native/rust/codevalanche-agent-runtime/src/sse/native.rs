//! Bounded, read-only observation of the canonical native store.
use super::{
    protocol,
    pump::{self, DeliveryRead, ObservationPort, PumpPort},
    wake::RunSubscription,
};
use crate::{kernel::WireEvent, AgentError, AgentResult, RealClock, RuntimeClock, RuntimeStore};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
pub trait ObservationIdentity: Send + Sync {
    fn revoked(&self) -> bool;
}
pub enum StreamRead {
    Frame(Vec<u8>),
    Pending,
    Closed,
}
struct QueueState {
    queued: AtomicUsize,
    pressure: crate::sse::pressure::Pressure,
    detached: AtomicBool,
    ending: Mutex<Option<Vec<u8>>>,
    subscription: RunSubscription,
}
pub struct ObservationStream {
    partial: Vec<u8>,
    receiver: Receiver<Vec<u8>>,
    state: Arc<QueueState>,
}
impl Drop for ObservationStream {
    fn drop(&mut self) {
        self.state.detached.store(true, Ordering::Release);
        self.state.subscription.wake.notify();
    }
}
impl ObservationStream {
    pub fn recv_timeout(&mut self, timeout: Duration) -> AgentResult<StreamRead> {
        let start = Instant::now();
        loop {
            match self
                .receiver
                .recv_timeout(timeout.saturating_sub(start.elapsed()))
            {
                Ok(bytes) => {
                    self.state.pressure.release(
                        bytes.len(),
                        &self.state.queued,
                        &self.state.subscription.wake,
                    );
                    // An observer can renew or lose its identity while a single large
                    // event spans writes. Never splice a terminal frame into its JSON.
                    if self.partial.is_empty() && bytes.ends_with(b"\n\n") {
                        return Ok(StreamRead::Frame(bytes));
                    }
                    if self.partial.is_empty() {
                        self.partial = bytes;
                    } else {
                        self.partial.extend_from_slice(&bytes);
                    }
                    if self.partial.ends_with(b"\n\n") {
                        return Ok(StreamRead::Frame(std::mem::take(&mut self.partial)));
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => return Ok(StreamRead::Pending),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    self.partial = Vec::new();
                    return Ok(
                        match self
                            .state
                            .ending
                            .lock()
                            .map_err(|_| failure("native_stream_unavailable"))?
                            .take()
                        {
                            Some(bytes) => StreamRead::Frame(bytes),
                            None => StreamRead::Closed,
                        },
                    );
                }
            }
        }
    }
}
pub fn observe_store(
    store: Arc<RuntimeStore>,
    run_id: String,
    after: u64,
    cancelled: Arc<AtomicBool>,
    identity: Arc<dyn ObservationIdentity>,
) -> AgentResult<ObservationStream> {
    protocol::initial(after)?;
    let head = store
        .read_window_for_wire(&run_id, after, 0)?
        .ok_or_else(|| AgentError::new(404, "run_not_found", "run_not_found"))?;
    let state = Arc::new(QueueState {
        queued: AtomicUsize::new(0),
        pressure: Default::default(),
        detached: AtomicBool::new(false),
        ending: Mutex::new(None),
        subscription: store.run_wakes.subscribe(&run_id),
    });
    let (sender, receiver) = mpsc::sync_channel(protocol::HIGH_WATER_MARK);
    let mut port = StorePort {
        store,
        run_id: run_id.clone(),
        sender,
        state: state.clone(),
        cancelled,
        identity,
        clock: Arc::new(RealClock),
        started: Instant::now(),
        last_queued: after,
        settled: head.terminal && after >= head.head_sequence,
        head: head.head_sequence,
        started_at: head.started_at,
        events: HashMap::new(),
    };
    std::thread::Builder::new()
        .name("native-run-observation".into())
        .spawn(move || {
            let _ = pump::observe(&mut port, &run_id, after);
        })?;
    Ok(ObservationStream {
        receiver,
        state,
        partial: Vec::new(),
    })
}
fn failure(code: &str) -> AgentError {
    AgentError::new(500, code, code)
}

pub(crate) fn heartbeat_headers(started_at: Option<&str>, head: u64) -> Vec<Value> {
    vec![json!({"kind":"run.started","ts":started_at}), json!({"seq":head})]
}

// Both transports encode the indexed event, never the projected header.
// Each writer owns removal because execution also needs the event for state frames.
pub(crate) fn encode_window_event(
    store: &RuntimeStore,
    events: &HashMap<u64, WireEvent>,
    header: &Value,
) -> AgentResult<String> {
    let seq = header["seq"]
        .as_u64()
        .ok_or_else(|| failure("native_stream_cursor_invalid"))?;
    let event = events.get(&seq).ok_or_else(|| failure("native_stream_event_unavailable"))?;
    Ok(store.encode_live_event(event))
}

struct StorePort {
    store: Arc<RuntimeStore>,
    run_id: String,
    sender: SyncSender<Vec<u8>>,
    state: Arc<QueueState>,
    cancelled: Arc<AtomicBool>,
    identity: Arc<dyn ObservationIdentity>,
    clock: Arc<dyn RuntimeClock>,
    started: Instant,
    last_queued: u64,
    settled: bool,
    head: u64,
    started_at: Option<String>,
    events: HashMap<u64, WireEvent>,
}
impl StorePort {
    fn enqueue(&self, bytes: Vec<u8>) -> bool {
        self.state.pressure.write(
            bytes,
            &self.sender,
            &self.state.queued,
            &self.state.subscription.wake,
            &self.state.detached,
            || self.detached(),
        )
    }
    fn consumer_gone(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || self.state.detached.load(Ordering::Acquire)
    }
}
impl PumpPort for StorePort {
    fn now_ms(&self) -> i64 {
        self.clock.unix_ms().min(i64::MAX as u64) as i64
    }
    fn settled(&self) -> bool {
        self.settled
    }
    fn detached(&self) -> bool {
        self.consumer_gone()
            || self.identity.revoked()
            || self.started.elapsed() >= Duration::from_millis(pump::OBSERVATION_MAX_MS)
    }
    fn available_slots(&self) -> usize {
        protocol::HIGH_WATER_MARK.saturating_sub(self.state.queued.load(Ordering::Acquire))
    }
    fn read_since(&mut self, _: &str, _: u64) -> AgentResult<Vec<Value>> {
        Err(failure("native_stream_requires_indexed_window"))
    }
    fn delivery_plan(&mut self, run_id: &str, state: &Value) -> AgentResult<DeliveryRead> {
        if run_id != self.run_id {
            return Err(failure("native_stream_run_mismatch"));
        }
        let after = state["lastObservedSeq"]
            .as_u64()
            .ok_or_else(|| failure("native_stream_cursor_invalid"))?;
        let limit = if self.available_slots() == 0 {
            0
        } else if state["replayRequired"] == true {
            1
        } else {
            protocol::HIGH_WATER_MARK
        };
        let window = self
            .store
            .read_window_for_wire(run_id, after, limit)?
            .ok_or_else(|| failure("run_not_found"))?;
        self.head = window.head_sequence;
        self.started_at = window.started_at;
        self.events.clear();
        let mut headers = Vec::with_capacity(window.events.len());
        for event in window.events {
            let header = json!({"runId":event.value["runId"],"seq":event.value["seq"],"kind":event.value["kind"]});
            if crate::projection_legacy_strings::contains_shadows(&header, &event.shadows) {
                return Err(failure("legacy_string_policy_unrepresentable"));
            }
            let seq = event.value["seq"]
                .as_u64()
                .ok_or_else(|| failure("native_stream_cursor_invalid"))?;
            headers.push(header);
            self.events.insert(seq, event);
        }
        // The consumer may have freed slots while the bounded store read ran.
        // With a zero-prefix read wait for the queue wake instead of fabricating unseen events.
        let slots = if limit == 0 {
            0
        } else {
            self.available_slots()
        };
        let projection = protocol::plan_window(
            &json!({"state":state,"runId":run_id,"logId":protocol::LOG_ID,"events":headers,"availableSlots":slots}),
            window.pending_count,
            window.head_sequence,
        )?;
        self.settled = window.terminal
            && projection["state"]["lastObservedSeq"]
                .as_u64()
                .is_some_and(|seq| seq >= self.head);
        Ok(DeliveryRead { projection })
    }
    fn heartbeat_events(&self, _: &str) -> AgentResult<Vec<Value>> {
        Ok(heartbeat_headers(self.started_at.as_deref(), self.head))
    }
    fn encode_event(&self, event: &Value) -> AgentResult<String> {
        encode_window_event(&self.store, &self.events, event)
    }
    fn release_window(&mut self) {
        self.events.clear();
    }
    fn write_event(&mut self, event: &Value) -> AgentResult<()> {
        let frame = protocol::frame("agent_event", &self.encode_event(event)?);
        let seq = event["seq"]
            .as_u64()
            .ok_or_else(|| failure("native_stream_cursor_invalid"))?;
        self.events.remove(&seq);
        if self.enqueue(frame) {
            self.last_queued = seq;
        }
        Ok(())
    }
    fn write(&mut self, bytes: Vec<u8>) -> AgentResult<()> {
        if bytes.starts_with(b"event: observe_end\n") || bytes.starts_with(b"event: error\n") {
            if !self.consumer_gone() {
                *self
                    .state
                    .ending
                    .lock()
                    .map_err(|_| failure("native_stream_unavailable"))? = Some(bytes);
            }
            return Ok(());
        }
        let lagged = bytes.starts_with(b"event: lagged\n");
        if self.enqueue(bytes) && lagged {
            self.last_queued = self.head;
        }
        Ok(())
    }
    fn change_token(&self) -> u64 {
        self.state.subscription.wake.generation()
    }
    fn wait_for_change(&mut self, before: u64, timeout: Duration) {
        self.state
            .subscription
            .wake
            .wait_since(before, timeout, || self.detached());
    }
}
impl ObservationPort for StorePort {
    fn observed_sequence(&self, _: u64) -> u64 {
        self.last_queued
    }
    fn cancelled(&self) -> bool {
        self.consumer_gone()
    }
    fn identity_revoked(&self) -> bool {
        self.identity.revoked()
    }
}

#[cfg(test)]
#[path = "observation_pressure_tests.rs"]
mod observation_pressure_tests;
