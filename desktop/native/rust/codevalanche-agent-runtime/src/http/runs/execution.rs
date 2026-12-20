//! `POST runs/[runId]/run` and the execution stream `POST runs/[runId]/run/stream`.
//!
//! Both drive the same native execution cycle and answer through the shared
//! completion composer. The stream is the retained Node wrapper's flow: the
//! initial head is read before execution starts; frames are pumped from the
//! canonical store while the cycle runs; a detached client stops the viewer
//! only (productive work continues); a revoked run identity ends the stream with
//! `event: error`; otherwise the remaining events are flushed and the composed
//! envelope is sent as `final_response` (or a thrown failure as `event: error`).
use super::completion::{generated_request_id, Completion};
use super::service::{api_error, encoded, reply, RunsService};
use crate::{
    http::response::AgentResponse,
    kernel::{RunStatus, WireEvent},
    projection::{array, js_string, js_trim, truthy},
    sse::{
        native::{self, ObservationIdentity, StreamRead},
        protocol,
        pump::{self, DeliveryRead, PumpPort},
        wake::{RunSubscription, Wake},
    },
    AgentContext, AgentError, AgentResult, RealClock, RuntimeClock, RuntimeStore,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    time::Duration,
};

#[path = "send_stream.rs"]
mod send_stream;

const RETIRED_PROVIDER: &str = "loop-model";
const SEND_DECISION_FRAME_MAX_BYTES: usize = 64 * 1024;
const RETIRED_CODE: &str = "codevalanche_internal_loop_run_retired";
const RETIRED_MESSAGE: &str = "This run was driven by Codevalanche's retired internal loop and cannot be resumed. Start the task again to run it with the current agent.";

impl RunsService {
    /// The plain `/run` handler after the shared edge (authorization, body object
    /// and `RunBodySchema`) accepted the request.
    pub(super) fn run(
        &self,
        ctx: &AgentContext,
        id: &str,
        body: &Value,
    ) -> AgentResult<AgentResponse> {
        let mut context = ctx.clone();
        context.request_id = if truthy(&body["id"]) {
            js_string(&body["id"])
        } else {
            generated_request_id("req_run")
        };
        let completion = if body["action"] == "finish_run" {
            let reason = body["reason"].as_str().unwrap_or("completed");
            match self.runtime.api_action(
                &context,
                id,
                &json!({"action":"finish_run","reason":reason}),
            ) {
                Ok(state) => Completion::Response(encoded(
                    200,
                    json!({"requestId":context.request_id,"ok":true,"runId":id}),
                    Some(&state),
                    &[],
                    false,
                )?),
                Err(error) => Completion::Response(api_error(200, &context, id, error, false)),
            }
        } else {
            if self.runtime.store.head_sequence(id)? == 0 {
                return Ok(reply(
                    404,
                    json!({"ok":false,"runId":id,"error":"run_not_found"}),
                    false,
                ));
            }
            let prior = self.runtime.state(&context, id)?;
            let view = prior.logic_view();
            if array(&view["toolCalls"])
                .iter()
                .any(|tool| tool["providerId"] == RETIRED_PROVIDER)
                && matches!(RunStatus::read(view), Some(RunStatus::Running | RunStatus::WaitingApproval))
            {
                return Ok(reply(
                    409,
                    json!({"ok":false,"runId":id,"code":RETIRED_CODE,"error":RETIRED_MESSAGE}),
                    false,
                ));
            }
            match self.begin_execution(&context, id) {
                Err(message) => Completion::Thrown(message),
                Ok(()) => {
                    // The plain route has no viewer to detach: Node awaits the whole
                    // owned operation independently of the HTTP connection.
                    let subscription = self.runtime.store.run_wakes.subscribe(id);
                    let _ = self.await_settled(id, &|| false, &subscription.wake)?;
                    self.compose_completion(&context, id)?
                }
            }
        };
        let response = match completion {
            Completion::Response(response) => response,
            Completion::Thrown(message) => {
                return Ok(reply(500, json!({"ok":false,"error":message}), false))
            }
        };
        self.report_on_unverified_journal(&context, id, response)
    }

    /// Opens the execution stream after the route admitted the request.
    pub fn run_stream(
        &self,
        ctx: &AgentContext,
        id: &str,
        body: &crate::workspace::BodyState,
        cancelled: Arc<AtomicBool>,
        identity: Arc<dyn ObservationIdentity>,
    ) -> AgentResult<RunStreamAnswer> {
        // `await req.json().catch(() => ({}))`: malformed or absent becomes {}.
        let value = match body {
            crate::workspace::BodyState::Json(value) => value.clone(),
            _ => json!({}),
        };
        let parsed = super::edge::schema(
            "RunStreamBodySchema",
            &value,
            "Invalid request body",
            None,
            &[],
        );
        if parsed["ok"] != true {
            return Ok(RunStreamAnswer::Refused(reply(
                400,
                parsed["body"].clone(),
                false,
            )));
        }
        let body = &parsed["body"];
        let mut context = ctx.clone();
        context.request_id = match body["id"].as_str() {
            Some(id) if !js_trim(id).is_empty() => id.into(),
            _ => generated_request_id("req_run_stream"),
        };
        let initial = self
            .runtime
            .store
            .read_window_for_wire(id, 0, 0)?
            .map_or(0, |window| window.head_sequence);
        let begun = self.begin_execution(&context, id);
        self.stream_cycle(&context, id, initial, cancelled, identity, None, None, move |service, ctx, id, gone, wake| {
            if let Err(message) = begun {
                return Ok(Some((Completion::Thrown(message), None)));
            }
            match service.await_settled(id, gone, wake)? {
                Ok(()) => service.compose_completion(ctx, id).map(|response| Some((response, None))),
                Err(_) => Ok(None),
            }
        })
    }

    fn stream_cycle(
        &self,
        ctx: &AgentContext,
        id: &str,
        initial: u64,
        cancelled: Arc<AtomicBool>,
        identity: Arc<dyn ObservationIdentity>,
        first_frame: Option<Vec<u8>>,
        send_decisions_after: Option<u64>,
        wait: impl FnOnce(&RunsService, &AgentContext, &str, &dyn Fn() -> bool, &Wake)
            -> AgentResult<Option<(Completion, Option<u64>)>> + Send + 'static,
    ) -> AgentResult<RunStreamAnswer> {
        let shared = Arc::new(Shared::new(self.runtime.store.run_wakes.subscribe(id)));
        let (sender, receiver) = mpsc::sync_channel(protocol::HIGH_WATER_MARK);
        let service = RunsService::new(self.runtime.clone());
        let run_id = id.to_owned();
        let waiter_shared = shared.clone();
        let waiter_cancelled = cancelled.clone();
        let waiter_context = ctx.clone();
        let waiter_identity = identity.clone();
        let waiter = std::thread::Builder::new()
            .name("native-run-execution-completion".into())
            .spawn(move || {
                let gone = || waiter_cancelled.load(Ordering::Acquire)
                    || waiter_shared.detached.load(Ordering::Acquire)
                    || waiter_identity.revoked();
                let outcome = wait(
                    &service,
                    &waiter_context,
                    &run_id,
                    &gone,
                    &waiter_shared.subscription.wake,
                ).transpose();
                if let Ok(mut slot) = waiter_shared.outcome.lock() {
                    *slot = outcome;
                }
                waiter_shared.settled.store(true, Ordering::Release);
                waiter_shared.subscription.wake.notify();
            })?;
        let mut port = ExecutionPort {
            store: self.runtime.store.clone(),
            run_id: id.to_owned(),
            sender,
            shared: shared.clone(),
            cancelled,
            identity: identity.clone(),
            clock: Arc::new(RealClock),
            head: initial,
            started_at: None,
            events: HashMap::new(),
            send_decisions_after,
            send_decisions: None,
            send_state: SendState::default(),
        };
        let run_id = id.to_owned();
        std::thread::Builder::new()
            .name("native-run-execution-stream".into())
            .spawn(move || {
                port.drive(&run_id, initial, waiter);
            })?;
        Ok(RunStreamAnswer::Stream {
            headers: stream_headers(),
            stream: ExecutionStream {
                receiver,
                shared,
                first_frame,
                identity,
            },
        })
    }
}

/// The exact retained response headers of the execution stream.
pub fn stream_headers() -> BTreeMap<String, String> {
    BTreeMap::from([
        (
            "cache-control".into(),
            "no-cache, no-transform".into(),
        ),
        ("connection".into(), "keep-alive".into()),
        (
            "content-type".into(),
            "text/event-stream; charset=utf-8".into(),
        ),
    ])
}

pub enum RunStreamAnswer {
    /// An ordinary JSON refusal answered before any stream opened.
    Refused(AgentResponse),
    Stream {
        headers: BTreeMap<String, String>,
        stream: ExecutionStream,
    },
}

struct Shared {
    queued: AtomicUsize,
    pressure: crate::sse::pressure::Pressure,
    detached: AtomicBool,
    settled: AtomicBool,
    outcome: Mutex<Option<AgentResult<(Completion, Option<u64>)>>>,
    subscription: RunSubscription,
}

impl Shared {
    fn new(subscription: RunSubscription) -> Self {
        Self {
            queued: AtomicUsize::new(0),
            pressure: Default::default(),
            detached: AtomicBool::new(false),
            settled: AtomicBool::new(false),
            outcome: Mutex::new(None),
            subscription,
        }
    }
}

/// The consumer side. Dropping it detaches the viewer; productive work goes on.
pub struct ExecutionStream {
    first_frame: Option<Vec<u8>>,
    identity: Arc<dyn ObservationIdentity>,
    receiver: Receiver<Vec<u8>>,
    shared: Arc<Shared>,
}
impl Drop for ExecutionStream {
    fn drop(&mut self) {
        self.detach();
    }
}
impl ExecutionStream {
    pub fn recv_timeout(&mut self, timeout: Duration) -> AgentResult<StreamRead> {
        if self.identity.revoked() {
            if !self.shared.detached.swap(true, Ordering::AcqRel) {
                self.shared.subscription.wake.notify();
                return Ok(StreamRead::Frame(error_frame("codevalanche_agent_run_identity_revoked")));
            }
            return Ok(StreamRead::Closed);
        }
        if let Some(bytes) = self.first_frame.take() {
            return Ok(StreamRead::Frame(bytes));
        }
        match self.receiver.recv_timeout(timeout) {
            Ok(bytes) => {
                self.shared.pressure.release(
                    bytes.len(), &self.shared.queued, &self.shared.subscription.wake,
                );
                if self.identity.revoked() {
                    self.detach();
                    return Ok(StreamRead::Frame(error_frame("codevalanche_agent_run_identity_revoked")));
                }
                Ok(StreamRead::Frame(bytes))
            }
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(StreamRead::Pending),
            Err(mpsc::RecvTimeoutError::Disconnected) => Ok(StreamRead::Closed),
        }
    }
    /// Detaches the viewer (the request signal's abort).
    pub fn detach(&self) {
        self.shared.detached.store(true, Ordering::Release);
        self.shared.subscription.wake.notify();
    }
}

fn failure(code: &str) -> AgentError {
    AgentError::new(500, code, code)
}

struct ExecutionPort {
    store: Arc<RuntimeStore>,
    run_id: String,
    sender: SyncSender<Vec<u8>>,
    shared: Arc<Shared>,
    cancelled: Arc<AtomicBool>,
    identity: Arc<dyn ObservationIdentity>,
    clock: Arc<dyn RuntimeClock>,
    head: u64,
    started_at: Option<String>,
    events: HashMap<u64, WireEvent>,
    send_decisions_after: Option<u64>,
    send_decisions: Option<Value>,
    send_state: SendState,
}

/// The Send stream's `run_state` frames (P09 P1): the kernel's own reduced
/// decision after every delivered event that changes it, so a client displays
/// the engine's verdict instead of reducing the journal a second time.
///
/// The port folds each delivered committed event with the unchanged kernel
/// reducer (`kernel::apply_projection`); a cursor that does not continue the
/// fold (a join after seq 1, a gap) refolds from the store. Frames are written
/// only after the receipt's `stateSeq`, which already carried the state.
#[derive(Default)]
struct SendState {
    folded: Option<(u64, crate::kernel::WireProjection)>,
    last: Value,
}

/// The fields whose change emits a `run_state` frame.
fn send_state_fields(state: &Value) -> Value {
    json!({
        // Keep the flat status fields readable by older clients.
        "state": {
            "status": state["status"], "cancelRequested": state["cancelRequested"],
            "stopBoundary": super::turn_verdict::stop_boundary(state),
        },
        "status": state["status"],
        "cancelRequested": state["cancelRequested"],
        "pendingApprovalIds": state["pendingApprovalIds"],
        "pendingUserQuestion": state["pendingUserQuestion"],
        "recovery": state["recovery"],
    })
}

impl SendState {
    /// Folds `event` and answers its `run_state` frame when the decision moved.
    fn after_event(
        &mut self,
        store: &RuntimeStore,
        run_id: &str,
        event: &WireEvent,
        receipt: Option<u64>,
    ) -> Option<Vec<u8>> {
        receipt?;
        let seq = event.value["seq"].as_u64()?;
        let continued = matches!(&self.folded, Some((at, _)) if at + 1 == seq);
        let mut projection = if continued {
            self.folded.take()?.1
        } else {
            self.folded = None;
            let base = if seq == 1 {
                crate::kernel::projection_with_shadows(event.shadows.clone())
            } else {
                store.projection_through(run_id, seq - 1).ok().flatten()?
            };
            self.last = send_state_fields(base.logic_view());
            base
        };
        crate::kernel::apply_projection(&mut projection, &event.value).ok()?;
        let fields = send_state_fields(projection.logic_view());
        let moved = fields != self.last;
        self.last = fields;
        let frame = (moved && receipt.is_some_and(|receipt| seq > receipt))
            .then(|| send_state_frame(run_id, seq, &self.last, &projection));
        self.folded = Some((seq, projection));
        frame
    }
}

/// `event: run_state`, bounded by `SEND_DECISION_FRAME_MAX_BYTES`. An oversized
/// frame drops the question and recovery, then the approval ids, and says so
/// with `partial: true`; status and the Stop flag are always present.
fn send_state_frame(
    run_id: &str,
    seq: u64,
    fields: &Value,
    projection: &crate::kernel::WireProjection,
) -> Vec<u8> {
    let mut value = json!({"runId":run_id,"stateSeq":seq,"partial":false});
    for (key, field) in fields.as_object().into_iter().flatten() {
        value[key.as_str()] = field.clone();
    }
    let mut frame = protocol::frame(
        "run_state",
        &crate::projection_legacy_strings::encode(&value, &projection.shadows),
    );
    for dropped in [&["pendingUserQuestion", "recovery"][..], &["pendingApprovalIds"][..]] {
        if frame.len() <= SEND_DECISION_FRAME_MAX_BYTES {
            break;
        }
        value["partial"] = json!(true);
        for key in dropped {
            value[*key] = Value::Null;
        }
        frame = protocol::frame(
            "run_state",
            &crate::projection_legacy_strings::encode(&value, &projection.shadows),
        );
    }
    frame
}
impl ExecutionPort {
    fn client_gone(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || self.shared.detached.load(Ordering::Acquire)
    }
    fn drive(&mut self, run_id: &str, initial: u64, waiter: std::thread::JoinHandle<()>) {
        let mut state = match protocol::initial(initial) {
            Ok(state) => state,
            Err(error) => {
                let _ = self.write(error_frame(&error.message));
                return;
            }
        };
        match pump::pump(self, run_id, state.clone()) {
            Ok(next) => state = next,
            Err(error) => {
                if !self.client_gone() {
                    let _ = self.write(error_frame(pump::execution_error_message(&error)));
                }
                return;
            }
        }
        if self.client_gone() {
            return;
        }
        if self.identity.revoked() {
            let _ = self.write(error_frame("codevalanche_agent_run_identity_revoked"));
            return;
        }
        let _ = waiter.join();
        let outcome = self
            .shared
            .outcome
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        // The final flush: everything committed after the last delivered frame,
        // with at least one projection slot (Node `Math.max(1, slots)`).
        let flushed = match self.plan(run_id, &state, true).and_then(|read| {
            self.deliver(&read.projection)?;
            Ok(read.projection)
        }) {
            Ok(projection) => projection,
            Err(error) => {
                let _ = self.write(error_frame(&error.message));
                return;
            }
        };
        let frame = match outcome {
            Some(Ok((_, Some(head)))) if head != self.head => error_frame("send_projection_moved"),
            Some(Ok((_, Some(head))))
                if flushed["state"]["replayRequired"] == true
                    || flushed["state"]["lastObservedSeq"].as_u64() != Some(head) =>
            {
                error_frame("send_projection_incomplete")
            }
            Some(Ok((Completion::Response(response), _))) => {
                match String::from_utf8(response.body) {
                    Ok(data) => protocol::frame("final_response", &data),
                    Err(_) => error_frame("agent_response_invalid"),
                }
            }
            Some(Ok((Completion::Thrown(message), _))) => error_frame(&message),
            Some(Err(error)) => error_frame(&error.message),
            None => return,
        };
        let _ = self.write(frame);
    }
    fn plan(&mut self, run_id: &str, state: &Value, final_flush: bool) -> AgentResult<DeliveryRead> {
        if run_id != self.run_id {
            return Err(failure("native_stream_run_mismatch"));
        }
        let after = state["lastObservedSeq"]
            .as_u64()
            .ok_or_else(|| failure("native_stream_cursor_invalid"))?;
        let available = if final_flush {
            self.available_slots().max(1)
        } else {
            self.available_slots()
        };
        let limit = if available == 0 {
            0
        } else if state["replayRequired"] == true {
            1
        } else {
            protocol::HIGH_WATER_MARK
        };
        self.events.clear();
        self.send_decisions = None;
        let window = match self.send_decisions_after {
            Some(seq) => self.store.read_send_window_for_wire(run_id, after, limit, seq)?,
            None => self.store.read_window_for_wire(run_id, after, limit)?,
        };
        let Some(window) = window else {
            let projection = protocol::plan_window(
                &json!({"state":state,"runId":run_id,"logId":protocol::LOG_ID,"events":[],"availableSlots":available}),
                0,
                self.head,
            )?;
            return Ok(DeliveryRead { projection });
        };
        self.head = window.head_sequence;
        self.started_at = window.started_at;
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
        let slots = if limit == 0 {
            0
        } else if final_flush {
            self.available_slots().max(1)
        } else {
            self.available_slots()
        };
        let projection = protocol::plan_window(
            &json!({"state":state,"runId":run_id,"logId":protocol::LOG_ID,"events":headers,"availableSlots":slots}),
            window.pending_count,
            window.head_sequence,
        )?;
        if projection["state"]["replayRequired"] == false {
            self.send_decisions = window.send_decisions;
        }
        Ok(DeliveryRead { projection })
    }
}
/// Encodes a run-stream error identically in the runtime and native transport.
pub fn error_frame(message: &str) -> Vec<u8> {
    protocol::frame(
        "error",
        &codevalanche_projects::fs::json_stringify(&json!({"message":message}), false),
    )
}
impl PumpPort for ExecutionPort {
    fn now_ms(&self) -> i64 {
        self.clock.unix_ms().min(i64::MAX as u64) as i64
    }
    fn settled(&self) -> bool {
        self.shared.settled.load(Ordering::Acquire)
    }
    fn detached(&self) -> bool {
        self.client_gone() || self.identity.revoked()
    }
    fn available_slots(&self) -> usize {
        protocol::HIGH_WATER_MARK.saturating_sub(self.shared.queued.load(Ordering::Acquire))
    }
    fn read_since(&mut self, _: &str, _: u64) -> AgentResult<Vec<Value>> {
        Err(failure("native_stream_requires_indexed_window"))
    }
    fn delivery_plan(&mut self, run_id: &str, state: &Value) -> AgentResult<DeliveryRead> {
        self.plan(run_id, state, false)
    }
    fn heartbeat_events(&self, _: &str) -> AgentResult<Vec<Value>> {
        Ok(native::heartbeat_headers(self.started_at.as_deref(), self.head))
    }
    fn encode_event(&self, event: &Value) -> AgentResult<String> {
        native::encode_window_event(&self.store, &self.events, event)
    }
    fn release_window(&mut self) {
        self.events.clear();
    }
    fn write_event(&mut self, event: &Value) -> AgentResult<()> {
        let data = self.encode_event(event)?;
        let mut frame = protocol::frame("agent_event", &data);
        drop(data);
        // The state after this event rides in the event's own queue slot.
        if let Some(event) = event["seq"].as_u64().and_then(|seq| self.events.remove(&seq)) {
            if let Some(state) =
                self.send_state.after_event(&self.store, &self.run_id, &event, self.send_decisions_after)
            {
                frame.extend(state);
            }
        }
        if self.send_decisions.as_ref().is_some_and(|state| state["stateSeq"] == event["seq"]) {
            let state = self.send_decisions.take().unwrap();
            let encoded = codevalanche_projects::fs::json_stringify(&state, false);
            let mut decisions_frame = protocol::frame("run_decisions", &encoded);
            if decisions_frame.len() > SEND_DECISION_FRAME_MAX_BYTES {
                let unavailable = codevalanche_projects::fs::json_stringify(
                    &json!({"runId":state["runId"],"stateSeq":state["stateSeq"],"decisions":null}), false);
                decisions_frame = protocol::frame("run_decisions", &unavailable);
            }
            // Share the last event's queue slot. An observation frame cannot cause lag.
            frame.extend(decisions_frame);
        }
        self.write(frame)
    }
    fn write(&mut self, bytes: Vec<u8>) -> AgentResult<()> {
        self.shared.pressure.write(
            bytes,
            &self.sender,
            &self.shared.queued,
            &self.shared.subscription.wake,
            &self.shared.detached,
            || self.detached(),
        );
        Ok(())
    }
    fn change_token(&self) -> u64 {
        self.shared.subscription.wake.generation()
    }
    fn wait_for_change(&mut self, before: u64, timeout: Duration) {
        self.shared
            .subscription
            .wake
            .wait_since(before, timeout, || self.detached() || self.settled());
    }
}

#[cfg(test)]
mod send_decision_tests {
    use super::*;
    use crate::JournalConfig;

    struct CurrentIdentity;

    impl ObservationIdentity for CurrentIdentity {
        fn revoked(&self) -> bool {
            false
        }
    }

    #[test]
    fn send_decision_frame_matches_committed_window_and_respects_lag() {
        let temp = tempfile::tempdir().unwrap();
        let now = "2026-11-29T00:00:00.000Z";
        let id = "run_send_decision";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "send-decision-test".into(),
            external_key: None,
            created_at: now.into(),
        }).unwrap();
        store.append(id, "run.started", &json!({
            "actor":{"id":"fixture-user","kind":"local_user"},
            "workspace":{"id":"fixture-workspace"},
            "permissionSnapshot":[]
        }), now).unwrap();
        store.append(id, "plan.proposed", &json!({
            "planId":"review","providerId":"fixture","goal":"Review","summary":"x".repeat(80 * 1024),"steps":[]
        }), now).unwrap();
        store.append(id, "run.cancel.requested", &json!({"reason":"user"}), now).unwrap();

        let shared = Arc::new(Shared::new(store.run_wakes.subscribe(id)));
        let (sender, receiver) = mpsc::sync_channel(protocol::HIGH_WATER_MARK);
        let mut port = ExecutionPort {
            store: store.clone(), run_id: id.into(), sender, shared: shared.clone(),
            cancelled: Arc::new(AtomicBool::new(false)), identity: Arc::new(CurrentIdentity),
            clock: Arc::new(RealClock), head: 1, started_at: None, events: HashMap::new(),
            send_decisions_after: Some(1), send_decisions: None, send_state: SendState::default(),
        };
        let initial = protocol::initial(1).unwrap();
        let window = port.plan(id, &initial, false).unwrap();
        let heartbeat = port.heartbeat_events(id).unwrap();
        assert_eq!(heartbeat, vec![json!({"kind":"run.started","ts":now}), json!({"seq":3})]);
        assert_eq!(port.encode_event(&json!({"seq":null})).unwrap_err().code, "native_stream_cursor_invalid");
        assert_eq!(port.encode_event(&json!({"seq":4})).unwrap_err().code, "native_stream_event_unavailable");
        store.append(id, "run.cancelled", &json!({"reason":"user"}), now).unwrap();
        port.deliver(&window.projection).unwrap();
        assert_eq!(shared.queued.load(Ordering::Acquire), 2);
        let plan_event = String::from_utf8(receiver.try_recv().unwrap()).unwrap();
        assert!(plan_event.starts_with("event: agent_event\n"));
        assert!(!plan_event.contains("event: run_decisions"));
        let last = String::from_utf8(receiver.try_recv().unwrap()).unwrap();
        let (event, frame) = last.split_once("\n\nevent: run_decisions\ndata: ").unwrap();
        assert!(event.contains("\"seq\":3"));
        let decision: Value = serde_json::from_str(frame.trim()).unwrap();
        assert_eq!(decision["stateSeq"], 3);
        assert_eq!(decision["decisions"]["status"], "cancel_requested");
        assert_eq!(decision["decisions"]["planId"], "review");
        assert!(frame.len() < 1024);

        shared.queued.store(protocol::HIGH_WATER_MARK - 1, Ordering::Release);
        let lag = port.plan(id, &initial, false).unwrap();
        port.deliver(&lag.projection).unwrap();
        assert!(port.events.is_empty(), "lag does not pin the replay payload");
        let last = String::from_utf8(receiver.try_recv().unwrap()).unwrap();
        assert!(last.starts_with("event: lagged\n"));
        assert!(!last.contains("event: run_decisions"));
    }

    #[test]
    fn send_terminal_decision_matches_the_delivered_cursor_once() {
        for (status, terminal_kind, stop_cursor) in [
            ("finished", "run.finished", None),
            ("failed", "run.failed", None),
            ("cancelled", "run.cancelled", Some(2)),
            ("cancelled", "run.cancelled", Some(1)),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let now = "2026-11-29T00:00:00.000Z";
            let id = "run_terminal_decision";
            let store = RuntimeStore::open(JournalConfig {
                root_dir: temp.path().join("journal"),
                owner_id: "send-decision-test".into(),
                external_key: None,
                created_at: now.into(),
            })
            .unwrap();
            let start = json!({
                "actor":{"id":"fixture-user","kind":"local_user"},
                "workspace":{"id":"fixture-workspace"},
                "permissionSnapshot":[]
            });
            store.append(id, "run.started", &start, now).unwrap();
            if stop_cursor.is_some() {
                store.append(id, "run.cancel.requested", &json!({"reason":"user"}), now).unwrap();
            }
            store.append(id, terminal_kind, &json!({"reason":"fixture"}), now).unwrap();
            let after = stop_cursor.unwrap_or(1);
            let terminal_seq = store.head_sequence(id).unwrap();
            if terminal_seq - after > 1 {
                let prefix = store.read_send_window_for_wire(id, after, 1, 1).unwrap().unwrap();
                assert_eq!(prefix.events.len(), 1);
                assert!(prefix.send_decisions.is_none());
            }
            let shared = Arc::new(Shared::new(store.run_wakes.subscribe(id)));
            let (sender, receiver) = mpsc::sync_channel(protocol::HIGH_WATER_MARK);
            let mut port = ExecutionPort {
                store: store.clone(),
                run_id: id.into(),
                sender,
                shared: shared.clone(),
                cancelled: Arc::new(AtomicBool::new(false)),
                identity: Arc::new(CurrentIdentity),
                clock: Arc::new(RealClock),
                head: after,
                started_at: None,
                events: HashMap::new(),
                send_decisions_after: Some(1),
                send_decisions: None,
                send_state: SendState::default(),
            };
            let cursor = protocol::initial(after).unwrap();
            let window = port.plan(id, &cursor, false).unwrap();
            assert_eq!(window.projection["state"]["lastObservedSeq"], terminal_seq);
            port.deliver(&window.projection).unwrap();
            let packets: Vec<_> = receiver.try_iter().collect();
            assert_eq!(packets.len() as u64, terminal_seq - after);
            assert_eq!(shared.queued.load(Ordering::Acquire), packets.len());
            let (last, earlier) = packets.split_last().unwrap();
            assert!(earlier.iter().all(|packet| !String::from_utf8_lossy(packet).contains("event: run_decisions")));
            let last = std::str::from_utf8(last).unwrap();
            assert_eq!(last.matches("event: run_decisions").count(), 1, "{terminal_kind}");
            let (event, frame) = last.split_once("\n\nevent: run_decisions\ndata: ").unwrap();
            let event: Value =
                serde_json::from_str(event.split("\n\n").next().unwrap().strip_prefix("event: agent_event\ndata: ").unwrap())
                    .unwrap();
            assert_eq!(event["seq"], terminal_seq);
            assert_eq!(event["kind"], terminal_kind);
            let decision: Value = serde_json::from_str(frame.trim()).unwrap();
            assert_eq!(decision["runId"], id);
            assert_eq!(decision["stateSeq"], terminal_seq);
            assert_eq!(decision["decisions"]["status"], status);

            // Neither a late append to another run nor the final drain can
            // replay a decision we already delivered for this run.
            shared.queued.store(0, Ordering::Release);
            let late = store
                .append(id, "run.checkpointed", &json!({"note":"late fixture"}), now)
                .unwrap_err();
            assert!(late.message.contains("event_after_terminal"));
            store.append("run_other", "run.started", &start, now).unwrap();
            let final_drain = port.plan(id, &window.projection["state"], true).unwrap();
            assert_eq!(final_drain.projection["state"], window.projection["state"]);
            port.deliver(&final_drain.projection).unwrap();
            assert!(receiver.try_recv().is_err());

            // An earlier replay that has already received the terminal
            // snapshot in the receipt must not emit it a second time.
            port.send_decisions_after = Some(terminal_seq);
            let replay = port.plan(id, &cursor, false).unwrap();
            port.deliver(&replay.projection).unwrap();
            let replay: Vec<_> = receiver.try_iter().collect();
            assert_eq!(replay.len() as u64, terminal_seq - after);
            assert!(replay.iter().all(|packet| !String::from_utf8_lossy(packet).contains("event: run_decisions")));
        }
    }

    /// SSE frames of one queue packet, in order: `(event, data)`.
    fn packet_frames(packet: &[u8]) -> Vec<(String, Value)> {
        std::str::from_utf8(packet)
            .unwrap()
            .split("\n\n")
            .filter(|frame| !frame.is_empty())
            .map(|frame| {
                let (event, data) = frame.split_once("\ndata: ").unwrap();
                (event.strip_prefix("event: ").unwrap().to_owned(), serde_json::from_str(data).unwrap())
            })
            .collect()
    }

    #[test]
    fn every_status_change_has_a_state_frame() {
        let temp = tempfile::tempdir().unwrap();
        let now = "2026-12-05T00:00:00.000Z";
        let id = "run_every_state";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "send-state-test".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let tool = json!({"toolCallId":"t1","capabilityId":"terminal.exec","providerId":"fixture","input":{},"cancelPolicy":"boundary_only"});
        let script: Vec<(&str, Value)> = vec![
            ("run.started", json!({"actor":{"id":"fixture-user","kind":"local_user"},"workspace":{"id":"fixture-workspace"},"permissionSnapshot":[]})),
            ("tool.requested", tool),
            ("approval.requested", json!({"approvalId":"a1","scope":"terminal.exec","toolCallId":"t1"})),
            ("approval.granted", json!({"approvalId":"a1","scope":"terminal.exec","toolCallId":"t1","grant":"once"})),
            ("plan.proposed", json!({"planId":"p1","providerId":"fixture","goal":"Review","summary":"s","steps":[]})),
            ("user_question.requested", json!({"requestId":"q1","toolCallId":"t1","providerId":"fixture","questions":[{"question":"Which?","header":"Pick","options":[{"label":"A"},{"label":"B"}]}]})),
            ("user_question.answered", json!({"requestId":"q1","toolCallId":"t1","providerId":"fixture","answers":{"Which?":"A"}})),
            ("tool.started", json!({"toolCallId":"t1","capabilityId":"terminal.exec","providerId":"fixture"})),
            ("tool.resolved", json!({"toolCallId":"t1","capabilityId":"terminal.exec","providerId":"fixture","output":{}})),
            ("run.cancel.requested", json!({"reason":"user"})),
            ("run.cancelled", json!({"reason":"user"})),
        ];
        let mut journal = vec![];
        for (kind, payload) in &script {
            journal.push(store.append(id, kind, payload, now).unwrap());
        }
        let fields = |state: &Value| {
            json!({"status":state["status"],"cancelRequested":state["cancelRequested"],
                "pendingApprovalIds":state["pendingApprovalIds"],"pendingUserQuestion":state["pendingUserQuestion"],
                "recovery":state["recovery"]})
        };
        // The kernel's own verdict after each event, and where it moved.
        let expected: Vec<(u64, Value)> = (1..=journal.len())
            .map(|n| (n as u64, fields(&crate::kernel::replay(&journal[..n]).unwrap())))
            .collect();
        let moved: Vec<u64> = expected
            .windows(2)
            .filter(|pair| pair[0].1 != pair[1].1)
            .map(|pair| pair[1].0)
            .collect();
        assert!(moved.len() >= 6, "fixture must move the decision often: {moved:?}");

        // The Send stream starts at 0 (receipt at seq 1); a later join refolds.
        for (cursor, receipt) in [(0u64, 1u64), (3, 1)] {
            let shared = Arc::new(Shared::new(store.run_wakes.subscribe(id)));
            let (sender, receiver) = mpsc::sync_channel(protocol::HIGH_WATER_MARK);
            let mut port = ExecutionPort {
                store: store.clone(), run_id: id.into(), sender, shared: shared.clone(),
                cancelled: Arc::new(AtomicBool::new(false)), identity: Arc::new(CurrentIdentity),
                clock: Arc::new(RealClock), head: cursor, started_at: None, events: HashMap::new(),
                send_decisions_after: Some(receipt), send_decisions: None, send_state: SendState::default(),
            };
            let window = port.plan(id, &protocol::initial(cursor).unwrap(), false).unwrap();
            port.deliver(&window.projection).unwrap();
            let packets: Vec<_> = receiver.try_iter().collect();
            assert_eq!(packets.len() as u64, journal.len() as u64 - cursor, "one packet per event");
            let mut seen = vec![];
            for packet in &packets {
                let frames = packet_frames(packet);
                assert_eq!(frames[0].0, "agent_event");
                let seq = frames[0].1["seq"].as_u64().unwrap();
                let states: Vec<_> = frames.iter().filter(|(event, _)| event == "run_state").collect();
                if moved.contains(&seq) && seq > receipt {
                    assert_eq!(states.len(), 1, "seq {seq} moved the decision: {frames:?}");
                    let state = &states[0].1;
                    assert_eq!(state["runId"], id);
                    assert_eq!(state["stateSeq"], seq);
                    assert_eq!(state["partial"], false);
                    assert_eq!(state["state"]["status"], state["status"]);
                    assert_eq!(state["state"]["cancelRequested"], state["cancelRequested"]);
                    if state["status"] == "cancelled" {
                        assert_eq!(state["state"]["stopBoundary"]["phase"], "cancelled");
                    }
                    assert_eq!(fields(state), expected[seq as usize - 1].1, "seq {seq}");
                    // The frame follows its event, inside the same slot.
                    assert_eq!(frames[1].0, "run_state");
                    seen.push(seq);
                } else {
                    assert!(states.is_empty(), "seq {seq} did not move the decision");
                }
            }
            let wanted: Vec<u64> = moved.iter().copied().filter(|seq| *seq > cursor.max(receipt)).collect();
            assert_eq!(seen, wanted);
            assert_eq!(seen.last(), Some(&(journal.len() as u64)), "the terminal verdict is framed");
        }

    }

    #[test]
    fn run_state_frame_respects_the_decision_bound() {
        let id = "run_state_bound";
        let fields = json!({"status":"waiting_user_input","cancelRequested":false,"pendingApprovalIds":["a1"],
            "pendingUserQuestion":{"requestId":"q1","questions":[{"question":"q".repeat(SEND_DECISION_FRAME_MAX_BYTES)}]},
            "recovery":null});
        let projection = crate::kernel::replay_for_wire(&[]).unwrap();
        let frame = send_state_frame(id, 6, &fields, &projection);
        assert!(frame.len() <= SEND_DECISION_FRAME_MAX_BYTES);
        let (event, data) = packet_frames(&frame).remove(0);
        assert_eq!(event, "run_state");
        assert_eq!(data, json!({"runId":id,"stateSeq":6,"partial":true,"status":"waiting_user_input",
            "cancelRequested":false,"pendingApprovalIds":["a1"],"pendingUserQuestion":null,"recovery":null}));
        let small = send_state_frame(id, 6, &json!({"status":"running","cancelRequested":false,
            "pendingApprovalIds":[],"pendingUserQuestion":null,"recovery":null}), &projection);
        assert_eq!(packet_frames(&small).remove(0).1["partial"], false);
    }
}

impl RunsService {
    /// Route-level entry of the execution stream: matching, OPTIONS/405,
    /// request lease, path parameter and run authorization, then the stream.
    pub fn dispatch_stream(
        &self,
        ctx: &AgentContext,
        request: &crate::http::AgentRequest,
        lease: &dyn crate::http::RequestLease,
        identity: Arc<dyn ObservationIdentity>,
    ) -> Option<RunStreamAnswer> {
        let route = crate::http::routes::route_for(&request.path)?;
        if !route.definition.path.ends_with("/[runId]/run/stream") {
            return None;
        }
        let raw = *route.params.get("runId")?;
        if request.method == "OPTIONS" {
            let mut response = AgentResponse {
                status: 204,
                headers: Default::default(),
                body: vec![],
            };
            response.headers.insert(
                "allow".into(),
                route.definition.allowed_methods().join(", "),
            );
            return Some(RunStreamAnswer::Refused(response));
        }
        if route.definition.action(&request.method).is_none() {
            return Some(RunStreamAnswer::Refused(AgentResponse {
                status: 405,
                headers: Default::default(),
                body: vec![],
            }));
        }
        let answer = (|| -> AgentResult<RunStreamAnswer> {
            lease.assert_current()?;
            let decoded = super::query::decode_param(raw).unwrap_or_default();
            if !super::query::read_id(&decoded) {
                return Ok(RunStreamAnswer::Refused(reply(
                    400,
                    json!({"ok":false,"error":"run_id_invalid"}),
                    false,
                )));
            }
            if let Err(error) = self.runtime.authorize_run(ctx, &decoded) {
                if error.status == 403
                    || error.status == 404
                    || matches!(
                        error.code.as_str(),
                        "codevalanche_agent_run_caller_required"
                            | "codevalanche_agent_run_workspace_root_mismatch"
                            | "codevalanche_agent_run_workspace_not_authorized"
                    )
                {
                    return Ok(RunStreamAnswer::Refused(reply(
                        403,
                        json!({"ok":false,"error":"codevalanche_agent_run_workspace_not_authorized"}),
                        false,
                    )));
                }
                return Err(error);
            }
            self.run_stream(
                ctx,
                &decoded,
                &request.body,
                request.cancelled.clone(),
                identity,
            )
        })();
        Some(answer.unwrap_or_else(|error| {
            RunStreamAnswer::Refused(reply(500, json!({"ok":false,"error":error.message}), false))
        }))
    }
}

#[cfg(test)]
#[path = "stream_pressure_tests.rs"]
mod stream_pressure_tests;
