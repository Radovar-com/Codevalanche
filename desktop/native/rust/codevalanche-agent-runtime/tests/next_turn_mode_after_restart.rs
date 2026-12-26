//! Codex keeps a running turn in its mode and takes a pick for the next one.
//! When a restart cuts that turn, the turn that resumes it IS the next one: the
//! pick is recorded for it, as a pick Claude Code took live is.
include!("support/run_runtime.rs");
#[path = "support/agent_route_shapes.rs"]
mod agent_route_shapes;
#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;
use codevalanche_agent_runtime::{
    actors::parked,
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    workspace::BodyState,
};

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct Alive;
impl parked::ProcessLiveness for Alive {
    fn alive(&self, _: u32) -> AgentResult<bool> {
        Ok(true)
    }
}
struct NoTrace;
impl parked::ParkedTrace for NoTrace {
    fn trace(&self, _: &str, _: &str, _: Value) {}
}
fn level(mode: &str) -> Value {
    json!({"contractId": "codex", "value": mode, "native": {"permissions": mode}})
}

#[test]
fn a_codex_pick_for_the_next_turn_is_recorded_for_the_turn_that_resumes_after_a_restart() {
    let (temp, rt, ctx, _, _) = execution_fixture(Arc::new(CompletedActor), false);
    parked::install_process_ledger(Arc::new(parked::NativeParkedLedger::new(temp.path().into(), 7, "this-process".into(),
        Arc::new(RealClock), Arc::new(Alive), Arc::new(NoTrace)).unwrap()));
    let ledger = parked::process_ledger().unwrap();
    let service = RunsService::new(rt.clone());
    let choice = json!({"connectionId": "fixture", "driverId": "codex", "modelId": "gpt-5", "harnessId": "codex"});
    let working = |name: &str, sent: &str| {
        let ctx = AgentContext { request_id: format!("request_{name}"), ..ctx.clone() };
        let run = rt.admit(&ctx, &json!({"action": "start_run", "serverRunId": format!("run_{name}"), "acceptedPrompt": "Work",
            "workspace": {"id": "workspace_fixture", "rootRef": format!("local:{}", temp.path().display()), "conversationId": format!("conversation_{name}")},
            "engine": {"selectedModelId": "codex:gpt-5", "source": "manual", "modelChoice": choice}})).unwrap().run_id;
        rt.request_tool(&ctx, &run, &json!({"capabilityId": "external_agent.run", "providerId": "external-agent", "toolInput": {
            "prompt": "Work", "displayPrompt": "Work", "modelChoice": choice, "nativePermission": level(sent)}})).unwrap();
        run
    };
    let pick = |run: &str, mode: &str| {
        let response = service.dispatch(&ctx, &AgentRequest {
            method: "POST".into(),
            path: format!("/api/codevalanche-desktop/agent/runs/{run}/permission-mode"),
            query: Default::default(),
            query_pairs: vec![],
            headers: Default::default(),
            body: BodyState::Json(json!({"id": "pick", "permission": level(mode)})),
            cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }, &Lease).unwrap();
        let answer = serde_json::from_slice::<Value>(&response.body).unwrap();
        agent_route_shapes::check("POST", "runs/:param/permission-mode", response.status, &answer);
        agent_message_wire::assert_payload(
            "permission", &agent_message_wire::contract()["operations"]["runs.permissionMode"]["response"], &answer,
        );
        agent_message_wire::studio_peer("screen", &json!({"runId":run, "input":[{
            "method":"POST", "path":format!("/api/codevalanche-desktop/agent/runs/{run}/permission-mode"),
            "status":response.status, "body":answer
        }]}));
        assert_eq!((&answer["ok"], &answer["applied"]), (&json!(true), &json!("next_turn")), "{answer}");
    };

    // Sent on Full, lowered while it works.
    let lowered = working("lowered", ":danger-full-access");
    pick(&lowered, ":read-only");
    assert_eq!(ledger.live_permission(&lowered).unwrap(), Some(level(":read-only")));
    // Put back on Full: the mode it was sent with again.
    pick(&lowered, ":danger-full-access");
    assert_eq!(ledger.live_permission(&lowered).unwrap(), Some(level(":danger-full-access")));
    // Full picked on a turn sent on Ask waits for the person's own next message.
    let raised = working("raised", ":workspace");
    pick(&raised, ":danger-full-access");
    assert_eq!(ledger.live_permission(&raised).unwrap(), Some(level(":workspace")));
}
