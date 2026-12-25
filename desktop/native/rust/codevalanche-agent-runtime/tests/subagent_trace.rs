//! Replays scripts/fn3/subagent-trace-oracle.mts: the exact `subagent.control`
//! line Node's `controlCodexCliSubagent` appends to `logs/run-trace.log`, and
//! that the POST `runs/[runId]/subagents` route appends it for a run without
//! a live control (`run_not_live`), but never for a refused body.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
#[path = "support/agent_route_shapes.rs"]
mod agent_route_shapes;
#[path = "support/agent_message_wire.rs"]
pub mod agent_message_wire;
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    run_trace,
    workspace::BodyState,
    AgentResult,
};
use serde_json::{json, Map, Value};
use std::{
    collections::BTreeMap,
    sync::{atomic::AtomicBool, Arc},
};
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/subagent-trace-node.json")).unwrap()
}
/// Node's ISO time, replaced as the oracle replaced it.
fn untimed(line: &str) -> String {
    let record: Value = serde_json::from_str(line).unwrap();
    let time = record["time"].as_str().unwrap();
    assert!(chrono::DateTime::parse_from_rfc3339(time).is_ok() && time.len() == 24 && time.ends_with('Z'), "{time}");
    line.replacen(time, "<time>", 1)
}

#[test]
fn subagents_route_traces_each_control_under_user_data() {
    let (_temp, runtime, ctx, run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let service = RunsService::new(runtime);
    let log = ctx.projects.profile_dir.join("logs").join("run-trace.log");
    let post = |body: Value| {
        let request = AgentRequest {
            method: "POST".into(),
            path: format!("/api/codevalanche-desktop/agent/runs/{run}/subagents"),
            query: BTreeMap::new(),
            query_pairs: vec![],
            headers: BTreeMap::new(),
            body: BodyState::Json(body),
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        service.dispatch(&ctx, &request, &Lease).expect("registered native run route")
    };
    let refused = post(json!({"action":"stop"}));
    assert_eq!(refused.status, 400);
    assert!(!log.exists(), "a refused body is not a control");
    let fixture = fixture();
    for id in ["not-live-stop", "not-live-message"] {
        let case = fixture["cases"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap();
        let _ = std::fs::remove_file(&log);
        let response = post(case["input"].clone());
        assert_eq!(response.status, 409);
        assert_eq!(serde_json::from_slice::<Value>(&response.body).unwrap(), json!({"ok":false,"error":"run_not_live"}));
        let body = serde_json::from_slice::<Value>(&response.body).unwrap();
        agent_route_shapes::check("POST", "runs/:param/subagents", response.status, &body);
        agent_message_wire::studio_peer("subagent", &json!({"runId":run, "input":{
            "request":case["input"],"body":body,"status":response.status
        }}));
        let written = std::fs::read_to_string(&log).unwrap();
        assert_eq!(written.lines().count(), 1);
        let expected = case["line"].as_str().unwrap().replace("\"runId\":\"run_a\"", &format!("\"runId\":\"{run}\""));
        assert_eq!(untimed(written.trim_end()), expected, "{id}");
    }
}
