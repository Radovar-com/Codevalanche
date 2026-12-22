//! Part c: the closed route table and body rebuilders (`policy.mjs`), ported
//! from desktop/bridge/__tests__ (bridge.test.mjs route-policy section,
//! companion-native-approval, companion-protocol-version, companion-run-recover,
//! companion-voice, companion-prompt-fidelity, shared-folder-project-id,
//! n10-v5-phone-browser-elicitation, companion-permissions-harness-mode,
//! run-events-paging query tests).

use codevalanche_phone_bridge::policy::bodies::*;
use codevalanche_phone_bridge::policy::js::{parse_json, to_json};
use codevalanche_phone_bridge::policy::*;
use serde_json::{json, Value};

fn p() -> Params {
    Params::default()
}
fn decision(word: &str) -> Params {
    Params { run_id: Some("run_1".into()), decision: Some(word.into()), ..Params::default() }
}
fn upstream(method: &str, path: &str) -> String {
    resolve_route(method, path).expect(path).upstream_path.unwrap_or_default()
}
fn status(method: &str, path: &str) -> u16 {
    resolve_route(method, path).err().map_or(200, |r| r.status)
}
fn reason(method: &str, path: &str) -> String {
    resolve_route(method, path).err().map(|r| r.reason).unwrap_or_default()
}
fn keys(value: &Value) -> Vec<String> {
    let mut keys: Vec<String> = value.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
    keys.sort();
    keys
}

// ── bridge.test.mjs: route policy ───────────────────────────────────────────

#[test]
fn the_known_routes_resolve_and_rebuild_their_upstream_path() {
    assert_eq!(upstream("GET", "/mirror/runs"), "/api/codevalanche-desktop/agent/runs");
    assert_eq!(upstream("GET", "/mirror/runs/run_42/events"), "/api/codevalanche-desktop/agent/runs/run_42/events");
    assert_eq!(upstream("GET", "/mirror/runs/run_42/stream"), "/api/codevalanche-desktop/agent/runs/run_42/events", "the stream tails the read-only events endpoint");
}

#[test]
fn an_unknown_path_is_a_404_not_a_passthrough() {
    for path in ["/api/codevalanche-desktop/agent/runs", "/anything", "/mirror", "/mirror/runs/a/b/c"] {
        assert_eq!(status("GET", path), 404, "{path}");
    }
}

#[test]
fn delete_the_line_every_write_verb_on_a_known_route_is_refused() {
    for method in ["POST", "PUT", "PATCH", "DELETE"] {
        assert_eq!(status(method, "/mirror/runs"), 405, "{method}");
    }
}

#[test]
fn delete_the_line_reads_are_get_only_and_writes_are_the_enumerated_companion_set() {
    let mut writes = Vec::new();
    for route in list_routes() {
        if route.kind == RouteKind::Bridge {
            continue;
        }
        if route.kind.is_write() {
            writes.push(route.id);
            assert_eq!(route.method, "POST", "{}", route.id);
            continue;
        }
        assert_eq!(route.method, "GET", "{}", route.id);
    }
    writes.sort();
    assert_eq!(
        writes,
        [
            "companion-admission-receipt", "companion-attachment", "companion-conversation-delete", "companion-conversation-update",
            "companion-goal-action", "companion-harness-command-expand", "companion-prompt-queue-intent", "companion-question",
            "companion-queued-steer", "companion-run-approval", "companion-run-cancel", "companion-run-permission-mode",
            "companion-run-recover", "companion-run-start", "companion-run-steer", "companion-voice",
        ]
    );
    let large: Vec<_> = list_routes().into_iter().filter(|r| r.kind == RouteKind::UpstreamWriteLarge).map(|r| r.id).collect();
    assert_eq!(large, ["companion-voice", "companion-attachment"]);
    assert!(!is_upstream_request_allowed("POST", "/api/codevalanche-desktop/agent/runs"));
    assert!(!is_upstream_request_allowed("DELETE", "/api/codevalanche-desktop/agent/runs"));
    assert!(is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/runs"));
}

#[test]
fn delete_the_line_the_upstream_read_guard_refuses_paths_outside_its_closed_set() {
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/config"));
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche/auth/session"));
    assert!(!is_upstream_request_allowed("GET", "/studio"));
    assert!(is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/companion"));
    assert!(is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/companion?view=placement"));
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/companion?view=all"));
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/companion?view=placement&x=1"));
    assert!(is_upstream_request_allowed("GET", "/api/codevalanche-desktop/models"));
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche-desktop/models/extra"));
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/companion/extra"));
}

#[test]
fn delete_the_line_the_upstream_write_guard_is_an_exact_enumeration() {
    let w = |path: &str| is_upstream_write_allowed("POST", path);
    assert!(w("/api/codevalanche-desktop/agent/runs"));
    assert!(!w("/api/codevalanche-desktop/agent/runs/run_1/external-diff"));
    assert!(!w("/api/codevalanche-desktop/agent/agentic-run"));
    assert!(!is_upstream_write_allowed("GET", "/api/codevalanche-desktop/agent/runs"));
    for verb in ["cancel", "question", "recover", "approve"] {
        assert!(w(&format!("/api/codevalanche-desktop/agent/runs/run_1/{verb}")), "{verb}");
    }
    assert!(!w("/api/codevalanche-desktop/agent/runs/run_1/recover/extra"));
    for path in [
        "/api/codevalanche/workspaces/ws_1/agent-loop/approvals",
        "/api/codevalanche/workspaces/ws_1/agent-loop/permissions",
        "/api/codevalanche/workspaces/ws_1/agent-loop/other",
        "/api/codevalanche/workspaces/ws_1/../secrets/agent-loop/permissions",
        "/api/codevalanche-desktop/agent/runs/run_1/reject",
        "/api/codevalanche-desktop/agent/runs/run_1/input",
        "/api/codevalanche-desktop/agent/runs/run_1/run",
        "/api/codevalanche-desktop/agent/mcp/tool",
        "/api/codevalanche-desktop/agent/runs/../config/external-diff",
    ] {
        assert!(!w(path), "{path}");
    }
}

#[test]
fn native_run_orchestration_has_a_separate_exact_path_set_that_is_never_phone_routable() {
    assert!(!is_upstream_write_allowed("POST", "/api/codevalanche-desktop/agent/runs/run_1/input"));
    for suffix in ["input", "run"] {
        assert!(is_companion_run_orchestration_write_allowed("POST", &format!("/api/codevalanche-desktop/agent/runs/run_1/{suffix}")));
    }
    for suffix in ["approve", "external-diff", "revert", "cancel"] {
        assert!(!is_companion_run_orchestration_write_allowed("POST", &format!("/api/codevalanche-desktop/agent/runs/run_1/{suffix}")));
    }
    assert!(!is_companion_run_orchestration_write_allowed("POST", "/api/codevalanche-desktop/agent/runs/../config/run"));
    assert!(!is_companion_run_orchestration_write_allowed("GET", "/api/codevalanche-desktop/agent/runs/run_1/run"));
}

#[test]
fn path_traversal_cannot_steer_the_bridge_at_another_endpoint() {
    for path in ["/mirror/runs/../../api/codevalanche-desktop/agent/config", "/mirror/runs/%2e%2e/%2e%2e/config", "/mirror/../mirror/runs", "/mirror\\..\\x"] {
        if let Ok(decision) = resolve_route("GET", path) {
            let upstream = decision.upstream_path.unwrap_or_default();
            assert!(upstream.starts_with("/api/codevalanche-desktop/agent/runs"), "{path} escaped: {upstream}");
        }
    }
}

#[test]
fn a_run_id_with_path_characters_is_refused_before_any_upstream_call() {
    let long = "x".repeat(129);
    for run in ["a/b", "a%2Fb", "..", "a b", long.as_str()] {
        assert!(resolve_route("GET", &format!("/mirror/runs/{run}/events")).is_err(), "{run}");
    }
}

#[test]
fn a_query_string_does_not_change_which_route_matches() {
    assert_eq!(upstream("GET", "/mirror/runs/run_1/stream?since=12"), "/api/codevalanche-desktop/agent/runs/run_1/events");
}

#[test]
fn companion_routes_resolve_and_the_approval_decision_segment_is_a_closed_set() {
    let start = resolve_route("POST", "/companion/runs").expect("start");
    assert_eq!(start.route.id, "companion-run-start");
    assert_eq!(start.upstream_path.as_deref(), Some("/api/codevalanche-desktop/agent/runs"));
    let allow = resolve_route("POST", "/companion/runs/run_1/approvals/allow-once").expect("allow");
    assert_eq!(allow.route.id, "companion-run-approval");
    assert_eq!(allow.upstream_path.as_deref(), Some("/api/codevalanche-desktop/agent/runs/run_1/approve"));
    for word in ["allow-session", "allow-always", "deny"] {
        assert!(resolve_route("POST", &format!("/companion/runs/run_1/approvals/{word}")).is_ok(), "{word}");
    }
    for word in ["approve", "reject", "allow_session", "ALLOW-ONCE"] {
        assert!(resolve_route("POST", &format!("/companion/runs/run_1/approvals/{word}")).is_err(), "{word}");
    }
    assert_eq!(status("GET", "/companion/runs"), 405);
    assert!(resolve_route("POST", "/companion/runs/a b/approvals/allow-once").is_err());
    assert!(resolve_route("POST", "/companion/runs//approvals/allow-once").is_err());
    assert!(resolve_route("POST", &format!("/companion/runs/{}/approvals/deny", "x".repeat(129))).is_err());
    assert_eq!(status("GET", "/companion/runs/run_1/approvals/allow-once"), 405);
}

#[test]
fn delete_the_line_run_start_carries_only_the_canonical_native_permission_identity() {
    let rebuilt = build_companion_run_start_body(
        &json!({
            "workspaceRoot": "C:\\ws\\demo", "prompt": "add a test", "modelId": "zai:glm-4.7",
            "nativePermission": { "contractId": "codex", "value": ":workspace" },
            "permissionSnapshot": [{ "scope": "fs.write", "grant": "always" }], "extraField": "smuggled", "displayPrompt": "spoofed",
        }),
        &p(),
    )
    .expect("valid");
    assert_eq!(keys(&rebuilt), ["conversationId", "modelId", "nativePermission", "prompt", "workspaceRoot"]);
    let start = build_companion_protocol_run_start_body(&rebuilt);
    assert_eq!(start["nativePermission"], json!({ "contractId": "codex", "value": ":workspace" }));
    assert!(start.get("permissionSnapshot").is_none());
    assert_eq!(start["acceptedPrompt"], "add a test");
    assert_eq!(start["workspace"], json!({ "id": null, "rootRef": "local:C:\\ws\\demo", "conversationId": null }));
    assert_eq!(start["engine"], json!({ "selectedModelId": "zai:glm-4.7", "source": "manual" }));
    assert!(start.get("permissionMode").is_none());
    assert_eq!(
        build_companion_external_agent_input_body(&rebuilt, "run_native")["toolInput"]["nativePermission"],
        json!({ "contractId": "codex", "value": ":workspace", "native": { "permissions": ":workspace" } })
    );
}

#[test]
fn the_external_agent_dispatch_body_names_the_one_door_and_nothing_the_phone_could_steer() {
    let body = build_companion_run_start_body(
        &json!({ "workspaceRoot": "C:\\ws\\demo", "prompt": "add a test", "modelId": "zai:glm-4.7", "reasoningEffort": "high", "attachmentBatchId": "batch_1", "attachmentIds": ["att_1"] }),
        &p(),
    )
    .expect("valid");
    let input = build_companion_external_agent_input_body(&body, "run_42");
    assert_eq!(input["capabilityId"], "external_agent.run");
    assert_eq!(input["providerId"], "external-agent");
    assert_eq!(input["toolCallId"], "companion_external_run_42");
    let tool = &input["toolInput"];
    assert_eq!(tool["prompt"], "add a test");
    assert_eq!(tool["workspaceRoot"], "C:\\ws\\demo");
    assert_eq!(tool["selectedModelId"], "zai:glm-4.7");
    assert_eq!(tool["reasoningEffort"], "high");
    for absent in ["agentCommand", "sandboxRoot", "worktreeId", "permissionMode"] {
        assert!(tool.get(absent).is_none(), "{absent}");
    }
    assert_eq!(tool["attachmentBatchId"], "batch_1");
    assert_eq!(tool["attachmentIds"], json!(["att_1"]));
}

#[test]
fn the_run_start_schema_validates_every_field_it_does_accept() {
    let r = |raw: Value| build_companion_run_start_body(&raw, &p()).err().unwrap_or_default();
    assert_eq!(r(Value::Null), "body_not_object");
    assert_eq!(r(json!({ "prompt": "x", "modelId": "m" })), "workspace_root_invalid");
    assert_eq!(r(json!({ "workspaceRoot": "C:\\ws", "modelId": "m" })), "prompt_required");
    assert_eq!(r(json!({ "workspaceRoot": "C:\\ws", "prompt": "x".repeat(80_001), "modelId": "m" })), "prompt_too_long");
    assert_eq!(r(json!({ "workspaceRoot": "C:\\ws", "prompt": "x", "modelId": "bad model id!" })), "model_id_invalid");
    assert_eq!(r(json!({ "workspaceRoot": "C:\\ws", "prompt": "x", "modelId": "m", "reasoningEffort": "EXTREME!" })), "reasoning_effort_invalid");
    let resume = build_companion_run_start_body(&json!({ "workspaceRoot": "C:\\ws", "resumeRunId": "run_9" }), &p()).expect("resume");
    assert_eq!(resume, json!({ "workspaceRoot": "C:\\ws", "resumeRunId": "run_9" }));
    assert_eq!(r(json!({ "workspaceRoot": "C:\\ws", "prompt": "x", "modelId": "m", "quotaCheckpointId": "chk_1" })), "quota_checkpoint_resume_retired");
    let optional = build_companion_run_start_body(
        &json!({ "workspaceRoot": "C:\\ws", "prompt": "x", "modelId": "claude:sonnet", "conversationId": "conv_1", "reasoningEffort": "high" }),
        &p(),
    )
    .expect("optional");
    assert_eq!(optional["conversationId"], "conv_1");
    assert_eq!(optional["reasoningEffort"], "high");
}

#[test]
fn lot_g_sec01_a_network_share_or_relative_root_is_refused() {
    for root in ["\\\\host\\share", "//host/share", "\\\\?\\C:\\x", "\\\\.\\pipe", "C:dir", "\\dir", "relative", ""] {
        let refused = build_companion_run_start_body(&json!({ "workspaceRoot": root, "prompt": "x", "modelId": "m" }), &p());
        assert_eq!(refused.err().as_deref(), Some("workspace_root_invalid"), "{root}");
    }
    for root in ["C:\\dir", "C:/dir", "/dir"] {
        assert!(is_companion_plain_local_workspace_root(root), "{root}");
    }
}

#[test]
fn the_attachment_route_resolves_and_rebuilds_only_the_stores_fields_and_the_project_id() {
    let route = resolve_route("POST", "/companion/attachments").expect("attachments");
    assert_eq!(route.route.kind, RouteKind::UpstreamWriteLarge);
    assert_eq!(route.upstream_path.as_deref(), Some("/api/codevalanche-desktop/agent/chat-attachments"));
    let body = build_companion_attachment_body(
        &json!({ "workspaceRoot": "C:\\ws", "batchId": "batch_1", "fileName": "a.png", "mimeType": "image/png", "contentBase64": "aGVsbG8=", "workspaceId": "cws_1", "path": "C:\\other" }),
        &p(),
    )
    .expect("valid");
    assert_eq!(keys(&body), ["batchId", "contentBase64", "fileName", "mimeType", "workspaceId", "workspaceRoot"]);
    let refused = |raw: Value| build_companion_attachment_body(&raw, &p()).err().unwrap_or_default();
    assert_eq!(refused(json!({ "workspaceRoot": "C:\\ws", "batchId": "a/b", "fileName": "a", "mimeType": "m", "contentBase64": "x" })), "batch_id_invalid");
    assert_eq!(refused(json!({ "workspaceRoot": "C:\\ws", "batchId": "b", "fileName": "", "mimeType": "m", "contentBase64": "x" })), "file_name_invalid");
    assert_eq!(refused(json!({ "workspaceRoot": "C:\\ws", "batchId": "b", "fileName": "a", "mimeType": "", "contentBase64": "x" })), "mime_type_invalid");
    assert_eq!(refused(json!({ "workspaceRoot": "C:\\ws", "batchId": "b", "fileName": "a", "mimeType": "m", "contentBase64": "" })), "content_required");
}

#[test]
fn a_run_start_may_reference_uploaded_attachments_by_id_but_never_carry_bytes() {
    let base = json!({ "workspaceRoot": "C:\\ws", "prompt": "x", "modelId": "m" });
    let with = |extra: Value| {
        let mut raw = base.clone();
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            raw[k] = v;
        }
        build_companion_run_start_body(&raw, &p())
    };
    assert!(with(json!({ "attachmentBatchId": "b1", "attachmentIds": ["a1", "a2"] })).is_ok());
    assert_eq!(with(json!({ "attachmentIds": ["a1"] })).err().as_deref(), Some("batch_id_invalid"));
    assert_eq!(with(json!({ "attachmentBatchId": "b1" })).err().as_deref(), Some("attachment_ids_invalid"));
    assert_eq!(with(json!({ "attachmentBatchId": "b1", "attachmentIds": vec!["x"; 9] })).err().as_deref(), Some("attachment_ids_over_limit"));
    assert_eq!(with(json!({ "attachmentBatchId": "b1", "attachmentIds": [{ "bytes": "AAAA" }] })).err().as_deref(), Some("attachment_id_invalid"));
}

#[test]
fn delete_the_line_the_large_body_cap_belongs_to_the_attachment_route_alone() {
    let cap = |id: &str| route_by_id(id).expect(id).body_cap();
    assert_eq!(cap("companion-attachment"), 14 * 1024 * 1024);
    assert_eq!(cap("companion-voice"), 2 * 1024 * 1024);
    assert_eq!(cap("companion-run-start"), COMPANION_PROMPT_BODY_BYTES);
    assert_eq!(cap("companion-run-steer"), COMPANION_PROMPT_BODY_BYTES);
    assert_eq!(cap("companion-prompt-queue-intent"), COMPANION_QUEUE_INTENT_BODY_BYTES);
    assert_eq!(cap("companion-run-cancel"), 96 * 1024);
    assert_eq!(cap("companion-run-approval"), 96 * 1024);
}

#[test]
fn model_choice_on_a_run_start_closed_fields_travel_everything_else_refuses_by_name() {
    let start = |choice: Value| build_companion_run_start_body(&json!({ "workspaceRoot": "C:\\ws", "prompt": "x", "modelId": "m", "modelChoice": choice }), &p());
    let ok = start(json!({ "connectionId": "acct@1", "driverId": "codex", "modelId": "codex:gpt", "harnessId": "codex", "harnessConnectionId": "h1" })).expect("valid");
    assert_eq!(ok["modelChoice"], json!({ "connectionId": "acct@1", "driverId": "codex", "modelId": "codex:gpt", "harnessId": "codex", "harnessConnectionId": "h1" }));
    let engine = build_companion_protocol_run_start_body(&ok);
    assert_eq!(engine["engine"]["modelChoice"]["connectionId"], "acct@1");
    assert_eq!(build_companion_external_agent_input_body(&ok, "r")["toolInput"]["modelChoice"]["harnessId"], "codex");
    assert!(start(Value::Null).expect("absent").get("modelChoice").is_none());
    let cases = [
        (json!("x"), "model_choice_invalid"),
        (json!([]), "model_choice_invalid"),
        (json!({ "connectionId": "c", "driverId": "d", "modelId": "m", "options": {} }), "model_choice_unknown_field"),
        (json!({ "driverId": "d", "modelId": "m" }), "model_choice_connection_invalid"),
        (json!({ "connectionId": "c", "driverId": "D!", "modelId": "m" }), "model_choice_driver_invalid"),
        (json!({ "connectionId": "c", "driverId": "d", "modelId": "a b" }), "model_choice_model_invalid"),
        (json!({ "connectionId": "c", "driverId": "d", "modelId": "m", "harnessId": "invented" }), "model_choice_harness_invalid"),
        (json!({ "connectionId": "c", "driverId": "d", "modelId": "m", "harnessConnectionId": " " }), "model_choice_harness_connection_invalid"),
    ];
    for (choice, expected) in cases {
        assert_eq!(start(choice.clone()).err().as_deref(), Some(expected), "{choice}");
    }
}

#[test]
fn cancel_and_question_bodies_are_schema_rebuilds_never_passthrough() {
    assert_eq!(build_companion_run_cancel_body(&json!({ "autoCancelIfSafe": true, "reason": " stop ", "x": 1 }), &p()).expect("cancel"), json!({ "autoCancelIfSafe": true, "reason": "stop" }));
    assert_eq!(build_companion_run_cancel_body(&json!({ "autoCancelIfSafe": "yes" }), &p()).expect("cancel"), json!({ "autoCancelIfSafe": false }));
    assert_eq!(build_companion_run_cancel_body(&json!({ "reason": "x".repeat(501) }), &p()).err().as_deref(), Some("cancel_reason_too_long"));
    let q = |raw: Value| build_companion_question_answer_body(&raw, &p());
    assert_eq!(q(json!({ "requestId": "req_1", "answers": { "q1": { "selectedOptionIds": ["o1"], "freeText": "t", "extra": 1 } } })).expect("q"), json!({ "requestId": "req_1", "answers": { "q1": { "selectedOptionIds": ["o1"], "freeText": "t" } } }));
    assert_eq!(q(json!({ "requestId": "a/b", "answers": {} })).err().as_deref(), Some("question_request_id_invalid"));
    assert_eq!(q(json!({ "requestId": "r", "answers": { "a b": { "freeText": "t" } } })).err().as_deref(), Some("question_id_invalid"));
    assert_eq!(q(json!({ "requestId": "r", "answers": { "q": {} } })).err().as_deref(), Some("question_answer_invalid"));
    assert_eq!(q(json!({ "requestId": "r", "answers": { "q": { "freeText": "x".repeat(4001) } } })).err().as_deref(), Some("question_answer_invalid"));
}

// ── companion-native-approval / companion-protocol-version ───────────────────

#[test]
fn delete_the_line_the_grant_comes_from_the_path_never_the_body() {
    let allow = build_companion_native_approval_body(&json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "decision": "deny", "grant": "batch", "smuggled": 1 }), &decision("allow-once")).expect("allow");
    assert_eq!(allow, json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "grant": "auto" }));
    let deny = build_companion_native_approval_body(&json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "decision": "allow-once", "grant": "auto" }), &decision("deny")).expect("deny");
    assert_eq!(deny, json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "grant": "deny" }));
}

#[test]
fn only_the_session_path_words_carry_a_session_grant() {
    for word in ["allow-always", "allow-session"] {
        let rebuilt = build_companion_native_approval_body(&json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "grant": "auto" }), &decision(word));
        assert_eq!(rebuilt.expect(word), json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "grant": "batch" }));
    }
    for word in ["allow-once", "deny"] {
        let rebuilt = build_companion_native_approval_body(&json!({ "approvalId": "ap_native_1", "scope": "terminal.exec" }), &decision(word)).expect(word);
        assert_ne!(rebuilt["grant"], "batch");
        assert_eq!(keys(&rebuilt), ["approvalId", "grant", "scope"]);
    }
}

#[test]
fn an_unknown_decision_param_is_refused_rather_than_defaulted() {
    for word in ["batch", "allow_session", "approve", ""] {
        let rebuilt = build_companion_native_approval_body(&json!({ "approvalId": "ap_native_1", "scope": "terminal.exec" }), &decision(word));
        assert_eq!(rebuilt.err().as_deref(), Some("approval_decision_invalid"), "{word}");
    }
    let none = Params { run_id: Some("run_1".into()), ..Params::default() };
    assert_eq!(build_companion_native_approval_body(&json!({ "approvalId": "a", "scope": "network" }), &none).err().as_deref(), Some("approval_decision_invalid"));
}

#[test]
fn the_approval_id_is_validated_and_the_phone_cannot_omit_it() {
    for raw in [json!({ "scope": "terminal.exec" }), json!({ "approvalId": "a/b", "scope": "terminal.exec" }), json!({ "approvalId": "   ", "scope": "terminal.exec" }), json!({ "approvalId": "x".repeat(161), "scope": "terminal.exec" })] {
        assert_eq!(build_companion_native_approval_body(&raw, &decision("deny")).err().as_deref(), Some("approval_id_invalid"), "{raw}");
    }
    assert_eq!(build_companion_native_approval_body(&json!({ "approvalId": "a", "scope": "fs.read" }), &decision("deny")).err().as_deref(), Some("approval_scope_invalid"));
}

#[test]
fn a_non_object_body_is_refused_before_any_field_is_read() {
    for raw in [Value::Null, json!("string"), json!(7), json!([])] {
        assert_eq!(build_companion_native_approval_body(&raw, &decision("allow-once")).err().as_deref(), Some("body_not_object"));
    }
}

#[test]
fn b13_the_request_occurrence_the_phone_answered_travels() {
    let occurrence = json!({ "expectedRequestEventRef": "native-request:run_1:4", "expectedRequestRevision": 4 });
    let with = |extra: &Value, base: Value| {
        let mut raw = base;
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            raw[k] = v;
        }
        raw
    };
    assert_eq!(
        build_companion_native_approval_body(&with(&occurrence, json!({ "approvalId": "ap_native_1", "scope": "terminal.exec" })), &decision("deny")).expect("ok"),
        json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "grant": "deny", "expectedRequestEventRef": "native-request:run_1:4", "expectedRequestRevision": 4 })
    );
    let projects = format!("projects-native:run_1:0:{}", "a".repeat(64));
    assert_eq!(
        build_companion_native_approval_body(&json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "expectedRequestEventRef": projects, "expectedRequestRevision": 0 }), &decision("allow-once")).expect("ok"),
        json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "grant": "auto", "expectedRequestEventRef": projects, "expectedRequestRevision": 0 })
    );
    assert_eq!(
        build_companion_question_answer_body(&with(&occurrence, json!({ "requestId": "req_q1", "answers": { "q1": { "freeText": "yes" } } })), &p()).expect("ok"),
        json!({ "requestId": "req_q1", "answers": { "q1": { "freeText": "yes" } }, "expectedRequestEventRef": "native-request:run_1:4", "expectedRequestRevision": 4 })
    );
    let bad = [(json!(7), json!("4")), (json!("a b"), json!(-1)), (json!("x".repeat(257)), json!(1.5)), (Value::Null, json!(9_007_199_254_740_992u64)), (json!(["native-request:run_1:4"]), json!(1e300))];
    for (reference, revision) in bad {
        let raw = json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "expectedRequestEventRef": reference, "expectedRequestRevision": revision });
        assert_eq!(build_companion_native_approval_body(&raw, &decision("allow-once")).expect("ok"), json!({ "approvalId": "ap_native_1", "scope": "terminal.exec", "grant": "auto" }));
        let question = json!({ "requestId": "req_q1", "answers": { "q1": { "freeText": "yes" } }, "expectedRequestEventRef": reference, "expectedRequestRevision": revision });
        assert_eq!(build_companion_question_answer_body(&question, &p()).expect("ok"), json!({ "requestId": "req_q1", "answers": { "q1": { "freeText": "yes" } } }));
    }
}

#[test]
fn the_bridge_states_a_protocol_version() {
    assert_eq!(COMPANION_BRIDGE_PROTOCOL_VERSION, 1);
    let contract = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../bridge/companionProtocol.contract.json")).expect("contract");
    let contract = parse_json(contract.as_bytes()).expect("json");
    assert_eq!(contract, dispatch::default_companion_protocol(), "the embedded contract is the cross-repository one");
}

#[test]
fn a_future_protocol_version_is_refused_and_the_version_never_travels() {
    let approve = |raw: Value, word: &str| build_companion_native_approval_body(&raw, &decision(word));
    assert_eq!(approve(json!({ "approvalId": "appr_1", "scope": "fs.write", "grant": "batch", "decision": "deny" }), "allow-once").expect("ok"), json!({ "approvalId": "appr_1", "scope": "fs.write", "grant": "auto" }));
    assert_eq!(approve(json!({ "approvalId": "appr_1", "scope": "fs.write", "protocolVersion": 1 }), "allow-once").expect("ok"), json!({ "approvalId": "appr_1", "scope": "fs.write", "grant": "auto" }));
    assert!(approve(json!({ "approvalId": "appr_1", "scope": "fs.write", "protocolVersion": 2 }), "allow-once").err().unwrap_or_default().starts_with("protocol_version_unsupported"));
    assert_eq!(approve(json!({ "approvalId": "appr_1", "scope": "terminal.exec" }), "deny").expect("ok")["grant"], "deny");
    assert_eq!(approve(json!({ "approvalId": "appr_1", "scope": "network", "protocolVersion": 99 }), "deny").err().as_deref(), Some("protocol_version_unsupported:99>1"));
    assert_eq!(approve(json!({ "approvalId": "appr_1", "scope": "network", "protocolVersion": 0 }), "deny").err().as_deref(), Some("protocol_version_invalid"));
    assert_eq!(build_companion_run_cancel_body(&json!({ "autoCancelIfSafe": true, "somethingNew": 1 }), &p()).expect("ok"), json!({ "autoCancelIfSafe": true }));
}

// ── companion-run-recover ────────────────────────────────────────────────────

#[test]
fn the_recover_route_keeps_the_run_identity_in_the_path_and_rebuilds_only_the_decision() {
    let route = resolve_route("POST", "/companion/runs/run_1/recover").expect("recover");
    assert_eq!(route.route.id, "companion-run-recover");
    assert_eq!(route.route.kind, RouteKind::UpstreamWrite);
    assert_eq!(route.upstream_path.as_deref(), Some("/api/codevalanche-desktop/agent/runs/run_1/recover"));
    assert!(is_upstream_write_allowed("POST", "/api/codevalanche-desktop/agent/runs/run_1/recover"));
    assert_eq!(status("GET", "/companion/runs/run_1/recover"), 405);
    assert_eq!(reason("POST", "/companion/runs/run.1/recover"), "run_id_invalid");
    assert_eq!(status("POST", "/companion/runs/run_1/recover/extra"), 404);
    let r = |raw: Value| build_companion_run_recover_body(&raw, &p());
    assert_eq!(r(json!({ "decision": "continue", "runId": "run_other", "handoffRunId": "run_other", "id": "req", "prompt": "x", "protocolVersion": 1 })).expect("ok"), json!({ "decision": "continue" }));
    for value in ["continue", "verify", "repeat", "stop"] {
        assert_eq!(r(json!({ "decision": value })).expect(value), json!({ "decision": value }));
    }
    for value in [json!("resume"), json!("retry"), json!("allow-once"), json!(""), json!("STOP"), Value::Null, json!(1)] {
        assert_eq!(r(json!({ "decision": value })).err().as_deref(), Some("recovery_decision_invalid"), "{value}");
    }
    assert_eq!(r(json!({})).err().as_deref(), Some("recovery_decision_invalid"));
    assert_eq!(r(json!([])).err().as_deref(), Some("body_not_object"));
    assert_eq!(r(json!({ "decision": "stop", "protocolVersion": 2 })).err().as_deref(), Some("protocol_version_unsupported:2>1"));
    assert_eq!(r(json!({ "decision": "continue", "displayPrompt": "  Continuă de unde ai rămas.  " })).expect("ok"), json!({ "decision": "continue", "displayPrompt": "Continuă de unde ai rămas." }));
    assert_eq!(r(json!({ "decision": "continue", "displayPrompt": null })).expect("ok"), json!({ "decision": "continue" }));
    for display in [json!("x".repeat(201)), json!("line\nbreak"), json!("   "), json!(42)] {
        assert_eq!(r(json!({ "decision": "continue", "displayPrompt": display })).err().as_deref(), Some("recovery_display_prompt_invalid"));
    }
}

// ── companion-voice ──────────────────────────────────────────────────────────

#[test]
fn phone_voice_uses_one_bounded_signed_route_and_cannot_redirect_transcription() {
    let route = resolve_route("POST", "/companion/voice/transcribe").expect("voice");
    assert_eq!(route.upstream_path.as_deref(), Some("/api/codevalanche-desktop/voice/transcribe"));
    assert!(is_upstream_write_allowed("POST", "/api/codevalanche-desktop/voice/transcribe"));
    let body = route.route.body.expect("builder");
    assert_eq!(body(&json!({ "action": "probe", "preference": "local", "modelId": "claude:sonnet", "url": "https://untrusted.invalid" }), &p()).expect("probe"), json!({ "action": "probe", "preference": "local", "modelId": "claude:sonnet" }));
    assert!(body(&json!({ "action": "transcribe", "preference": "local", "modelId": "model", "durationMs": 31000, "contentBase64": "YQ==" }), &p()).is_err());
    assert!(body(&json!({ "action": "probe", "preference": "invented", "modelId": "model" }), &p()).is_err());
    assert_eq!(body(&json!({ "action": "transcribe", "preference": "auto", "modelId": "m", "durationMs": 1500, "contentBase64": "YQ==" }), &p()).expect("ok")["durationMs"], 1500);
    assert_eq!(body(&json!({ "action": "transcribe", "preference": "auto", "modelId": "m", "durationMs": 1500, "contentBase64": "Y Q" }), &p()).err().as_deref(), Some("voice_audio_invalid"));
}

// ── companion-prompt-fidelity ────────────────────────────────────────────────

#[test]
fn companion_start_preserves_whitespace_crlf_combining_unicode_and_utf16_in_both_pc_bodies() {
    // The phone sends JSON; `\ud800` and `\udfff` are lone surrogates JSON.parse accepts.
    let wire = r#"{"workspaceRoot":"D:/synthetic-project","modelId":"actual_model","conversationId":"thread_real","prompt":" \t\r\nExact î\u0301 🧊 payload\r\n\ud800literal\udfff\r\n\t "}"#;
    let raw = parse_json(wire.as_bytes()).expect("JSON.parse accepts lone surrogates");
    let body = build_companion_run_start_body(&raw, &p()).expect("valid");
    let start = build_companion_protocol_run_start_body(&body);
    let tool = build_companion_external_agent_input_body(&body, "run_real");
    let expected = r#"" \t\r\nExact î́ 🧊 payload\r\n\ud800literal\udfff\r\n\t ""#;
    assert_eq!(to_json(&start["acceptedPrompt"]), expected);
    assert_eq!(to_json(&tool["toolInput"]["prompt"]), expected);
    assert_eq!(to_json(&tool["toolInput"]["displayPrompt"]), expected);
}

#[test]
fn blank_only_prompts_remain_refused_and_whitespace_cannot_bypass_the_length() {
    let request = |prompt: &str| build_companion_run_start_body(&json!({ "workspaceRoot": "D:/synthetic-project", "modelId": "actual_model", "conversationId": "thread_real", "prompt": prompt }), &p());
    for prompt in ["", " ", "\t\r\n"] {
        assert_eq!(request(prompt).err().as_deref(), Some("prompt_required"));
    }
    assert_eq!(request(&format!("{}x", " ".repeat(80_000))).err().as_deref(), Some("prompt_too_long"));
    // 80 000 UTF-16 units: 40 000 astral characters fit, one more does not.
    assert!(request(&"😀".repeat(40_000)).is_ok());
    assert_eq!(request(&format!("{}x", "😀".repeat(40_000))).err().as_deref(), Some("prompt_too_long"));
}

// ── shared-folder-project-id ─────────────────────────────────────────────────

#[test]
fn a_phone_run_start_names_its_project_and_only_a_valid_id_travels() {
    let start = |id: Option<Value>| {
        let mut raw = json!({ "workspaceRoot": "C:\\ws\\demo", "prompt": "hi", "modelId": "zai:glm-4.7" });
        if let Some(id) = id {
            raw["workspaceId"] = id;
        }
        build_companion_run_start_body(&raw, &p())
    };
    let built = start(Some(json!("cws_travel_west"))).expect("ok");
    assert_eq!(built["workspaceId"], "cws_travel_west");
    assert_eq!(build_companion_protocol_run_start_body(&built)["workspace"]["id"], "cws_travel_west");
    let without = start(None).expect("ok");
    assert!(without.get("workspaceId").is_none());
    assert_eq!(build_companion_protocol_run_start_body(&without)["workspace"]["id"], Value::Null);
    for bad in [json!("../x"), json!(""), json!(42), json!("a b")] {
        assert_eq!(start(Some(bad.clone())).err().as_deref(), Some("workspace_id_invalid"), "{bad}");
    }
}

#[test]
fn the_admission_receipt_asks_in_the_project_the_start_was_made_in() {
    let route = resolve_route("POST", "/companion/admissions/receipt").expect("receipt");
    let body = route.route.body.expect("builder");
    let scope = json!({ "admissionKey": "adm_fixture", "workspaceRoot": "C:\\ws\\demo", "conversationId": null });
    let mut named = scope.clone();
    named["workspaceId"] = json!("cws_travel_west");
    assert_eq!(body(&named, &p()).expect("ok"), named);
    assert_eq!(body(&scope, &p()).expect("ok"), scope);
    named["workspaceId"] = json!("../x");
    assert_eq!(body(&named, &p()).err().as_deref(), Some("admission_scope_invalid"));
    assert_eq!(body(&json!({ "admissionKey": "adm", "workspaceRoot": "C:\\ws" }), &p()).err().as_deref(), Some("admission_scope_invalid"), "conversationId is required (null or an id)");
}

#[test]
fn a_phone_attachment_is_uploaded_into_the_project_it_names() {
    let upload = json!({ "workspaceRoot": "C:\\ws\\demo", "batchId": "batch_1", "fileName": "a.png", "mimeType": "image/png", "contentBase64": "aGVsbG8=" });
    let mut named = upload.clone();
    named["workspaceId"] = json!("cws_travel_west");
    assert_eq!(build_companion_attachment_body(&named, &p()).expect("ok")["workspaceId"], "cws_travel_west");
    assert!(build_companion_attachment_body(&upload, &p()).expect("ok").get("workspaceId").is_none());
    named["workspaceId"] = json!("a b");
    assert_eq!(build_companion_attachment_body(&named, &p()).err().as_deref(), Some("workspace_id_invalid"));
}

// ── n10-v5-phone-browser-elicitation ─────────────────────────────────────────

#[test]
fn the_phones_answer_to_an_mcp_form_is_rebuilt_to_exactly_what_the_runtime_reads() {
    let form = |elicitation: Value, extra: Value| {
        let mut raw = json!({ "requestId": "codex_elicitation_12", "elicitation": elicitation });
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            raw[k] = v;
        }
        build_companion_question_answer_body(&raw, &p())
    };
    assert_eq!(
        form(json!({ "action": "accept", "content": { "repo": "creator", "count": 1, "private": true }, "junk": 1 }), json!({})).expect("ok"),
        json!({ "requestId": "codex_elicitation_12", "elicitation": { "action": "accept", "content": { "repo": "creator", "count": 1, "private": true } } })
    );
    assert_eq!(form(json!({ "action": "decline" }), json!({})).expect("ok"), json!({ "requestId": "codex_elicitation_12", "elicitation": { "action": "decline" } }));
    assert_eq!(form(json!({ "action": "cancel", "content": null }), json!({})).expect("ok"), json!({ "requestId": "codex_elicitation_12", "elicitation": { "action": "cancel" } }));
    assert_eq!(
        form(json!({ "action": "accept" }), json!({ "expectedRequestEventRef": "native-request:run_a:9", "expectedRequestRevision": 9 })).expect("ok"),
        json!({ "requestId": "codex_elicitation_12", "elicitation": { "action": "accept" }, "expectedRequestEventRef": "native-request:run_a:9", "expectedRequestRevision": 9 })
    );
    let many: serde_json::Map<String, Value> = (0..21).map(|i| (format!("f{i}"), json!(1))).collect();
    let refused = [
        (json!({ "action": "approve" }), json!({})),
        (json!({ "action": "accept", "content": [1] }), json!({})),
        (json!({ "action": "accept", "content": { "nested": { "deep": 1 } } }), json!({})),
        (json!({ "action": "accept", "content": { "list": ["a"] } }), json!({})),
        (json!({ "action": "accept", "content": { "long": "x".repeat(16_001) } }), json!({})),
        (json!({ "action": "accept", "content": Value::Object(many) }), json!({})),
        (json!({ "action": "accept", "content": Value::Object([("x".repeat(201), json!(1))].into_iter().collect()) }), json!({})),
        (json!("accept"), json!({})),
        (json!({ "action": "accept" }), json!({ "answers": { "q1": { "freeText": "both" } } })),
    ];
    for (elicitation, extra) in refused {
        assert_eq!(form(elicitation.clone(), extra).err().as_deref(), Some("elicitation_answer_invalid"), "{elicitation}");
    }
}

#[test]
fn a_question_answer_is_checked_exactly_as_before() {
    let q = |raw: Value| build_companion_question_answer_body(&raw, &p());
    assert_eq!(q(json!({ "requestId": "req_q1" })).err().as_deref(), Some("question_answers_invalid"));
    assert_eq!(q(json!({ "requestId": "req_q1", "answers": {} })).err().as_deref(), Some("question_answers_invalid"));
    assert_eq!(q(json!({ "requestId": "req_q1", "answers": { "q1": { "freeText": "t" } } })).expect("ok"), json!({ "requestId": "req_q1", "answers": { "q1": { "freeText": "t" } } }));
}

#[test]
fn an_empty_field_is_left_out_and_text_is_bounded_in_characters() {
    let form = |content: Value| build_companion_question_answer_body(&json!({ "requestId": "codex_elicitation_12", "elicitation": { "action": "accept", "content": content } }), &p());
    assert_eq!(form(json!({ "repo": "creator", "note": null })).expect("ok")["elicitation"], json!({ "action": "accept", "content": { "repo": "creator" } }));
    assert!(form(json!({ "note": "😀".repeat(16_000) })).is_ok(), "16000 characters, 32000 UTF-16 units");
    assert_eq!(form(json!({ "note": "😀".repeat(16_001) })).err().as_deref(), Some("elicitation_answer_invalid"));
}

// ── companion-permissions-harness-mode ───────────────────────────────────────

const SCOPE: &str = "workspaceRoot=C%3A%2Fws&modelId=codex%3Am&harnessId=codex&connectionId=account";
const HARNESS_PATH: &str = "/companion/permissions/harness-mode";

#[test]
fn the_harness_mode_route_takes_exactly_the_four_scope_keys_and_asks_the_desktop_for_that_part() {
    let expected = format!("/api/codevalanche-desktop/permissions?{SCOPE}&part=harness-mode");
    let decision = resolve_route("GET", &format!("{HARNESS_PATH}?{SCOPE}")).expect("ok");
    assert_eq!(decision.route.id, "companion-permissions-harness-mode");
    assert_eq!(decision.route.auth, RouteAuth::DeviceSignature);
    assert_eq!(decision.upstream_path.as_deref(), Some(expected.as_str()));
    assert!(is_upstream_request_allowed("GET", &expected));
    assert_eq!(upstream("GET", &format!("{HARNESS_PATH}?connectionId=account&harnessId=codex&modelId=codex%3Am&workspaceRoot=C%3A%2Fws")), expected);
    assert!(list_routes().contains(&RouteSummary { id: "companion-permissions-harness-mode", kind: RouteKind::Upstream, method: "GET", auth: RouteAuth::DeviceSignature }));
    assert_eq!(status("POST", &format!("{HARNESS_PATH}?{SCOPE}")), 405);
    assert_eq!(status("GET", &format!("{HARNESS_PATH}/x?{SCOPE}")), 404);
}

#[test]
fn the_harness_mode_route_refuses_any_other_key_a_part_a_repeat_a_gap_or_a_bad_value() {
    let refused = [
        format!("{SCOPE}&evil=1"),
        format!("{SCOPE}&part=harness-mode"),
        format!("{SCOPE}&part=profiles"),
        format!("{SCOPE}&boot=1"),
        format!("{SCOPE}&workspaceId=bad%20id"),
        format!("{SCOPE}&workspaceId=ws_a&workspaceId=ws_b"),
        format!("{SCOPE}&connectionId=other"),
        "workspaceRoot=C%3A%2Fws&modelId=codex%3Am&harnessId=codex".to_owned(),
        "workspaceRoot=%2F%2Fserver%2Fshare&modelId=codex%3Am&harnessId=codex&connectionId=account".to_owned(),
        "workspaceRoot=C%3A%2Fws&modelId=codex%3Am&harnessId=grok&connectionId=account".to_owned(),
        "workspaceRoot=C%3A%2Fws&modelId=..%2Fother%20model&harnessId=codex&connectionId=account".to_owned(),
        "workspaceRoot=C%3A%2Fws&modelId=codex%3Am&harnessId=codex&connectionId=bad%20id".to_owned(),
        String::new(),
    ];
    for query in refused {
        let refusal = resolve_route("GET", &format!("{HARNESS_PATH}?{query}")).err().unwrap_or_else(|| panic!("{query} must be refused"));
        assert_eq!((refusal.status, refusal.reason.as_str()), (400, "permission_scope_invalid"), "{query}");
    }
    assert_eq!(upstream("GET", &format!("/companion/permissions?{SCOPE}")), format!("/api/codevalanche-desktop/permissions?{SCOPE}"));
}

#[test]
fn delete_the_line_the_permissions_upstream_read_is_the_catalogue_or_the_harness_mode_part_nothing_else() {
    let base = "/api/codevalanche-desktop/permissions?";
    assert!(is_upstream_request_allowed("GET", &format!("{base}{SCOPE}")));
    assert!(is_upstream_request_allowed("GET", &format!("{base}{SCOPE}&part=harness-mode")));
    for path in [
        format!("{base}{SCOPE}&part=profiles"),
        format!("{base}{SCOPE}&part="),
        format!("{base}{SCOPE}&part=harness-mode&part=harness-mode"),
        format!("{base}{SCOPE}&part=harness-mode&boot=1"),
        format!("{base}{SCOPE}&boot=1"),
        format!("{base}part=harness-mode&{SCOPE}"),
        format!("{base}{SCOPE}&workspaceId=bad%20id&part=harness-mode"),
        format!("{base}{SCOPE}&workspaceId=ws_a&workspaceId=ws_a"),
        format!("{base}workspaceId=ws_a&{SCOPE}"),
        format!("{base}workspaceRoot=C%3A%2Fws&modelId=codex%3Am&harnessId=grok&connectionId=account&part=harness-mode"),
        format!("{base}workspaceRoot=%2F%2Fserver%2Fshare&modelId=codex%3Am&harnessId=codex&connectionId=account&part=harness-mode"),
    ] {
        assert!(!is_upstream_request_allowed("GET", &path), "{path}");
    }
    assert!(!is_upstream_request_allowed("POST", &format!("{base}{SCOPE}&part=harness-mode")));
}

#[test]
fn on_a_folder_two_projects_share_each_permission_read_names_its_own_project() {
    let base = "/api/codevalanche-desktop/permissions?";
    for id in ["cws_a", "cws:b.c"] {
        let encoded = id.replace(':', "%3A");
        let harness = upstream("GET", &format!("{HARNESS_PATH}?{SCOPE}&workspaceId={encoded}"));
        assert_eq!(harness, format!("{base}{SCOPE}&workspaceId={encoded}&part=harness-mode"));
        assert!(is_upstream_request_allowed("GET", &harness));
        let catalogue = upstream("GET", &format!("/companion/permissions?{SCOPE}&workspaceId={encoded}"));
        assert_eq!(catalogue, format!("{base}{SCOPE}&workspaceId={encoded}"));
        assert!(is_upstream_request_allowed("GET", &catalogue));
    }
    assert!(resolve_route("GET", &format!("/companion/permissions?{SCOPE}&workspaceId=bad%20id")).is_err());
}

// ── run-events-paging: the query half ────────────────────────────────────────

#[test]
fn paged_event_and_detail_queries_are_rebuilt_with_a_closed_validated_upstream_set() {
    let decision = resolve_route("GET", "/mirror/runs/run_1/events?afterSeq=3&pageVersion=1&pageSize=2&projection=control&wait=50&since=3").expect("paged");
    let path = decision.upstream_path.unwrap_or_default();
    assert_eq!(path, "/api/codevalanche-desktop/agent/runs/run_1/events?afterSeq=3&pageVersion=1&pageSize=2&projection=control");
    assert!(is_upstream_request_allowed("GET", &path));
    let detail = upstream("GET", "/mirror/runs/run_1/events/detail?pageVersion=1&seq=4&offset=0&journalLogId=journal_1");
    assert_eq!(detail, "/api/codevalanche-desktop/agent/runs/run_1/events/detail?pageVersion=1&seq=4&offset=0&journalLogId=journal_1");
    for suffix in ["&evil=1", "&pageSize=3", "&projection=all"] {
        assert!(resolve_route("GET", &format!("/mirror/runs/run_1/events?afterSeq=0&pageVersion=1&pageSize=2{suffix}")).is_err(), "{suffix}");
    }
    for path in [
        "/events?afterSeq=0&pageVersion=2",
        "/events?pageVersion=1",
        "/events?afterSeq=-1&pageVersion=1",
        "/events?afterSeq=0&pageVersion=1&pageSize=129",
        "/events/detail?pageVersion=1&seq=1&offset=-1",
        "/events/detail?pageVersion=1&seq=1&offset=0&secret=1",
    ] {
        assert!(resolve_route("GET", &format!("/mirror/runs/run_1{path}")).is_err(), "{path}");
    }
    let version = resolve_route("GET", "/mirror/runs/run_1/events?afterSeq=0&pageVersion=2").err().expect("refused");
    assert_eq!(version.supported_page_versions, Some(vec![1]));
    for path in [
        "/api/codevalanche-desktop/agent/runs/run_1/events?afterSeq=0&pageVersion=1&evil=1",
        "/api/codevalanche-desktop/agent/runs/run_1/events/detail?pageVersion=2&seq=1&offset=0",
        "https://untrusted.invalid/api/codevalanche-desktop/agent/runs/run_1/events?afterSeq=0&pageVersion=1",
        "/api/codevalanche-desktop/agent/runs/run_1/events?afterSeq=0&pageVersion=1#fragment",
    ] {
        assert!(!is_upstream_request_allowed("GET", path), "{path}");
    }
}

#[test]
fn old_new_desktop_and_old_new_mobile_logical_route_matrix_negotiates_before_opt_in() {
    for desktop in ["old", "new"] {
        for mobile in ["old", "new"] {
            let path = if mobile == "new" && desktop == "new" { "/mirror/runs/run_1/events?afterSeq=0&pageVersion=1&pageSize=128" } else { "/mirror/runs/run_1/events?since=0" };
            let expected = if desktop == "new" && mobile == "new" {
                "/api/codevalanche-desktop/agent/runs/run_1/events?afterSeq=0&pageVersion=1&pageSize=128"
            } else {
                "/api/codevalanche-desktop/agent/runs/run_1/events"
            };
            assert_eq!(upstream("GET", path), expected, "{desktop}/{mobile}");
        }
    }
}

#[test]
fn the_attachment_read_route_names_two_validated_ids_and_nothing_else() {
    let path = upstream("GET", "/mirror/attachments/cws_1/att_1.png");
    assert_eq!(path, "/api/codevalanche-desktop/agent/chat-attachments?workspaceId=cws_1&attachmentId=att_1.png");
    assert!(is_upstream_request_allowed("GET", &path));
    assert_eq!(reason("GET", "/mirror/attachments/bad%20ws/att"), "workspace_id_invalid");
    assert_eq!(reason("GET", &format!("/mirror/attachments/ws/{}", "a".repeat(161))), "attachment_id_invalid");
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/chat-attachments?workspaceId=ws&attachmentId=a&x=1"));
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche-desktop/agent/chat-attachments"));
}

#[test]
fn every_upstream_a_route_can_build_passes_its_own_guard() {
    let reads = [
        "/mirror/runs", "/mirror/runs/run_1/events", "/companion/options", "/companion/models",
        "/companion/workspaces/cws_1/prompt-queue?conversationId=conv_1",
        "/companion/workspaces/cws_1/conversations/conv_1/goals",
        "/companion/archive/conversations?limit=20&cursor=abc",
        "/companion/harness-commands?workspaceRoot=C%3A%2Fws&driverId=codex&harnessId=codex&connectionId=acct",
    ];
    for path in reads {
        assert!(is_upstream_request_allowed("GET", &upstream("GET", path)), "{path}");
    }
    let writes = [
        ("/companion/runs", "POST"), ("/companion/attachments", "POST"), ("/companion/admissions/receipt", "POST"),
        ("/companion/voice/transcribe", "POST"), ("/companion/runs/run_1/steer", "POST"), ("/companion/runs/run_1/cancel", "POST"),
        ("/companion/runs/run_1/question", "POST"), ("/companion/runs/run_1/recover", "POST"), ("/companion/runs/run_1/approvals/deny", "POST"),
        ("/companion/runs/run_1/permission-mode", "POST"), ("/companion/workspaces/cws_1/prompt-queue/intents", "POST"),
        ("/companion/workspaces/cws_1/queued-steer", "POST"), ("/companion/workspaces/cws_1/conversations/conv_1/goals/actions", "POST"),
        ("/companion/workspaces/cws_1/conversations/conv_1/update", "PATCH"), ("/companion/workspaces/cws_1/conversations/conv_1/delete", "DELETE"),
        ("/companion/harness-commands/expand", "POST"),
    ];
    for (path, verb) in writes {
        let decision = resolve_route("POST", path).expect(path);
        assert_eq!(decision.route.upstream_method.unwrap_or("POST"), verb, "{path}");
        assert!(is_upstream_write_allowed(verb, &decision.upstream_path.unwrap_or_default()), "{path}");
    }
}

/// PC resources (18 Dec 2026): one signed GET, one fixed upstream read, nothing else.
#[test]
fn the_host_load_read_is_a_signed_get_to_one_fixed_desktop_path() {
    let route = route_by_id("companion-host-load").expect("the route exists");
    assert_eq!((route.kind, route.method, route.auth), (RouteKind::Upstream, "GET", RouteAuth::DeviceSignature));
    assert_eq!(upstream("GET", "/companion/host-load"), "/api/codevalanche-desktop/host-load");
    assert_eq!(upstream("GET", "/companion/host-load?anything=1"), "/api/codevalanche-desktop/host-load");
    assert_eq!(status("POST", "/companion/host-load"), 405);
    assert_eq!(status("GET", "/companion/host-load/extra"), 404);
    assert!(is_upstream_request_allowed("GET", "/api/codevalanche-desktop/host-load"));
    assert!(!is_upstream_request_allowed("POST", "/api/codevalanche-desktop/host-load"));
    assert!(!is_upstream_request_allowed("GET", "/api/codevalanche-desktop/host-load/extra"));
    assert!(!is_upstream_write_allowed("POST", "/api/codevalanche-desktop/host-load"));
}
