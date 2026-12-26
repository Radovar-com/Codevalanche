//! Exercise the public Stop route, including the bytes after state projection.
#[path = "support/run_runtime.rs"]
pub mod fixture;

use codevalanche_agent_runtime::{
    actors::{
        controls::{control_channel, ActorInbox},
        ActorCompletion, ActorResources, RunningActor,
    },
    http::{response::AgentResponse, runs::service::RunsService, AgentRequest, RequestLease},
    runtime::{cancellation::StopFacts, ActorFactory, NativeActorPlan, NativeRuntime, RunQueue, RunScope},
    workspace::BodyState,
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::{
    sync::{atomic::{AtomicBool, AtomicUsize, Ordering}, mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

fn request(run: &str, body: BodyState) -> AgentRequest {
    let contract: Value = serde_json::from_str(include_str!("../src/http/message_contract.json")).unwrap();
    let route = &contract["operations"]["runs.cancel"];
    AgentRequest {
        method: route["method"].as_str().unwrap().to_owned(),
        path: route["path"].as_str().unwrap().replace("{runId}", run),
        query: Default::default(),
        query_pairs: vec![],
        headers: Default::default(),
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}

fn read(response: &AgentResponse, status: u16) -> Value {
    assert_eq!(response.status, status, "{}", String::from_utf8_lossy(&response.body));
    assert_eq!(response.headers["content-type"], "application/json");
    serde_json::from_slice(&response.body).unwrap()
}

fn press(service: &RunsService, ctx: &AgentContext, run: &str, body: BodyState, status: u16) -> Value {
    read(&service.dispatch(ctx, &request(run, body), &Lease).expect("Stop route"), status)
}

#[test]
fn stop_rejects_bad_wire_fields_before_recording_intent() {
    let (_temp, rt, ctx, run, _) = fixture::execution_fixture(Arc::new(fixture::CompletedActor), false);
    let service = RunsService::new(rt.clone());
    let before = rt.store.head_sequence(&run).unwrap();
    let malformed = press(&service, &ctx, &run, BodyState::Malformed, 400);
    assert_eq!(malformed, json!({"ok":false,"error":"Invalid request body","issues":[
        {"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}
    ]}));
    for value in [Value::Null, json!([]), json!(false), json!("text")] {
        assert_eq!(press(&service, &ctx, &run, BodyState::Json(value), 400),
            json!({"ok":false,"error":"Invalid request body"}));
    }
    for (field, invalid, code) in [
        ("id", json!(1), "invalid_type"),
        ("timestamp", json!(true), "invalid_type"),
        ("pressedAt", json!({}), "invalid_type"),
        ("reason", json!([]), "invalid_type"),
        ("autoCancelIfSafe", json!(0), "invalid_type"),
        ("viewEpoch", Value::Null, "invalid_type"),
        ("viewEpoch", json!(""), "too_small"),
        ("viewSeq", Value::Null, "invalid_type"),
        ("viewSeq", json!("1"), "invalid_type"),
        ("viewSeq", json!(0), "too_small"),
        ("viewSeq", json!(1.5), "invalid_type"),
        ("viewSeq", json!(9_007_199_254_740_992_u64), "too_big"),
    ] {
        let value = press(&service, &ctx, &run, BodyState::Json(json!({(field):invalid})), 400);
        assert_eq!(value["ok"], false, "{value}");
        assert_eq!(value["error"], "Invalid request body");
        assert_eq!(value["issues"][0]["code"], code, "{value}");
        assert_eq!(value["issues"][0]["path"], json!([field]));
        assert!(value.get("queuePause").is_none());
    }
    assert_eq!(rt.store.head_sequence(&run).unwrap(), before);
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), StopFacts::default());
}

#[test]
fn stop_bounds_use_code_points_and_preserve_the_distinct_press_checks() {
    let (_temp, rt, ctx, run, _) = fixture::execution_fixture(Arc::new(fixture::CompletedActor), false);
    let service = RunsService::new(rt.clone());
    let before = rt.store.head_sequence(&run).unwrap();
    for (field, max) in [("id", 512), ("timestamp", 128), ("pressedAt", 128), ("reason", 4096), ("viewEpoch", 128)] {
        let mut body = json!({"pressedAt":"invalid"});
        body[field] = json!("🦀".repeat(max));
        // At the bound the independent timestamp check must be reached.
        let accepted = press(&service, &ctx, &run, BodyState::Json(body.clone()), 200);
        assert_eq!(accepted["error"], "stop_press_time_invalid", "{field}");
        assert!(accepted.get("queuePause").is_none());
        body[field] = json!("🦀".repeat(max + 1));
        let rejected = press(&service, &ctx, &run, BodyState::Json(body), 400);
        assert_eq!(rejected["issues"][0]["path"], json!([field]));
        assert_eq!(rejected["issues"][0]["code"], "too_big");
    }
    for partial in [
        json!({"id":"p","viewEpoch":"e","pressedAt":ctx.now}),
        json!({"id":"p","viewSeq":1,"pressedAt":ctx.now}),
        json!({"id":"p","viewEpoch":"e","viewSeq":9_007_199_254_740_991_u64}),
    ] {
        let refused = press(&service, &ctx, &run, BodyState::Json(partial), 200);
        assert_eq!(refused, json!({"requestId":"p","runId":run,"ok":false,"error":"stop_view_cursor_invalid"}));
    }
    for (body, code) in [
        (json!({"id":"p","pressedAt":"2000-01-01T00:00:00Z"}), "stop_target_started_after_press"),
        (json!({"id":"p","pressedAt":ctx.now,"viewEpoch":"expired","viewSeq":1}), "stop_view_cursor_invalid"),
    ] {
        let refused = press(&service, &ctx, &run, BodyState::Json(body), 200);
        assert_eq!(refused, json!({"requestId":"p","runId":run,"ok":false,"error":code,
            "queuePause":{"attempted":false,"paused":false,"error":null}}));
    }
    assert_eq!(rt.store.head_sequence(&run).unwrap(), before);
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), StopFacts::default());
}

#[test]
fn legacy_stop_defaults_do_not_invent_optional_receipt_fields() {
    for body in [
        BodyState::Absent,
        BodyState::Json(json!({"id":"","reason":"","autoCancelIfSafe":false})),
        BodyState::Json(json!({"id":null,"timestamp":null,"pressedAt":null,"autoCancelIfSafe":null,
            "reason":null,"futureField":{"ignored":true}})),
    ] {
        let (_temp, rt, ctx, run, _) = fixture::execution_fixture(Arc::new(fixture::CompletedActor), false);
        let service = RunsService::new(rt.clone());
        let mut value = press(&service, &ctx, &run, body, 200);
        let state = value.as_object_mut().unwrap().remove("state").unwrap();
        assert_eq!(state["runId"], run);
        assert_eq!(state["status"], "cancelled");
        assert_eq!(state["stopBoundary"], json!({"phase":"cancelled"}));
        assert_eq!(value, json!({"ok":true,"requestId":ctx.request_id,"runId":run,"stoppedRunId":run,
            "queuePause":{"attempted":true,"paused":true,"error":null}}));
        let events = rt.store.read_run(&run).unwrap();
        let intent = events.iter().find(|e| e["kind"] == "run.cancel.requested").unwrap();
        assert_eq!(intent["payload"]["reason"], "user");
        let facts = rt.stop_facts(&ctx, &run).unwrap();
        assert!(facts.confirmed_seq.unwrap() > facts.requested_seq.unwrap());
        let second = press(&service, &ctx, &run, BodyState::Absent, 200);
        assert_eq!(second, json!({"ok":false,"requestId":ctx.request_id,"runId":run,
            "error":format!("run_terminal:{run}:run.cancelled"),
            "queuePause":{"attempted":true,"paused":true,"error":null}}));
    }
}

struct RefusePause(AtomicUsize);

impl RunQueue for RefusePause {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        panic!("run already admitted")
    }
    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Err(AgentError::new(409, "queue_refused", "pause unavailable"))
    }
    fn wake(&self, _: &RunScope) {}
}

#[test]
fn failed_pause_survives_projection_and_command_replay_without_repeating_stop() {
    let (_temp, mut rt, ctx, run, _) = fixture::execution_fixture(Arc::new(fixture::CompletedActor), false);
    let queue = Arc::new(RefusePause(AtomicUsize::new(0)));
    Arc::get_mut(&mut rt).unwrap().services.queue = queue.clone();
    let service = RunsService::new(rt.clone());
    let mut command = request(&run, BodyState::Json(json!({
        "id":"press-one","pressedAt":ctx.now,"reason":"user","autoCancelIfSafe":true
    })));
    let header = "x-codevalanche-command-id";
    command.headers.insert(header.into(), "x".repeat(161));
    let invalid = service.dispatch(&ctx, &command, &Lease).unwrap();
    assert_eq!(read(&invalid, 400), json!({"ok":false,"error":"command_id_invalid"}));
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), StopFacts::default());
    assert_eq!(queue.0.load(Ordering::SeqCst), 0);
    command.headers.insert(header.into(), "x".repeat(160));
    let first = service.dispatch(&ctx, &command, &Lease).unwrap();
    let mut receipt = read(&first, 200);
    let state = receipt.as_object_mut().unwrap().remove("state").unwrap();
    assert_eq!(state["runId"], run);
    assert_eq!(state["status"], "cancelled");
    assert_eq!(receipt, json!({"requestId":"press-one","ok":true,"runId":run,"stoppedRunId":run,
        "queuePause":{"attempted":true,"paused":false,"error":"pause unavailable"}}));
    assert!(rt.stop_facts(&ctx, &run).unwrap().confirmed_seq.is_some());

    let replay = service.dispatch(&ctx, &command, &Lease).unwrap();
    assert_eq!(replay.status, 200);
    assert_eq!(replay.body, first.body);
    assert_eq!(replay.headers["x-codevalanche-command-replayed"], "1");
    command.body = BodyState::Json(json!({"id":"press-two"}));
    let conflict = service.dispatch(&ctx, &command, &Lease).unwrap();
    assert_eq!(read(&conflict, 409), json!({"ok":false,"error":"command_id_conflict"}));
    assert_eq!(queue.0.load(Ordering::SeqCst), 1);
}

#[derive(Default)]
struct HeldActor(Mutex<Option<(ActorInbox, mpsc::Sender<ActorCompletion>)>>);

impl HeldActor {
    fn attach(&self, rt: &Arc<NativeRuntime>, ctx: &AgentContext, run: &str) -> (ActorInbox, mpsc::Sender<ActorCompletion>) {
        rt.execute(ctx, run).unwrap();
        let started = Instant::now();
        while !rt.execution_status(ctx, run).unwrap().retained {
            assert!(started.elapsed() < Duration::from_secs(3), "actor admission");
            std::thread::yield_now();
        }
        self.0.lock().unwrap().take().unwrap()
    }
}

impl ActorFactory for HeldActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = control_channel(4);
        inbox.set_retained(true);
        let (done, completion) = mpsc::channel();
        assert!(self.0.lock().unwrap().replace((inbox, done)).is_none());
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn accepted_stop_and_successful_pause_cannot_confirm_unknown_actor_exit() {
    let actor = Arc::new(HeldActor::default());
    let (_temp, rt, ctx, run, _) = fixture::execution_fixture(actor.clone(), false);
    let service = RunsService::new(rt.clone());
    let (inbox, done) = actor.attach(&rt, &ctx, &run);
    let pending = press(&service, &ctx, &run, BodyState::Absent, 200);
    assert_eq!(pending["ok"], true);
    assert_eq!(pending["stoppedRunId"], run);
    assert_eq!(pending["state"]["runId"], run);
    assert_eq!(pending["state"]["status"], "cancel_requested");
    assert_eq!(pending["queuePause"], json!({"attempted":true,"paused":true,"error":null}));
    let intent = rt.stop_facts(&ctx, &run).unwrap();
    assert!(intent.requested_seq.is_some());
    assert_eq!(intent.confirmed_seq, None);

    assert!(inbox.stop_requested());
    assert!(!inbox.answered_at_stop());
    drop(inbox);
    done.send(ActorCompletion {
        closure_confirmed: false,
        answered_at_stop: false,
        failure: Some("claude_cli_process_tree_termination_failed".into()),
    }).unwrap();
    let settled = fixture::wait_settled(&rt, &ctx, &run);
    assert_eq!(settled.publication_error.as_deref(), Some("external_agent_process_tree_cleanup_unconfirmed"));
    let retry = press(&service, &ctx, &run, BodyState::Absent, 200);
    assert_eq!(retry["queuePause"], pending["queuePause"]);
    assert_eq!(retry["state"]["status"], "interrupted", "{retry}");
    assert_eq!(retry["state"]["stopBoundary"]["phase"], "none");
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), intent);
    let events = rt.store.read_run(&run).unwrap();
    assert_eq!(events.iter().filter(|e| e["kind"] == "run.cancel.requested").count(), 1);
    assert!(!events.iter().any(|e| e["kind"] == "run.cancelled"));
}

#[test]
fn completed_answer_does_not_create_a_cancellation_confirmation() {
    let actor = Arc::new(HeldActor::default());
    let (_temp, rt, ctx, run, _) = fixture::execution_fixture(actor.clone(), false);
    let service = RunsService::new(rt.clone());
    let (inbox, done) = actor.attach(&rt, &ctx, &run);
    inbox.completed_answer.store(true, Ordering::Release);
    let kept = press(&service, &ctx, &run, BodyState::Absent, 200);
    assert!(inbox.stop_requested() && inbox.answered_at_stop());
    assert_eq!(kept["ok"], true);
    assert_eq!(kept["answerKept"], true);
    assert_eq!(kept["stoppedRunId"], run);
    assert_eq!(kept["queuePause"], json!({"attempted":true,"paused":true,"error":null}));
    assert_eq!(kept["state"]["runId"], run);
    assert_eq!(kept["state"]["cancelRequested"], false);
    assert_eq!(kept["state"]["stopBoundary"]["phase"], "none");
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), StopFacts::default());
    drop(inbox);
    done.send(ActorCompletion {
        closure_confirmed: true,
        answered_at_stop: true,
        failure: None,
    }).unwrap();
    fixture::wait_settled(&rt, &ctx, &run);
    assert_eq!(rt.stop_facts(&ctx, &run).unwrap(), StopFacts::default());
}
