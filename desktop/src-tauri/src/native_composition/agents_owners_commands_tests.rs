//! `harness-commands` answers natively over the crate's command facts with
//! the incumbent's adapter selection; `/permissions` answers natively over
//! `NativePermissionFacts` + `permission_facts` when the composition says so
//! (`AgentServices::permissions`), and relays otherwise.
use super::*;
use crate::native_composition::agents::tests::{send, Fixture};
use crate::native_route_extensions::agents::{AgentIngress, AgentServices};
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest},
    session::{AdmittedSession, SessionSource},
};
use serde_json::json;

fn adapter_name(result: &AgentResult<CommandAdapter>) -> Value {
    match result {
        Ok(CommandAdapter::CodexPinned) => json!({"adapter":"codex-pinned","reason":null}),
        Ok(CommandAdapter::ClaudeNative) => json!({"adapter":"claude-native","reason":null}),
        Ok(CommandAdapter::LocalOnly { integration_blocked: true }) => json!({"adapter":"local-only","reason":"harness-integration-blocked"}),
        Ok(CommandAdapter::LocalOnly { integration_blocked: false }) => json!({"adapter":"local-only","reason":null}),
        Err(error) => json!({"adapter":null,"reason":error.code}),
    }
}

/// The incumbent's selection for every registered harness and every bound
/// driver id (`scripts/fn3/harness-command-adapter-oracle.mts`), when the
/// test is given Node.

#[test]
fn the_adapter_follows_the_registered_binding() {
    assert_eq!(adapter_name(&command_adapter("codex", "openai"))["adapter"], "codex-pinned");
    assert_eq!(adapter_name(&command_adapter("claude-code", "anthropic-cli"))["adapter"], "claude-native");
    assert_eq!(adapter_name(&command_adapter("grok", "anything"))["reason"], "harness-integration-blocked");
    assert_eq!(adapter_name(&command_adapter("codex", "gemini"))["reason"], "driver-harness-binding-mismatch");
    assert_eq!(adapter_name(&command_adapter("nope", "codex"))["reason"], "unknown-harness");
}

struct NoCompanion;
impl codevalanche_agent_runtime::http::metadata::companion::CompanionFacts for NoCompanion {
    fn enabled(&self, _: &AgentContext) -> AgentResult<bool> {
        Ok(false)
    }
    fn conversations(&self, _: &AgentContext, _: &str) -> AgentResult<Vec<Value>> {
        Ok(vec![])
    }
    fn message_version(&self, _: &AgentContext, _: &str) -> AgentResult<String> {
        Ok(String::new())
    }
    fn messages_versioned(&self, _: &AgentContext, _: &str) -> AgentResult<(String, Vec<Value>)> {
        Ok((String::new(), vec![]))
    }
}

fn services(fixture: &Fixture) -> AgentServices {
    let env = BTreeMap::from([("HOME".to_owned(), fixture.home.to_string_lossy().into_owned())]);
    let (owner, context) = crate::native_composition::agents_owners_ai::tests::synthetic(&fixture.profile, env);
    let fn2 = crate::native_composition::agents_owners_ai::port(owner, context).expect("synthetic FN-2 port");
    let companion = CompanionService::new(Arc::new(NoCompanion));
    AgentServices {
        authorization: Arc::new(super::super::projects_owners::LocalDevWorkspaceAuthorization),
        runs: None,
        metadata: Some(service(fn2, companion)),
        companion: None,
        attachments: false,
        workspace: None,
        prediction: None,
        permissions: false,
    }
}

fn post(ingress: &AgentIngress, target: &str, body: &[u8]) -> (u16, Value) {
    let session = AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "local-dev".into(),
        source: SessionSource::LocalDev,
        jti: "fixture-jti".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    };
    let uri: ::http::Uri = target.parse().unwrap();
    let mut headers = ::http::HeaderMap::new();
    headers.insert("content-type", "application/json".parse().unwrap());
    headers.insert("content-length", body.len().to_string().parse().unwrap());
    let request = ExtensionRequest { method: &::http::Method::POST, uri: &uri, headers: &headers, action: "", session: &session, body };
    let answer = ingress.serve(&request).unwrap();
    (answer.status, serde_json::from_slice(&answer.body).unwrap())
}

#[test]
fn harness_commands_answer_natively_and_permissions_relay() {
    let fixture = Fixture::new();
    let ingress = fixture.ingress(services(&fixture));
    let root = fixture.root.to_string_lossy().into_owned();
    let query = |harness: &str, driver: &str| {
        let encoded: String = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("workspaceRoot", &root)
            .append_pair("harnessId", harness)
            .append_pair("connectionId", "conn_1")
            .append_pair("driverId", driver)
            .finish();
        format!("/api/codevalanche-desktop/harness-commands?{encoded}")
    };
    assert!(send(&ingress, "GET", "/api/codevalanche-desktop/permissions?workspaceRoot=x").is_err(), "permissions relay");

    let local = send(&ingress, "GET", &query("gemini-cli", "gemini")).unwrap();
    assert_eq!(local.status, 200, "{}", local.body);
    assert_eq!(local.headers.iter().find(|(k, _)| k == "cache-control").map(|(_, v)| v.as_str()), Some("no-store"));
    assert_eq!(local.body["schema"], "codevalanche.harness-commands@2");
    assert_eq!((local.body["status"].as_str(), local.body["provenance"]["kind"].as_str()), (Some("partial"), Some("codevalanche-local")));
    assert_eq!(local.body["limitations"], json!(["native-command-list-adapter-unavailable"]));
    assert!(local.body["commands"].as_array().is_some_and(|rows| !rows.is_empty()));

    let blocked = send(&ingress, "GET", &query("grok", "grok")).unwrap();
    assert_eq!(blocked.body["limitations"], json!(["harness-integration-blocked"]));
    let unknown = send(&ingress, "GET", &query("nope", "codex")).unwrap();
    assert_eq!((unknown.status, unknown.body["status"].as_str()), (200, Some("unavailable")));
    assert_eq!(unknown.body["limitations"], json!(["unknown-harness"]));

    // Input refusals keep the incumbent's code; HEAD and OPTIONS are Next's.
    let refused = send(&ingress, "GET", "/api/codevalanche-desktop/harness-commands").unwrap();
    assert_eq!((refused.status, refused.body["error"].as_str()), (400, Some("exact_harness_workspace_connection_required")));
    let head = send(&ingress, "HEAD", &query("gemini-cli", "gemini")).unwrap();
    assert_eq!((head.status, head.body.is_null()), (200, true));
    let options = send(&ingress, "OPTIONS", "/api/codevalanche-desktop/harness-commands").unwrap();
    assert_eq!(options.status, 204);
    assert_eq!(options.headers.iter().find(|(k, _)| k == "allow").map(|(_, v)| v.as_str()), Some("GET, HEAD, OPTIONS, POST"));
    assert_eq!(send(&ingress, "DELETE", "/api/codevalanche-desktop/harness-commands").unwrap().status, 405);

    // Expansion is Codex-pinned only: any other harness is the 409 refusal.
    let body = json!({"workspaceRoot":root,"driverId":"gemini","harnessId":"gemini-cli","connectionId":"conn_1","command":"x","sourceId":"s","arguments":""});
    let (status, answer) = post(&ingress, "/api/codevalanche-desktop/harness-commands", body.to_string().as_bytes());
    assert_eq!((status, answer), (409, json!({"error":"prompt-binding-unavailable"})));
    let (status, answer) = post(&ingress, "/api/codevalanche-desktop/harness-commands", b"[]");
    assert_eq!((status, answer["error"].as_str()), (400, Some("prompt-input-invalid")));
}

/// The composed permissions route goes through the real ingress, the shared
/// dispatcher, `NativePermissionFacts` and the native other-harness facts over
/// the synthetic FN-2 port: ZCode readiness, the catalogue harness door,
/// Gemini without a CLI and Gemini's own starting mode, all without Node.
#[test]
fn permissions_answer_natively_when_composed() {
    let fixture = Fixture::new();
    let mut composed = services(&fixture);
    composed.permissions = true;
    let ingress = fixture.ingress(composed);
    let root = fixture.root.to_string_lossy().into_owned();
    let query = |pairs: &[(&str, &str)]| {
        let mut encoded = url::form_urlencoded::Serializer::new(String::new());
        encoded.append_pair("workspaceRoot", &root).append_pair("workspaceId", &fixture.workspace);
        for (key, value) in pairs {
            encoded.append_pair(key, value);
        }
        format!("/api/codevalanche-desktop/permissions?{}", encoded.finish())
    };
    let zcode = send(&ingress, "GET", &query(&[("harnessId", "zcode")])).unwrap();
    assert_eq!(zcode.status, 200, "{}", zcode.body);
    assert_eq!(zcode.body, json!({"ok":true,"harnessId":"zcode","providerSupported":false,"profiles":[],"reason":"bundle_missing"}));
    let mismatch = send(&ingress, "GET", &query(&[("harnessId", "claude-code"), ("modelId", "openai:gpt-5")])).unwrap();
    assert_eq!(mismatch.body, json!({"ok":true,"harnessId":"claude-code","providerSupported":false,"profiles":[]}));
    let gemini = send(&ingress, "GET", &query(&[("harnessId", "gemini-cli")])).unwrap();
    assert_eq!(gemini.body, json!({"ok":true,"harnessId":"gemini-cli","providerSupported":false,"profiles":[]}));
    let mode = send(&ingress, "GET", &query(&[("harnessId", "gemini-cli"), ("part", "harness-mode")])).unwrap();
    assert_eq!(mode.body, json!({"ok":true,"harnessId":"gemini-cli","mode":{"harnessId":"gemini-cli","modeId":"default"},"profileId":null}));
    let refused = send(&ingress, "GET", "/api/codevalanche-desktop/permissions").unwrap();
    assert_eq!((refused.status, refused.body["error"].as_str()), (400, Some("workspace_root_required")));
}
