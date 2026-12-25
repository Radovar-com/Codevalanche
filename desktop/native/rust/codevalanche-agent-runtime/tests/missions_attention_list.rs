//! Exercise the real read-only approval vocabulary at the Missions list boundary.
use codevalanche_agent_runtime::http::runs::known_approval_scope;
use codevalanche_missions::{
    model::{Agent, AgentState, Lifecycle, Project},
    views,
};
use serde_json::{json, Value};

#[test]
fn the_attention_list_does_not_infer_a_scope_from_an_approval_id_or_command() {
    let project = Project {
        workspace_id: "ws".into(), tenant_id: "tenant".into(), owner_id: "owner".into(),
        coordinator_conversation_id: "coordinator".into(), lifecycle: Lifecycle::Active,
        model_id: None, settings: Default::default(), settings_revision: 1,
        autonomy: None, autonomy_revision: 0, data_policy: None, data_policy_revision: 0,
        coordinator_run_id: None, revision: 1, migrated_from: None, created_at_ms: 0, updated_at_ms: 0,
    };
    let agent = Agent {
        agent_id: "worker".into(), workspace_id: "ws".into(), conversation_id: "thread".into(),
        title: "Worker".into(), instructions: String::new(), state: AgentState::Waiting,
        run_id: Some("run".into()), worktree_path: None, waiting_reason: Some("approval".into()),
        last_answer: None, unread: true, restarts: 0, nudged_at_ms: None, observed_seq: 0,
        last_activity_at_ms: None, revision: 1, created_at_ms: 0, updated_at_ms: 0,
        requirement_rev: 1, expected: None,
    };
    let ask = |seq: u64, id: &str, scope: Value| json!({
        "kind":"approval.requested", "runId":"run", "seq":seq,
        "payload":{"approvalId":id, "scope":scope, "nativeRequest":{
            "harnessId":"claude-code", "method":"Bash", "commandPreview":"npm test", "cwd":"/w"
        }}
    });
    let events = [
        ask(3, "a", json!("network")),
        ask(4, "native_codex_fixture", json!("future.permission")),
        ask(5, "approval_remote_execute_1", Value::Null),
        ask(6, "c", json!("terminal.exec")),
    ];
    let state = json!({"pendingApprovalIds":["c","native_codex_fixture","approval_remote_execute_1","a"]});
    let redact = |text: &str| codevalanche_agent_process::redaction::provider(text);
    let strict = views::request_cards(&events, &state, "/w", &redact).unwrap();
    let rows = |_: &Agent| Some(views::attention_rows(&events, &state, "/w", &redact, &known_approval_scope));
    let agents = [agent];
    let view = views::attention_from_rows(&project, &agents, &|_| Some("posted".into()), &rows);
    let items = view["blocks"][0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 4);
    assert_eq!(items[0]["request"], strict[0].1);
    assert_eq!(items[0]["request"]["scope"], "network");
    assert_eq!(items[3]["request"], strict[3].1);
    assert_eq!(items[3]["request"]["scope"], "terminal.exec");
    for (index, seq) in [(1, 4), (2, 5)] {
        assert_eq!(items[index]["requestEventRef"], format!("native-request:run:{seq}"));
        assert!(items[index].get("request").is_none());
    }
    assert_eq!(views::request_cards(&events, &state, "/w", &redact), Some(strict));
    let hidden = views::attention_from_rows(&project, &agents, &|_| None, &rows);
    assert!(hidden["blocks"].as_array().unwrap().is_empty());
}
