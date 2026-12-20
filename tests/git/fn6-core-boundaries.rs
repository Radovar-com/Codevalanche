use codevalanche_projects::http::RouteDefinition;
use codevalanche_workspace_web_core::*;
use serde_json::json;
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{atomic::AtomicBool, Arc},
};
struct Nodes;
impl NodeRuntimeProvider for Nodes {
    fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
        Err(ProjectsError::new(409, "node_runtime_missing", "fixture"))
    }
}
struct Model;
impl TextGeneration for Model {
    fn generate(
        &self,
        _: &ProjectsContext,
        _: GenerationKind,
        _: &str,
        _: &str,
        _: &str,
        _: &AtomicBool,
    ) -> WebResult<GeneratedText> {
        Err(ProjectsError::new(409, "model_not_configured", "fixture"))
    }
}
struct Root;
impl RootGuard for Root {
    fn check(&self, _: &ProjectsContext, _: &Path, _: Option<&str>) -> WebResult<()> {
        Ok(())
    }
}
fn context() -> Context {
    let root = std::env::current_dir().unwrap();
    Context {
        projects: ProjectsContext {
            storage_root: root.clone(),
            profile_dir: root.clone(),
            home_dir: root.clone(),
            tenant_id: "fixture".into(),
            owner_id: "fixture-owner".into(),
            now: "2026-10-28T00:00:00.000Z".into(),
            authorization: None,
        },
        processes: Arc::new(NativeProcessService),
        nodes: Arc::new(Nodes),
        github: None,
        git_executable: std::env::current_exe().unwrap(),
        secrets: None,
        environment: BTreeMap::new(),
        locale: "ro".into(),
        desktop_launch_token: String::new(),
        github_import_root: None,
        root_guard: Arc::new(Root),
        clock: Arc::new(SystemClock),
        generation: Arc::new(Model),
        default_model_id: None,
    }
}
#[test]
fn inherited_command_environment_never_forwards_other_provider_secrets_or_execution_hooks() {
    let mut ctx = context();
    ctx.environment = BTreeMap::from([
        ("PATH".into(), "fixture-bin".into()),
        ("SystemRoot".into(), "fixture-os".into()),
        ("ANTHROPIC_API_KEY".into(), "fixture-secret".into()),
        ("GH_TOKEN".into(), "fixture-secret".into()),
        ("GIT_SSH_COMMAND".into(), "hook".into()),
        ("NODE_OPTIONS".into(), "hook".into()),
        ("NEXT_PRIVATE_WORKER".into(), "internal".into()),
    ]);
    assert_eq!(
        ctx.command_env(),
        BTreeMap::from([
            ("PATH".into(), "fixture-bin".into()),
            ("SystemRoot".into(), "fixture-os".into()),
            ("NODE_ENV".into(), "production".into())
        ])
    );
}
#[test]
fn request_json_matches_fetch_utf8_bom_and_replacement_behavior() {
    let request = Request::new(
        "POST",
        "http://fixture.local/api/test",
        BTreeMap::new(),
        b"\xEF\xBB\xBF{\"value\":\"a\xFFb\"}".to_vec(),
    )
    .unwrap();
    assert_eq!(request.json().unwrap(), json!({"value":"a�b"}));
}
static ROUTES: &[RouteDefinition] = &[RouteDefinition {
    path: "/api/codevalanche/workspaces/[workspaceId]/pull-requests/[number]",
    methods: &[("GET", "workspace.read")],
}];
#[test]
fn route_parameters_decode_uri_components_once_without_changing_route_boundaries() {
    let r = Request::new(
        "GET",
        "http://fixture.local/api/codevalanche/workspaces/%63ws_alpha/pull-requests/%31",
        BTreeMap::new(),
        vec![],
    )
    .unwrap();
    let route = match_route(&r.path, ROUTES).unwrap();
    assert_eq!(route.params.workspace_id.as_deref(), Some("cws_alpha"));
    assert_eq!(route.params.number.as_deref(), Some("1"));
    let r = Request::new(
        "GET",
        "/api/codevalanche/workspaces/cws%252Falpha/pull-requests/1",
        BTreeMap::new(),
        vec![],
    )
    .unwrap();
    assert_eq!(
        match_route(&r.path, ROUTES)
            .unwrap()
            .params
            .workspace_id
            .as_deref(),
        Some("cws%2Falpha")
    );
}
#[test]
fn malformed_uri_components_are_refused_before_a_native_handler_can_run() {
    for target in [
        "/api/codevalanche/workspaces/cws%/preview",
        "/api/codevalanche/workspaces/cws%GG/preview",
        "/api/codevalanche/workspaces/%FF/preview",
    ] {
        assert!(
            Request::new("GET", target, BTreeMap::new(), vec![]).is_err(),
            "{target}"
        );
    }
}
