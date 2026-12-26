//! Several PCs, part 5, end to end: PC B starts a run on PC A, follows its
//! running answer, answers its approval and its question, stops it; a resent
//! Send with the same command id runs once; a PC removed mid-run leaves the
//! run going on A and shows Removed. Over the home network and over the
//! fake relay. PC A is the real composed bridge host with a fake engine that
//! keeps command receipts the way the real engine does.
#[path = "support/lost_confirmation.rs"]
mod lost_confirmation;
#[path = "support/fake_relay.rs"]
mod fake_relay;
#[path = "support/host.rs"]
mod host;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use codevalanche_phone_bridge::compose::EngineFactory;
use codevalanche_phone_bridge::listener::{BridgeRuntime, StartContext};
use codevalanche_phone_bridge::policy::dispatch::{BoxFuture, Engine, EngineError, EngineRequest, EngineResponse, COMMAND_ID_HEADER, COMMAND_SCOPE_HEADER};
use codevalanche_remote_pc::store::OsCryptVault;
use codevalanche_remote_pc::{new_command_id, PcApprovalVerdict, CommandKind, PcPresence, RemotePcs, PcRoute, RunEnd, RunFollow, NewPcRun};
use host::{pairing_key, until, HostRelay, AWAY_FROM_HOME};
use serde_json::{json, Value};

const RUN: &str = "run_remote_1";
const BASE: &str = "/api/codevalanche-desktop/agent/runs";

#[derive(Default)]
struct Run {
    events: Vec<Value>,
    running: bool,
}

#[derive(Default)]
struct FakeEngine {
    runs_created: AtomicUsize,
    cancels: AtomicUsize,
    run: Mutex<Run>,
    /// The engine's command receipts: scope + id → (status, body).
    receipts: Mutex<HashMap<String, (u16, String)>>,
    /// Every POST: (path, command id, scope).
    posts: Mutex<Vec<(String, Option<String>, Option<String>)>>,
    approvals: Mutex<Vec<Value>>,
    questions: Mutex<Vec<Value>>,
    /// The catalog's assistant message body (grows while the run writes).
    answer_body: Mutex<String>,
    ticking: AtomicBool,
    hold_reply: Mutex<Option<Arc<lost_confirmation::HoldReply>>>,
    /// Holds the next runs check (a GET) before it is answered.
    hold_check: Mutex<Option<Arc<lost_confirmation::HoldReply>>>,
}

fn reply(status: u16, body: Value) -> Result<EngineResponse, EngineError> {
    Ok(EngineResponse { status, content_type: Some("application/json".into()), body: Bytes::from(body.to_string()), command_replayed: false })
}

fn delta(text: &str, item: &str) -> Value {
    json!({ "chunk": format!("{}\n", json!({ "format": "codevalanche.assistant_delta.v1", "text": text, "itemId": item })) })
}

impl FakeEngine {
    fn push(&self, kind: &str, payload: Value) {
        let mut run = self.run.lock().unwrap();
        let seq = run.events.len() as u64 + 1;
        run.events.push(json!({ "v": 1, "runId": RUN, "seq": seq, "ts": "2026-12-18T10:00:00.000Z", "kind": kind, "payload": payload }));
    }

    fn page(&self, query: &str) -> Value {
        let params: HashMap<String, String> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
        let after: u64 = params.get("afterSeq").and_then(|v| v.parse().ok()).unwrap_or(0);
        let size: u64 = params.get("pageSize").and_then(|v| v.parse().ok()).unwrap_or(128);
        let run = self.run.lock().unwrap();
        let head = run.events.len() as u64;
        let events: Vec<Value> = run.events.iter().skip(after as usize).take(size as usize).cloned().collect();
        let next = after + events.len() as u64;
        json!({ "ok": true, "page": { "v": 1, "afterSeq": after, "nextAfterSeq": next, "headSeq": head, "complete": next == head, "events": events } })
    }

    fn catalog(&self) -> Value {
        json!({ "ok": true, "conversations": [{
            "id": "conv_1", "title": "On PC A",
            "messages": [
                { "id": "m_user", "role": "user", "body": "Say hello" },
                { "id": "m_answer", "role": "assistant", "body": *self.answer_body.lock().unwrap() },
            ],
        }] })
    }

    fn answer(self: &Arc<Self>, request: &EngineRequest) -> Result<EngineResponse, EngineError> {
        let (path, query) = request.path.split_once('?').unwrap_or((request.path.as_str(), ""));
        let body: Value = request.body.as_ref().and_then(|b| serde_json::from_slice(b).ok()).unwrap_or(Value::Null);
        match (request.method, path) {
            ("GET", "/api/codevalanche-desktop/agent/companion") => reply(200, self.catalog()),
            ("GET", "/api/codevalanche-desktop/models") => reply(200, json!({ "ok": true, "models": [{ "id": "echo-model" }] })),
            ("GET", p) if p == BASE => reply(200, json!({ "ok": true, "runs": [] })),
            ("POST", p) if p == BASE => {
                self.runs_created.fetch_add(1, Ordering::SeqCst);
                reply(200, json!({ "ok": true, "runId": RUN }))
            }
            ("POST", p) if p == format!("{BASE}/{RUN}/input") => reply(200, json!({ "ok": true })),
            ("POST", p) if p == format!("{BASE}/{RUN}/run") => {
                self.run.lock().unwrap().running = true;
                self.push("run.started", json!({}));
                self.push("tool.stdout", delta("Hel", "a"));
                self.push("tool.stdout", delta("lo", "a"));
                self.push("approval.requested", json!({ "approvalId": "ap_1", "scope": "terminal.exec", "title": "Run a command" }));
                *self.answer_body.lock().unwrap() = "Hello".into();
                self.start_ticking();
                reply(200, json!({ "ok": true, "status": "running" }))
            }
            ("POST", p) if p == format!("{BASE}/{RUN}/approve") => {
                self.approvals.lock().unwrap().push(body.clone());
                self.push("approval.granted", json!({ "approvalId": body["approvalId"] }));
                self.push("tool.stdout", delta(" there", "a"));
                self.push("user_question.requested", json!({ "requestId": "q_1", "questions": [{ "id": "colour", "prompt": "Which colour?" }] }));
                self.answer_body.lock().unwrap().push_str(" there");
                reply(200, json!({ "ok": true }))
            }
            ("POST", p) if p == format!("{BASE}/{RUN}/question") => {
                self.questions.lock().unwrap().push(body.clone());
                self.push("user_question.answered", json!({ "requestId": body["requestId"] }));
                reply(200, json!({ "ok": true }))
            }
            ("POST", p) if p == format!("{BASE}/{RUN}/cancel") => {
                self.cancels.fetch_add(1, Ordering::SeqCst);
                let was_running = std::mem::replace(&mut self.run.lock().unwrap().running, false);
                if was_running {
                    self.push("run.cancelled", json!({}));
                }
                reply(200, json!({ "ok": true, "status": "cancelled" }))
            }
            ("GET", p) if p == format!("{BASE}/{RUN}/events") => reply(200, self.page(query)),
            _ => reply(404, json!({ "ok": false, "error": "not_found" })),
        }
    }

    /// While the run runs, it keeps writing on A (with or without B watching).
    fn start_ticking(self: &Arc<Self>) {
        if self.ticking.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                if !me.run.lock().unwrap().running {
                    break;
                }
                me.push("tool.stdout", json!({ "chunk": "plain progress line\n" }));
            }
        });
    }

    fn events(&self) -> usize {
        self.run.lock().unwrap().events.len()
    }
}

struct SharedEngine(Arc<FakeEngine>);

impl Engine for SharedEngine {
    fn call(&self, request: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>> {
        let engine = Arc::clone(&self.0);
        Box::pin(async move {
            let header = |name: &str| request.headers.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone());
            if request.method == "POST" {
                engine.posts.lock().unwrap().push((request.path.clone(), header(COMMAND_ID_HEADER), header(COMMAND_SCOPE_HEADER)));
            }
            if request.method == "GET" && request.path == BASE {
                let hold = engine.hold_check.lock().unwrap().take();
                if let Some(hold) = hold {
                    hold.recorded.notify_one();
                    hold.release.notified().await;
                }
            }
            // The engine's receipts: a known id answers its stored reply, marked.
            let key = header(COMMAND_ID_HEADER).filter(|_| request.method == "POST").map(|id| format!("{}\u{0}{id}", header(COMMAND_SCOPE_HEADER).unwrap_or_default()));
            if let Some((status, text)) = key.as_ref().and_then(|key| engine.receipts.lock().unwrap().get(key).cloned()) {
                return Ok(EngineResponse { status, content_type: Some("application/json".into()), body: Bytes::from(text), command_replayed: true });
            }
            let answered = engine.answer(&request);
            if let (Some(key), Ok(response)) = (key, &answered) {
                engine.receipts.lock().unwrap().insert(key, (response.status, String::from_utf8_lossy(&response.body).into_owned()));
                if request.path.ends_with("/run") || request.path.ends_with("/cancel") {
                    let hold = engine.hold_reply.lock().unwrap().take();
                    if let Some(hold) = hold {
                        hold.recorded.notify_one();
                        hold.release.notified().await;
                    }
                }
            }
            answered
        })
    }
}

struct Factory(Arc<FakeEngine>);

impl EngineFactory for Factory {
    fn engine(&self, _context: &StartContext) -> Result<Arc<dyn Engine>, &'static str> {
        Ok(Arc::new(SharedEngine(Arc::clone(&self.0))))
    }
}

/// B paired and allowed on A; returns A, B, the PC id on B and A's device id for B.
async fn paired(host_root: &std::path::Path, client_root: &std::path::Path, engine: &Arc<FakeEngine>, relay: Option<(Arc<fake_relay::FakeRelay>, String)>) -> (Arc<BridgeRuntime>, RemotePcs, String, String) {
    let (home, host_relay) = match &relay {
        Some((_, origin)) => (AWAY_FROM_HOME, Some(HostRelay { origin: "wss://relay.invalid".into(), dial: Some(origin.clone()) })),
        None => ("127.0.0.1", None),
    };
    let (host, _, _) = host::start_host_on(host_root, Arc::new(Factory(Arc::clone(engine))), true, home, host_relay).await;
    let client = RemotePcs::open(client_root, Box::new(OsCryptVault::new(client_root)), "Acasa");
    if let Some((fake, origin)) = &relay {
        until("the host's relay socket", || fake.desktop_connected()).await;
        client.dial_relay_at(Some(origin.clone()));
    }
    let key = pairing_key(&host).await;
    let view = client.connect_with_key(&key).await.expect("pairing");
    let devices = host.list_devices()["devices"].as_array().cloned().unwrap();
    let device_id = devices[0]["deviceId"].as_str().or(devices[0]["id"].as_str()).unwrap().to_owned();
    assert_eq!(host.dispatch("approveDevice", json!({ "deviceId": device_id })).await["ok"], true);
    if let Some((fake, _)) = &relay {
        until("the device key on the relay", || fake.has_active("device")).await;
    }
    let view = client.wait_for_approval(&view.id, Duration::from_millis(50)).await.unwrap();
    assert!(matches!(view.state, PcPresence::Connected { .. }), "{view:?}");
    (host, client, view.id, device_id)
}

fn run_request(root: &std::path::Path) -> NewPcRun {
    NewPcRun {
        workspace_root: root.join("project").to_string_lossy().into_owned(),
        prompt: "Say hello".into(),
        model_id: "echo-model".into(),
        conversation_id: Some("conv_1".into()),
        ..NewPcRun::default()
    }
}

/// Follow until `done` holds (each read long-polls up to 2 s).
async fn follow_until(client: &RemotePcs, pc: &str, follow: &mut RunFollow, what: &str, done: impl Fn(&RunFollow) -> bool) {
    for _ in 0..30 {
        if done(follow) {
            return;
        }
        client.follow_run(pc, follow, Duration::from_secs(2)).await.expect("run events");
    }
    panic!("the followed run never reached: {what} ({follow:?})");
}

async fn the_whole_remote_run(over_relay: bool) {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let relay = if over_relay { Some(fake_relay::FakeRelay::start().await) } else { None };
    let (host, client, pc, device_id) = paired(host_root.path(), client_root.path(), &engine, relay.clone()).await;
    let route = if over_relay { PcRoute::Internet } else { PcRoute::Home };
    assert_eq!(client.get(&pc).unwrap().state, PcPresence::Connected { route });

    // The conversation as A holds it, with text deltas from then on.
    let conversations = client.read_conversations(&pc, Duration::ZERO).await.expect("the catalog");
    assert_eq!(conversations["conversations"][0]["messages"][0]["body"], "Say hello");

    // Send: one command id for the action; a resend of the same id runs once.
    let send = new_command_id();
    let started = client.start_run(&pc, &run_request(host_root.path()), &send).await.expect("the run starts");
    assert!(started.ok(), "{started:?}");
    assert_eq!(started.run_id(), Some(RUN));
    assert!(!started.replayed);
    let again = client.start_run(&pc, &run_request(host_root.path()), &send).await.expect("the resend is answered");
    assert_eq!(again.run_id(), Some(RUN));
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1, "one Send, one run");
    if !over_relay {
        assert!(again.replayed, "home: the answer says it came from the receipt");
    }
    let scope = format!("device:{device_id}");
    assert!(engine.posts.lock().unwrap().iter().any(|(path, id, s)| path.ends_with("/run") && id.as_deref() == Some(&format!("{send}:run")) && s.as_deref() == Some(&scope)));
    assert!(client.pending_commands(&pc).is_empty(), "a definitive answer ends the command");

    // The running answer and the approval it waits on.
    let mut follow = RunFollow::new(RUN);
    follow_until(&client, &pc, &mut follow, "the approval", |f| f.approval.is_some()).await;
    assert_eq!(follow.answer, "Hello");
    let approval = follow.approval.clone().unwrap();
    let answered = client
        .answer_approval(&pc, RUN, approval["approvalId"].as_str().unwrap(), approval["scope"].as_str().unwrap(), PcApprovalVerdict::AllowOnce, &new_command_id())
        .await
        .expect("the approval answer");
    assert!(answered.ok(), "{answered:?}");
    assert_eq!(engine.approvals.lock().unwrap()[0], json!({ "approvalId": "ap_1", "scope": "terminal.exec", "grant": "auto" }));
    follow_until(&client, &pc, &mut follow, "the question", |f| f.question.is_some()).await;
    assert_eq!(follow.answer, "Hello there");
    assert!(follow.approval.is_none());

    // The catalog follows the running text (read with text deltas).
    let conversations = client.read_conversations(&pc, Duration::ZERO).await.expect("the catalog again");
    assert_eq!(conversations["conversations"][0]["messages"][1]["body"], "Hello there");

    let question = client
        .answer_question(&pc, RUN, "q_1", json!({ "colour": { "freeText": "blue" } }), &new_command_id())
        .await
        .expect("the question answer");
    assert!(question.ok(), "{question:?}");
    assert_eq!(engine.questions.lock().unwrap()[0]["answers"]["colour"]["freeText"], "blue");

    // Stop, confirmed quickly; a second press with the same id stops once.
    let stop = new_command_id();
    let pressed = std::time::Instant::now();
    let stopped = client.stop_run(&pc, RUN, &stop).await.expect("Stop");
    let stop_ms = pressed.elapsed().as_millis();
    assert!(stopped.ok(), "{stopped:?}");
    assert!(stop_ms < if over_relay { 3000 } else { 1000 }, "Stop confirmed in {stop_ms} ms");
    client.stop_run(&pc, RUN, &stop).await.expect("Stop again");
    assert_eq!(engine.cancels.load(Ordering::SeqCst), 1, "one Stop");
    follow_until(&client, &pc, &mut follow, "the end", |f| f.ended.is_some()).await;
    assert_eq!(follow.ended, Some(RunEnd::Cancelled));
    eprintln!("{}: Stop confirmed in {stop_ms} ms", if over_relay { "relay" } else { "home" });
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn at_home_a_pc_sends_follows_answers_and_stops_a_run_on_another_pc() {
    the_whole_remote_run(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn away_from_home_the_same_run_goes_through_the_relay() {
    the_whole_remote_run(true).await;
}

async fn removed_mid_run(over_relay: bool) {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let relay = if over_relay { Some(fake_relay::FakeRelay::start().await) } else { None };
    let (host, client, pc, device_id) = paired(host_root.path(), client_root.path(), &engine, relay).await;
    let started = client.start_run(&pc, &run_request(host_root.path()), &new_command_id()).await.unwrap();
    assert!(started.ok());
    let mut follow = RunFollow::new(RUN);
    follow_until(&client, &pc, &mut follow, "the approval", |f| f.approval.is_some()).await;

    // A removes B while the run runs.
    assert_eq!(host.revoke_device(Some(&json!(device_id))).await["ok"], true);
    let mut state = None;
    for _ in 0..60 {
        let _ = client.follow_run(&pc, &mut follow, Duration::ZERO).await;
        state = client.get(&pc).map(|view| view.state);
        if state == Some(PcPresence::Revoked) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(state, Some(PcPresence::Revoked), "B shows Removed");
    // The run keeps going on A: no Stop came, and it is still writing.
    let before = engine.events();
    until("A's run still writing", || engine.events() > before).await;
    assert_eq!(engine.cancels.load(Ordering::SeqCst), 0);
    assert!(engine.run.lock().unwrap().running);
    // B sends nothing more.
    assert_eq!(client.stop_run(&pc, RUN, &new_command_id()).await, Err(codevalanche_remote_pc::PcWriteFailure::NotConnected));
    assert_eq!(engine.cancels.load(Ordering::SeqCst), 0);
    engine.run.lock().unwrap().running = false;
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn at_home_a_pc_removed_mid_run_shows_removed_and_the_run_goes_on() {
    removed_mid_run(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn away_from_home_a_pc_removed_mid_run_shows_removed_and_the_run_goes_on() {
    removed_mid_run(true).await;
}

/// A Send that could not be delivered stays pending (memory only) and is
/// never resent on its own; the user sends it again or drops it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_undelivered_send_stays_pending_and_is_never_resent_on_its_own() {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, _) = paired(host_root.path(), client_root.path(), &engine, None).await;
    let send = new_command_id();
    let first = client.start_run(&pc, &run_request(host_root.path()), &send).await.unwrap();
    assert!(first.ok());
    assert!(client.pending_commands(&pc).is_empty());
    // Now the home network drops: the next Send's fate is unknown, it stays pending.
    host.stop().await;
    let second_id = new_command_id();
    let lost = client.start_run(&pc, &run_request(host_root.path()), &second_id).await;
    assert_eq!(lost, Err(codevalanche_remote_pc::PcWriteFailure::Unsent));
    assert_eq!(client.pending_commands(&pc), vec![codevalanche_remote_pc::PendingCommand { command_id: second_id.clone(), kind: CommandKind::Send }]);
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1, "nothing was resent on its own");
    client.drop_pending(&second_id);
    assert!(client.pending_commands(&pc).is_empty());
}

fn reopen(profile: &std::path::Path) -> RemotePcs {
    RemotePcs::open(profile, Box::new(OsCryptVault::new(profile)), "Acasa")
}

async fn restart_local(host: &BridgeRuntime) {
    let state = host.restart().await;
    assert_eq!(state["status"], "ready");
    assert_eq!(state["boundHost"], "127.0.0.1");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_resumes_events_without_replaying_send_or_stop() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, _) = paired(a.path(), b.path(), &engine, None).await;
    let sent = client.start_run(&pc, &run_request(a.path()), &new_command_id()).await.unwrap();
    assert_eq!(sent.run_id(), Some(RUN));
    drop(client);
    host.stop().await;
    // Simulate loss of the engine's volatile receipts while run history survives.
    engine.receipts.lock().unwrap().clear();
    let posts = engine.posts.lock().unwrap().len();
    restart_local(&host).await;
    let client = reopen(b.path());
    assert!(client.pending_commands(&pc).is_empty());
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Connected { route: PcRoute::Home });
    let mut follow = RunFollow::new(RUN);
    follow_until(&client, &pc, &mut follow, "approval after reopen", |f| f.approval.is_some()).await;
    assert_eq!(follow.answer, "Hello");
    assert_eq!(engine.posts.lock().unwrap().len(), posts);
    assert!(client.stop_run(&pc, RUN, &new_command_id()).await.unwrap().ok());
    drop(client);
    restart_local(&host).await;
    let client = reopen(b.path());
    let mut follow = RunFollow::new(RUN);
    follow_until(&client, &pc, &mut follow, "confirmed cancellation", |f| f.ended.is_some()).await;
    assert_eq!(follow.ended, Some(RunEnd::Cancelled));
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1);
    assert_eq!(engine.cancels.load(Ordering::SeqCst), 1);
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_local_forget_offline_is_not_a_host_revocation() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, device) = paired(a.path(), b.path(), &engine, None).await;
    host.stop().await;
    client.forget(&pc).unwrap();
    drop(client);
    assert!(reopen(b.path()).list().is_empty());
    restart_local(&host).await;
    assert_eq!(host.list_devices()["devices"][0]["deviceId"], device);
    assert_eq!(host.revoke_device(Some(&json!(device))).await["ok"], true);
    restart_local(&host).await;
    assert_eq!(host.list_devices()["devices"], json!([]));
    assert!(engine.posts.lock().unwrap().is_empty());
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_keeps_a_known_revocation_terminal_until_new_pairing() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, device) = paired(a.path(), b.path(), &engine, None).await;
    drop(client);
    assert_eq!(host.revoke_device(Some(&json!(device))).await["ok"], true);
    restart_local(&host).await;
    let client = reopen(b.path());
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Revoked);
    drop(client);
    let client = reopen(b.path());
    assert_eq!(client.get(&pc).unwrap().state, PcPresence::Revoked);
    assert_eq!(client.check_with_delay(&pc).await.1, None);
    assert_eq!(client.stop_run(&pc, RUN, &new_command_id()).await, Err(codevalanche_remote_pc::PcWriteFailure::NotConnected));
    assert!(engine.posts.lock().unwrap().is_empty());
    let view = client.connect_with_key(&pairing_key(&host).await).await.unwrap();
    assert_eq!(view.id, pc);
    assert!(matches!(view.state, PcPresence::WaitingForApproval { .. }));
    let new_device = host.list_devices()["devices"][0]["deviceId"].clone();
    assert_ne!(new_device, device);
    assert_eq!(host.approve_device(Some(&new_device)).await["ok"], true);
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Connected { route: PcRoute::Home });
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_host_revocation_drops_the_old_pending_send() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, device) = paired(a.path(), b.path(), &engine, None).await;
    host.stop().await;
    let command = new_command_id();
    assert_eq!(client.start_run(&pc, &run_request(a.path()), &command).await, Err(codevalanche_remote_pc::PcWriteFailure::Unsent));
    assert_eq!(client.pending_commands(&pc).len(), 1);
    let registry = a.path().join("profile").join("mobile-bridge").join("devices.json");
    host.open_registry(json!({ "registryPath": registry })).await;
    assert_eq!(host.revoke_device(Some(&json!(device))).await["ok"], true);
    restart_local(&host).await;
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Revoked);
    assert!(client.pending_commands(&pc).is_empty(), "a revoked device still offers a pending Send");
    assert!(client.resend(&pc, &command).await.is_err());
    assert!(engine.posts.lock().unwrap().is_empty());
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_pairing_again_before_the_first_check_cannot_inherit_an_unsent_message() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, device) = paired(a.path(), b.path(), &engine, None).await;
    host.stop().await;
    let command = new_command_id();
    assert_eq!(client.start_run(&pc, &run_request(a.path()), &command).await, Err(codevalanche_remote_pc::PcWriteFailure::Unsent));
    restart_local(&host).await;
    assert_eq!(host.revoke_device(Some(&json!(device))).await["ok"], true);
    // The client has not observed the revocation yet. Pair again on the same host.
    let view = client.connect_with_key(&pairing_key(&host).await).await.unwrap();
    assert_eq!(view.id, pc);
    assert!(matches!(view.state, PcPresence::WaitingForApproval { .. }));
    let replacement = host.list_devices()["devices"][0]["deviceId"].clone();
    assert_eq!(host.approve_device(Some(&replacement)).await["ok"], true);
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Connected { route: PcRoute::Home });
    assert!(client.pending_commands(&pc).is_empty());
    assert!(client.resend(&pc, &command).await.is_err());
    assert!(engine.posts.lock().unwrap().is_empty());
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_two_hosts_offline_removal_reaches_only_its_host() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine_a = Arc::new(FakeEngine::default());
    let engine_b = Arc::new(FakeEngine::default());
    let (host_a, client_b, pc_a, device_b) = paired(a.path(), b.path(), &engine_a, None).await;
    let (host_b, client_a, pc_b, _) = paired(b.path(), a.path(), &engine_b, None).await;
    assert_ne!(pc_a, pc_b);
    let send = new_command_id();
    for _ in 0..2 {
        assert!(client_a.start_run(&pc_b, &run_request(b.path()), &send).await.unwrap().ok());
    }
    host_a.stop().await;
    assert!(!client_b.forget_remote(&pc_a).await.unwrap());
    assert_eq!(client_b.pending_removals().unwrap(), vec![pc_a.clone()]);
    assert!(client_b.get(&pc_a).is_none());
    drop(client_b);
    let client_b = reopen(b.path());
    assert!(client_b.list().is_empty());
    assert!(client_b.stop_run(&pc_a, RUN, &new_command_id()).await.is_err());
    restart_local(&host_a).await;
    assert_eq!(host_a.list_devices()["devices"][0]["deviceId"], device_b);
    assert!(client_b.list().is_empty());
    assert_eq!(client_b.pending_removals().unwrap(), vec![pc_a.clone()]);
    assert!(client_b.pending_commands(&pc_a).is_empty());
    assert!(client_b.retry_removal(&pc_a).await.unwrap());
    assert!(client_b.pending_removals().unwrap().is_empty());
    assert_eq!(host_a.list_devices()["devices"], json!([]), "a renewed connection must finish removal");
    restart_local(&host_a).await;
    assert_eq!(host_a.list_devices()["devices"], json!([]));
    let stop = new_command_id();
    for _ in 0..2 {
        assert!(client_a.stop_run(&pc_b, RUN, &stop).await.unwrap().ok());
    }
    assert!(engine_a.posts.lock().unwrap().is_empty());
    assert_eq!(engine_b.runs_created.load(Ordering::SeqCst), 1);
    assert_eq!(engine_b.cancels.load(Ordering::SeqCst), 1);
    assert!(client_a.forget_remote(&pc_b).await.unwrap());
    assert_eq!(host_b.list_devices()["devices"], json!([]));
    host_a.stop().await;
    host_b.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_concurrent_host_removal_ends_the_retry_without_claiming_confirmation() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, device) = paired(a.path(), b.path(), &engine, None).await;
    host.stop().await;
    assert!(!client.forget_remote(&pc).await.unwrap());
    drop(client);
    restart_local(&host).await;
    assert_eq!(host.revoke_device(Some(&json!(device))).await["ok"], true);
    let client = reopen(b.path());
    let key = pairing_key(&host).await;
    assert!(client.connect_with_key(&key).await.is_err(), "pending cleanup cannot be overwritten");
    assert!(!client.retry_removal(&pc).await.unwrap());
    assert!(client.pending_removals().unwrap().is_empty());
    assert!(client.list().is_empty());
    let next = client.connect_with_key(&key).await.unwrap();
    assert!(matches!(next.state, PcPresence::WaitingForApproval { .. }));
    assert!(!client.retry_removal(&pc).await.unwrap());
    assert_eq!(host.list_devices()["devices"].as_array().unwrap().len(), 1);
    assert!(engine.posts.lock().unwrap().is_empty());
    host.stop().await;
}

/// Reads that start together away from home (the list, a conversation, a
/// followed run) share one relay socket: the relay closes a device's older
/// socket when a second one logs in, and that is not a removal.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn away_from_home_reads_that_start_together_do_not_end_the_pairing() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (relay, origin) = fake_relay::FakeRelay::start().await;
    let (host, client, pc, _) = paired(a.path(), b.path(), &engine, Some((Arc::clone(&relay), origin.clone()))).await;
    drop(client);
    // Codevalanche opened again: no relay socket yet.
    let client = Arc::new(reopen(b.path()));
    client.dial_relay_at(Some(origin));
    let logins = || relay.phone_logins.lock().unwrap().iter().filter(|kind| *kind == "device").count();
    let before = logins();
    let reads: Vec<_> = (0..4)
        .map(|_| {
            let (client, pc) = (Arc::clone(&client), pc.clone());
            tokio::spawn(async move { client.check(&pc).await.unwrap().state })
        })
        .collect();
    for read in reads {
        assert_eq!(read.await.unwrap(), PcPresence::Connected { route: PcRoute::Internet });
    }
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Connected { route: PcRoute::Internet });
    assert_eq!(logins() - before, 1, "one socket for all of them");
    host.stop().await;
}

/// A rename made while the first read after Allow is under way is kept.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rename_made_while_the_approval_is_confirmed_is_kept() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, _, _) = host::start_host_on(a.path(), Arc::new(Factory(Arc::clone(&engine))), true, "127.0.0.1", None).await;
    let client = Arc::new(reopen(b.path()));
    let pc = client.connect_with_key(&pairing_key(&host).await).await.unwrap().id;
    let device = host.list_devices()["devices"][0]["deviceId"].clone();
    assert_eq!(host.approve_device(Some(&device)).await["ok"], true);
    let hold = Arc::new(lost_confirmation::HoldReply::default());
    *engine.hold_check.lock().unwrap() = Some(Arc::clone(&hold));
    let checking = tokio::spawn({
        let (client, pc) = (Arc::clone(&client), pc.clone());
        async move { client.check(&pc).await.unwrap().state }
    });
    hold.recorded.notified().await;
    client.rename(&pc, "Atelier").unwrap();
    hold.release.notify_one();
    assert_eq!(checking.await.unwrap(), PcPresence::Connected { route: PcRoute::Home });
    assert_eq!(client.get(&pc).unwrap().name, "Atelier");
    drop(client);
    let view = reopen(b.path()).get(&pc).unwrap();
    assert_eq!(view.name, "Atelier");
    assert!(!matches!(view.state, PcPresence::WaitingForApproval { .. }), "the approval is kept too");
    host.stop().await;
}

/// A list that could not be read is not an empty list, and the PCs are back
/// as soon as it can be read again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unreadable_list_at_start_is_an_error_and_the_pcs_return_with_it() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, _) = paired(a.path(), b.path(), &engine, None).await;
    drop(client);
    let file = b.path().join("remote-pcs/pcs.json");
    let kept = b.path().join("remote-pcs/pcs.kept");
    std::fs::rename(&file, &kept).unwrap();
    std::fs::create_dir(&file).unwrap();
    let client = reopen(b.path());
    assert_eq!(client.try_list().err(), Some(codevalanche_remote_pc::store::PcStoreFailure::Io), "not an empty list");
    std::fs::remove_dir(&file).unwrap();
    std::fs::rename(&kept, &file).unwrap();
    assert_eq!(client.try_list().unwrap().into_iter().map(|view| view.id).collect::<Vec<_>>(), vec![pc.clone()]);
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Connected { route: PcRoute::Home });
    host.stop().await;
}

/// A Stop whose answer was lost is settled by what comes next: the run seen
/// to end, or a second Stop that is confirmed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unconfirmed_stop_is_settled_once_the_run_is_known_to_have_ended() {
    for second_stop in [false, true] {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let engine = Arc::new(FakeEngine::default());
        let (host, client, pc, _) = paired(a.path(), b.path(), &engine, None).await;
        assert!(client.start_run(&pc, &run_request(a.path()), &new_command_id()).await.unwrap().ok());
        host.stop().await;
        let lost = client.stop_run(&pc, RUN, &new_command_id()).await;
        assert_eq!(lost, Err(codevalanche_remote_pc::PcWriteFailure::Unsent));
        assert_eq!(client.pending_commands(&pc).len(), 1);
        restart_local(&host).await;
        client.check(&pc).await.unwrap();
        assert_eq!(client.pending_commands(&pc).len(), 1, "an answering PC alone proves nothing about the Stop");
        if second_stop {
            assert!(client.stop_run(&pc, RUN, &new_command_id()).await.unwrap().ok());
        } else {
            engine.run.lock().unwrap().running = false;
            engine.push("run.cancelled", json!({}));
            let mut follow = RunFollow::new(RUN);
            follow_until(&client, &pc, &mut follow, "the end", |f| f.ended.is_some()).await;
        }
        assert!(client.pending_commands(&pc).is_empty(), "second stop: {second_stop}");
        drop(client);
        assert!(reopen(b.path()).pending_commands(&pc).is_empty(), "nor after a restart");
        host.stop().await;
    }
}
