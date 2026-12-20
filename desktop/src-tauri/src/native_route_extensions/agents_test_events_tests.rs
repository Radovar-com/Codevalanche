//! P11 (execution 36): the probe's late-event hook answers only in
//! `--test-mode`, delivers an event through the actor's commit path, and the
//! engine's refusal of a late event after Stop or after the end reaches the
//! caller with the journal unchanged.
#![allow(dead_code)]
include!("../../../native/rust/codevalanche-agent-runtime/tests/support/run_runtime.rs");

use super::PATH;
use crate::native_composition::agents::{
    compose_runtime, runtime_tier,
    tests::{complete_owners, Fixture},
};
use crate::native_route_extensions::agents::AgentIngress;
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest},
    session::{AdmittedSession, SessionSource},
};
use codevalanche_static_pages::{StudioMessageContract, MESSAGE_CONTRACT_HEADER};
use std::{sync::mpsc, time::Duration};

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";

/// An actor that holds its turn open until the test ends.
struct HeldActor(Mutex<Vec<mpsc::Sender<()>>>);
impl ActorFactory for HeldActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = controls::control_channel(4);
        let (done, completion) = mpsc::channel();
        let (keep, wait) = mpsc::channel::<()>();
        self.0.lock().unwrap().push(keep);
        std::thread::spawn(move || {
            let _ = wait.recv_timeout(Duration::from_secs(30));
            let _ = done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None });
        });
        Ok(RunningActor { handle, completion })
    }
}

/// `None`: the process's own switch, as a person's app reads it.
fn hook_ingress(test_mode: Option<bool>) -> (Fixture, AgentIngress) {
    let mut fixture = Fixture::new();
    fixture.profile = dunce::canonicalize(&fixture.profile).unwrap();
    fixture.home = dunce::canonicalize(&fixture.home).unwrap();
    let mut owners = complete_owners(&fixture.root, &fixture.profile.join("journal"));
    let ports = fixture_services(&fixture.root);
    owners.ai = Some(ports.ai);
    owners.effects = Some(ports.effects);
    owners.materials = Some(ports.materials);
    owners.quota = Some(ports.quota);
    owners.host = Some(ports.host);
    owners.queue = Some(ports.queue);
    owners.conversations = Some(Arc::new(crate::native_composition::agents_owners::Fn4RunConversations));
    owners.plans = Some(ports.plans);
    owners.artifacts = Some(ports.artifacts);
    owners.actors = Some(Arc::new(HeldActor(Mutex::new(Vec::new()))));
    let runtime = compose_runtime(owners).unwrap();
    let ingress = fixture
        .ingress(runtime_tier(&runtime))
        .with_message_contract(StudioMessageContract::new(2, "fixture", "stale contract"));
    let ingress = match test_mode {
        Some(on) => ingress.with_test_mode(on),
        None => ingress,
    };
    (fixture, ingress)
}

/// `None` when the row does not route the path (the ingress then relays it,
/// and Node has no such page: 404).
fn call(ingress: &AgentIngress, method: &str, path: &str, body: Option<&Value>) -> Option<(u16, Value)> {
    let method = ::http::Method::from_bytes(method.as_bytes()).unwrap();
    let uri: ::http::Uri = path.parse().unwrap();
    let mut headers = ::http::HeaderMap::new();
    headers.insert("content-type", "application/json".parse().unwrap());
    headers.insert(MESSAGE_CONTRACT_HEADER, "2.fixture".parse().unwrap());
    let body = body.map(|v| serde_json::to_vec(v).unwrap()).unwrap_or_default();
    let session = AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "local-dev".into(),
        source: SessionSource::LocalDev,
        jti: "fixture-window".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
    };
    if !ingress.matches(uri.path()) {
        return None;
    }
    let request = ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "", session: &session, body: &body };
    let answer = match ingress.serve_stream(&request) {
        Some(streamed) => streamed.ok()?.0,
        None => ingress.serve(&request).ok()?,
    };
    let value = if answer.body.is_empty() { Value::Null } else { serde_json::from_slice(&answer.body).unwrap() };
    Some((answer.status, value))
}

fn start(fixture: &Fixture, ingress: &AgentIngress, key: &str) -> String {
    let command = json!({
        "id":key, "incidentId":key, "admissionKey":key,
        "workspace":{"id":fixture.workspace,"rootRef":format!("local:{}",fixture.root.display())},
        "acceptedPrompt":"Inspect fixture", "goal":"Inspect fixture"
    });
    let (status, receipt) = call(ingress, "POST", RUNS, Some(&command)).unwrap();
    assert_eq!((status, receipt["ok"].clone()), (200, json!(true)), "{receipt}");
    receipt["runId"].as_str().unwrap().to_owned()
}

fn journal(ingress: &AgentIngress, id: &str) -> (String, Vec<Value>) {
    let (status, body) = call(ingress, "GET", &format!("{RUNS}/{id}/events"), None).unwrap();
    assert_eq!(status, 200, "{body}");
    (body["state"]["status"].as_str().unwrap_or("").to_owned(), body["events"].as_array().cloned().unwrap_or_default())
}

fn append(ingress: &AgentIngress, id: &str, kind: &str, payload: Value) -> Option<(u16, Value)> {
    call(ingress, "POST", PATH, Some(&json!({"runId":id,"kind":kind,"payload":payload})))
}

/// The three late events of the P10 probe, as an actor would send them.
fn late_events() -> Vec<(&'static str, Value)> {
    vec![
        ("approval.requested", json!({"approvalId":"approval:p11-late","scope":"terminal.exec"})),
        ("tool.failed", json!({"toolCallId":"tool:p11-late","capabilityId":"p11","providerId":"p11","error":{"code":"p11_late","message":"late"}})),
        ("run.recovery.decision", json!({"decision":"continue"})),
    ]
}

fn assert_refused_and_unchanged(ingress: &AgentIngress, id: &str, terminal: &str) {
    let (status, before) = journal(ingress, id);
    assert_eq!(status, terminal);
    for (kind, payload) in late_events() {
        let (code, body) = append(ingress, id, kind, payload).expect("routed in test mode");
        assert!((400..500).contains(&code) && code != 404 && code != 405, "{kind} after {terminal}: {code} {body}");
        assert_eq!(body["ok"], false, "{body}");
        assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()), "{body}");
        let (after_status, after) = journal(ingress, id);
        assert_eq!(after_status, terminal, "{kind} moved the status");
        assert_eq!(after, before, "{kind} after {terminal} changed the journal");
    }
}

#[test]
fn an_allowed_event_on_a_running_run_is_committed_through_the_kernel() {
    let (fixture, ingress) = hook_ingress(Some(true));
    let id = start(&fixture, &ingress, "p11-running");
    let (status, before) = journal(&ingress, &id);
    assert_eq!(status, "running");
    let (code, body) = append(&ingress, &id, "approval.requested", json!({"approvalId":"approval:p11","scope":"terminal.exec"})).unwrap();
    assert_eq!(code, 200, "{body}");
    assert_eq!(body["event"]["seq"], before.len() + 1, "{body}");
    let (status, after) = journal(&ingress, &id);
    assert_eq!(status, "waiting_approval", "the kernel applied the actor's approval request");
    assert_eq!(after.len(), before.len() + 1);
    // The same validation as an actor's event: an unknown kind is the engine's refusal.
    let (code, body) = append(&ingress, &id, "not.an.event", json!({})).unwrap();
    assert_eq!((code, body["ok"].clone()), (409, json!(false)), "{body}");
    let (code, _) = call(&ingress, "POST", PATH, Some(&json!({"runId":id}))).unwrap();
    assert_eq!(code, 400);
    assert_eq!(journal(&ingress, &id).1.len(), after.len());
}

#[test]
fn late_events_after_stop_and_after_the_end_are_refused_and_change_nothing() {
    let (fixture, stop_ingress) = hook_ingress(Some(true));
    let ingress = &stop_ingress;
    let stopped = start(&fixture, &ingress, "p11-stopped");
    let (code, body) = call(&ingress, "POST", &format!("{RUNS}/{stopped}/cancel"), Some(&json!({"reason":"user"}))).unwrap();
    assert_eq!(code, 200, "{body}");
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while journal(&ingress, &stopped).0 != "cancelled" {
        assert!(std::time::Instant::now() < deadline, "Stop never settled: {:?}", journal(&ingress, &stopped).0);
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_refused_and_unchanged(&ingress, &stopped, "cancelled");

    // A fresh profile: a run without a chat id shares the blank slot.
    let (fixture, ingress) = hook_ingress(Some(true));
    let finished = start(&fixture, &ingress, "p11-finished");
    let (code, body) = call(&ingress, "POST", &format!("{RUNS}/{finished}/run"), Some(&json!({"action":"finish_run"}))).unwrap();
    assert_eq!((code, body["ok"].clone()), (200, json!(true)), "{body}");
    assert_refused_and_unchanged(&ingress, &finished, "finished");
}

#[test]
fn without_test_mode_the_hook_is_not_routed() {
    // This process was not started with `--test-mode`, as a person's app.
    assert!(!crate::playlist_mode::enabled());
    for test_mode in [None, Some(false)] {
        let (fixture, ingress) = hook_ingress(test_mode);
        let id = start(&fixture, &ingress, "p11-product");
        let (_, before) = journal(&ingress, &id);
        assert!(append(&ingress, &id, "approval.requested", json!({"approvalId":"approval:p11","scope":"terminal.exec"})).is_none());
        assert!(call(&ingress, "GET", PATH, None).is_none());
        assert!(!ingress.matches("/api/creator-desktop/agent/test/append-event"));
        assert_eq!(journal(&ingress, &id).1, before);
    }
    // Not in the agent route table either, so no other agent route owns it.
    assert!(codevalanche_agent_runtime::http::routes::route_for(PATH).is_none());
}
