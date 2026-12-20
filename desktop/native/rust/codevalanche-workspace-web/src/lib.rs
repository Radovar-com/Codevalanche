//! In-process route ownership, live host admission and cross-domain mutation coordination.
pub mod ingress;
pub mod runtime;
use codevalanche_projects::http::{NativeProjectsHost, ProjectsRequest};
pub use codevalanche_workspace_github::{github_model, GithubService};
pub use codevalanche_workspace_preview::{PreviewAuthority, PreviewService};
pub use codevalanche_workspace_publishing::PublishingService;
use codevalanche_workspace_web_core::{
    error_response, match_route, Context, NativeWebHost, Params, Request, Response, RouteDefinition,
};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock, Weak},
};
#[derive(Default)]
pub struct WebServices {
    pub github: GithubService,
    pub preview: PreviewService,
    pub publishing: PublishingService,
}
pub fn routes() -> Vec<&'static RouteDefinition> {
    codevalanche_workspace_github::ROUTES
        .iter()
        .chain(codevalanche_workspace_preview::ROUTES)
        .chain(codevalanche_workspace_publishing::ROUTES)
        .collect()
}
fn route(path: &str) -> Option<(u8, codevalanche_workspace_web_core::RouteMatch)> {
    for (kind, routes) in [
        (0, codevalanche_workspace_github::ROUTES),
        (1, codevalanche_workspace_preview::ROUTES),
        (2, codevalanche_workspace_publishing::ROUTES),
    ] {
        if let Some(found) = match_route(path, routes) {
            return Some((kind, found));
        }
    }
    None
}
pub fn route_for(path: &str) -> Option<codevalanche_workspace_web_core::RouteMatch> {
    route(path).map(|(_, found)| found)
}
fn locks() -> &'static Mutex<HashMap<String, Weak<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Weak<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn coordinate<T>(
    ctx: &codevalanche_projects::ProjectsContext,
    id: Option<&str>,
    write: bool,
    run: impl FnOnce() -> T,
) -> T {
    let Some(id) = id.filter(|_| write) else {
        return run();
    };
    let profile = ctx.profile_dir.to_string_lossy();
    let key = format!("{}\0{}\0{id}", profile, ctx.tenant_id);
    let cell = {
        let mut cells = locks().lock().unwrap_or_else(|p| p.into_inner());
        cells.retain(|_, value| value.strong_count() > 0);
        cells.get(&key).and_then(Weak::upgrade).unwrap_or_else(|| {
            let cell = Arc::new(Mutex::new(()));
            cells.insert(key, Arc::downgrade(&cell));
            cell
        })
    };
    let _guard = cell.lock().unwrap_or_else(|p| p.into_inner());
    run()
}
/// Use this wrapper for FN1 routes in the same native table: file/stage/checkout
/// mutations then share the complete transaction window with FN6 Git/Pages writes.
pub fn dispatch_projects(
    ctx: &codevalanche_projects::ProjectsContext,
    request: &ProjectsRequest,
    host: &dyn NativeProjectsHost,
) -> Option<Response> {
    let found = codevalanche_projects::http::route_for(&request.path)?;
    coordinate(
        ctx,
        found.workspace_id,
        !matches!(request.method.as_str(), "GET" | "HEAD" | "OPTIONS"),
        || codevalanche_projects::http::dispatch(ctx, request, host),
    )
}
impl WebServices {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn with_preview_authority(authority: Arc<dyn PreviewAuthority>) -> Self {
        Self {
            preview: PreviewService::with_authority(authority),
            ..Self::default()
        }
    }
    pub fn resume_watches(&self, ctx: &Context) -> codevalanche_workspace_web_core::WebResult<()> {
        self.github.resume_watches(ctx)
    }
    /// A known route always returns a native response, including denial and failure.
    /// None means another domain owns the path; it never means retry this write in Node.
    pub fn dispatch(
        &self,
        ctx: &Context,
        request: &Request,
        host: &dyn NativeWebHost,
    ) -> Option<Response> {
        let (kind, found) = route(&request.path)?;
        if request.method == "OPTIONS" {
            let mut response = Response::empty(204);
            response.headers.insert(
                "allow".into(),
                found.definition.allowed_methods().join(", "),
            );
            return Some(response);
        }
        if found.definition.action(&request.method).is_none() {
            return Some(Response::empty(405));
        }
        let body = request.json().unwrap_or(serde_json::Value::Null);
        let write = request.method == "POST"
            && ((found.definition.path.ends_with("/pull-requests")
                && body.get("generate").is_none())
                || found.definition.path.ends_with("/publish")
                || found.definition.path.ends_with("/vercel") && body["action"] == "link");
        let workspace_id = found.params.workspace_id.as_deref().or_else(|| {
            if body["action"] == "link" {
                body["workspaceId"].as_str()
            } else {
                None
            }
        });
        Some(coordinate(&ctx.projects, workspace_id, write, || {
            self.dispatch_admitted(ctx, request, host, kind, found.definition, &found.params)
        }))
    }
    fn dispatch_admitted(
        &self,
        ctx: &Context,
        request: &Request,
        host: &dyn NativeWebHost,
        kind: u8,
        definition: &RouteDefinition,
        params: &Params,
    ) -> Response {
        let head = request.method == "HEAD";
        let mut ctx = ctx.clone();
        ctx.projects.authorization = Some(host.workspace_authorization());
        let facts = match host.admit(&ctx, request, definition, params) {
            Ok(facts) => facts,
            Err(error) => {
                let mut response = error_response(error);
                response.suppress_body = head;
                return response;
            }
        };
        let actor = json!({"actorUserId":ctx.projects.owner_id,"actorTenantId":ctx.projects.tenant_id,"requestId":facts.request_id,"authProvider":facts.auth_provider,"entitlementSource":facts.entitlement_source});
        let mut request = request.clone();
        if head {
            request.method = "GET".into()
        }
        let mut response =
            codevalanche_projects::files::with_actor_metadata(&ctx.projects, actor, || {
                Ok(match kind {
                    0 => self.github.handle(&ctx, &request, params),
                    1 => self.preview.handle(&ctx, &request, params),
                    _ => self.publishing.handle(&ctx, &request, params),
                })
            })
            .unwrap_or_else(error_response);
        response.suppress_body |= head;
        response
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_fn1_fn6_mutation_window_serializes_equal_resource_only() {
        use std::{
            sync::atomic::{AtomicUsize, Ordering},
            time::Duration,
        };
        let root = std::env::var_os("FN6_TEST_ROOT")
            .expect("FN6_TEST_ROOT must name an isolated worktree temporary directory");
        let root = tempfile::tempdir_in(root).unwrap();
        let ctx = codevalanche_projects::ProjectsContext {
            storage_root: root.path().into(),
            profile_dir: root.path().into(),
            home_dir: root.path().into(),
            tenant_id: "fixture".into(),
            owner_id: "owner".into(),
            now: "2026-10-28T00:00:00Z".into(),
            authorization: None,
        };
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        std::thread::scope(|scope| {
            for _ in 0..4 {
                let ctx = &ctx;
                let active = active.clone();
                let peak = peak.clone();
                scope.spawn(move || {
                    coordinate(ctx, Some("cws_shared"), true, || {
                        let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(current, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(15));
                        active.fetch_sub(1, Ordering::SeqCst);
                    })
                });
            }
        });
        assert_eq!(peak.load(Ordering::SeqCst), 1);
    }
}
