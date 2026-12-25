//! Cold-start queue drain through the actual native runtime, signed receipts and app-server actor.
//! The provider is a contained protocol fixture; no model is invoked.
#[path = "support/actors.rs"]
mod actor_support;
#[path = "support/run_runtime.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, *},
    runtime::*,
    workspace::{
        self,
        ports::*,
        queue_tick::{self, QueueTickPorts},
    },
    AgentContext, AgentResult,
};
use codevalanche_projects::{ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex,
};
use std::time::{Duration, Instant};

struct ColdActor {
    root: Mutex<std::path::PathBuf>,
    gate: (Mutex<bool>, Condvar),
    entered: AtomicBool,
    delayed_turn: bool,
    silent_open: bool,
    handle: Mutex<Option<actors::ActorHandle>>,
}
impl ColdActor {
    fn ready(&self) {
        *self.gate.0.lock().unwrap() = true;
        self.gate.1.notify_all();
    }
}
impl ActorFactory for ColdActor {
    fn start(&self, original: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        self.entered.store(true, Ordering::Release);
        let mut ready = self.gate.0.lock().unwrap();
        while !*ready {
            ready = self.gate.1.wait(ready).unwrap();
        }
        drop(ready);
        let root = self.root.lock().unwrap().clone();
        let (runner, _, release) = actor_support::runner();
        release.send(true).unwrap();
        let mut env = actor_support::environment();
        let script = root.join("held-turn.jsonl");
        std::fs::write(&script, b"").unwrap();
        env.insert(
            "FN3_FIXTURE_TURN_SCRIPT".into(),
            script.display().to_string(),
        );
        env.insert(
            "FN3_FIXTURE_LOG".into(),
            root.join("native-stdin.log").display().to_string(),
        );
        if self.delayed_turn {
            env.insert(
                "FN3_FIXTURE_TURN_START_GATE".into(),
                root.join("turn-start-ready").display().to_string(),
            );
        }
        if self.silent_open {
            env.insert(
                "FN3_FIXTURE_SILENT_ONCE".into(),
                format!("initialize|{}", root.join("opening").display()),
            );
        }
        let mut resources = actor_support::resources_with_environment(
            &root,
            runner,
            Arc::new(actor_support::Sink::default()),
            env,
        );
        resources.sink = original.sink;
        let running = actors::codex::spawn(
            resources,
            actors::codex::CodexRun {
                startup: Default::default(),
                operation: actors::codex::CodexOperation::Turn,
                helper: actor_support::helper(),
                args: vec!["codex".into()],
                initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
                thread: actors::codex::ThreadAction::Start(json!({"model":"fixture-model"})),
                turn: json!({"input":[]}),
                known_secrets: vec![],
                base_time_ms: 0,
                image_store: Box::new(|| {
                    Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
                }),
                plugin: None,
            },
            8,
        );
        *self.handle.lock().unwrap() = Some(running.handle.clone());
        Ok(running)
    }
}
struct World {
    temp: tempfile::TempDir,
    _profile: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    run: String,
    manifest: Value,
    actor: Arc<ColdActor>,
}
fn world() -> World {
    world_with(false, false)
}
fn world_with_turn_gate(delayed_turn: bool) -> World {
    world_with(delayed_turn, false)
}
fn world_with(delayed_turn: bool, silent_open: bool) -> World {
    let actor = Arc::new(ColdActor {
        root: Mutex::default(),
        gate: Default::default(),
        entered: AtomicBool::new(false),
        delayed_turn,
        silent_open,
        handle: Mutex::new(None),
    });
    let (temp, rt, mut ctx, _, _) = support::execution_fixture(actor.clone(), false);
    *actor.root.lock().unwrap() = temp.path().into();
    let profile = actor_support::temporary();
    ctx.projects.storage_root = profile.path().into();
    ctx.projects.profile_dir = profile.path().into();
    ctx.projects.home_dir = profile.path().into();
    let manifest = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Startup steer","rootDir":temp.path()}),
    )
    .unwrap()["workspace"]
        .clone();
    ctx.request_id = "startup-run".into();
    let run=rt.admit(&ctx,&json!({"action":"start_run","serverRunId":"run_startup_fixture","workspace":{"id":manifest["id"],"rootRef":format!("local:{}",temp.path().display()),"conversationId":"default"},"goal":"Original work","acceptedPrompt":"Original work"})).unwrap().run_id;
    rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Original work","modelChoice":choice()}})).unwrap();
    rt.execute(&ctx, &run).unwrap();
    actor_support::wait_until(|| actor.entered.load(Ordering::Acquire));
    World {
        temp,
        _profile: profile,
        rt,
        ctx,
        run,
        manifest,
        actor,
    }
}
fn choice() -> Value {
    json!({"connectionId":"fixture","driverId":"codex","modelId":"opaque","harnessId":"codex"})
}
fn snapshot(w: &World) -> Value {
    workspace::queue::read(&w.ctx.projects, &w.manifest, "default").unwrap()
}
fn enqueue(w: &World, id: &str, origin: Option<&str>) -> Value {
    let before = snapshot(w);
    let mut payload = json!({"id":id,"conversationId":"default","body":format!("correction {id}"),"createdAt":w.ctx.now,"attachments":[],"modelId":"opaque/model","modelChoice":choice(),"reasoningEffort":null,"mode":"write"});
    if let Some(origin) = origin {
        payload["startupSteer"] = json!({"runId":w.run,"messageId":id,"origin":origin});
    }
    workspace::queue::apply(&w.ctx.projects,&w.manifest,"default",&json!({"kind":"enqueue","expectedGeneration":before["queueGeneration"],"expectedSequence":before["sequence"],"idempotencyKey":format!("enqueue-{id}"),"priority":"back","payload":payload}),w.rt.as_ref()).unwrap()["snapshot"].clone()
}
fn drain(w: &World) -> Option<queue_tick::Status> {
    w.rt.startup_steer_head(&w.ctx.projects, &w.manifest, "default", &snapshot(w))
        .unwrap()
}
fn finish(w: &World) {
    w.actor.ready();
    let _ = w.rt.api_action(
        &w.ctx,
        &w.run,
        &json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"fixture_finished"}),
    );
    w.rt.abort_active_run(&w.run);
    let until = Instant::now() + Duration::from_secs(10);
    while w.rt.execution_status(&w.ctx, &w.run).unwrap().running {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn cold_start_messages_drain_fifo_to_the_original_native_turn_before_it_ends() {
    let w = world();
    let first =
        w.rt.steer(
            &w.ctx,
            &w.run,
            &json!({"messageId":"one","message":"correction one"}),
        )
        .unwrap();
    assert_eq!(
        (first["status"].clone(), first["reason"].clone()),
        (json!("refused"), json!("run_not_live"))
    );
    enqueue(&w, "one", Some("refused"));
    enqueue(&w, "two", Some("new"));
    let before = drain(&w);
    w.actor.ready();
    actor_support::wait_until(|| {
        w.actor
            .handle
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|a| a.live_input_ready())
    });
    let first = drain(&w);
    let second = drain(&w);
    let again = drain(&w);
    let rows = snapshot(&w);
    let written = std::fs::read_to_string(w.temp.path().join("native-stdin.log")).unwrap();
    let events = w.rt.store.read_run(&w.run).unwrap();
    finish(&w);
    assert_eq!(
        before,
        Some(queue_tick::Status::Idle),
        "cold native actor holds its explicit intent"
    );
    assert_eq!(first, Some(queue_tick::Status::Dispatched));
    assert_eq!(second, Some(queue_tick::Status::Dispatched));
    assert_eq!(again, None);
    assert!(rows["rows"].as_array().unwrap().is_empty());
    assert!(rows["steering"].as_array().unwrap().is_empty());
    let sent: Vec<Value> = written
        .lines()
        .filter_map(|v| serde_json::from_str::<Value>(v).ok())
        .filter(|v| v["method"] == "turn/steer")
        .collect();
    assert_eq!(sent.len(), 2);
    assert!(sent[0].to_string().contains("correction one"));
    assert!(sent[1].to_string().contains("correction two"));
    assert!(sent
        .iter()
        .all(|v| v["params"]["expectedTurnId"] == "fixture-turn"));
    assert!(!events
        .iter()
        .any(|v| ["run.finished", "run.cancel.requested"]
            .contains(&v["kind"].as_str().unwrap_or(""))));
    assert_eq!(
        written.lines().filter(|v| v.contains("turn/start")).count(),
        1
    );
}

#[test]
fn queue_rows_without_explicit_startup_intent_never_gain_same_run_delivery() {
    let w = world();
    enqueue(&w, "ordinary", None);
    assert_eq!(drain(&w), None);
    finish(&w);
}

struct Collaborators;
impl queue_tick_ports::ConversationLister for Collaborators {
    fn list(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Vec<String>> {
        Ok(vec!["default".into()])
    }
}
impl queue_tick_ports::DispatchSession for Collaborators {
    fn refusal(&self, _: &ProjectsContext) -> Option<&'static str> {
        None
    }
}
impl DraftConversationOwner for Collaborators {
    fn create(
        &self,
        _: &ProjectsContext,
        _: &Value,
        _: &DraftConversationRequest,
    ) -> ProjectsResult<String> {
        panic!("startup Steer cannot materialize a new conversation")
    }
}
impl workspace::queue_transport::QueueRouteDispatch for Collaborators {
    fn post(&self, _: &ProjectsContext, _: &str, _: &Value) -> Option<Value> {
        panic!("startup Steer cannot start or replace a run")
    }
}
fn wake(w: &World, runtime: Arc<NativeRuntime>) -> Value {
    let collaborators = Arc::new(Collaborators);
    let ports = Arc::new(queue_tick_ports::NativeQueueTickPorts {
        runtime,
        conversations: collaborators.clone(),
        drafts: collaborators.clone(),
        session: collaborators.clone(),
        transport: workspace::queue_transport::RouteTransport::new(collaborators),
    });
    let clock = ports.clock();
    let (tx, rx) = std::sync::mpsc::channel();
    queue_tick::tick(
        &w.ctx.projects,
        ports,
        "123e4567-e89b-12d3-a456-426614174000",
        clock,
        Box::new(move |answer| {
            tx.send(answer).unwrap();
        }),
    );
    rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap()
}
fn seed_receipt(w: &World, id: &str, body: &str, phase: &str) {
    let scope = json!({"tenantId":w.ctx.projects.tenant_id,"userId":w.ctx.projects.owner_id,"workspaceId":w.manifest["id"],"conversationId":"default","runId":w.run,"intentId":id});
    let mut authority = w.rt.services.receipts.lock().unwrap();
    let attempt = "11111111-1111-4111-8111-111111111111";
    authority
        .claim(&scope, body, None, attempt, &w.ctx.now)
        .unwrap();
    if phase != "dispatching" {
        authority
            .finish(
                &scope,
                body,
                attempt,
                &if phase == "accepted" {
                    json!({"ok":true,"harnessId":"codex","acceptedAt":w.ctx.now})
                } else {
                    json!({"ok":false,"error":"run_not_live"})
                },
                &w.ctx.now,
            )
            .unwrap();
    }
}
fn apply(w: &World, mut intent: Value) -> Value {
    let before = snapshot(w);
    intent["expectedGeneration"] = before["queueGeneration"].clone();
    intent["expectedSequence"] = before["sequence"].clone();
    workspace::queue::apply(
        &w.ctx.projects,
        &w.manifest,
        "default",
        &intent,
        w.rt.as_ref(),
    )
    .unwrap()["snapshot"]
        .clone()
}
fn reopen(w: World) -> World {
    let World {
        temp,
        _profile,
        mut rt,
        ctx,
        run,
        manifest,
        actor,
    } = w;
    let config = codevalanche_agent_runtime::JournalConfig {
        root_dir: rt.store.journal_root().into(),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: ctx.now.clone(),
    };
    // n10 p16 (after B2-stop, Maintainer's native rule): Stop keeps the CLI for the
    // conversation, and its actor keeps the runtime it reports to. A real app
    // restart is a process exit; this in-process "restart" closes the kept CLI
    // first, as the app's quit does, instead of waiting for Stop to end it.
    if let Some(kept) = actor.handle.lock().unwrap().take() {
        kept.retire();
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut services = loop {
        match Arc::try_unwrap(rt) {
            Ok(old) => {
                old.store.drain_for_shutdown().unwrap();
                break old.services;
            }
            Err(still_owned) => {
                assert!(
                    Instant::now() < deadline,
                    "native fixture worker did not release runtime"
                );
                rt = still_owned;
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    };
    services.receipts = Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
        persistence: receipts::ReceiptStore::open(
            temp.path(),
            receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap(),
        )
        .unwrap(),
    });
    let rt = NativeRuntime::new(
        codevalanche_agent_runtime::RuntimeStore::open(config).unwrap(),
        services,
        Arc::new(codevalanche_agent_runtime::RealClock),
    );
    World {
        temp,
        _profile,
        rt,
        ctx,
        run,
        manifest,
        actor,
    }
}

#[test]
fn native_queue_wake_delivers_ten_new_messages_fifo_without_another_turn_or_model() {
    let w = world();
    for id in 0..10 {
        enqueue(&w, &format!("message-{id:02}"), Some("new"));
    }
    let cold = wake(&w, w.rt.clone());
    assert_eq!(cold["dispatched"], 0);
    w.actor.ready();
    actor_support::wait_until(|| {
        w.actor
            .handle
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|a| a.live_input_ready())
    });
    for _ in 0..10 {
        let result = wake(&w, w.rt.clone());
        assert_eq!(result["dispatched"], 1, "{result}");
    }
    let rows = snapshot(&w);
    let written = std::fs::read_to_string(w.temp.path().join("native-stdin.log")).unwrap();
    finish(&w);
    assert!(rows["rows"].as_array().unwrap().is_empty());
    let sent: Vec<Value> = written
        .lines()
        .filter_map(|v| serde_json::from_str::<Value>(v).ok())
        .filter(|v| v["method"] == "turn/steer")
        .collect();
    assert_eq!(sent.len(), 10);
    for (index, message) in sent.iter().enumerate() {
        assert!(message
            .to_string()
            .contains(&format!("correction message-{index:02}")));
    }
    assert_eq!(
        written.lines().filter(|v| v.contains("turn/start")).count(),
        1
    );
}

#[test]
fn startup_unknown_reservation_is_receipt_only_across_native_queue_and_journal_reopen() {
    let w = world();
    let queued = enqueue(&w, "unknown", Some("new"));
    let row = &queued["rows"][0];
    let delivery = format!(
        "startup_{}",
        codevalanche_agent_control::sha256_text(&format!(
            "{}:{}:unknown",
            w.run,
            row["rowId"].as_str().unwrap()
        ))
    );
    let steer = queued_steer::queued_steer_id(
        w.manifest["id"].as_str().unwrap(),
        "default",
        row["rowId"].as_str().unwrap(),
        &delivery,
    );
    apply(
        &w,
        json!({"kind":"reserve_steer","rowId":row["rowId"],"promptId":"unknown","steerId":steer,"deliveryId":delivery,"runId":w.run,"idempotencyKey":"reserve-unknown"}),
    );
    seed_receipt(&w, &delivery, "correction unknown", "dispatching");
    let before = wake(&w, w.rt.clone());
    assert_eq!(
        before["inspected"], 1,
        "reservation-only queues remain scheduled: {before}"
    );
    assert_eq!(
        snapshot(&w)["steering"][0]["delivery"]["outcome"],
        "unresolved"
    );
    finish(&w);
    let w = reopen(w);
    let after = wake(&w, w.rt.clone());
    assert_eq!(after["inspected"], 1);
    assert_eq!(snapshot(&w)["steering"].as_array().unwrap().len(), 1);
    assert!(snapshot(&w)["rows"].as_array().unwrap().is_empty());
    let evidence =
        w.rt.steer(
            &w.ctx,
            &w.run,
            &json!({"action":"reconcile","messageId":delivery,"message":"correction unknown"}),
        )
        .unwrap();
    assert_eq!(evidence["status"], "unknown");
    if let Ok(written) = std::fs::read_to_string(w.temp.path().join("native-stdin.log")) {
        assert!(!written.contains("turn/steer"));
    }
}

#[test]
fn startup_intent_preserves_pause_terminal_and_original_receipt_authority() {
    let w = world();
    enqueue(&w, "missing", Some("refused"));
    assert_eq!(
        drain(&w),
        Some(queue_tick::Status::Unknown),
        "missing first receipt cannot prove an unwritten refusal"
    );
    seed_receipt(&w, "missing", "correction missing", "accepted");
    assert_eq!(
        drain(&w),
        Some(queue_tick::Status::Unknown),
        "a written original is never sent again"
    );
    apply(&w, json!({"kind":"pause","idempotencyKey":"owner-stop"}));
    assert_eq!(drain(&w), Some(queue_tick::Status::Idle));
    assert_eq!(wake(&w, w.rt.clone())["dispatched"], 0);
    apply(&w, json!({"kind":"resume","idempotencyKey":"owner-resume"}));
    finish(&w);
    assert_eq!(
        drain(&w),
        None,
        "a terminal run cannot receive startup input"
    );
    assert_eq!(snapshot(&w)["rows"].as_array().unwrap().len(), 1);
}

#[test]
fn startup_selection_change_and_atomic_payload_fence_prevent_delivery() {
    let w = world();
    let queued = enqueue(&w, "changed", Some("new"));
    let row = &queued["rows"][0];
    let original = row["snapshotSha256"].clone();
    let mut payload = row["payload"].clone();
    payload["reasoningEffort"] = json!("high");
    apply(
        &w,
        json!({"kind":"edit","rowId":row["rowId"],"expectedRowRevision":row["revision"],"payload":payload,"idempotencyKey":"edit-selection"}),
    );
    assert_eq!(drain(&w), None, "the live run's reasoning is preserved");
    let before = snapshot(&w);
    let result=workspace::queue::apply(&w.ctx.projects,&w.manifest,"default",&json!({"kind":"reserve_steer","rowId":row["rowId"],"promptId":"changed","steerId":"pqs_test","deliveryId":"ready-test","runId":w.run,"snapshotSha256":original,"expectedGeneration":before["queueGeneration"],"expectedSequence":before["sequence"],"idempotencyKey":"stale-preflight"}),w.rt.as_ref()).unwrap_err();
    assert_eq!(result.message, "steer_row_mismatch");
    finish(&w);
    assert!(snapshot(&w)["steering"].as_array().unwrap().is_empty());
}

#[test]
fn startup_drain_waits_for_the_actual_native_turn_start_ack() {
    let w = world_with_turn_gate(true);
    enqueue(&w, "after-thread", Some("new"));
    w.actor.ready();
    let log = w.temp.path().join("native-stdin.log");
    actor_support::wait_until(|| {
        std::fs::read_to_string(&log).is_ok_and(|v| v.contains("turn/start"))
    });
    let during = drain(&w);
    std::fs::write(w.temp.path().join("turn-start-ready"), b"ready").unwrap();
    actor_support::wait_until(|| {
        w.actor
            .handle
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|a| a.live_input_ready())
    });
    let delivered = drain(&w);
    let written = std::fs::read_to_string(&log).unwrap();
    finish(&w);
    assert_eq!(during, Some(queue_tick::Status::Idle));
    assert_eq!(
        delivered,
        Some(queue_tick::Status::Dispatched),
        "a partial thread identity must not consume the only ready-delivery attempt"
    );
    assert_eq!(
        written.lines().filter(|v| v.contains("turn/steer")).count(),
        1
    );
}

/// n10 p16 (RV1-C-Z9-p16): the app's quit with a CLI still kept after Stop.
/// The quit drops the runtime and takes the journal's terminal barrier
/// (`drain_for_shutdown`); it never waits for the kept CLI to let go of the
/// runtime, so a CLI kept by the native rule cannot hold the quit open.
#[test]
fn n10_p16_app_quit_with_a_cli_kept_after_stop_does_not_hang() {
    let w = world();
    w.actor.ready();
    // Only a Stop of an open turn keeps the CLI; one while it opens ends it.
    actor_support::wait_until(|| handle(&w).is_some_and(|a| a.live_input_ready()));
    finish(&w);
    let kept = handle(&w).unwrap();
    assert!(
        kept.is_alive(),
        "regula nativă: după Stop, CLI-ul rămâne pornit"
    );
    assert!(
        Arc::strong_count(&w.rt) > 1,
        "the kept CLI still reports to this runtime (the case the quit must not wait on)"
    );
    quits(&w);
    // Close the kept CLI so the fixture's process does not outlive the test.
    kept.retire();
}

/// The same quit after a Stop given while Codex was still opening: no CLI is
/// kept, and one that never answered cannot hold the quit open either.
#[test]
fn app_quit_after_a_stop_while_codex_was_opening_does_not_hang() {
    let w = world_with(false, true);
    w.actor.ready();
    actor_support::wait_until(|| w.temp.path().join("opening").is_file());
    finish(&w);
    quits(&w);
    actor_support::wait_until(|| handle(&w).is_some_and(|a| !a.is_alive()));
    let sent = std::fs::read_to_string(w.temp.path().join("native-stdin.log")).unwrap_or_default();
    assert!(!sent.contains("turn/start"), "the stopped message was never sent: {sent}");
}

fn handle(w: &World) -> Option<actors::ActorHandle> {
    w.actor.handle.lock().unwrap().clone()
}

/// The journal's terminal barrier, as the app's quit takes it.
fn quits(w: &World) {
    let journal = w.rt.clone();
    let (done, barrier) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = done.send(journal.store.drain_for_shutdown());
    });
    let drained = barrier.recv_timeout(Duration::from_secs(5));
    assert!(
        matches!(drained, Ok(Ok(()))),
        "închiderea aplicației nu rămâne agățată după Stop: {drained:?}"
    );
}
