//! The shared owners over the synthetic FN-2 port: the caller door of each
//! `...ForCaller` helper, the models feed and permissions answers being the
//! routes' own, and the target runtime refusals with Node's codes.
use super::*;
use crate::native_composition::agents::tests::Fixture;
use crate::proxy::http_ingress::session::SessionSource;

fn session(expires_at_ms: i64) -> AdmittedSession {
    AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "local-dev".into(),
        source: SessionSource::LocalDev,
        jti: "fixture-jti".into(),
        issued_at_ms: 0,
        expires_at_ms,
        source_version: None,
        account_subject: None,
    }
}

fn owners(fixture: &Fixture) -> (ShellOwners, Arc<codevalanche_ai_connections::domain::AiConnections>, codevalanche_ai_connections::Context) {
    let env = BTreeMap::from([("HOME".to_owned(), fixture.home.to_string_lossy().into_owned())]);
    let (owner, context) = crate::native_composition::agents_owners_ai::tests::synthetic(&fixture.profile, env);
    let fn2 = crate::native_composition::agents_owners_ai::port(owner.clone(), context.clone()).expect("synthetic FN-2 port");
    let metadata = crate::native_composition::agents_owners_commands::service(
        fn2.clone(),
        codevalanche_agent_runtime::http::metadata::companion::CompanionService::new(Arc::new(crate::native_composition::agents::ShellCompanion)),
    );
    (ShellOwners { fn2, metadata }, owner, context)
}

fn ctx(fixture: &Fixture) -> AgentContext {
    let mut projects = fixture.base();
    projects.tenant_id = "local-dev".into();
    projects.owner_id = "local-user".into();
    projects.now = "2026-10-29T10:00:00.000Z".into();
    AgentContext { projects, request_id: "shared-owners".into(), now: "2026-10-29T10:00:00.000Z".into() }
}

#[test]
fn the_models_feed_for_the_caller_is_fn2s_feed_behind_the_caller_door() {
    let fixture = Fixture::new();
    let (owners, owner, context) = owners(&fixture);
    let refused = CallerRefusal { status: 401, body: json!({"ok":false,"error":"projects_resource_current_caller_required"}) };
    assert_eq!(owners.models_for_caller(None, 10, false).unwrap_err(), refused);
    assert_eq!(owners.models_for_caller(Some(&session(10)), 10, false).unwrap_err(), refused, "a lapsed session is no caller");
    let feed = owners.models_for_caller(Some(&session(i64::MAX)), 10, true).unwrap();
    assert!(feed["models"].is_array(), "{feed}");
    let direct = owner
        .handle(&context, &codevalanche_ai_connections::Request::new("GET", "/api/codevalanche-desktop/models", codevalanche_ai_connections::json_compat::from_host(&Value::Null)))
        .unwrap();
    let direct: Value = serde_json::from_slice(&direct.body).unwrap();
    assert_eq!(feed["models"], direct["models"]);
    assert_eq!(feed["connections"], direct["connections"]);
}

#[test]
fn the_permissions_for_the_caller_are_the_native_route() {
    let fixture = Fixture::new();
    let (owners, _, _) = owners(&fixture);
    let ctx = ctx(&fixture);
    let root = fixture.root.to_string_lossy().into_owned();
    let query = [("workspaceRoot", root.as_str()), ("workspaceId", fixture.workspace.as_str()), ("harnessId", "zcode")];
    let (status, body) = owners.permissions_for_caller(Some(&session(i64::MAX)), 10, &ctx, &query).unwrap();
    assert_eq!((status, body), (200, json!({"ok":true,"harnessId":"zcode","providerSupported":false,"profiles":[],"reason":"bundle_missing"})));
    assert_eq!(owners.permissions_for_caller(None, 10, &ctx, &query).unwrap_err().status, 401);
    let mut foreign = session(i64::MAX);
    foreign.tenant_id = "other".into();
    assert_eq!(owners.permissions_for_caller(Some(&foreign), 10, &ctx, &query).unwrap_err().status, 401);
    let (status, body) = owners.permissions_for_caller(Some(&session(i64::MAX)), 10, &ctx, &[("harnessId", "zcode")]).unwrap();
    assert_eq!((status, body["error"].as_str()), (400, Some("workspace_root_required")));
}

#[test]
fn the_target_runtime_refuses_with_nodes_codes() {
    let fixture = Fixture::new();
    let (owners, _, _) = owners(&fixture);
    assert_eq!(owners.target_runtime("grok", None).unwrap_err(), "projects_target_route_unsupported");
    assert_eq!(owners.target_runtime("acp", None).unwrap_err(), "projects_target_route_unsupported");
    // The synthetic profile has no qualified Codex CLI.
    assert_eq!(owners.target_runtime("codex", Some("openai")).unwrap_err(), "projects_native_runtime_unqualified");
}
