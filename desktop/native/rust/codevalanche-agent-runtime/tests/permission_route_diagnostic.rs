//! The shell's exact response projection, exercised with native route values.
#[path = "../../../../src-tauri/src/native_route_extensions/agents_permission_diagnostic.rs"]
mod diagnostic;
use codevalanche_agent_runtime::{
    http::{metadata::service::MetadataResponse, AgentRequest},
    workspace::BodyState,
};
use serde_json::{json, Value};
use std::sync::Arc;

fn request() -> AgentRequest {
    AgentRequest {
        method: "GET".into(), path: "/api/codevalanche-desktop/permissions".into(),
        query: [
            ("workspaceRoot".into(), "C:/synthetic/private/workspace".into()),
            ("workspaceId".into(), "synthetic-private-workspace-id".into()),
            ("modelId".into(), "codex:gpt-6-sol".into()),
            ("harnessId".into(), "codex".into()),
            ("connectionId".into(), "0123456789abcdef0123456789abcdef".into()),
            ("modelChoice".into(), json!({"driverId":"codex","harnessId":"codex","connectionId":"0123456789abcdef0123456789abcdef","modelId":"gpt-6-sol"}).to_string()),
            ("boot".into(), "1".into()),
        ].into(),
        query_pairs: vec![], headers: Default::default(), body: BodyState::Absent,
        cancelled: Arc::default(),
    }
}
fn response(status: u16, payload: Value) -> MetadataResponse {
    MetadataResponse {
        status,
        headers: Default::default(),
        body: serde_json::to_vec(&payload).unwrap(),
    }
}

#[test]
fn native_legacy_catalog_refusal_records_only_bounded_fields() {
    let request = request();
    let response = response(
        503,
        json!({"ok":false,"error":"native_connection_unavailable","details":"private fixture account/path"}),
    );
    let before = response.body.clone();
    assert_eq!(
        diagnostic::refusal(&request, &response),
        Some(json!({
            "phase":"native_handler_response", "status":503, "driver":"codex", "harness":"codex",
            "connectionClass":"legacy_hex", "sourceReferencePresent":false, "boot":true,
            "reason":"native_connection_unavailable"
        }))
    );
    assert_eq!(
        response.body, before,
        "diagnostics do not change the routed response"
    );
}

#[test]
fn arbitrary_codes_and_binding_contents_do_not_reach_the_log() {
    let mut request = request();
    request
        .query
        .insert("modelId".into(), "private-provider/private-model".into());
    request
        .query
        .insert("harnessId".into(), "private-harness".into());
    request.query.insert(
        "connectionId".into(),
        "cvconn_private-account-identifier".into(),
    );
    request.query.insert("modelChoice".into(),json!({"driverId":"private-driver","options":{"nativeSourceRef":"private-native-source-reference"}}).to_string());
    let response = response(
        503,
        json!({"ok":false,"error":"token-like-private-value-012345","path":"private-os-path"}),
    );
    let diagnostic = diagnostic::refusal(&request, &response).unwrap();
    assert_eq!(diagnostic["driver"], "other");
    assert_eq!(diagnostic["harness"], "other");
    assert_eq!(diagnostic["connectionClass"], "configured");
    assert_eq!(diagnostic["sourceReferencePresent"], true);
    assert_eq!(diagnostic["reason"], "other");
    assert_eq!(diagnostic.as_object().unwrap().len(), 8);
    assert!(!diagnostic.to_string().contains("private"));
}

#[test]
fn only_failed_catalog_gets_are_observed_and_parsing_is_bounded() {
    let mut request = request();
    assert!(diagnostic::refusal(&request, &response(200, json!({"ok":true}))).is_none());
    let failure = response(
        503,
        json!({"ok":false,"error":"permission_discovery_cancelled"}),
    );
    request.query.insert("part".into(), "harness-mode".into());
    assert!(diagnostic::refusal(&request, &failure).is_none());
    request.query.remove("part");
    request.method = "HEAD".into();
    assert!(diagnostic::refusal(&request, &failure).is_none());
    request.method = "GET".into();
    request.path = "/api/codevalanche-desktop/harness-commands".into();
    assert!(diagnostic::refusal(&request, &failure).is_none());
    request.path = "/api/codevalanche-desktop/permissions".into();
    request.query.insert(
        "modelChoice".into(),
        json!({"options":{"nativeSourceRef":"x".repeat(5000)}}).to_string(),
    );
    let oversized = response(
        503,
        json!({"error":"permission_discovery_cancelled","detail":"x".repeat(5000)}),
    );
    let result = diagnostic::refusal(&request, &oversized).unwrap();
    assert_eq!(result["reason"], "other");
    assert_eq!(result["sourceReferencePresent"], false);
    assert_eq!(result["driver"], "codex");
}

#[test]
fn the_codex_account_and_runtime_codes_are_named_not_hidden_as_other() {
    let request = request();
    for code in [
        "codex_cli_not_signed_in",
        "native_codex_home_unavailable",
        "native_account_unavailable",
        "native_account_credentials_unavailable",
        "native_metadata_method_refused",
    ] {
        let result =
            diagnostic::refusal(&request, &response(503, json!({"ok":false,"error":code}))).unwrap();
        assert_eq!(result["reason"], code);
    }
    let unnamed = response(503, json!({"ok":false,"error":"not_a_runtime_code_name"}));
    assert_eq!(diagnostic::refusal(&request, &unnamed).unwrap()["reason"], "other");
}
