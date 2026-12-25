// H104 restart intent: the route's edge, the validity window and the run
// owner's consumer, against the retained Node owners
// (scripts/fn3/restart-steer-edge-oracle.mts).
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    runtime::restart_intent::{RestartIntent, RestartIntents},
    workspace::BodyState,
};
use std::sync::atomic::AtomicBool;

const PATH: &str = "/api/codevalanche-desktop/agent/restart-intent";
fn node() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/restart-steer-edge-node.json")).unwrap()
}
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
fn request(method: &str, body: BodyState) -> AgentRequest {
    AgentRequest {
        method: method.into(),
        path: PATH.into(),
        query: Default::default(),
        query_pairs: vec![],
        headers: Default::default(),
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}
fn body(response: &codevalanche_agent_runtime::http::response::AgentResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

/// A harness turn that waits for the test, then fails as a killed child does.
struct KilledActor(Arc<Mutex<Option<std::sync::mpsc::Receiver<()>>>>);
impl ActorFactory for KilledActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let gate = self.0.lock().unwrap().take().unwrap();
        std::thread::spawn(move || {
            let _ = gate.recv();
            let _keep = _inbox;
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: Some("claude_cli_external_agent_failed".into()) }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
fn killed_turn(record: Option<&str>) -> (Vec<Value>, Value) {
    let (release, gate) = std::sync::mpsc::channel();
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(KilledActor(Arc::new(Mutex::new(Some(gate))))), false);
    rt.execute(&ctx, &run).unwrap();
    let started = std::time::Instant::now();
    if let Some(reason) = record {
        // Recorded once the turn executes, exactly when the Studio's restart gate asks.
        loop {
            if rt.record_restart_intent(reason, rt.clock.unix_ms() as i64).unwrap() == 1 {
                break;
            }
            assert!(started.elapsed().as_secs() < 10, "the harness turn never executed");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    } else {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    release.send(()).unwrap();
    wait_settled(&rt, &ctx, &run);
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    (rt.store.read_run(&run).unwrap(), state)
}

#[test]
fn a_turn_a_confirmed_restart_ended_is_interrupted_not_failed() {
    let (events, state) = killed_turn(Some("update"));
    let failed = events.iter().find(|e| e["kind"] == "tool.failed").expect("the turn's failure is journaled");
    assert_eq!(failed["payload"]["error"], codevalanche_agent_runtime::runtime::restart_intent::restart_interruption_error("update"));
    assert_eq!(failed["payload"]["error"]["code"], "external_agent_interrupted_by_runtime_restart");
    assert!(events.iter().all(|e| e["kind"] != "run.failed"), "no run.failed after a confirmed restart");
    assert_ne!(state["status"], "failed");
    assert_eq!(state["toolCalls"][0]["status"], "needs_verification");
    // The service restart has its own words.
    let (events, _) = killed_turn(Some("service"));
    let failed = events.iter().find(|e| e["kind"] == "tool.failed").unwrap();
    assert!(failed["payload"]["error"]["message"].as_str().unwrap().starts_with("Codevalanche restarted its background service"));
}

#[test]
fn a_turn_that_fails_without_a_restart_still_fails_as_itself() {
    let (events, state) = killed_turn(None);
    let failed = events.iter().find(|e| e["kind"] == "tool.failed").unwrap();
    assert_eq!(failed["payload"]["error"]["code"], "claude_cli_external_agent_failed");
    assert!(events.iter().any(|e| e["kind"] == "run.failed"));
    assert_eq!(state["status"], "failed");
}

/// Sol 24 Nov 2026 (P10-P12): the turn asked the person a question, then its
/// harness ended before the answer (the app closed for an update, no restart
/// recorded). Without the question, `a_turn_that_fails_without_a_restart_still_fails_as_itself`.
fn killed_while_asking() -> (Vec<Value>, Value) {
    let (release, gate) = std::sync::mpsc::channel();
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(KilledActor(Arc::new(Mutex::new(Some(gate))))), false);
    rt.execute(&ctx, &run).unwrap();
    let started = std::time::Instant::now();
    let tool = loop {
        let events = rt.store.read_run(&run).unwrap();
        if let Some(tool) = events.iter().find(|e| e["kind"] == "tool.started").map(|e| e["payload"]["toolCallId"].clone()) {
            break tool;
        }
        assert!(started.elapsed().as_secs() < 10, "the harness turn never started");
        std::thread::sleep(std::time::Duration::from_millis(5));
    };
    let questions = json!([{"id":"question_1","prompt":"DA sau NU?","multiSelect":false,"allowOther":true,"options":[{"id":"option_1","label":"DA"},{"id":"option_2","label":"NU"}]}]);
    rt.store.append(&run, "user_question.requested", &json!({"requestId":"toolu_sol24n","toolCallId":tool,"providerId":"external-agent","questions":questions,"expiresAt":"2126-10-31T07:31:38.826Z"}), &ctx.now).unwrap();
    release.send(()).unwrap();
    wait_settled(&rt, &ctx, &run);
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    (rt.store.read_run(&run).unwrap(), state)
}

#[test]
fn a_turn_that_ends_while_its_question_waits_is_interrupted_and_keeps_the_question() {
    let (events, state) = killed_while_asking();
    let failed = events.iter().find(|e| e["kind"] == "tool.failed").expect("the turn's end is journaled");
    assert_eq!(failed["payload"]["error"], codevalanche_agent_runtime::runtime::restart_intent::waiting_person_interruption_error());
    assert!(events.iter().all(|e| e["kind"] != "run.failed"), "not a failure of the agent: no run.failed");
    assert_eq!(state["status"], "interrupted");
    assert_eq!(state["pendingUserQuestion"]["status"], "waiting", "the question stays open for the person's answer");
}

#[path = "support/agent_route_shapes.rs"]
mod agent_route_shapes;
#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;

#[test]
fn restart_intent_reports_a_count_and_withdrawal_has_no_count() {
    let (_temp, runtime, ctx, _, _) = execution_fixture(Arc::new(CompletedActor), false);
    let service = RunsService::new(runtime);
    let record = request("POST", BodyState::Json(json!({"reason":"update"})));
    let recorded = service.dispatch(&ctx, &record, &Lease).unwrap();
    assert_eq!(recorded.status, 200);
    let receipt = body(&recorded);
    let contract = agent_message_wire::contract();
    let schema = &contract["operations"]["runs.restartIntent"]["response"];
    agent_message_wire::assert_payload("record", schema, &receipt);
    assert_eq!(receipt["ok"], true);
    assert_eq!(receipt["runs"].as_u64(), Some(0));
    agent_route_shapes::check("POST", "restart-intent", recorded.status, &receipt);
    let mut list = receipt.clone();
    list["runs"] = json!([]);
    assert!(codevalanche_projects::studio::history::parse_schema(schema, &list).is_err());

    let deleted = service.dispatch(&ctx, &request("DELETE", BodyState::Absent), &Lease).unwrap();
    assert_eq!(deleted.status, 200);
    let withdrawn = body(&deleted);
    agent_message_wire::assert_payload(
        "withdraw", &contract["operations"]["runs.restartIntent.withdraw"]["response"], &withdrawn,
    );
    assert_eq!(withdrawn["ok"], true);
    assert!(withdrawn.get("runs").is_none());
    agent_route_shapes::check("DELETE", "restart-intent", deleted.status, &withdrawn);
    agent_message_wire::studio_peer("restart", &json!({"input": [receipt, withdrawn]}));
}
