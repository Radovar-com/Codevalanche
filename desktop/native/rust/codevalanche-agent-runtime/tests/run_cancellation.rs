#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    actors::{ActorCompletion, ActorResources, RunningActor},
    runtime::{ActorFactory,NativeActorPlan},
};
use codevalanche_agent_runtime::{
    runtime::{RunQueue, RunScope},
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::sync::Arc;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
struct RefusedPause;
impl RunQueue for RefusedPause {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        panic!("fixture pause owner cannot admit")
    }
    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        Err(AgentError::new(
            409,
            "fixture_pause_failed",
            "fixture_pause_failed",
        ))
    }
    fn wake(&self, _: &RunScope) {}
}
#[test]
fn queue_pause_failure_does_not_undo_stop_or_replace_its_public_outcome() {
    let (_temp, mut runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    Arc::get_mut(&mut runtime).unwrap().services.queue = Arc::new(RefusedPause);
    let stopped = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(
        stopped.result.unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
    let f: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/runs-edge-node.json"
    ))
    .unwrap();
    assert_eq!(
        stopped.queue_pause.to_value(),
        f["cancellations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["pause"] == "refused")
            .unwrap()["expected"]
    );
    assert!(!stopped.answer_kept);
}
#[test]
fn a_second_stop_keeps_the_terminal_refusal_and_the_actual_queue_pause_receipt() {
    let (_temp, runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    runtime
        .cancel_with_outcome(&ctx, &id, "user")
        .unwrap()
        .result
        .unwrap();
    let second = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(
        second.result.unwrap_err().message,
        format!("run_terminal:{id}:run.cancelled")
    );
    assert_eq!(
        second.queue_pause.to_value(),
        json!({"attempted":true,"paused":true,"error":null})
    );
}
#[test]
fn expired_foreign_writer_lease_is_taken_over_once_before_stopping() {
    let (_temp, runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let lease = runtime
        .store
        .journal_root()
        .join("leases")
        .join(format!("{id}.lease.json"));
    std::fs::write(&lease,serde_json::to_vec(&json!({"v":1,"ownerId":"fixture-dead-owner","acquiredAt":"2026-10-01T00:00:00.000Z","heartbeatAt":"2026-10-01T00:00:00.000Z","expiresAt":"2026-10-01T00:00:30.000Z"})).unwrap()).unwrap();
    let stopped = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(
        stopped.result.unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
    let events = runtime.store.read_run(&id).unwrap();
    let takeovers: Vec<_> = events
        .iter()
        .filter(|e| e["kind"] == "lease.takeover")
        .collect();
    assert_eq!(takeovers.len(), 1);
    assert_eq!(
        takeovers[0]["payload"]["previousOwnerId"],
        "fixture-dead-owner"
    );
    assert_eq!(takeovers[0]["payload"]["ownerId"], runtime.store.owner_id());
}

struct StopActor {
    signal: Arc<Mutex<Option<Arc<AtomicBool>>>>,
}
impl ActorFactory for StopActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        *self.signal.lock().unwrap() = Some(inbox.stop_signal());
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            while !inbox.stop_requested() {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
struct InspectPause {
    signal: Arc<Mutex<Option<Arc<AtomicBool>>>>,
}
impl RunQueue for InspectPause {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        panic!("already admitted fixture")
    }
    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        assert!(
            self.signal
                .lock()
                .unwrap()
                .as_ref()
                .expect("actual actor started")
                .load(Ordering::Acquire),
            "source abort must precede the queue pause"
        );
        Err(AgentError::new(
            409,
            "fixture_pause_failed",
            "fixture_pause_failed",
        ))
    }
    fn wake(&self, _: &RunScope) {}
}
#[test]
fn actual_actor_abort_precedes_a_refused_queue_pause() {
    let signal = Arc::new(Mutex::new(None));
    let (_temp, mut runtime, ctx, id, _) = runtime_fixture::execution_fixture(
        Arc::new(StopActor {
            signal: signal.clone(),
        }),
        false,
    );
    Arc::get_mut(&mut runtime).unwrap().services.queue = Arc::new(InspectPause {
        signal: signal.clone(),
    });
    runtime.execute(&ctx, &id).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    // Counts the runs that hold their agent. Before that, Stop has nothing to abort and is kept for
    // the agent (`a_stop_journaled_while_the_actor_is_admitted_reaches_that_actor`).
    while runtime.record_restart_intent("service", 0).unwrap() == 0 {
        assert!(
            std::time::Instant::now() < deadline,
            "actor fixture must start"
        );
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    runtime.withdraw_restart_intent();
    let stopped = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(
        stopped.queue_pause.to_value(),
        json!({"attempted":true,"paused":false,"error":"fixture_pause_failed"})
    );
    stopped.result.unwrap();
    runtime_fixture::wait_settled(&runtime, &ctx, &id);
    assert_eq!(
        runtime.state(&ctx, &id).unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
}

/// Admission of the actor is slow: a Stop journaled after the provider was
/// entered but before the actor handle exists must still reach that actor.
struct SlowAdmission(Arc<AtomicBool>);
impl ActorFactory for SlowAdmission {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        while !self.0.load(Ordering::Acquire) {
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        runtime_fixture::StoppedParkedActor.start(resources, plan)
    }
}
#[test]
fn a_stop_journaled_while_the_actor_is_admitted_reaches_that_actor() {
    let cancelled = Arc::new(AtomicBool::new(false));
    let (_temp, runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(SlowAdmission(cancelled.clone())), false);
    runtime.execute(&ctx, &id).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !runtime
        .store
        .read_run(&id)
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "tool.provider_entered")
    {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    runtime.cancel(&ctx, &id, "user").unwrap();
    cancelled.store(true, Ordering::Release);
    let settled = runtime_fixture::wait_settled(&runtime, &ctx, &id);
    assert!(settled.publication_error.is_none(), "{settled:?}");
    assert_eq!(
        runtime.state(&ctx, &id).unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
    runtime.revoke(&id).unwrap();
}

/// L5c: the model's admission (the managed engine's ready-wait) sees the run's
/// Stop: the provider was entered, the wait is still running, and the Stop
/// reaches it, which ends the wait instead of leaving it to run out its time.
struct StopAwareAdmission(Arc<AtomicBool>, Arc<Mutex<Option<bool>>>);
impl codevalanche_agent_runtime::ports::NativeAiPort for StopAwareAdmission {
    fn metadata(
        &self,
        _: &AgentContext,
        _: &codevalanche_agent_runtime::ports::MetadataQuery,
    ) -> AgentResult<codevalanche_agent_runtime::ports::ModelFacts> {
        panic!("admission must not invoke model")
    }
    fn acquire(
        &self,
        _: &AgentContext,
        request: &codevalanche_agent_runtime::ports::AcquireModel,
    ) -> AgentResult<codevalanche_agent_runtime::ports::ModelAdmission> {
        self.0.store(true, Ordering::SeqCst);
        let opened = std::time::Instant::now();
        while !request.stop.load(Ordering::SeqCst) && opened.elapsed() < std::time::Duration::from_secs(5) {
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        *self.1.lock().unwrap() = Some(request.stop.load(Ordering::SeqCst));
        Err(AgentError::new(
            409,
            "local_engine_model_wait_aborted",
            "The run was cancelled while Fixture Model was loading.",
        ))
    }
}
#[test]
fn a_stop_during_model_admission_reaches_the_wait() {
    let entered = Arc::new(AtomicBool::new(false));
    let seen = Arc::new(Mutex::new(None));
    let (_temp, mut runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    Arc::get_mut(&mut runtime).unwrap().services.ai = Arc::new(StopAwareAdmission(entered.clone(), seen.clone()));
    runtime.execute(&ctx, &id).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !entered.load(Ordering::SeqCst) {
        assert!(std::time::Instant::now() < deadline, "the model's admission is entered");
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    std::thread::sleep(std::time::Duration::from_millis(20));
    assert_eq!(*seen.lock().unwrap(), None, "the wait is still running");
    runtime.cancel(&ctx, &id, "user").unwrap();
    runtime_fixture::wait_settled(&runtime, &ctx, &id);
    assert_eq!(*seen.lock().unwrap(), Some(true), "the Stop reached the admission");
    assert_eq!(
        runtime.state(&ctx, &id).unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
    // The aborted wait is not the run's failure: the Stop already ended it.
    let events = runtime.store.read_run(&id).unwrap();
    let kinds: Vec<String> = events.iter().map(|e| format!("{} {}", e["kind"], e["payload"]["error"]["code"])).collect();
    assert!(!events.iter().any(|e| e["kind"] == "run.failed"), "{kinds:?}");
    assert!(!events.iter().any(|e| e.to_string().contains("local_engine_model_wait_aborted")), "{kinds:?}");
}


// The queue owner completes the stopped actor before acknowledging pause. This
// forces the production completion owner to publish inside Stop's old window.
struct PauseCompletion {
    done: Mutex<Option<std::sync::mpsc::Sender<ActorCompletion>>>,
    stopped: Mutex<Option<Arc<AtomicBool>>>,
    woke: std::sync::mpsc::SyncSender<()>,
    wake: Mutex<std::sync::mpsc::Receiver<()>>,
    closure_confirmed: bool,
    runtime: Mutex<std::sync::Weak<codevalanche_agent_runtime::runtime::NativeRuntime>>,
}
struct CompleteAtPause(Arc<PauseCompletion>);
impl ActorFactory for CompleteAtPause {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        // Expose installation through the public execution observation, avoiding
        // a sleep between the factory's return and runtime actor admission.
        inbox.set_retained(true);
        *self.0.stopped.lock().unwrap() = Some(inbox.stop_signal());
        resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"partial-stop-marker"}}))?;
        let (done, completion) = std::sync::mpsc::channel();
        *self.0.done.lock().unwrap() = Some(done);
        Ok(RunningActor { handle, completion })
    }
}
impl RunQueue for PauseCompletion {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        panic!("already admitted fixture");
    }
    fn pause(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()> {
        assert!(
            self.stopped
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .load(Ordering::Acquire),
            "urgent source abort precedes queue I/O"
        );
        self.done
            .lock()
            .unwrap()
            .take()
            .unwrap()
            .send(ActorCompletion {
                closure_confirmed: self.closure_confirmed,
                answered_at_stop: false,
                failure: Some("claude_cli_external_agent_failed".into()),
            })
            .unwrap();
        if self.closure_confirmed {
            self.wake
                .lock()
                .unwrap()
                .recv_timeout(std::time::Duration::from_secs(3))
                .expect("completion must publish while queue pause is blocked");
            // A wake after run.cancelled must neither claim the next prompt
            // nor admit one claimed earlier, even before pause reaches disk.
            let runtime = self.runtime.lock().unwrap().upgrade().unwrap();
            let occupied = runtime.occupied(scope).unwrap();
            let mut other = scope.clone();
            other.conversation_id.push_str("_other");
            assert!(!runtime.occupied(&other).unwrap());
            let mut workspace = scope.workspace();
            workspace["queueClaim"] = json!({"rowId":"pqr_waiting"});
            let queued = json!({"action":"start_run","workspace":workspace,
                "goal":"queued follow-up","admissionKey":"after-stop"});
            let error = runtime.admit_owner_queued(ctx, &queued).err().expect("Stop blocks queued start");
            assert_eq!(error.code, "queue_paused");
            assert!(occupied, "Stop still owns this queue until pause returns");
        } else {
            let runtime = self.runtime.lock().unwrap().upgrade().unwrap();
            let until = std::time::Instant::now();
            while runtime
                .state(ctx, "run_native_identity")
                .unwrap()
                .try_value()
                .unwrap()["status"]
                != "interrupted"
            {
                assert!(
                    until.elapsed().as_secs() < 3,
                    "unconfirmed completion must publish its interruption during queue pause"
                );
                std::thread::yield_now();
            }
        }
        Err(AgentError::new(
            409,
            "fixture_pause_failed",
            "fixture_pause_failed",
        ))
    }
    fn wake(&self, _: &RunScope) {
        let _ = self.woke.try_send(());
    }
}
#[test]
fn actor_failure_during_queue_pause_cannot_overtake_the_stop_intent() {
    let (woke, wake) = std::sync::mpsc::sync_channel(1);
    let barrier = Arc::new(PauseCompletion {
        done: Mutex::new(None),
        stopped: Mutex::new(None),
        woke,
        wake: Mutex::new(wake),
        closure_confirmed: true,
        runtime: Mutex::new(std::sync::Weak::new()),
    });
    let (_temp, mut runtime, ctx, id, log) =
        runtime_fixture::execution_fixture(Arc::new(CompleteAtPause(barrier.clone())), false);
    Arc::get_mut(&mut runtime).unwrap().services.queue = barrier.clone();
    *barrier.runtime.lock().unwrap() = Arc::downgrade(&runtime);
    runtime.execute(&ctx, &id).unwrap();
    let until = std::time::Instant::now();
    while !runtime.execution_status(&ctx, &id).unwrap().retained {
        assert!(until.elapsed().as_secs() < 3, "actor must be installed");
        std::thread::yield_now();
    }
    assert_eq!(
        runtime.state(&ctx, &id).unwrap().try_value().unwrap()["status"],
        "running"
    );
    let stopped = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(
        stopped.queue_pause.to_value(),
        json!({"attempted":true,"paused":false,"error":"fixture_pause_failed"})
    );
    let outcome = stopped
        .result
        .expect("the stopped actor cannot turn Stop into a terminal failure refusal")
        .try_value()
        .unwrap();
    assert_eq!(outcome["status"], "cancelled");
    // The kernel clears cancelRequested once cancellation is terminal.
    assert_eq!(outcome["cancelRequested"], false);
    let events = runtime.store.read_run(&id).unwrap();
    let cancel = events
        .iter()
        .position(|e| e["kind"] == "run.cancel.requested")
        .expect("Stop intent must be durable");
    let failed = events
        .iter()
        .position(|e| e["kind"] == "tool.failed")
        .unwrap();
    assert!(cancel < failed);
    assert!(!events.iter().any(|e| e["kind"] == "run.failed"));
    runtime_fixture::wait_settled(&runtime, &ctx, &id);
    assert!(log
        .lock()
        .unwrap()
        .iter()
        .any(|line| line == "body:assistant:partial-stop-marker"));
}

#[test]
fn unconfirmed_cleanup_during_queue_pause_is_never_published_as_cancelled() {
    let (woke, wake) = std::sync::mpsc::sync_channel(1);
    let barrier = Arc::new(PauseCompletion {
        done: Mutex::new(None),
        stopped: Mutex::new(None),
        woke,
        wake: Mutex::new(wake),
        closure_confirmed: false,
        runtime: Mutex::new(std::sync::Weak::new()),
    });
    let (_temp, mut runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(CompleteAtPause(barrier.clone())), false);
    Arc::get_mut(&mut runtime).unwrap().services.queue = barrier.clone();
    *barrier.runtime.lock().unwrap() = Arc::downgrade(&runtime);
    runtime.execute(&ctx, &id).unwrap();
    let until = std::time::Instant::now();
    while !runtime.execution_status(&ctx, &id).unwrap().retained {
        assert!(until.elapsed().as_secs() < 3, "actor must be installed");
        std::thread::yield_now();
    }
    let stopped = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(
        stopped.result.unwrap().try_value().unwrap()["status"],
        "interrupted"
    );
    let status = runtime_fixture::wait_settled(&runtime, &ctx, &id);
    assert_eq!(
        status.publication_error.as_deref(),
        Some("external_agent_process_tree_cleanup_unconfirmed")
    );
    let events = runtime.store.read_run(&id).unwrap();
    assert!(events.iter().any(|e| e["kind"] == "run.cancel.requested"));
    assert!(events.iter().any(|e| e["kind"] == "tool.failed"
        && e["payload"]["error"]["code"] == "external_agent_interrupted_by_runtime_restart"));
    assert!(!events
        .iter()
        .any(|e| e["kind"] == "run.cancelled" || e["kind"] == "run.finished"));
}


#[test]
fn a_live_foreign_writer_lease_is_refused_without_takeover_or_cancel_intent() {
    let (_temp, runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let lease = runtime
        .store
        .journal_root()
        .join("leases")
        .join(format!("{id}.lease.json"));
    let now = chrono::DateTime::parse_from_rfc3339(&runtime.clock.now()).unwrap();
    let expiry =
        (now + chrono::Duration::hours(1)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let foreign = json!({"v":1,"ownerId":"fixture-live-owner","acquiredAt":now.to_rfc3339(),"heartbeatAt":now.to_rfc3339(),"expiresAt":expiry});
    std::fs::write(&lease, serde_json::to_vec(&foreign).unwrap()).unwrap();
    let before = runtime.store.read_run(&id).unwrap().len();
    let stopped = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(stopped.result.unwrap_err().code, "run_lease_held");
    let disk: Value = serde_json::from_slice(&std::fs::read(&lease).unwrap()).unwrap();
    assert_eq!(disk, foreign, "a live owner's lease is never rewritten");
    let journal =
        std::fs::read_to_string(runtime.store.journal_root().join("events.jsonl")).unwrap();
    let events: Vec<Value> = journal
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(events.len(), before);
    assert!(!events
        .iter()
        .any(|e| e["kind"] == "lease.takeover" || e["kind"] == "run.cancel.requested"));
}

#[test]
fn an_expired_own_writer_lease_renews_without_a_false_takeover() {
    let (_temp, runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let lease = runtime
        .store
        .journal_root()
        .join("leases")
        .join(format!("{id}.lease.json"));
    std::fs::write(&lease, serde_json::to_vec(&json!({"v":1,"ownerId":runtime.store.owner_id(),"acquiredAt":"2026-10-01T00:00:00.000Z","heartbeatAt":"2026-10-01T00:00:00.000Z","expiresAt":"2026-10-01T00:00:30.000Z"})).unwrap()).unwrap();
    let stopped = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(
        stopped.result.unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
    let events = runtime.store.read_run(&id).unwrap();
    assert!(!events.iter().any(|e| e["kind"] == "lease.takeover"));
    assert!(
        !lease.exists(),
        "the completed own turn releases its writer lease"
    );
}

// C0 (1.1.85.2): the completion that journals `run.cancelled` keeps the conversation gate while
// it writes the turn's transcript (0.3-0.75 s on the probe). Stop answers from the durable
// cancellation, not after that bookkeeping, and the bookkeeping still completes.
struct HeldTranscript {
    inner: Arc<dyn codevalanche_agent_runtime::runtime::ConversationOwner>,
    held: AtomicBool,
    entered: std::sync::mpsc::SyncSender<()>,
    release: Mutex<std::sync::mpsc::Receiver<()>>,
}
impl codevalanche_agent_runtime::runtime::ConversationOwner for HeldTranscript {
    fn archive_deletions(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Vec<codevalanche_agent_runtime::runtime::ArchiveDeletion>> {
        self.inner.archive_deletions(ctx, scope)
    }
    fn read_scope(&self, ctx: &AgentContext, w: &str, c: Option<&str>, k: Option<&str>) -> AgentResult<RunScope> {
        self.inner.read_scope(ctx, w, c, k)
    }
    fn resolve(&self, ctx: &AgentContext, w: &str, c: Option<&str>, k: Option<&str>) -> AgentResult<RunScope> {
        self.inner.resolve(ctx, w, c, k)
    }
    fn persist(&self, ctx: &AgentContext, write: &codevalanche_agent_runtime::runtime::TranscriptWrite) -> AgentResult<()> {
        if write.role == "assistant" && !self.held.swap(true, Ordering::SeqCst) {
            self.entered.send(()).unwrap();
            self.release.lock().unwrap().recv_timeout(std::time::Duration::from_secs(10)).unwrap();
        }
        self.inner.persist(ctx, write)
    }
}
struct CompleteAndWaitForBookkeeping {
    done: Mutex<Option<std::sync::mpsc::Sender<ActorCompletion>>>,
    stopped: Mutex<Option<Arc<AtomicBool>>>,
    bookkeeping: Mutex<std::sync::mpsc::Receiver<()>>,
}
struct StopsOnPause(Arc<CompleteAndWaitForBookkeeping>);
impl ActorFactory for StopsOnPause {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        inbox.set_retained(true);
        *self.0.stopped.lock().unwrap() = Some(inbox.stop_signal());
        let (done, completion) = std::sync::mpsc::channel();
        *self.0.done.lock().unwrap() = Some(done);
        Ok(RunningActor { handle, completion })
    }
}
impl RunQueue for CompleteAndWaitForBookkeeping {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        panic!("already admitted fixture");
    }
    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        assert!(self.stopped.lock().unwrap().as_ref().unwrap().load(Ordering::Acquire));
        self.done.lock().unwrap().take().unwrap()
            .send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None })
            .unwrap();
        // The completion now holds the gate, after `run.cancelled`, inside its transcript write.
        self.bookkeeping.lock().unwrap().recv_timeout(std::time::Duration::from_secs(5))
            .expect("the completion reaches its transcript write");
        Ok(())
    }
    fn wake(&self, _: &RunScope) {}
}
#[test]
fn stop_answers_from_the_durable_cancellation_before_the_turn_bookkeeping() {
    let (entered, bookkeeping) = std::sync::mpsc::sync_channel(1);
    let (release, released) = std::sync::mpsc::channel();
    let barrier = Arc::new(CompleteAndWaitForBookkeeping {
        done: Mutex::new(None),
        stopped: Mutex::new(None),
        bookkeeping: Mutex::new(bookkeeping),
    });
    let (_temp, mut runtime, ctx, id, log) =
        runtime_fixture::execution_fixture(Arc::new(StopsOnPause(barrier.clone())), false);
    {
        let services = &mut Arc::get_mut(&mut runtime).unwrap().services;
        services.queue = barrier.clone();
        services.conversations = Arc::new(HeldTranscript {
            inner: services.conversations.clone(),
            held: AtomicBool::new(false),
            entered,
            release: Mutex::new(released),
        });
    }
    runtime.execute(&ctx, &id).unwrap();
    let until = std::time::Instant::now();
    while !runtime.execution_status(&ctx, &id).unwrap().retained {
        assert!(until.elapsed().as_secs() < 3, "actor must be installed");
        std::thread::yield_now();
    }
    let (answered, answer) = std::sync::mpsc::channel();
    let stopping = {
        let (runtime, ctx, id) = (runtime.clone(), ctx.clone(), id.clone());
        std::thread::spawn(move || answered.send(runtime.cancel_with_outcome(&ctx, &id, "user").unwrap()).unwrap())
    };
    let early = answer.recv_timeout(std::time::Duration::from_secs(3));
    let row = format!("persist:assistant:desktop-run-assistant:{id}");
    let written_before_answer = log.lock().unwrap().iter().any(|line| line == &row);
    release.send(()).unwrap();
    let stopped = early.expect("Stop answers while the completion is still writing the transcript");
    stopping.join().unwrap();
    assert!(!written_before_answer, "the answer came before the transcript write finished");
    assert_eq!(stopped.result.unwrap().try_value().unwrap()["status"], "cancelled");
    assert_eq!(stopped.queue_pause.to_value(), json!({"attempted":true,"paused":true,"error":null}));
    let events = runtime.store.read_run(&id).unwrap();
    assert!(events.iter().any(|e| e["kind"] == "run.cancelled"), "never answered before it is durable");
    // The bookkeeping still runs to its end.
    runtime_fixture::wait_settled(&runtime, &ctx, &id);
    assert!(log.lock().unwrap().iter().any(|line| line == &row));
}

/// Answers without pause until it is told to stop, and announces every piece that was saved.
#[cfg(windows)]
struct TalkingActor {
    saved: std::sync::mpsc::Sender<String>,
    told: std::sync::mpsc::Sender<()>,
}
#[cfg(windows)]
impl ActorFactory for TalkingActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let (saved, told) = (self.saved.clone(), self.told.clone());
        std::thread::spawn(move || {
            for n in 0.. {
                if inbox.stop_requested() {
                    let _ = told.send(());
                    break;
                }
                let piece = format!("piece {n}\n");
                if resources.sink.commit(json!({"kind":"stdout","text":piece})).is_err() {
                    break;
                }
                let _ = saved.send(piece);
            }
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
#[cfg(windows)]
#[test]
fn a_stop_reaches_an_agent_whose_answer_waits_for_a_busy_journal_file() {
    use std::{os::windows::fs::OpenOptionsExt, sync::mpsc::channel, time::{Duration, Instant}};
    let ((saved, pieces), (told, stopped)) = (channel(), channel());
    let (_temp, runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(TalkingActor { saved, told }), false);
    runtime.execute(&ctx, &id).unwrap();
    let mut said = (0..6).map(|_| pieces.recv_timeout(Duration::from_secs(5)).expect("the actor must talk")).collect::<String>();
    // The agent is writing: the file is taken between two of its pieces.
    let deadline = Instant::now() + Duration::from_secs(5);
    let held = loop {
        match std::fs::OpenOptions::new().read(true).share_mode(1).open(runtime.store.journal_root().join("events.jsonl")) {
            Err(error) if error.raw_os_error() == Some(32) && Instant::now() < deadline => said.extend(pieces.recv_timeout(Duration::from_millis(5))),
            opened => break opened.unwrap(),
        }
    };
    // No piece for a while: the answer now waits for the file.
    while let Ok(piece) = pieces.recv_timeout(Duration::from_millis(100)) {
        said.push_str(&piece);
    }
    let (answered, stop) = channel::<()>();
    let release = std::thread::spawn(move || {
        let _ = stop.recv_timeout(Duration::from_millis(500));
        drop(held);
    });
    let pressed = Instant::now();
    runtime.cancel(&ctx, &id, "user").unwrap();
    drop(answered);
    stopped.recv_timeout(Duration::from_secs(2)).expect("Stop must reach the agent");
    assert!(pressed.elapsed() < Duration::from_secs(2), "Stop took {:?} to reach the agent", pressed.elapsed());
    release.join().unwrap();
    runtime_fixture::wait_settled(&runtime, &ctx, &id);
    assert_eq!(runtime.state(&ctx, &id).unwrap().try_value().unwrap()["status"], "cancelled");
    let before = said.clone();
    said.extend(pieces.try_iter());
    let written = runtime.store.read_run(&id).unwrap().iter()
        .filter(|event| event["kind"] == "tool.stdout")
        .map(|event| event["payload"]["chunk"].as_str().unwrap().to_owned())
        .collect::<String>();
    // What was said before Stop is all there, once and in order; nothing else is.
    assert!(written.starts_with(&before) && said.starts_with(&written), "{written}");
}

#[test]
fn a_run_whose_writer_lease_a_power_cut_left_blank_can_be_stopped() {
    let (_temp, runtime, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let lease = runtime.store.journal_root().join("leases").join(format!("{id}.lease.json"));
    std::fs::write(&lease, [0u8; 180]).unwrap();
    let stopped = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert_eq!(stopped.result.unwrap().try_value().unwrap()["status"], "cancelled");
    assert!(!runtime.store.read_run(&id).unwrap().iter().any(|e| e["kind"] == "lease.takeover"));
}
