//! Exercise the real run dispatch and receipt owner over a temporary journal.
#[path = "support/run_runtime.rs"]
pub mod runtime_fixture;

use codevalanche_agent_runtime::{
    http::{
        response::AgentResponse,
        runs::{command_receipts::{COMMAND_ID_HEADER, COMMAND_REPLAYED_HEADER}, service::RunsService},
        AgentRequest, RequestLease,
    },
    workspace::BodyState,
    AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::sync::{atomic::AtomicBool, Arc};

struct Lease(bool);

impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        if self.0 {
            Ok(())
        } else {
            Err(AgentError::new(403, "lease_refused", "lease_refused"))
        }
    }
}

fn request(run: &str, body: Value) -> AgentRequest {
    AgentRequest {
        method: "POST".into(),
        path: format!("/api/codevalanche-desktop/agent/runs/{run}/approve"),
        headers: Default::default(),
        query: Default::default(),
        query_pairs: vec![],
        body: BodyState::Json(body),
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}

fn refusal(reply: AgentResponse, status: u16) -> Value {
    assert_eq!(reply.status, status);
    let value: Value = serde_json::from_slice(&reply.body).unwrap();
    assert_eq!(value["ok"], false);
    assert!(value["error"].is_string());
    assert!(value.get("nextRunId").is_none());
    value
}

#[test]
fn running_lists_a_single_unknown_approval_without_deciding_it() {
    let (_temp, runtime, ctx, run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let events = runtime.store.read_run(&run).unwrap();
    let tool = &events.iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"];
    let event = runtime.store.append(&run, "approval.requested", &json!({
        "approvalId":"opaque_1", "scope":"future.permission", "boundary":"run",
        "toolCallId":tool["toolCallId"], "capabilityId":tool["capabilityId"],
        "providerId":tool["providerId"],
        "nativeRequest":{"harnessId":"codex","method":"fixture.request"}
    }), &runtime.clock.now()).unwrap();
    let before = runtime.store.read_run(&run).unwrap();
    let service = RunsService::new(runtime.clone());
    let list = AgentRequest {
        method: "GET".into(),
        path: "/api/codevalanche-desktop/agent/running".into(),
        headers: Default::default(),
        query: Default::default(),
        query_pairs: vec![],
        body: BodyState::Absent,
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let response = service.dispatch(&ctx, &list, &Lease(true)).unwrap();
    assert_eq!(response.status, 200);
    let snapshot: Value = serde_json::from_slice(&response.body).unwrap();
    let row = snapshot["runs"].as_array().unwrap().iter()
        .find(|row| row["runId"] == run.as_str()).expect("the conversation is listed");
    assert_eq!(row["workspaceId"], "workspace_fixture");
    assert_eq!(row["conversationId"], "conversation_fixture");
    assert_eq!(row["needsAttention"], "approval");
    assert_eq!(row["attentionId"], "opaque_1");
    assert!(row.get("attentionRevision").is_none());
    assert!(row.get("attentionCount").is_none());
    assert_eq!(runtime.store.read_run(&run).unwrap(), before);

    for (scope, error) in [
        ("future.permission", "native_approval_input_invalid"),
        ("remote.execute", "codevalanche_agent_approval_scope_mismatch"),
    ] {
        for grant in ["auto", "batch", "deny"] {
            let command = request(&run, json!({
                "approvalId":row["attentionId"], "scope":scope, "grant":grant,
                "expectedRequestRevision":event["seq"]
            }));
            let response = service.dispatch(&ctx, &command, &Lease(true)).unwrap();
            assert_eq!(refusal(response, 400)["error"], error);
            assert_eq!(runtime.store.read_run(&run).unwrap(), before);
        }
    }
}

#[test]
fn rejected_approval_commands_do_not_decide_a_request_or_change_the_journal() {
    let (_temp, runtime, ctx, run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let service = RunsService::new(runtime.clone());
    let events = runtime.store.read_run(&run).unwrap();
    let tool = &events.iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"];
    let event = runtime.store.append(&run, "approval.requested", &json!({
        "approvalId":"approval_1", "scope":"network", "boundary":"run",
        "toolCallId":tool["toolCallId"], "capabilityId":tool["capabilityId"],
        "providerId":tool["providerId"],
        "nativeRequest":{"harnessId":"codex","method":"fixture.request"}
    }), &runtime.clock.now()).unwrap();
    let before = runtime.store.read_run(&run).unwrap();
    let body = json!({"approvalId":"approval_1","scope":"network","grant":"deny",
        "expectedRequestRevision":event["seq"]});
    let post = |req: &AgentRequest| service.dispatch(&ctx, req, &Lease(true)).unwrap();

    let denied = service.dispatch(&ctx, &request(&run, body.clone()), &Lease(false)).unwrap();
    assert_eq!(refusal(denied, 500)["error"], "lease_refused");
    let invalid = request(&"a".repeat(513), body.clone());
    assert_eq!(refusal(post(&invalid), 400)["error"], "run_id_invalid");

    let mut missing = request(&run, Value::Null);
    missing.body = BodyState::Absent;
    assert_eq!(refusal(post(&missing), 400)["error"], "native_approval_input_invalid");
    for (field, bad, status, message) in [
        ("grant", json!("future"), 400, "native_approval_input_invalid"),
        ("scope", json!("future"), 400, "native_approval_input_invalid"),
        ("scope", json!("fs.write"), 400, "codevalanche_agent_approval_scope_mismatch"),
        ("approvalId", json!("missing"), 409, "codevalanche_agent_approval_not_pending"),
        ("expectedRequestEventRef", Value::Null, 409, "codevalanche_agent_approval_not_pending"),
        ("expectedRequestRevision", json!(0), 409, "codevalanche_agent_approval_not_pending"),
    ] {
        let mut malformed = body.clone();
        malformed[field] = bad;
        assert_eq!(refusal(post(&request(&run, malformed)), status)["error"], message);
    }

    let mut press = request(&run, body.clone());
    press.headers.insert(COMMAND_ID_HEADER.into(), "invalid id".into());
    assert_eq!(refusal(post(&press), 400)["error"], "command_id_invalid");
    press.headers.insert(COMMAND_ID_HEADER.into(), "cmd_fixture".into());
    let expired = refusal(post(&press), 409);
    assert_eq!(expired["code"], "native_approval_expired");
    let repeated = post(&press);
    assert_eq!(repeated.headers.get(COMMAND_REPLAYED_HEADER).map(String::as_str), Some("1"));
    assert_eq!(refusal(repeated, 409), expired);
    let mut changed = body;
    changed["reason"] = json!("different");
    press.body = BodyState::Json(changed);
    assert_eq!(refusal(post(&press), 409)["error"], "command_id_conflict");
    assert_eq!(runtime.store.read_run(&run).unwrap(), before);
}
