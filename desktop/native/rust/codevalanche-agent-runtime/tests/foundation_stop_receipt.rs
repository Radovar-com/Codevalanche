#[allow(dead_code)]
mod fixture {
    include!("support/run_runtime.rs");
}

use codevalanche_agent_runtime::{
    actors::{
        controls::{control_channel, ActorHandle}, parked::RetainedHandoffAuthority,
        ActorCompletion, ActorOutcome, ActorResources, ActorResult, RunningActor,
    },
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    runtime::{
        cancel_journal, cancellation::StopFacts, ActorFactory, AdmissionGuard, AdmissionRequest,
        ArchiveDeletion, ConversationOwner, NativeActorPlan, NativeRunHost, NativeRuntime,
        RunReservation, RunScope, TranscriptWrite,
    },
    workspace::BodyState,
    AgentContext, AgentResult, JournalConfig, RealClock, RuntimeClock, RuntimeStore,
};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const ANSWER: &str = "Answer that belongs to the stopped turn.";
const WAIT: Duration = Duration::from_secs(10);

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

fn stop(service: &RunsService, ctx: &AgentContext, run: &str) -> Value {
    let response = service
        .dispatch(
            ctx,
            &AgentRequest {
                method: "POST".into(),
                path: format!("/api/codevalanche-desktop/agent/runs/{run}/cancel"),
                query: Default::default(),
                query_pairs: vec![],
                headers: Default::default(),
                body: BodyState::Json(json!({"reason":"user"})),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
            &Lease,
        )
        .expect("native Stop route");
    assert_eq!(
        response.status,
        200,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    serde_json::from_slice(&response.body).unwrap()
}

fn stop_events(rt: &NativeRuntime, run: &str) -> Vec<(String, u64)> {
    rt.store
        .read_run(run)
        .unwrap()
        .into_iter()
        .filter(|event| {
            matches!(
                event["kind"].as_str(),
                Some("run.cancel.requested" | "run.cancelled")
            )
        })
        .map(|event| {
            (
                event["kind"].as_str().unwrap().into(),
                event["seq"].as_u64().unwrap(),
            )
        })
        .collect()
}

enum ActorExit {
    Retained(mpsc::Receiver<()>),
    Unconfirmed,
}

struct GatedActor {
    allow_exit: Mutex<Option<(mpsc::Receiver<()>, ActorExit)>>,
    launches: Arc<AtomicUsize>,
    parked: Option<mpsc::Sender<()>>,
}

impl ActorFactory for GatedActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        self.launches.fetch_add(1, Ordering::SeqCst);
        let (foreground, exit) = self.allow_exit.lock().unwrap().take().expect("one launch");
        let (handle, inbox) = control_channel(4);
        inbox.set_retained(true);
        if matches!(&exit, ActorExit::Retained(_)) {
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":ANSWER}}))?;
        }
        let parked = self.parked.clone();
        let (done, completion) = mpsc::channel();
        thread::spawn(move || {
            if foreground.recv_timeout(WAIT).is_err() {
                return;
            }
            assert!(inbox.stop_requested(), "actor must observe the Stop signal");
            let closure_confirmed = match exit {
                ActorExit::Retained(physical) => {
                    resources
                        .sink
                        .result(ActorResult {
                            identity: None,
                            answer: ANSWER.into(),
                            outcome: ActorOutcome::Stopped,
                            usage: None,
                            context: None,
                        })
                        .unwrap();
                    resources.sink.commit(json!({"kind":"actor_parked","taskCount":1,"answer":ANSWER,"answerComplete":false,"result":{"liveTasks":[{"id":"fixture-background","description":"fixture work"}]}})).unwrap();
                    if let Some(parked) = parked {
                        parked.send(()).unwrap();
                    }
                    physical.recv_timeout(WAIT).is_ok()
                }
                ActorExit::Unconfirmed => false,
            };
            let _ = done.send(ActorCompletion {
                closure_confirmed,
                answered_at_stop: false,
                failure: (!closure_confirmed)
                    .then(|| "claude_cli_process_tree_termination_failed".into()),
            });
        });
        Ok(RunningActor { handle, completion })
    }
}

fn wait_for_actor(rt: &NativeRuntime, ctx: &AgentContext, run: &str) {
    let deadline = Instant::now() + WAIT;
    while !rt.execution_status(ctx, run).unwrap().retained {
        assert!(
            Instant::now() < deadline,
            "actor must be attached to this run"
        );
        thread::yield_now();
    }
}

#[test]
fn repeated_stop_does_not_turn_unknown_actor_closure_into_confirmation() {
    let (release, foreground) = mpsc::channel();
    let launches = Arc::new(AtomicUsize::new(0));
    let (_temp, rt, ctx, run, _) = fixture::execution_fixture(
        Arc::new(GatedActor {
            allow_exit: Mutex::new(Some((foreground, ActorExit::Unconfirmed))),
            launches: launches.clone(),
            parked: None,
        }),
        false,
    );
    let service = RunsService::new(rt.clone());
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), StopFacts::default());
    rt.execute(&ctx, &run).unwrap();
    wait_for_actor(&rt, &ctx, &run);

    let response = stop(&service, &ctx, &run);
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["queuePause"]["paused"], true);
    let pending = stop_events(&rt, &run);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].0, "run.cancel.requested");
    let requested = StopFacts {
        requested_seq: Some(pending[0].1),
        confirmed_seq: None,
    };
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), requested);

    release.send(()).unwrap();
    let settled = fixture::wait_settled(&rt, &ctx, &run);
    assert_eq!(
        settled.publication_error.as_deref(),
        Some("external_agent_process_tree_cleanup_unconfirmed")
    );
    assert_eq!(stop_events(&rt, &run), pending);

    let retry = stop(&service, &ctx, &run);
    assert_eq!(retry["queuePause"]["paused"], true, "{retry}");
    assert_eq!(
        stop_events(&rt, &run),
        pending,
        "repeated Stop cannot confirm an unknown native outcome: {retry}"
    );
    assert_eq!(
        rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"],
        "interrupted"
    );
    assert_eq!(launches.load(Ordering::SeqCst), 1);
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), requested);

    // An older settlement could close this journal with verification required.
    cancel_journal(&rt.store, &run, "workspace_closed", &rt.clock.now()).unwrap();
    assert_eq!(stop_events(&rt, &run)[1].0, "run.cancelled");
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), requested);
}

#[test]
fn retained_actor_confirms_only_after_foreground_stop_and_preserves_its_answer() {
    let (release, foreground) = mpsc::channel();
    let (release_physical, physical) = mpsc::channel();
    let launches = Arc::new(AtomicUsize::new(0));
    let (_temp, rt, ctx, run, log) = fixture::execution_fixture(
        Arc::new(GatedActor {
            allow_exit: Mutex::new(Some((foreground, ActorExit::Retained(physical)))),
            launches: launches.clone(),
            parked: None,
        }),
        false,
    );
    let service = RunsService::new(rt.clone());
    rt.execute(&ctx, &run).unwrap();
    wait_for_actor(&rt, &ctx, &run);

    for _ in 0..2 {
        let response = stop(&service, &ctx, &run);
        assert_eq!(response["ok"], true, "{response}");
        assert_eq!(response["queuePause"]["paused"], true);
        assert_eq!(
            response["state"]["status"], "cancel_requested",
            "{response}"
        );
    }
    let pending = stop_events(&rt, &run);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].0, "run.cancel.requested");
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap().confirmed_seq, None);

    release.send(()).unwrap();
    let settled = fixture::wait_settled(&rt, &ctx, &run);
    assert!(settled.retained, "physical owner survives foreground Stop");
    assert!(settled.publication_error.is_none(), "{settled:?}");
    let confirmed = stop_events(&rt, &run);
    assert_eq!(confirmed.len(), 2);
    assert_eq!(confirmed[0], pending[0]);
    assert_eq!(confirmed[1].0, "run.cancelled");
    assert!(confirmed[1].1 > confirmed[0].1);
    let facts = StopFacts {
        requested_seq: Some(confirmed[0].1),
        confirmed_seq: Some(confirmed[1].1),
    };
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), facts);
    assert_eq!(
        rt.state(&ctx, &run).unwrap().try_value().unwrap()["toolCalls"][0]["output"]
            ["assistantMessage"],
        ANSWER
    );
    {
        let log = log.lock().unwrap();
        let row = format!("persist:assistant:desktop-run-assistant:{run}");
        let answer = format!("body:assistant:{ANSWER}");
        assert!(log
            .windows(2)
            .any(|pair| pair == [row.as_str(), answer.as_str()]));
    }
    let _ = stop(&service, &ctx, &run);
    assert_eq!(stop_events(&rt, &run), confirmed);
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), facts);
    assert_eq!(launches.load(Ordering::SeqCst), 1);

    rt.revoke(&run).unwrap();
    release_physical.send(()).unwrap();
    let deadline = Instant::now() + WAIT;
    while rt.execution_status(&ctx, &run).unwrap().retained {
        assert!(
            Instant::now() < deadline,
            "fixture physical completion must be consumed"
        );
        thread::yield_now();
    }
}

#[test]
fn stop_before_launch_confirms_when_the_tool_is_definitively_blocked() {
    let (_temp, rt, ctx, run, _) =
        fixture::execution_fixture(Arc::new(fixture::CompletedActor), false);
    let service = RunsService::new(rt.clone());
    let response = stop(&service, &ctx, &run);
    assert_eq!(response["ok"], true, "{response}");
    let events = stop_events(&rt, &run);
    assert_eq!(events.len(), 2);
    let facts = rt.stop_facts(&ctx, &run).unwrap();
    assert_eq!(facts.requested_seq, Some(events[0].1));
    assert_eq!(facts.confirmed_seq, Some(events[1].1));
    assert!(events[1].1 > events[0].1);
    assert!(!rt
        .store
        .read_run(&run)
        .unwrap()
        .iter()
        .any(|event| event["kind"] == "tool.started"));
}

#[test]
fn stop_publishes_once_when_the_retained_actor_reaches_its_boundary_first() {
    let (allow_exit, actor_exit) = mpsc::channel();
    let (release_physical, physical) = mpsc::channel();
    let (parked, reached_boundary) = mpsc::channel();
    let (_temp, rt, ctx, run, log) = fixture::execution_fixture(
        Arc::new(GatedActor {
            allow_exit: Mutex::new(Some((actor_exit, ActorExit::Retained(physical)))),
            launches: Arc::new(AtomicUsize::new(0)),
            parked: Some(parked),
        }),
        false,
    );
    rt.execute(&ctx, &run).unwrap();
    wait_for_actor(&rt, &ctx, &run);
    rt.abort_active_run(&run);
    allow_exit.send(()).unwrap();
    reached_boundary.recv_timeout(WAIT).unwrap();
    assert!(stop_events(&rt, &run).is_empty());

    let service = RunsService::new(rt.clone());
    assert_eq!(stop(&service, &ctx, &run)["state"]["status"], "cancelled");
    let _ = stop(&service, &ctx, &run);
    let events = stop_events(&rt, &run);
    assert_eq!(events.iter().map(|(kind, _)| kind.as_str()).collect::<Vec<_>>(), ["run.cancel.requested", "run.cancelled"]);
    let row = format!("persist:assistant:desktop-run-assistant:{run}");
    assert_eq!(log.lock().unwrap().iter().filter(|item| *item == &row).count(), 1);
    release_physical.send(()).unwrap();
}

struct HeldRunOperation {
    owner: Arc<dyn ConversationOwner>,
    reads: AtomicUsize,
    entered: mpsc::Sender<()>,
    release: Mutex<mpsc::Receiver<()>>,
}

impl HeldRunOperation {
    fn hold(&self) {
        self.entered.send(()).unwrap();
        self.release.lock().unwrap().recv_timeout(WAIT).unwrap();
    }
}

impl ConversationOwner for HeldRunOperation {
    fn archive_deletions(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        self.owner.archive_deletions(ctx, scope)
    }

    fn read_scope(&self, ctx: &AgentContext, workspace: &str, conversation: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        // The route authenticates once before the actual read. Hold the
        // second authorization, inside reconciliation of this GET.
        if ctx.request_id == "held-get" && self.reads.fetch_add(1, Ordering::SeqCst) == 1 {
            self.hold();
        }
        self.owner.read_scope(ctx, workspace, conversation, key)
    }

    fn resolve(&self, ctx: &AgentContext, workspace: &str, conversation: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.owner.resolve(ctx, workspace, conversation, key)
    }

    fn persist(&self, ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<()> {
        if ctx.request_id == "held-send" && write.role == "user" {
            self.hold();
        }
        self.owner.persist(ctx, write)
    }
}

#[test]
fn stop_signals_and_settles_while_a_get_for_the_same_run_is_still_reading() {
    stop_while_held(true);
}

#[test]
fn stop_signals_and_settles_while_another_conversation_projects_a_send() {
    stop_while_held(false);
}

fn stop_while_held(hold_get: bool) {
    let (allow_exit, actor_exit) = mpsc::channel();
    let (closed, physical) = mpsc::channel();
    let launches = Arc::new(AtomicUsize::new(0));
    let (read_entered, reading) = mpsc::channel();
    let (read_release, release) = mpsc::channel();
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let now = codevalanche_agent_runtime::RuntimeClock::now(&RealClock);
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(), profile_dir: temp.path().into(), home_dir: temp.path().into(),
            tenant_id: "tenant_fixture".into(), owner_id: "fixture-user".into(), now: now.clone(), authorization: None,
        },
        request_id: "fixture-stop".into(),
        now: now.clone(),
    };
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"), owner_id: "fixture-owner".into(), external_key: None, created_at: now,
    }).unwrap();
    let mut services = fixture::fixture_services(temp.path());
    services.actors = Arc::new(GatedActor {
        allow_exit: Mutex::new(Some((actor_exit, ActorExit::Retained(physical)))),
        launches: launches.clone(),
        parked: None,
    });
    services.conversations = Arc::new(HeldRunOperation {
        owner: services.conversations, reads: AtomicUsize::new(0), entered: read_entered, release: Mutex::new(release),
    });
    let rt = NativeRuntime::new(store, services, Arc::new(RealClock));
    let run = rt.admit(&ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture",
        "rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Fixture prompt"})).unwrap().run_id;
    rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Fixture prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
    rt.execute(&ctx, &run).unwrap();
    wait_for_actor(&rt, &ctx, &run);

    let (send_stop, stopped) = mpsc::channel();
    let before_release = thread::scope(|threads| {
        let read = threads.spawn(|| {
            let mut read_ctx = ctx.clone();
            if !hold_get {
                read_ctx.request_id = "held-send".into();
                let other = rt.admit_owner(&read_ctx, &json!({
                    "action":"start_run","serverRunId":"run_unrelated","admissionKey":"unrelated-send",
                    "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),
                        "conversationId":"conversation_other"},
                    "acceptedPrompt":"The other conversation", "send":{"voiceTurn":false,
                        "capabilityId":"external_agent.run","providerId":"external-agent",
                        "toolInput":{"prompt":"The other conversation"}}
                })).unwrap();
                assert_eq!(other.run_id, "run_unrelated");
                assert!(stop_events(&rt, &other.run_id).is_empty());
                return;
            }
            read_ctx.request_id = "held-get".into();
            let response = RunsService::new(rt.clone()).dispatch(&read_ctx, &AgentRequest {
                method: "GET".into(), path: format!("/api/codevalanche-desktop/agent/runs/{run}"),
                query: Default::default(), query_pairs: vec![], headers: Default::default(),
                body: BodyState::Absent, cancelled: Arc::new(AtomicBool::new(false)),
            }, &Lease).unwrap();
            assert_eq!(response.status, 200);
        });
        reading.recv_timeout(WAIT).unwrap();
        let pressed_at = Instant::now();
        threads.spawn(|| send_stop.send(stop(&RunsService::new(rt.clone()), &ctx, &run)).unwrap());
        let response = stopped.recv_timeout(Duration::from_secs(2));
        let settled = if response.is_ok() {
            let reply_ms = pressed_at.elapsed().as_millis();
            assert!(rt.stop_requested(&run));
            allow_exit.send(()).unwrap();
            let settled = fixture::wait_settled(&rt, &ctx, &run);
            let confirmed_ms = pressed_at.elapsed().as_millis();
            assert!(rt.stop_facts(&ctx, &run).unwrap().confirmed_seq.is_some());
            println!("Stop before held operation released: same_run_get={hold_get} reply_ms={reply_ms} confirmed_ms={confirmed_ms}");
            Some(settled)
        } else {
            None
        };
        read_release.send(()).unwrap();
        read.join().unwrap();
        (response, settled)
    });
    closed.send(()).ok();
    let response = before_release.0.expect("Stop waited for the held operation");
    assert_eq!(response["state"]["status"], "cancel_requested");
    assert!(before_release.1.unwrap().publication_error.is_none());
    let events = stop_events(&rt, &run);
    assert_eq!(events.iter().map(|(kind, _)| kind.as_str()).collect::<Vec<_>>(), ["run.cancel.requested", "run.cancelled"]);
    assert!(rt.stop_facts(&ctx, &run).unwrap().confirmed_seq.is_some());
    assert_eq!(launches.load(Ordering::SeqCst), 1);
}

struct ClosingHandoffHost {
    owner: Arc<dyn NativeRunHost>,
    actor: Arc<Mutex<Option<ActorHandle>>>,
    entered: mpsc::Sender<()>,
    release: Mutex<mpsc::Receiver<()>>,
}

struct UnsubmittedHandoff;
impl RetainedHandoffAuthority for UnsubmittedHandoff {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        panic!("a retired actor cannot receive the Send");
    }
}

impl NativeRunHost for ClosingHandoffHost {
    fn lock_admission(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.owner.lock_admission(ctx, scope)
    }

    fn reserve(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        self.owner.reserve(ctx, request)
    }

    fn recover(&self, ctx: &AgentContext, scope: &RunScope, binding: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        self.owner.recover(ctx, scope, binding)
    }

    fn retained_handoff(&self, _: &AgentContext, _: &dyn RunReservation, _: &dyn RunReservation) -> AgentResult<Box<dyn RetainedHandoffAuthority>> {
        self.actor.lock().unwrap().as_ref().unwrap().retire();
        self.entered.send(()).unwrap();
        self.release.lock().unwrap().recv_timeout(WAIT).unwrap();
        Ok(Box::new(UnsubmittedHandoff))
    }
}

struct ClosingHandoffActor {
    handle: Arc<Mutex<Option<ActorHandle>>>,
    close: Mutex<Option<mpsc::Receiver<()>>>,
    closure_confirmed: bool,
    launches: Arc<AtomicUsize>,
}
impl ActorFactory for ClosingHandoffActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = control_channel(4);
        let (done, completion) = mpsc::channel();
        let first = self.launches.fetch_add(1, Ordering::SeqCst) == 0;
        if first {
            inbox.set_retained(true);
            *self.handle.lock().unwrap() = Some(handle.clone());
            let close = self.close.lock().unwrap().take().unwrap();
            let closure_confirmed = self.closure_confirmed;
            thread::spawn(move || {
                let started = Instant::now();
                while !inbox.stop_requested() {
                    assert!(started.elapsed() < WAIT);
                    thread::sleep(Duration::from_millis(5));
                }
                resources.sink.result(ActorResult {
                    identity: None, answer: String::new(), outcome: ActorOutcome::Stopped,
                    usage: None, context: None,
                }).unwrap();
                resources.sink.commit(json!({"kind":"actor_parked","answerComplete":false,
                    "taskCount":0,"result":{"liveTasks":[]}})).unwrap();
                close.recv_timeout(WAIT).unwrap();
                assert!(inbox.retire_requested(), "the retained actor started to close during handoff");
                assert!(inbox.commands.try_recv().is_err(), "the rejected Send never entered the old mailbox");
                inbox.set_retained(false);
                done.send(ActorCompletion { closure_confirmed, answered_at_stop: false, failure: None }).unwrap();
            });
        } else {
            thread::spawn(move || {
                resources.sink.turn_input_accepted(&["fixture-fresh-session","fixture-follow-up"]).unwrap();
                resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1",
                    "text":"Answer from the new actor"}})).unwrap();
                done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
            });
        }
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn follow_up_send_survives_a_retained_actor_closing_before_mailbox_admission() {
    run_closing_handoff(true, false, "finished");
}

#[test]
fn unconfirmed_retained_actor_closure_blocks_follow_up_send() {
    run_closing_handoff(false, false, "failed");
}

#[test]
fn stop_of_the_follow_up_during_handoff_prevents_delivery() {
    run_closing_handoff(true, true, "cancelled");
}

fn run_closing_handoff(closure_confirmed: bool, stop_follow_up: bool, expected: &str) {
    let actor = Arc::new(Mutex::new(None));
    let launches = Arc::new(AtomicUsize::new(0));
    let (close, wait_for_close) = mpsc::channel();
    let (enter, handoff_entered) = mpsc::channel();
    let (allow_handoff, release) = mpsc::channel();
    let (temp, rt, ctx, first, _) = fixture::execution_fixture_with_host(
        Arc::new(ClosingHandoffActor {
            handle: actor.clone(), close: Mutex::new(Some(wait_for_close)), closure_confirmed,
            launches: launches.clone(),
        }),
        false,
        |owner| Arc::new(ClosingHandoffHost { owner, actor, entered: enter, release: Mutex::new(release) }),
    );
    rt.execute(&ctx, &first).unwrap();
    wait_for_actor(&rt, &ctx, &first);
    let service = RunsService::new(rt.clone());
    let _ = stop(&service, &ctx, &first);
    assert!(fixture::wait_settled(&rt, &ctx, &first).retained);
    assert!(rt.stop_facts(&ctx, &first).unwrap().confirmed_seq.is_some());

    let follow = "run_after_stop";
    let command = json!({"action":"start_run","serverRunId":follow,"admissionKey":"follow-up-after-stop",
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},
        "acceptedPrompt":"Follow up after Stop",
        "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{
            "prompt":"Follow up after Stop","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}
        }}});
    assert_eq!(rt.admit_owner(&ctx, &command).unwrap().run_id, follow);
    rt.drive_received_send(&ctx, follow).unwrap();
    handoff_entered.recv_timeout(WAIT).unwrap();
    if stop_follow_up {
        assert_eq!(stop(&service, &ctx, follow)["state"]["status"], "cancel_requested");
    }
    allow_handoff.send(()).unwrap();
    assert_eq!(launches.load(Ordering::SeqCst), 1, "wait for the previous actor's closure");
    close.send(()).unwrap();
    fixture::wait_settled(&rt, &ctx, follow);
    let events = rt.store.read_run(follow).unwrap();
    let terminal = events.iter().filter(|event| matches!(event["kind"].as_str(), Some("run.finished" | "run.failed" | "run.cancelled"))).collect::<Vec<_>>();
    assert_eq!(terminal.len(), 1, "{events:?}");
    let status = rt.state(&ctx, follow).unwrap().try_value().unwrap()["status"].clone();
    assert_eq!(status, expected, "{terminal:?}");
    let proof = rt.send_delivery_facts(&ctx, follow).unwrap();
    assert!(proof.claim_seq.is_some());
    assert_eq!(proof.delivered_seq.is_some(), expected == "finished");
    assert_eq!(launches.load(Ordering::SeqCst), if expected == "finished" { 2 } else { 1 });
    assert!(rt.admit_owner(&ctx, &command).unwrap().replayed);
    rt.drive_received_send(&ctx, follow).unwrap();
    assert_eq!(rt.store.read_run(follow).unwrap(), events, "a replay must not deliver again");
    if stop_follow_up {
        assert!(rt.stop_facts(&ctx, follow).unwrap().confirmed_seq.is_some());
    }
}

// 28 Nov 2026 — Stop on the wrong turn. The order that produced it, made deterministic: turn 1
// ends by itself, the person presses Stop still seeing it, the queue starts the next message,
// and only then the Stop request is handled. The next message must survive.

/// The first launch answers and ends by itself; the next one stays alive until released.
struct EndsThenStays {
    launches: Arc<AtomicUsize>,
    release: Mutex<Option<mpsc::Receiver<()>>>,
    queued_actor: Arc<Mutex<Option<ActorHandle>>>,
}
impl ActorFactory for EndsThenStays {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let launch = self.launches.fetch_add(1, Ordering::SeqCst);
        let (handle, inbox) = control_channel(4);
        let (done, completion) = mpsc::channel();
        let ended = ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None };
        if launch == 0 {
            thread::spawn(move || {
                resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":ANSWER}})).unwrap();
                done.send(ended).unwrap();
            });
        } else {
            let release = self.release.lock().unwrap().take().expect("one later launch");
            // This makes actor registration observable. The turn remains active.
            inbox.set_retained(true);
            *self.queued_actor.lock().unwrap() = Some(handle.clone());
            thread::spawn(move || {
                let _ = release.recv_timeout(WAIT);
                inbox.set_retained(false);
                drop((inbox, resources));
                let _ = done.send(ended);
            });
        }
        Ok(RunningActor { handle, completion })
    }
}

/// Stop with the moment of the press; the answer is read whatever its status.
const LIVE_STOP_TRACE_ID: &str = "req_0123456789ab";

fn stop_pressed(service: &RunsService, ctx: &AgentContext, run: &str, pressed_at: &str, request_id: &str) -> Value {
    let response = service
        .dispatch(
            ctx,
            &AgentRequest {
                method: "POST".into(),
                path: format!("/api/codevalanche-desktop/agent/runs/{run}/cancel"),
                query: Default::default(),
                query_pairs: vec![],
                headers: Default::default(),
                body: BodyState::Json(json!({"id":request_id,"reason":"user","pressedAt":pressed_at})),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
            &Lease,
        )
        .expect("native Stop route");
    serde_json::from_slice(&response.body).unwrap()
}

#[test]
fn stop_pressed_before_the_queue_started_the_next_message_leaves_that_message_running() {
    const ATTEMPTS: usize = 20;
    let traces = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = traces.clone();
    codevalanche_agent_runtime::runtime::run_trace::install(Arc::new(move |line| {
        let row: Value = serde_json::from_str(line).unwrap();
        if row["step"] == "turn_stop.actor_signalled" {
            recorded.lock().unwrap().push(row);
        }
    }));
    let failures: Vec<_> = (1..=ATTEMPTS)
        .filter_map(|attempt| queued_turn_survives_stop().err().map(|error| (attempt, error)))
        .collect();
    println!("The next queued message survived Stop in {}/{ATTEMPTS} attempts", ATTEMPTS - failures.len());
    assert!(failures.is_empty(), "{failures:#?}");
    let traces = traces.lock().unwrap();
    assert_eq!(traces.len(), ATTEMPTS);
    assert!(traces.iter().all(|row| row["traceId"] == LIVE_STOP_TRACE_ID
        && row["runId"] == "run_next_queued_message"));
}

fn queued_turn_survives_stop() -> Result<(), String> {
    let launches = Arc::new(AtomicUsize::new(0));
    let queued_actor = Arc::new(Mutex::new(None));
    let (release, wait_for_release) = mpsc::channel();
    let (temp, rt, ctx, first, _) = fixture::execution_fixture(
        Arc::new(EndsThenStays {
            launches,
            release: Mutex::new(Some(wait_for_release)),
            queued_actor: queued_actor.clone(),
        }),
        false,
    );
    rt.execute(&ctx, &first).unwrap();
    fixture::wait_settled(&rt, &ctx, &first);
    assert_eq!(rt.state(&ctx, &first).unwrap().try_value().unwrap()["status"], "finished");

    // Capture the press for turn 1 before admitting turn 2. Both actions can
    // fall in the same millisecond, so their timestamps cannot choose a run.
    let pressed_at = RealClock.now();
    let queued = AgentContext {
        projects: codevalanche_projects::ProjectsContext { now: pressed_at.clone(), ..ctx.projects.clone() },
        request_id: "request_queued".into(),
        now: pressed_at.clone(),
    };
    let next = "run_next_queued_message";
    let command = json!({"action":"start_run","serverRunId":next,"admissionKey":"next-queued-message",
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},
        "acceptedPrompt":"The next queued message",
        "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{
            "prompt":"The next queued message","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}
        }}});
    assert_eq!(rt.admit_owner(&queued, &command).unwrap().run_id, next);
    assert_eq!(rt.store.read_run(next).unwrap()[0]["ts"], pressed_at);
    rt.drive_received_send(&queued, next).unwrap();
    let deadline = Instant::now() + WAIT;
    while !rt.execution_status(&queued, next).unwrap().retained {
        assert!(Instant::now() < deadline, "the next message's actor must be registered");
        thread::yield_now();
    }
    let actor = queued_actor.lock().unwrap().take().expect("the next message's actor");
    assert!(actor.is_alive());

    let handled_at = RealClock.now();
    let handled = AgentContext {
        projects: codevalanche_projects::ProjectsContext { now: handled_at.clone(), ..ctx.projects.clone() },
        request_id: "request_stop".into(),
        now: handled_at,
    };
    let service = RunsService::new(rt.clone());
    let next_is_running = || {
        actor.is_alive() && !actor.stop_requested()
            && rt.execution_status(&handled, next).unwrap().running
            && stop_events(&rt, next).is_empty()
    };
    let kept = stop_pressed(&service, &handled, &first, &pressed_at, "req_000000000000");
    let result = if kept["runId"] != first || kept["ok"] != false
        || kept.get("stoppedRunId").is_some() || !next_is_running()
    {
        Err(format!("the request for the finished turn touched the next one: {kept}"))
    } else {
        let early = chrono::DateTime::parse_from_rfc3339(&pressed_at).unwrap()
            - chrono::Duration::milliseconds(1);
        let early = early.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let refused = stop_pressed(&service, &handled, next, &early, "req_000000000001");
        if refused["ok"] != false || refused.get("stoppedRunId").is_some() || !next_is_running() {
            Err(format!("a press before the named turn started was accepted: {refused}"))
        } else {
            let stopped = stop_pressed(&service, &handled, next, &handled.now, LIVE_STOP_TRACE_ID);
            if stopped["ok"] != true || stopped["runId"] != next || stopped["stoppedRunId"] != next
                || stopped["requestId"] != LIVE_STOP_TRACE_ID || !actor.stop_requested() || stop_events(&rt, next).is_empty()
            {
                Err(format!("an explicit press for the live turn did not stop it: {stopped}"))
            } else {
                Ok(())
            }
        }
    };
    release.send(()).unwrap();
    fixture::wait_settled(&rt, &handled, next);
    result
}

#[test]
fn stop_pressed_with_view_cursor_keeps_other_runs_and_their_queue_untouched() {
    const ATTEMPTS: usize = 20;
    for _ in 0..ATTEMPTS {
        observed_stop_refuses_the_finished_run_and_keeps_the_next_run();
    }
    println!("The observed Stop kept the next run in all {ATTEMPTS} controlled interleavings");
}

fn observed_stop_refuses_the_finished_run_and_keeps_the_next_run() {
    let (temp, rt, mut ctx, _, _) = fixture::execution_fixture(Arc::new(fixture::CompletedActor), false);
    ctx.now = RealClock.now();
    ctx.projects.now = ctx.now.clone();
    let service = Arc::new(RunsService::new(rt.clone()));
    let admit = |run: &str, conversation: &str| {
        let command = json!({
            "action": "start_run", "serverRunId": run, "admissionKey": run,
            "acceptedPrompt": "Synthetic turn",
            "workspace": {"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":conversation},
        });
        assert_eq!(rt.admit_owner(&ctx, &command).unwrap().run_id, run);
    };
    let preview = || service.open_running_work_observation(ctx.clone(), true).unwrap().unwrap().0;
    let visible = |running: &Value, id: &str| {
        running["runs"].as_array().unwrap().iter().any(|row| row["runId"] == id)
    };
    let submit = |run: &str, epoch: &str, seq: u64| {
        let response = service.dispatch(&ctx, &AgentRequest {
            method: "POST".into(),
            path: format!("/api/codevalanche-desktop/agent/runs/{run}/cancel"),
            query: Default::default(),
            query_pairs: vec![],
            headers: Default::default(),
            body: BodyState::Json(json!({"reason":"user","pressedAt":ctx.now,"viewEpoch":epoch,"viewSeq":seq})),
            cancelled: Arc::new(AtomicBool::new(false)),
        }, &Lease).unwrap();
        serde_json::from_slice::<Value>(&response.body).unwrap()
    };

    let first = "run_stop_cursor_first";
    let next = "run_stop_cursor_next";
    let other = "run_stop_cursor_unrelated";
    admit(first, "conversation_stop_cursor");
    let first_view = preview();
    assert!(visible(&first_view.running, first));
    let finished = rt.api_action(&ctx, first, &json!({"action":"finish_run"})).unwrap();
    assert_eq!(finished.try_value().unwrap()["status"], "finished");

    admit(next, "conversation_stop_cursor");
    let next_view = preview();
    assert!(visible(&next_view.running, next));
    assert!(!visible(&next_view.running, first));
    assert_eq!(first_view.generation, next_view.generation);
    assert!(first_view.seq < next_view.seq);

    let stale = submit(first, &first_view.generation, first_view.seq);
    assert_eq!(stale["runId"], first, "{stale}");
    assert_eq!(stale["ok"], false, "{stale}");
    assert_eq!(stale["error"], format!("run_terminal:{first}:run.finished"));
    assert_eq!(stale["queuePause"]["attempted"], false, "{stale}");
    assert!(stale.get("stoppedRunId").is_none());

    for (epoch, seq) in [
        ("old-engine-generation", next_view.seq),
        (next_view.generation.as_str(), next_view.seq + 1),
    ] {
        let invalid = submit(next, epoch, seq);
        assert_eq!(invalid["ok"], false, "{invalid}");
        assert_eq!(invalid["error"], "stop_view_cursor_invalid", "{invalid}");
        assert_eq!(invalid["queuePause"]["attempted"], false, "{invalid}");
        assert!(invalid.get("stoppedRunId").is_none());
    }
    assert!(stop_events(&rt, next).is_empty());

    admit(other, "conversation_stop_cursor_unrelated");
    let advanced = preview();
    assert_eq!(advanced.generation, next_view.generation);
    assert!(advanced.seq > next_view.seq);
    assert!(visible(&advanced.running, next) && visible(&advanced.running, other));

    let stopped = submit(next, &next_view.generation, next_view.seq);
    assert_eq!(stopped["ok"], true, "{stopped}");
    assert_eq!(stopped["stoppedRunId"], next, "{stopped}");
    assert_eq!(stopped["state"]["status"], "cancelled", "{stopped}");
    assert!(stop_events(&rt, other).is_empty());
}

fn stop_command(service: &RunsService, ctx: &AgentContext, run: &str, command: Option<&str>) -> codevalanche_agent_runtime::http::response::AgentResponse {
    service
        .dispatch(
            ctx,
            &AgentRequest {
                method: "POST".into(),
                path: format!("/api/codevalanche-desktop/agent/runs/{run}/cancel"),
                query: Default::default(),
                query_pairs: vec![],
                headers: command
                    .map(|id| ("x-codevalanche-command-id".to_owned(), id.to_owned()))
                    .into_iter()
                    .collect(),
                body: BodyState::Json(json!({"reason":"user"})),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
            &Lease,
        )
        .expect("native Stop route")
}

/// 17 Dec 2026: a Stop resent with its command id answers the first Stop's
/// stored reply and does not stop again; a Stop without an id (old clients)
/// is judged as before.
#[test]
fn a_stop_resent_with_its_command_id_answers_the_stored_reply() {
    let (release, foreground) = mpsc::channel();
    let (_temp, rt, ctx, run, _) = fixture::execution_fixture(
        Arc::new(GatedActor {
            allow_exit: Mutex::new(Some((foreground, ActorExit::Unconfirmed))),
            launches: Arc::new(AtomicUsize::new(0)),
            parked: None,
        }),
        false,
    );
    let service = RunsService::new(rt.clone());
    rt.execute(&ctx, &run).unwrap();
    wait_for_actor(&rt, &ctx, &run);

    let first = stop_command(&service, &ctx, &run, Some("cmd_stop_1"));
    assert_eq!(first.status, 200, "{}", String::from_utf8_lossy(&first.body));
    assert!(!first.headers.contains_key("x-codevalanche-command-replayed"));
    let pending = stop_events(&rt, &run);
    assert_eq!(pending.len(), 1);

    let resent = stop_command(&service, &ctx, &run, Some("cmd_stop_1"));
    assert_eq!(resent.status, first.status);
    assert_eq!(resent.body, first.body, "the resend reads the first Stop's answer");
    assert_eq!(resent.headers.get("x-codevalanche-command-replayed").map(String::as_str), Some("1"));
    assert_eq!(stop_events(&rt, &run), pending, "the resend did not stop again");

    // The same id on another run's Stop is refused, not answered with this one.
    let other = stop_command(&service, &ctx, "run_other", Some("cmd_stop_1"));
    assert_eq!(other.status, 409, "{}", String::from_utf8_lossy(&other.body));

    // An old client without an id keeps working (a second Stop is harmless).
    let legacy = stop_command(&service, &ctx, &run, None);
    assert_eq!(legacy.status, 200);
    assert!(!legacy.headers.contains_key("x-codevalanche-command-replayed"));

    release.send(()).unwrap();
    fixture::wait_settled(&rt, &ctx, &run);
}
