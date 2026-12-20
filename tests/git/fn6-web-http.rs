use codevalanche_workspace_web::{routes, WebServices};
use codevalanche_workspace_web_core::*;
use serde_json::json;
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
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
struct Guard;
impl RootGuard for Guard {
    fn check(&self, _: &ProjectsContext, _: &Path, _: Option<&str>) -> WebResult<()> {
        Err(ProjectsError::new(403, "fixture_root_denied", "fixture"))
    }
}
struct Authorization;
impl codevalanche_projects::WorkspaceAuthorization for Authorization {
    fn authorize(
        &self,
        ctx: &ProjectsContext,
        manifest: &serde_json::Value,
        _: &str,
    ) -> WebResult<()> {
        assert_eq!(ctx.owner_id, "trusted-owner");
        if manifest["ownerId"] == ctx.owner_id {
            Ok(())
        } else {
            Err(ProjectsError::new(
                403,
                "fixture_resource_denied",
                "fixture",
            ))
        }
    }
}
struct Host {
    denied: AtomicBool,
    calls: AtomicUsize,
    actors: Mutex<Vec<String>>,
}
impl NativeWebHost for Host {
    fn admit_background(
        &self,
        ctx: &Context,
        task: &str,
        action: &str,
    ) -> WebResult<TrustedRequestFacts> {
        assert_eq!(task, "pull-request-watch");
        assert_eq!(action, "workspace.edit");
        assert_eq!(ctx.projects.owner_id, "trusted-owner");
        if self.denied.load(Ordering::SeqCst) {
            Err(ProjectsError::new(
                403,
                "fixture_live_denied",
                "Denied by live native authority.",
            ))
        } else {
            Ok(TrustedRequestFacts {
                request_id: "fixture-boot".into(),
                auth_provider: "fixture-native".into(),
                entitlement_source: "fixture".into(),
            })
        }
    }
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        Arc::new(Authorization)
    }
    fn admit(
        &self,
        ctx: &Context,
        _: &Request,
        route: &RouteDefinition,
        _: &Params,
    ) -> WebResult<TrustedRequestFacts> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.actors
            .lock()
            .unwrap()
            .push(ctx.projects.owner_id.clone());
        assert!(!route.methods.is_empty());
        if self.denied.load(Ordering::SeqCst) {
            Err(ProjectsError::new(
                403,
                "fixture_live_denied",
                "Denied by live native authority.",
            ))
        } else {
            Ok(TrustedRequestFacts {
                request_id: "fixture-request".into(),
                auth_provider: "fixture-native".into(),
                entitlement_source: "fixture".into(),
            })
        }
    }
}
fn context(root: &Path) -> Context {
    Context {
        projects: ProjectsContext {
            storage_root: root.join("workspaces"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: "trusted-tenant".into(),
            owner_id: "trusted-owner".into(),
            now: "2026-10-28T00:00:00Z".into(),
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
        root_guard: Arc::new(Guard),
        clock: Arc::new(SystemClock),
        generation: Arc::new(Model),
        default_model_id: None,
    }
}
fn fixture() -> tempfile::TempDir {
    tempfile::tempdir_in(
        std::env::var_os("FN6_TEST_ROOT")
            .expect("FN6_TEST_ROOT must name isolated worktree scratch"),
    )
    .unwrap()
}
#[test]
fn every_required_path_has_an_in_process_rust_owner() {
    let routes = routes();
    assert_eq!(routes.len(), 11);
    let unique: std::collections::BTreeSet<_> = routes.iter().map(|r| r.path).collect();
    assert_eq!(unique.len(), 11);
    assert_eq!(routes.iter().map(|r| r.methods.len()).sum::<usize>(), 18);
    let _services = WebServices::new();
}
#[test]
fn live_admission_denies_every_owned_method_before_any_private_directory_or_process_is_created() {
    let root = fixture();
    let ctx = context(root.path());
    let host = Host {
        denied: AtomicBool::new(true),
        calls: AtomicUsize::new(0),
        actors: Mutex::new(vec![]),
    };
    let services = WebServices::new();
    for route in routes() {
        for (method, _) in route.methods {
            let path = route
                .path
                .replace("[workspaceId]", "cws_fixture")
                .replace("[number]", "7");
            let request=Request::json_request(method,&path,&json!({"action":"link","workspaceId":"cws_fixture","ownerId":"forged-owner","tenantId":"forged-tenant"})).unwrap();
            let response = services
                .dispatch(&ctx, &request, &host)
                .expect("a required route cannot fall back to Node");
            assert_eq!(response.status, 403, "{method} {path}");
            assert_eq!(response.body["code"], "fixture_live_denied");
            assert!(!ctx.projects.profile_dir.exists());
        }
    }
    assert_eq!(host.calls.load(Ordering::SeqCst), 18);
    assert!(host
        .actors
        .lock()
        .unwrap()
        .iter()
        .all(|actor| actor == "trusted-owner"));
}
#[test]
fn head_options_and_method_refusal_stay_native_and_head_is_bodyless() {
    let root = fixture();
    let ctx = context(root.path());
    let host = Host {
        denied: AtomicBool::new(false),
        calls: AtomicUsize::new(0),
        actors: Mutex::new(vec![]),
    };
    let services = WebServices::new();
    let path = "/api/codevalanche-desktop/vercel";
    let get = services
        .dispatch(
            &ctx,
            &Request::json_request("GET", path, &json!(null)).unwrap(),
            &host,
        )
        .unwrap();
    assert_eq!(get.status, 200);
    assert_eq!(
        get.body,
        json!({"ok":true,"installed":true,"encryptionAvailable":false,"authenticated":false,"scopes":[],"projects":[],"link":null})
    );
    let head = services
        .dispatch(
            &ctx,
            &Request::json_request("HEAD", path, &json!(null)).unwrap(),
            &host,
        )
        .unwrap();
    assert_eq!(head.status, 200);
    assert_eq!(head.body, get.body);
    assert!(head.suppress_body);
    assert!(head.encoded_body().is_empty());
    let count = host.calls.load(Ordering::SeqCst);
    for (method, status) in [("OPTIONS", 204), ("DELETE", 405)] {
        let response = services
            .dispatch(
                &ctx,
                &Request::json_request(method, path, &json!(null)).unwrap(),
                &host,
            )
            .unwrap();
        assert_eq!(response.status, status);
        assert!(response.encoded_body().is_empty());
    }
    assert_eq!(host.calls.load(Ordering::SeqCst), count);
    assert!(services
        .dispatch(
            &ctx,
            &Request::json_request("GET", "/api/another-domain", &json!(null)).unwrap(),
            &host
        )
        .is_none());
    host.denied.store(true, Ordering::SeqCst);
    assert_eq!(
        services
            .dispatch(
                &ctx,
                &Request::json_request("GET", path, &json!(null)).unwrap(),
                &host
            )
            .unwrap()
            .status,
        403
    );
}

#[test]
fn startup_requires_live_background_admission_and_node_fallback_does_not_open_a_profile() {
    use codevalanche_workspace_web::runtime::{BackendSelection, NativeWebRuntime};
    let root = fixture();
    let ctx = context(root.path());
    let host = Host {
        denied: AtomicBool::new(true),
        calls: AtomicUsize::new(0),
        actors: Mutex::new(vec![]),
    };
    let services = Arc::new(WebServices::new());
    assert!(
        NativeWebRuntime::start(ctx.clone(), services.clone(), &host, BackendSelection::Node)
            .unwrap()
            .is_none()
    );
    assert!(!ctx.projects.profile_dir.exists());
    assert!(NativeWebRuntime::start(
        ctx.clone(),
        services.clone(),
        &host,
        BackendSelection::Native
    )
    .is_err());
    assert!(!ctx.projects.profile_dir.exists());
    std::fs::create_dir_all(&ctx.projects.profile_dir).unwrap();
    host.denied.store(false, Ordering::SeqCst);
    let mut runtime =
        NativeWebRuntime::start(ctx.clone(), services, &host, BackendSelection::Native)
            .unwrap()
            .unwrap();
    assert_eq!(
        runtime
            .sidecar_environment()
            .get("CODEVALANCHE_DESKTOP_NATIVE_WORKSPACE_WEB_READY")
            .map(String::as_str),
        None
    );
    runtime.shutdown().unwrap();
    assert!(runtime.sidecar_environment().is_empty());
}
#[test]
fn explicit_node_backend_setting_overrides_native_boot_selection() {
    use codevalanche_workspace_web::runtime::{BackendSelection, NativeWebRuntime};
    let root = fixture();
    let mut ctx = context(root.path());
    ctx.environment
        .insert("CODEVALANCHE_DESKTOP_API_BACKEND".into(), "node".into());
    let host = Host {
        denied: AtomicBool::new(true),
        calls: AtomicUsize::new(0),
        actors: Mutex::new(vec![]),
    };
    assert!(NativeWebRuntime::start(
        ctx.clone(),
        Arc::new(WebServices::new()),
        &host,
        BackendSelection::Native
    )
    .unwrap()
    .is_none());
    assert!(!ctx.projects.profile_dir.exists());
}
