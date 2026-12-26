//! Resolve the paths from the message contract, then exercise the admitted
//! service. Distinct refusals detect a swap even if all actions still use POST.
include!("support/run_runtime.rs");

use codevalanche_agent_runtime::{
    http::{routes::route_for, runs::service::RunsService, AgentRequest, RequestLease},
    workspace::BodyState,
};
use std::sync::atomic::AtomicBool;

struct ActionLease;

impl RequestLease for ActionLease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

#[test]
fn message_actions_reach_their_own_native_handler() {
    let contract: Value = serde_json::from_str(include_str!("../src/http/message_contract.json"))
        .expect("message contract");
    let (_temp, runtime, context, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let service = RunsService::new(runtime.clone());
    let before = runtime.store.head_sequence(&run).unwrap();
    let cases = [
        (
            "runs.approve",
            json!({"approvalId":"approval","scope":"unknown","grant":"deny"}),
            400,
            "native_approval_input_invalid",
        ),
        (
            "runs.question",
            json!({"id":"answer","requestId":"absent","elicitation":{"action":"decline"}}),
            409,
            "elicitation_closed",
        ),
        (
            "runs.cancel",
            json!({"id":"stop","pressedAt":"invalid"}),
            200,
            "stop_press_time_invalid",
        ),
    ];
    for (id, body, status, error) in cases {
        let operation = &contract["operations"][id];
        let pattern = operation["path"].as_str().expect(id);
        let path = pattern.replace("{runId}", &run);
        let route = route_for(&path).expect(id);
        assert_eq!(route.params.get("runId").copied(), Some(run.as_str()), "{id}");
        assert_eq!(route.definition.path, pattern.replace("{runId}", "[runId]"), "{id}");
        assert_eq!(operation["method"], "POST", "{id}");
        assert_eq!(operation["action"], "agent.run", "{id}");
        assert_eq!(route.definition.methods, &[("POST", "agent.run")], "{id}");
        let mut request = AgentRequest {
            method: operation["method"].as_str().expect(id).to_owned(),
            path: pattern.replace("{runId}", "%00"),
            query: Default::default(),
            query_pairs: vec![],
            headers: Default::default(),
            body: BodyState::Json(body),
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let invalid = service.dispatch(&context, &request, &ActionLease).expect(id);
        assert_eq!(invalid.status, 400, "{id}");
        let invalid_body: Value = serde_json::from_slice(&invalid.body).expect(id);
        assert_eq!(invalid_body, json!({"ok":false,"error":"run_id_invalid"}), "{id}");
        request.path = path;
        let response = service.dispatch(&context, &request, &ActionLease).expect(id);
        assert_eq!(response.status, status, "{id}");
        let value: Value = serde_json::from_slice(&response.body).expect(id);
        assert_eq!(value["ok"], false, "{id}");
        assert_eq!(value["error"], error, "{id}");
        for method in ["GET", "HEAD", "DELETE", "PATCH"] {
            request.method = method.to_owned();
            let refusal = service.dispatch(&context, &request, &ActionLease).expect(id);
            assert_eq!(refusal.status, 405, "{id} {method}");
            assert!(refusal.body.is_empty(), "{id} {method}");
        }
        request.method = "OPTIONS".to_owned();
        let options = service.dispatch(&context, &request, &ActionLease).expect(id);
        assert_eq!(options.status, 204, "{id}");
        assert_eq!(options.headers["allow"], "OPTIONS, POST", "{id}");
        assert_eq!(runtime.store.head_sequence(&run).unwrap(), before, "{id}");
    }
}
