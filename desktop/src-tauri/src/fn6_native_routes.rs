//! In-process workspace web routes. Contexts come from a mounted native
//! authority; the HTTP body supplies only domain input.
use crate::proxy::http_ingress::extensions::{
    ExtensionHandler, ExtensionRequest, ExtensionResponse, Registration, BODY_CEILING,
};
use codevalanche_workspace_web::{ingress, route_for, routes};
use codevalanche_workspace_web_core::{Request, RouteDefinition};
use http::Method;
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::Arc,
};

type Methods = &'static [(&'static str, &'static str)];
const READ: Methods = &[
    ("GET", "workspace.read"),
    ("HEAD", "workspace.read"),
    ("OPTIONS", ""),
];
const EDIT: Methods = &[("POST", "workspace.edit"), ("OPTIONS", "")];
const READ_EDIT: Methods = &[
    ("GET", "workspace.read"),
    ("HEAD", "workspace.read"),
    ("POST", "workspace.edit"),
    ("OPTIONS", ""),
];
const PREVIEW_EDIT: Methods = &[
    ("GET", "workspace.preview"),
    ("HEAD", "workspace.preview"),
    ("POST", "workspace.edit"),
    ("OPTIONS", ""),
];
const SETTINGS: Methods = &[
    ("GET", "desktop.settings_read"),
    ("HEAD", "desktop.settings_read"),
    ("POST", "desktop.settings_write"),
    ("OPTIONS", ""),
];

struct Route {
    definition: &'static RouteDefinition,
    methods: Methods,
    profile: PathBuf,
}
impl ExtensionHandler for Route {
    fn methods(&self) -> Methods {
        self.methods
    }
    fn matches(&self, path: &str) -> bool {
        route_for(path).is_some_and(|r| r.definition.path == self.definition.path)
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if *method == Method::POST {
            BODY_CEILING
        } else {
            0
        }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let mut headers = BTreeMap::<String, String>::new();
        for (name, value) in request.headers {
            let value: String = value.as_bytes().iter().map(|b| char::from(*b)).collect();
            headers
                .entry(name.as_str().into())
                .and_modify(|v| {
                    v.push_str(if name == "cookie" { "; " } else { ", " });
                    v.push_str(&value);
                })
                .or_insert(value);
        }
        let target = if request.uri.scheme().is_some() {
            request.uri.to_string()
        } else {
            let host = headers.get("host").ok_or("fn6_request_origin")?;
            format!("http://{host}{}", request.uri)
        };
        let input = Request::new(
            request.method.as_str(),
            &target,
            headers,
            request.body.to_vec(),
        )
        .map_err(|_| "fn6_request_invalid")?;
        let identity = ingress::AdmittedIdentity {
            tenant_id: request.session.tenant_id.clone(),
            user_id: request.session.user_id.clone(),
            provider: request.session.provider.clone(),
            source: request.session.source.name().into(),
            jti: request.session.jti.clone(),
            issued_at_ms: request.session.issued_at_ms,
            expires_at_ms: request.session.expires_at_ms,
        };
        let answer = ingress::serve(&self.profile, &identity, &input)?;
        let body = answer.encoded_body();
        Ok(ExtensionResponse {
            status: answer.status,
            headers: answer.headers.into_iter().collect(),
            body,
        })
    }
}
fn build(
    environment: &HashMap<&str, &str>,
    path: &'static str,
) -> Option<Arc<dyn ExtensionHandler>> {
    // The same profile selected by the trusted shell owns this table and mount.
    let profile = PathBuf::from(*environment.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")?);
    if !profile.is_absolute() {
        return None;
    }
    let definition = routes().into_iter().find(|r| r.path == path)?;
    let methods = match definition.methods {
        [("GET", "workspace.read")] => READ,
        [("POST", "workspace.edit")] => EDIT,
        [("GET", "workspace.read"), ("POST", "workspace.edit")] => READ_EDIT,
        [("GET", "workspace.preview"), ("POST", "workspace.edit")] => PREVIEW_EDIT,
        [("GET", "desktop.settings_read"), ("POST", "desktop.settings_write")] => SETTINGS,
        _ => return None,
    };
    Some(Arc::new(Route {
        definition,
        methods,
        profile,
    }))
}
macro_rules! registrations {
    ($(($name:ident,$path:literal)),* $(,)?) => {
        $(fn $name(environment: &HashMap<&str,&str>) -> Option<Arc<dyn ExtensionHandler>> { build(environment,$path) })*
        pub const REGISTERED: &[Registration] = &[$(Registration {
            name: stringify!($name), flag: ingress::ROUTES_FLAG, build: $name,
        }),*];
    };
}
registrations!(
    (fn6_vercel, "/api/codevalanche-desktop/vercel"),
    (
        fn6_github_task,
        "/api/codevalanche/workspaces/[workspaceId]/github-task"
    ),
    (
        fn6_preview,
        "/api/codevalanche/workspaces/[workspaceId]/preview"
    ),
    (
        fn6_preview_logs,
        "/api/codevalanche/workspaces/[workspaceId]/preview/logs"
    ),
    (
        fn6_publish,
        "/api/codevalanche/workspaces/[workspaceId]/publish"
    ),
    (
        fn6_pull_requests,
        "/api/codevalanche/workspaces/[workspaceId]/pull-requests"
    ),
    (
        fn6_pull_request,
        "/api/codevalanche/workspaces/[workspaceId]/pull-requests/[number]"
    ),
    (
        fn6_pull_request_files,
        "/api/codevalanche/workspaces/[workspaceId]/pull-requests/[number]/files"
    ),
    (
        fn6_pull_request_watch,
        "/api/codevalanche/workspaces/[workspaceId]/pull-requests/[number]/watch"
    ),
    (
        fn6_visual_proof,
        "/api/codevalanche/workspaces/[workspaceId]/visual-proof"
    ),
    (
        fn6_import_github,
        "/api/codevalanche/workspaces/import-github"
    ),
);
