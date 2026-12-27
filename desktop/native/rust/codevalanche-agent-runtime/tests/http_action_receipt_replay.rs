//! Integration tests for HTTP action command receipt replay across approvals,
//! user questions, and Stop (`POST /api/codevalanche-desktop/agent/runs/{runId}/{approve|question|cancel}`).
//!
//! Each scenario drives `RunsService::dispatch` over a synthetic temporary
//! journal and `NativeRuntime`, simulates a lost first response by repeating
//! the exact command with the same `x-codevalanche-command-id`, verifies exact
//! HTTP status/body replay with `x-codevalanche-command-replayed: 1` and zero
//! extra side effects, and verifies that reusing the same command ID with a
//! modified body or a different action is rejected with `command_id_conflict`
//! while leaving the original stored receipt intact.

#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}

use codevalanche_agent_runtime::{
    actors::{
        controls::control_channel,
        parked::RetainedHandoffAuthority,
        ActorAuthority, ActorCompletion, ActorOutcome, ActorResources, ActorResult, ControlCommand,
        ControlReply, RunningActor,
    },
    http::{
        response::AgentResponse,
        runs::{
            command_receipts::{COMMAND_ID_HEADER, COMMAND_REPLAYED_HEADER, COMMAND_SCOPE_HEADER},
            service::RunsService,
        },
        AgentRequest, RequestLease,
    },
    runtime::{
        cancellation::StopFacts, ActorFactory, AdmissionGuard, AdmissionRequest,
        ExecutionFolderProof, NativeActorPlan, NativeRunHost, NativeRuntime, RunQueue,
        RunReservation, RunScope,
    },
    workspace::BodyState,
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

const WAIT: Duration = Duration::from_secs(10);

struct Lease(bool);

impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        if self.0 {
            Ok(())
        } else {
            Err(AgentError::new(403, "lease_refused", "lease_refused"))
        }
    }
}

struct CountingQueue {
    pauses: Arc<AtomicUsize>,
}

impl CountingQueue {
    fn new() -> (Arc<Self>, Arc<AtomicUsize>) {
        let pauses = Arc::new(AtomicUsize::new(0));
        (
            Arc::new(Self {
                pauses: pauses.clone(),
            }),
            pauses,
        )
    }
}

impl RunQueue for CountingQueue {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        Ok(())
    }

    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        self.pauses.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn wake(&self, _: &RunScope) {}
}

struct CountingReservation {
    inner: Arc<dyn RunReservation>,
    stop_requests: Arc<AtomicUsize>,
}

impl RunReservation for CountingReservation {
    fn binding(&self) -> Value {
        self.inner.binding()
    }

    fn initial_policy(&self) -> AgentResult<Value> {
        self.inner.initial_policy()
    }

    fn assert_current(&self) -> AgentResult<()> {
        self.inner.assert_current()
    }

    fn request_stop(&self, answered_at_stop: bool) -> AgentResult<()> {
        self.stop_requests.fetch_add(1, Ordering::SeqCst);
        self.inner.request_stop(answered_at_stop)
    }

    fn revoke(&self) -> AgentResult<()> {
        self.inner.revoke()
    }

    fn actor_authority(&self) -> Arc<dyn ActorAuthority> {
        self.inner.actor_authority()
    }

    fn helper_runner(&self) -> Arc<dyn codevalanche_agent_process::HelperRunner> {
        self.inner.helper_runner()
    }

    fn bind_execution_folder(&self, input: &Value) -> AgentResult<Option<ExecutionFolderProof>> {
        self.inner.bind_execution_folder(input)
    }

    fn authorize_effect(&self, capability: &str, input: &Value) -> AgentResult<()> {
        self.inner.authorize_effect(capability, input)
    }

    fn settle(&self, closure_confirmed: bool, retained: bool) -> AgentResult<()> {
        self.inner.settle(closure_confirmed, retained)
    }

    fn never_started(&self) -> bool {
        self.inner.never_started()
    }

    fn start_refusal(&self) -> Option<&'static str> {
        self.inner.start_refusal()
    }
}

struct CountingHost {
    inner: Arc<dyn NativeRunHost>,
    stop_requests: Arc<AtomicUsize>,
}

impl NativeRunHost for CountingHost {
    fn project_full_access(&self, scope: &RunScope) -> bool {
        self.inner.project_full_access(scope)
    }

    fn lock_admission(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.inner.lock_admission(ctx, scope)
    }

    fn reserve(
        &self,
        ctx: &AgentContext,
        request: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        let inner = self.inner.reserve(ctx, request)?;
        Ok(Arc::new(CountingReservation {
            inner,
            stop_requests: self.stop_requests.clone(),
        }))
    }

    fn recover(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        let inner = self.inner.recover(ctx, scope, binding)?;
        Ok(Arc::new(CountingReservation {
            inner,
            stop_requests: self.stop_requests.clone(),
        }))
    }

    fn retained_handoff(
        &self,
        ctx: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn RetainedHandoffAuthority>> {
        self.inner.retained_handoff(ctx, previous, next)
    }
}

struct WitnessedRuntime {
    _temp: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    run: String,
    queue_pauses: Arc<AtomicUsize>,
    host_stop_requests: Arc<AtomicUsize>,
}

fn setup_witnessed_runtime(actor: Arc<dyn ActorFactory>) -> WitnessedRuntime {
    let host_stop_requests = Arc::new(AtomicUsize::new(0));
    let (_temp, mut rt, ctx, run, _) = runtime_fixture::execution_fixture_with_host(actor, false, {
        let stop_requests = host_stop_requests.clone();
        move |inner| {
            Arc::new(CountingHost {
                inner,
                stop_requests,
            })
        }
    });
    let (queue, queue_pauses) = CountingQueue::new();
    Arc::get_mut(&mut rt)
        .expect("unique runtime before service creation")
        .services
        .queue = queue;
    WitnessedRuntime {
        _temp,
        rt,
        ctx,
        run,
        queue_pauses,
        host_stop_requests,
    }
}

/// Simulated local actor that emits one native request (approval or question),
/// keeps listening for every control response sent by the runtime, counts real
/// deliveries, and completes cleanly only when released by the test.
struct LiveNativeRequestActor {
    native_request: Value,
    ready_tx: Mutex<Option<mpsc::Sender<()>>>,
    release_rx: Mutex<Option<mpsc::Receiver<()>>>,
    deliveries: Arc<AtomicUsize>,
    received: Arc<Mutex<Vec<(Value, Value)>>>,
    stop_signal_tx: Mutex<Option<mpsc::Sender<Arc<AtomicBool>>>>,
    listener_join: Arc<Mutex<Option<std::thread::JoinHandle<()>>>>,
}

struct LiveNativeRequestControls {
    ready_rx: mpsc::Receiver<()>,
    release_tx: mpsc::Sender<()>,
    deliveries: Arc<AtomicUsize>,
    received: Arc<Mutex<Vec<(Value, Value)>>>,
    stop_signal_rx: mpsc::Receiver<Arc<AtomicBool>>,
    listener_join: Arc<Mutex<Option<std::thread::JoinHandle<()>>>>,
}

impl LiveNativeRequestActor {
    fn new(native_request: Value) -> (Arc<Self>, LiveNativeRequestControls) {
        let (ready_tx, ready_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (stop_signal_tx, stop_signal_rx) = mpsc::channel();
        let deliveries = Arc::new(AtomicUsize::new(0));
        let received = Arc::new(Mutex::new(Vec::new()));
        let listener_join = Arc::new(Mutex::new(None));
        let actor = Arc::new(Self {
            native_request,
            ready_tx: Mutex::new(Some(ready_tx)),
            release_rx: Mutex::new(Some(release_rx)),
            deliveries: deliveries.clone(),
            received: received.clone(),
            stop_signal_tx: Mutex::new(Some(stop_signal_tx)),
            listener_join: listener_join.clone(),
        });
        let controls = LiveNativeRequestControls {
            ready_rx,
            release_tx,
            deliveries,
            received,
            stop_signal_rx,
            listener_join,
        };
        (actor, controls)
    }
}

impl ActorFactory for LiveNativeRequestActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = control_channel(4);
        inbox.set_retained(true);
        let stop_signal = inbox.stop_signal();
        let (done, completion) = mpsc::channel();

        let native_request = self.native_request.clone();
        let ready_tx = self.ready_tx.lock().unwrap().take().expect("ready_tx");
        let release_rx = self.release_rx.lock().unwrap().take().expect("release_rx");
        let stop_signal_tx = self
            .stop_signal_tx
            .lock()
            .unwrap()
            .take()
            .expect("stop_signal_tx");
        let deliveries = self.deliveries.clone();
        let received = self.received.clone();
        let listener_join = self.listener_join.clone();

        let _ = stop_signal_tx.send(stop_signal);

        let listener = std::thread::spawn(move || {
            while let Ok(envelope) = inbox.commands.recv() {
                match envelope.command {
                    ControlCommand::Respond { id, result, error } => {
                        deliveries.fetch_add(1, Ordering::SeqCst);
                        assert!(error.is_none(), "unexpected error in actor reply");
                        received.lock().unwrap().push((id, result));
                        let _ = envelope.reply.try_send(ControlReply::Accepted);
                    }
                    _ => {
                        let _ = envelope
                            .reply
                            .try_send(ControlReply::Refused("unexpected_control_command".into()));
                    }
                }
            }
        });
        *listener_join.lock().unwrap() = Some(listener);

        std::thread::spawn(move || {
            resources.sink.commit(native_request).unwrap();
            let _ = ready_tx.send(());
            let _ = release_rx.recv();
            let _ = resources.sink.result(ActorResult {
                identity: None,
                answer: "Fixture turn finished.".into(),
                outcome: ActorOutcome::Completed,
                usage: None,
                context: None,
            });
            let _ = done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            });
        });

        Ok(RunningActor { handle, completion })
    }
}

/// Simulated local actor that stays live until released so Stop first records
/// a pending `cancel_requested` state and only confirms `cancelled` once the
/// actor exits with confirmed closure.
struct HeldRunningActor {
    started_tx: Mutex<Option<mpsc::Sender<Arc<AtomicBool>>>>,
    release_rx: Mutex<Option<mpsc::Receiver<()>>>,
}

impl HeldRunningActor {
    fn new() -> (Arc<Self>, mpsc::Receiver<Arc<AtomicBool>>, mpsc::Sender<()>) {
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let actor = Arc::new(Self {
            started_tx: Mutex::new(Some(started_tx)),
            release_rx: Mutex::new(Some(release_rx)),
        });
        (actor, started_rx, release_tx)
    }
}

impl ActorFactory for HeldRunningActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = control_channel(4);
        inbox.set_retained(true);
        let stop_signal = inbox.stop_signal();
        let (done, completion) = mpsc::channel();

        let started_tx = self.started_tx.lock().unwrap().take().expect("started_tx");
        let release_rx = self.release_rx.lock().unwrap().take().expect("release_rx");
        let _ = started_tx.send(stop_signal);

        std::thread::spawn(move || {
            let _ = release_rx.recv();
            drop(inbox);
            let _ = done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            });
        });

        Ok(RunningActor { handle, completion })
    }
}

fn wait_until(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::yield_now();
    }
}

fn wait_settled_yielding(rt: &NativeRuntime, ctx: &AgentContext, run: &str) {
    wait_until("run execution settled", || {
        !rt.execution_status(ctx, run).unwrap().running
    });
}

// The foreground finishes before host settlement, lease release and the
// worker's last journal read. Keep the temporary directory until the worker
// and its sink have released the runtime created exclusively for this test.
fn finish_live_test(
    mut harness: WitnessedRuntime,
    service: RunsService,
    controls: Option<&LiveNativeRequestControls>,
) {
    drop(service);
    wait_until("runtime worker and sink to release the journal", || {
        Arc::get_mut(&mut harness.rt).is_some()
    });
    if let Some(controls) = controls {
        let listener = controls.listener_join.lock().unwrap().take().expect("listener handle");
        wait_until("actor command channel to close", || listener.is_finished());
        listener.join().expect("listener exited cleanly");
    }
    drop(harness.rt);
}

fn action_request(run: &str, action: &str, body: BodyState, command_id: Option<&str>) -> AgentRequest {
    let mut headers = BTreeMap::new();
    if let Some(id) = command_id {
        headers.insert(COMMAND_ID_HEADER.into(), id.into());
    }
    AgentRequest {
        method: "POST".into(),
        path: format!("/api/codevalanche-desktop/agent/runs/{run}/{action}"),
        headers,
        query: BTreeMap::new(),
        query_pairs: vec![],
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}

fn dispatch(service: &RunsService, ctx: &AgentContext, req: &AgentRequest, lease_ok: bool) -> AgentResponse {
    service
        .dispatch(ctx, req, &Lease(lease_ok))
        .expect("run action route handled")
}

fn parse_json(response: &AgentResponse, expected_status: u16) -> Value {
    assert_eq!(
        response.status,
        expected_status,
        "unexpected status {}: {}",
        response.status,
        String::from_utf8_lossy(&response.body)
    );
    assert_eq!(
        response.headers.get("content-type").map(String::as_str),
        Some("application/json")
    );
    serde_json::from_slice(&response.body).expect("valid JSON response body")
}

fn assert_not_replayed(response: &AgentResponse) {
    assert!(
        response.headers.get(COMMAND_REPLAYED_HEADER).is_none(),
        "initial or non-replayed response must not carry {COMMAND_REPLAYED_HEADER}"
    );
}

fn assert_replayed_identical(first: &AgentResponse, replay: &AgentResponse) {
    assert_eq!(replay.status, first.status);
    assert_eq!(replay.body, first.body);
    assert_eq!(
        replay.headers.get(COMMAND_REPLAYED_HEADER).map(String::as_str),
        Some("1")
    );
}

fn assert_command_conflict(response: &AgentResponse) {
    assert_not_replayed(response);
    assert_eq!(
        response.headers.get("cache-control").map(String::as_str),
        Some("no-store, max-age=0")
    );
    assert_eq!(
        parse_json(response, 409),
        json!({"ok": false, "error": "command_id_conflict"})
    );
}

fn count_events(rt: &NativeRuntime, run: &str, kind: &str) -> usize {
    rt.store
        .read_run(run)
        .unwrap()
        .iter()
        .filter(|event| event["kind"] == kind)
        .count()
}

fn state_value(rt: &NativeRuntime, ctx: &AgentContext, run: &str) -> Value {
    rt.state(ctx, run).unwrap().try_value().unwrap()
}

#[test]
fn accepted_approval_replays_stored_receipt_and_rejects_id_reuse() {
    let (actor, controls) = LiveNativeRequestActor::new(json!({
        "kind": "native_request",
        "id": "native-approve-1",
        "method": "session/request_permission",
        "params": {
            "toolCall": {
                "kind": "execute",
                "title": "Run verification command",
                "rawInput": "echo approval-check"
            }
        }
    }));
    let harness = setup_witnessed_runtime(actor);
    let service = RunsService::new(harness.rt.clone());

    harness.rt.execute(&harness.ctx, &harness.run).unwrap();
    let stop_signal = controls
        .stop_signal_rx
        .recv_timeout(WAIT)
        .expect("actor started");
    wait_until("actor registered", || {
        harness
            .rt
            .execution_status(&harness.ctx, &harness.run)
            .unwrap()
            .retained
    });
    controls
        .ready_rx
        .recv_timeout(WAIT)
        .expect("approval native request committed");

    let events_before = harness.rt.store.read_run(&harness.run).unwrap();
    let requested = events_before
        .iter()
        .find(|event| event["kind"] == "approval.requested")
        .expect("approval.requested event journaled");
    let approval_id = requested["payload"]["approvalId"]
        .as_str()
        .expect("approvalId")
        .to_owned();
    let scope = requested["payload"]["scope"]
        .as_str()
        .expect("approval scope")
        .to_owned();
    let revision = requested["seq"].as_u64().expect("approval seq");
    assert_eq!(scope, "terminal.exec");

    let waiting_state = state_value(&harness.rt, &harness.ctx, &harness.run);
    assert_eq!(waiting_state["status"], "waiting_approval");
    assert_eq!(waiting_state["pendingApprovalIds"], json!([approval_id]));
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 0);

    let command_id = "cmd_approve_accept_01";
    let approve_body = json!({
        "approvalId": approval_id,
        "scope": scope,
        "grant": "auto",
        "expectedRequestRevision": revision
    });
    let approve_req = action_request(
        &harness.run,
        "approve",
        BodyState::Json(approve_body.clone()),
        Some(command_id),
    );

    // 1. First execution succeeds and delivers the approval decision once.
    let first = dispatch(&service, &harness.ctx, &approve_req, true);
    assert_not_replayed(&first);
    let first_json = parse_json(&first, 200);
    assert_eq!(first_json["ok"], true);
    assert_eq!(first_json["requestId"], harness.ctx.request_id);
    assert_eq!(first_json["runId"], harness.run);
    assert_eq!(first_json["state"]["runId"], harness.run);
    assert_eq!(first_json["state"]["status"], "running");
    assert_eq!(first_json["state"]["pendingApprovalIds"], json!([]));

    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    assert_eq!(
        *controls.received.lock().unwrap(),
        vec![(json!("native-approve-1"), json!({"decision": "allow_once"}))]
    );
    assert_eq!(count_events(&harness.rt, &harness.run, "approval.granted"), 1);
    assert_eq!(count_events(&harness.rt, &harness.run, "approval.rejected"), 0);
    assert_eq!(count_events(&harness.rt, &harness.run, "approval.batched"), 0);
    let journal_after_first = harness.rt.store.read_run(&harness.run).unwrap();

    // 2. Dropped response retry returns exact stored bytes without redelivering.
    let replay = dispatch(&service, &harness.ctx, &approve_req, true);
    assert_replayed_identical(&first, &replay);
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 3. Reusing the same command ID with a modified body fails with conflict.
    let mut modified_body = approve_body;
    modified_body["grant"] = json!("deny");
    let conflict_body_req = action_request(
        &harness.run,
        "approve",
        BodyState::Json(modified_body),
        Some(command_id),
    );
    let conflict_body = dispatch(&service, &harness.ctx, &conflict_body_req, true);
    assert_command_conflict(&conflict_body);
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 4. Reusing the same command ID on a different action fails with conflict
    //    and triggers no Stop side effect.
    let conflict_cancel_req = action_request(
        &harness.run,
        "cancel",
        BodyState::Json(json!({"id": "req_conflict_stop_01", "reason": "user"})),
        Some(command_id),
    );
    let conflict_cancel = dispatch(&service, &harness.ctx, &conflict_cancel_req, true);
    assert_command_conflict(&conflict_cancel);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 0);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 0);
    assert!(!stop_signal.load(Ordering::Acquire));
    assert_eq!(
        harness.rt.stop_facts(&harness.ctx, &harness.run).unwrap(),
        StopFacts::default()
    );
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 5. The original stored receipt remains readable intact after conflicts.
    let reread = dispatch(&service, &harness.ctx, &approve_req, true);
    assert_replayed_identical(&first, &reread);
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    controls.release_tx.send(()).unwrap();
    wait_settled_yielding(&harness.rt, &harness.ctx, &harness.run);
    assert_eq!(
        state_value(&harness.rt, &harness.ctx, &harness.run)["status"],
        "finished"
    );
    finish_live_test(harness, service, Some(&controls));
}

#[test]
fn accepted_question_answer_replays_stored_receipt_and_rejects_id_reuse() {
    let (actor, controls) = LiveNativeRequestActor::new(json!({
        "kind": "native_request",
        "id": "native-question-1",
        "method": "can_use_tool",
        "params": {
            "tool_name": "AskUserQuestion",
            "tool_use_id": "toolu-question-accept-1",
            "input": {
                "questions": [{
                    "question": "Select rollout strategy",
                    "header": "Rollout",
                    "multiSelect": false,
                    "options": [
                        {"label": "Canary", "description": "Gradual rollout"},
                        {"label": "Full", "description": "Immediate rollout"}
                    ]
                }]
            }
        }
    }));
    let harness = setup_witnessed_runtime(actor);
    let service = RunsService::new(harness.rt.clone());

    harness.rt.execute(&harness.ctx, &harness.run).unwrap();
    let stop_signal = controls
        .stop_signal_rx
        .recv_timeout(WAIT)
        .expect("actor started");
    wait_until("actor registered", || {
        harness
            .rt
            .execution_status(&harness.ctx, &harness.run)
            .unwrap()
            .retained
    });
    controls
        .ready_rx
        .recv_timeout(WAIT)
        .expect("question native request committed");

    let waiting_state = state_value(&harness.rt, &harness.ctx, &harness.run);
    assert_eq!(waiting_state["status"], "waiting_user_input");
    let pending = &waiting_state["pendingUserQuestion"];
    assert_eq!(pending["status"], "waiting");
    assert_eq!(pending["requestId"], "toolu-question-accept-1");
    let question_id = pending["questions"][0]["id"]
        .as_str()
        .expect("question id")
        .to_owned();
    let first_option_id = pending["questions"][0]["options"][0]["id"]
        .as_str()
        .expect("first option id")
        .to_owned();
    let second_option_id = pending["questions"][0]["options"][1]["id"]
        .as_str()
        .expect("second option id")
        .to_owned();
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 0);

    let command_id = "cmd_question_accept_01";
    let answer_body = json!({
        "id": "req_question_accept_01",
        "requestId": "toolu-question-accept-1",
        "answers": {
            (question_id.as_str()): {
                "selectedOptionIds": [first_option_id]
            }
        }
    });
    let question_req = action_request(
        &harness.run,
        "question",
        BodyState::Json(answer_body),
        Some(command_id),
    );

    // 1. First execution succeeds and delivers the question answer once.
    let first = dispatch(&service, &harness.ctx, &question_req, true);
    assert_not_replayed(&first);
    let first_json = parse_json(&first, 200);
    assert_eq!(first_json["ok"], true);
    assert_eq!(first_json["requestId"], "req_question_accept_01");
    assert_eq!(first_json["runId"], harness.run);
    assert_eq!(first_json["state"]["runId"], harness.run);
    assert_eq!(first_json["state"]["status"], "running");
    assert_eq!(
        first_json["state"]["pendingUserQuestion"]["requestId"],
        "toolu-question-accept-1"
    );
    assert_eq!(
        first_json["state"]["pendingUserQuestion"]["status"],
        "resuming"
    );

    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    {
        let received = controls.received.lock().unwrap();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].0, json!("native-question-1"));
        assert_eq!(received[0].1["behavior"], "allow");
        assert_eq!(
            received[0].1["updatedInput"]["answers"],
            json!({"Select rollout strategy": "Canary"})
        );
    }
    assert_eq!(
        count_events(&harness.rt, &harness.run, "user_question.answered"),
        1
    );
    assert_eq!(
        count_events(&harness.rt, &harness.run, "user_question.resume_started"),
        1
    );
    let journal_after_first = harness.rt.store.read_run(&harness.run).unwrap();

    // 2. Dropped response retry returns exact stored bytes without redelivering.
    let replay = dispatch(&service, &harness.ctx, &question_req, true);
    assert_replayed_identical(&first, &replay);
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 3. Reusing the same command ID with a different answer body fails with conflict.
    let changed_body = json!({
        "id": "req_question_accept_01",
        "requestId": "toolu-question-accept-1",
        "answers": {
            (question_id.as_str()): {
                "selectedOptionIds": [second_option_id]
            }
        }
    });
    let conflict_body_req = action_request(
        &harness.run,
        "question",
        BodyState::Json(changed_body),
        Some(command_id),
    );
    let conflict_body = dispatch(&service, &harness.ctx, &conflict_body_req, true);
    assert_command_conflict(&conflict_body);
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 4. Reusing the same command ID on Stop fails with conflict and triggers no Stop effect.
    let conflict_cancel_req = action_request(
        &harness.run,
        "cancel",
        BodyState::Json(json!({"id": "req_conflict_stop_02", "reason": "user"})),
        Some(command_id),
    );
    let conflict_cancel = dispatch(&service, &harness.ctx, &conflict_cancel_req, true);
    assert_command_conflict(&conflict_cancel);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 0);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 0);
    assert!(!stop_signal.load(Ordering::Acquire));
    assert_eq!(
        harness.rt.stop_facts(&harness.ctx, &harness.run).unwrap(),
        StopFacts::default()
    );
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 5. The original stored receipt remains readable intact after conflicts.
    let reread = dispatch(&service, &harness.ctx, &question_req, true);
    assert_replayed_identical(&first, &reread);
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    controls.release_tx.send(()).unwrap();
    wait_settled_yielding(&harness.rt, &harness.ctx, &harness.run);
    assert_eq!(
        state_value(&harness.rt, &harness.ctx, &harness.run)["status"],
        "finished"
    );
    finish_live_test(harness, service, Some(&controls));
}

#[test]
fn pending_stop_request_replays_and_stays_distinct_from_confirmed_stop() {
    let (actor, started_rx, release_tx) = HeldRunningActor::new();
    let harness = setup_witnessed_runtime(actor);
    let service = RunsService::new(harness.rt.clone());

    harness.rt.execute(&harness.ctx, &harness.run).unwrap();
    let stop_signal = started_rx.recv_timeout(WAIT).expect("actor started");
    wait_until("actor registered", || {
        harness
            .rt
            .execution_status(&harness.ctx, &harness.run)
            .unwrap()
            .retained
    });
    assert!(!stop_signal.load(Ordering::Acquire));
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 0);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 0);

    let command_id = "cmd_stop_pending_01";
    let stop_body = json!({
        "id": "req_stop_pending_01",
        "reason": "user_requested_stop"
    });
    let stop_req = action_request(
        &harness.run,
        "cancel",
        BodyState::Json(stop_body),
        Some(command_id),
    );

    // 1. First Stop while actor is live returns pending `cancel_requested`, not `cancelled`.
    let first = dispatch(&service, &harness.ctx, &stop_req, true);
    assert_not_replayed(&first);
    let first_json = parse_json(&first, 200);
    assert_eq!(first_json["ok"], true);
    assert_eq!(first_json["requestId"], "req_stop_pending_01");
    assert_eq!(first_json["runId"], harness.run);
    assert_eq!(first_json["stoppedRunId"], harness.run);
    assert!(first_json.get("answerKept").is_none());
    assert_eq!(
        first_json["queuePause"],
        json!({"attempted": true, "paused": true, "error": null})
    );
    assert_eq!(first_json["state"]["runId"], harness.run);
    assert_eq!(first_json["state"]["status"], "cancel_requested");
    assert_eq!(first_json["state"]["cancelRequested"], true);
    assert_eq!(
        first_json["state"]["stopBoundary"],
        json!({"phase": "waiting_safe_boundary", "capabilityId": "external_agent.run"})
    );

    assert!(stop_signal.load(Ordering::Acquire));
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    let pending_facts = harness.rt.stop_facts(&harness.ctx, &harness.run).unwrap();
    assert!(pending_facts.requested_seq.is_some());
    assert_eq!(pending_facts.confirmed_seq, None);
    assert_eq!(
        count_events(&harness.rt, &harness.run, "run.cancel.requested"),
        1
    );
    assert_eq!(count_events(&harness.rt, &harness.run, "run.cancelled"), 0);
    let journal_after_first = harness.rt.store.read_run(&harness.run).unwrap();

    // 2. Dropped response retry replays exact `cancel_requested` bytes with no second Stop effect.
    let replay = dispatch(&service, &harness.ctx, &stop_req, true);
    assert_replayed_identical(&first, &replay);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 3. Reusing the same command ID with a modified body fails with conflict.
    let conflict_body_req = action_request(
        &harness.run,
        "cancel",
        BodyState::Json(json!({
            "id": "req_stop_pending_01",
            "reason": "different_stop_reason"
        })),
        Some(command_id),
    );
    let conflict_body = dispatch(&service, &harness.ctx, &conflict_body_req, true);
    assert_command_conflict(&conflict_body);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 4. Reusing the same command ID on another action (`/approve`) fails with conflict.
    let conflict_action_req = action_request(
        &harness.run,
        "approve",
        BodyState::Json(json!({
            "approvalId": "approval_conflict_01",
            "scope": "terminal.exec",
            "grant": "deny"
        })),
        Some(command_id),
    );
    let conflict_action = dispatch(&service, &harness.ctx, &conflict_action_req, true);
    assert_command_conflict(&conflict_action);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 5. The original pending Stop receipt remains intact after conflicts.
    let reread = dispatch(&service, &harness.ctx, &stop_req, true);
    assert_replayed_identical(&first, &reread);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 6. Once the actor exits with confirmed closure, the run transitions to confirmed `cancelled`,
    //    while replaying the original command ID still returns its stored receipt without re-running.
    release_tx.send(()).unwrap();
    wait_settled_yielding(&harness.rt, &harness.ctx, &harness.run);
    let confirmed_facts = harness.rt.stop_facts(&harness.ctx, &harness.run).unwrap();
    assert_eq!(confirmed_facts.requested_seq, pending_facts.requested_seq);
    assert!(
        confirmed_facts
            .confirmed_seq
            .expect("confirmed_seq after closure")
            > confirmed_facts.requested_seq.unwrap()
    );
    assert_eq!(count_events(&harness.rt, &harness.run, "run.cancelled"), 1);
    let final_state = state_value(&harness.rt, &harness.ctx, &harness.run);
    assert_eq!(final_state["status"], "cancelled");
    assert_eq!(final_state["cancelRequested"], false);

    let replay_after_confirm = dispatch(&service, &harness.ctx, &stop_req, true);
    assert_replayed_identical(&first, &replay_after_confirm);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    finish_live_test(harness, service, None);
}

#[test]
fn confirmed_stop_replays_stored_receipt_without_terminal_refusal_or_second_effect() {
    let harness = setup_witnessed_runtime(Arc::new(runtime_fixture::CompletedActor));
    let service = RunsService::new(harness.rt.clone());
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 0);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 0);

    let command_id = "cmd_stop_confirmed_01";
    let stop_body = json!({
        "id": "req_stop_confirmed_01",
        "reason": "user_confirmed_stop"
    });
    let stop_req = action_request(
        &harness.run,
        "cancel",
        BodyState::Json(stop_body),
        Some(command_id),
    );

    // 1. Stopping an admitted run before actor launch confirms `cancelled` immediately.
    let first = dispatch(&service, &harness.ctx, &stop_req, true);
    assert_not_replayed(&first);
    let first_json = parse_json(&first, 200);
    assert_eq!(first_json["ok"], true);
    assert_eq!(first_json["requestId"], "req_stop_confirmed_01");
    assert_eq!(first_json["runId"], harness.run);
    assert_eq!(first_json["stoppedRunId"], harness.run);
    assert!(first_json.get("answerKept").is_none());
    assert_eq!(
        first_json["queuePause"],
        json!({"attempted": true, "paused": true, "error": null})
    );
    assert_eq!(first_json["state"]["runId"], harness.run);
    assert_eq!(first_json["state"]["status"], "cancelled");
    assert_eq!(first_json["state"]["cancelRequested"], false);
    assert_eq!(
        first_json["state"]["stopBoundary"],
        json!({"phase": "cancelled"})
    );

    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    let facts = harness.rt.stop_facts(&harness.ctx, &harness.run).unwrap();
    assert!(facts.confirmed_seq.expect("confirmed_seq") > facts.requested_seq.expect("requested_seq"));
    assert_eq!(
        count_events(&harness.rt, &harness.run, "run.cancel.requested"),
        1
    );
    assert_eq!(count_events(&harness.rt, &harness.run, "run.cancelled"), 1);
    let journal_after_first = harness.rt.store.read_run(&harness.run).unwrap();

    // 2. Retrying the same command ID replays the `ok: true, cancelled` receipt instead of
    //    returning `run_terminal` or invoking pause/stop again.
    let replay = dispatch(&service, &harness.ctx, &stop_req, true);
    assert_replayed_identical(&first, &replay);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 3. Reusing the same command ID with a modified body fails with conflict.
    let conflict_body_req = action_request(
        &harness.run,
        "cancel",
        BodyState::Json(json!({
            "id": "req_stop_confirmed_01",
            "reason": "altered_reason"
        })),
        Some(command_id),
    );
    let conflict_body = dispatch(&service, &harness.ctx, &conflict_body_req, true);
    assert_command_conflict(&conflict_body);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 4. Reusing the same command ID on `/question` fails with conflict.
    let conflict_question_req = action_request(
        &harness.run,
        "question",
        BodyState::Json(json!({
            "id": "req_conflict_question_01",
            "requestId": "toolu-conflict",
            "answers": {}
        })),
        Some(command_id),
    );
    let conflict_question = dispatch(&service, &harness.ctx, &conflict_question_req, true);
    assert_command_conflict(&conflict_question);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );

    // 5. The original confirmed Stop receipt remains intact after conflicts.
    let reread = dispatch(&service, &harness.ctx, &stop_req, true);
    assert_replayed_identical(&first, &reread);
    assert_eq!(harness.queue_pauses.load(Ordering::SeqCst), 1);
    assert_eq!(harness.host_stop_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        harness.rt.store.read_run(&harness.run).unwrap(),
        journal_after_first
    );
}

#[test]
fn question_refusal_receipt_and_command_header_compatibility() {
    let (actor, controls) = LiveNativeRequestActor::new(json!({
        "kind": "native_request",
        "id": "native-question-refusal-1",
        "method": "can_use_tool",
        "params": {
            "tool_name": "AskUserQuestion",
            "tool_use_id": "toolu-question-refusal-1",
            "input": {
                "questions": [{
                    "question": "Pick target environment",
                    "header": "Environment",
                    "multiSelect": false,
                    "options": [
                        {"label": "Staging", "description": "Pre-production"},
                        {"label": "Production", "description": "Live cluster"}
                    ]
                }]
            }
        }
    }));
    let harness = setup_witnessed_runtime(actor);
    let service = RunsService::new(harness.rt.clone());

    harness.rt.execute(&harness.ctx, &harness.run).unwrap();
    let _stop_signal = controls
        .stop_signal_rx
        .recv_timeout(WAIT)
        .expect("actor started");
    wait_until("actor registered", || {
        harness
            .rt
            .execution_status(&harness.ctx, &harness.run)
            .unwrap()
            .retained
    });
    controls
        .ready_rx
        .recv_timeout(WAIT)
        .expect("question native request committed");

    let waiting_state = state_value(&harness.rt, &harness.ctx, &harness.run);
    let pending = &waiting_state["pendingUserQuestion"];
    assert_eq!(pending["status"], "waiting");
    let question_id = pending["questions"][0]["id"]
        .as_str()
        .expect("question id")
        .to_owned();
    let option_id = pending["questions"][0]["options"][0]["id"]
        .as_str()
        .expect("option id")
        .to_owned();
    let journal_before = harness.rt.store.read_run(&harness.run).unwrap();

    let valid_answer_body = json!({
        "id": "req_question_valid_after_refusals",
        "requestId": "toolu-question-refusal-1",
        "answers": {
            (question_id.as_str()): {
                "selectedOptionIds": [option_id]
            }
        }
    });

    // 1. Invalid `x-codevalanche-command-scope` (whitespace or >200 bytes) and empty
    //    `x-codevalanche-command-id` are rejected at the receipt gate before reaching the run.
    for (id, scope) in [
        ("", None),
        ("cmd_scope_space_01", Some("device bad".to_owned())),
        ("cmd_scope_over_01", Some("s".repeat(201))),
    ] {
        let mut req = action_request(
            &harness.run,
            "question",
            BodyState::Json(valid_answer_body.clone()),
            Some(id),
        );
        if let Some(scope) = scope {
            req.headers.insert(COMMAND_SCOPE_HEADER.into(), scope);
        }
        let refused = dispatch(&service, &harness.ctx, &req, true);
        assert_not_replayed(&refused);
        assert_eq!(
            refused.headers.get("cache-control").map(String::as_str),
            Some("no-store, max-age=0")
        );
        assert_eq!(
            parse_json(&refused, 400),
            json!({"ok": false, "error": "command_id_invalid"})
        );
    }
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 0);
    assert_eq!(harness.rt.store.read_run(&harness.run).unwrap(), journal_before);

    // 2. Real business refusal on `/question` (`ask_user_question_identity_mismatch`) keeps the
    //    legacy HTTP 200 envelope, is receipted and replayed intact, rejects ID reuse with a
    //    valid answer body, and leaves the live question waiting.
    let mismatch_cmd = "cmd_question_mismatch_01";
    let mismatch_req = action_request(
        &harness.run,
        "question",
        BodyState::Json(json!({
            "id": "req_question_mismatch_01",
            "requestId": "toolu-wrong-question",
            "answers": {
                (question_id.as_str()): {
                    "selectedOptionIds": [option_id]
                }
            }
        })),
        Some(mismatch_cmd),
    );
    let mismatch_first = dispatch(&service, &harness.ctx, &mismatch_req, true);
    assert_not_replayed(&mismatch_first);
    assert_eq!(
        parse_json(&mismatch_first, 200),
        json!({
            "requestId": "req_question_mismatch_01",
            "ok": false,
            "runId": harness.run,
            "error": "ask_user_question_identity_mismatch"
        })
    );
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 0);
    assert_eq!(harness.rt.store.read_run(&harness.run).unwrap(), journal_before);

    let mismatch_replay = dispatch(&service, &harness.ctx, &mismatch_req, true);
    assert_replayed_identical(&mismatch_first, &mismatch_replay);
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 0);

    let reuse_for_valid = action_request(
        &harness.run,
        "question",
        BodyState::Json(valid_answer_body.clone()),
        Some(mismatch_cmd),
    );
    assert_command_conflict(&dispatch(&service, &harness.ctx, &reuse_for_valid, true));
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 0);
    assert_eq!(harness.rt.store.read_run(&harness.run).unwrap(), journal_before);

    let mismatch_reread = dispatch(&service, &harness.ctx, &mismatch_req, true);
    assert_replayed_identical(&mismatch_first, &mismatch_reread);

    // 3. A 500 lease failure is NOT cached as a settled receipt, so retrying with the same
    //    command ID once the lease recovers executes and delivers the real answer once.
    let retry_after_500_cmd = "cmd_question_after_500_01";
    let valid_req = action_request(
        &harness.run,
        "question",
        BodyState::Json(valid_answer_body),
        Some(retry_after_500_cmd),
    );
    let server_error = dispatch(&service, &harness.ctx, &valid_req, false);
    assert_not_replayed(&server_error);
    assert_eq!(
        parse_json(&server_error, 500),
        json!({"ok": false, "error": "lease_refused"})
    );
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 0);
    assert_eq!(harness.rt.store.read_run(&harness.run).unwrap(), journal_before);

    let recovered = dispatch(&service, &harness.ctx, &valid_req, true);
    assert_not_replayed(&recovered);
    let recovered_json = parse_json(&recovered, 200);
    assert_eq!(recovered_json["ok"], true);
    assert_eq!(
        recovered_json["requestId"],
        "req_question_valid_after_refusals"
    );
    assert_eq!(recovered_json["runId"], harness.run);
    assert_eq!(
        recovered_json["state"]["pendingUserQuestion"]["status"],
        "resuming"
    );
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);
    {
        let received = controls.received.lock().unwrap();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].0, json!("native-question-refusal-1"));
        assert_eq!(received[0].1["behavior"], "allow");
        assert_eq!(
            received[0].1["updatedInput"]["answers"],
            json!({"Pick target environment": "Staging"})
        );
    }

    let recovered_replay = dispatch(&service, &harness.ctx, &valid_req, true);
    assert_replayed_identical(&recovered, &recovered_replay);
    assert_eq!(controls.deliveries.load(Ordering::SeqCst), 1);

    controls.release_tx.send(()).unwrap();
    wait_settled_yielding(&harness.rt, &harness.ctx, &harness.run);
    assert_eq!(
        state_value(&harness.rt, &harness.ctx, &harness.run)["status"],
        "finished"
    );
    finish_live_test(harness, service, Some(&controls));
}
