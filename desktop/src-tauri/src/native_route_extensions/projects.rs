//! Projects' adapter for the admitted native ingress. Runtime owners compose
//! their in-process host before the proxy is built; no request supplies one.
use super::artifact_versions;
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse, BODY_CEILING},
    session::AdmittedSession,
};
use ::http::Method;
use codevalanche_projects::{
    files::tree::MAX_BYTES,
    http::{self, NativeProjectsHost, NativeResponse, ProjectsRequest},
    ProjectsContext,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{Arc, OnceLock},
};

pub type SharedHost = Arc<dyn NativeProjectsHost + Send + Sync>;
pub type HostFactory = fn(&HashMap<&str, &str>) -> Option<SharedHost>;
static HOST_FACTORY: OnceLock<HostFactory> = OnceLock::new();

thread_local! {
    static SERVING: std::cell::RefCell<Option<AdmittedSession>> = const { std::cell::RefCell::new(None) };
}
/// The verifier's session for the request this thread is serving, for host
/// owners that resolve the same identity in another lot (FN-6's mounted
/// context). Set only by `serve` below from the admitted session; request
/// input never reaches it.
pub fn serving_session() -> Option<AdmittedSession> {
    SERVING.with(|current| current.borrow().clone())
}
struct Serving;
impl Serving {
    fn enter(session: &AdmittedSession) -> Self {
        SERVING.with(|current| *current.borrow_mut() = Some(session.clone()));
        Self
    }
}
impl Drop for Serving {
    fn drop(&mut self) {
        SERVING.with(|current| *current.borrow_mut() = None);
    }
}

/// Startup composition only. All required runtime services must be available
/// in the returned host; a missing authority must never be guessed from disk.
pub fn install_host_factory(factory: HostFactory) -> Result<(), HostFactory> {
    HOST_FACTORY.set(factory)
}

/// Called only under the extension's default-off flag. No partial host is
/// registered: absence keeps the existing backend responsible for the request.
pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let Some(factory) = HOST_FACTORY.get() else {
        crate::logging::warn("projects_native_host_unavailable", None);
        return None;
    };
    let absolute = |key| {
        let value = environment.get(key)?.trim();
        let path = PathBuf::from(value);
        (!value.is_empty() && path.is_absolute()).then_some(path)
    };
    let ctx = ProjectsContext {
        storage_root: absolute("CODEVALANCHE_WORKSPACE_ROOT")?,
        profile_dir: absolute("CODEVALANCHE_DESKTOP_USER_DATA_DIR")?,
        home_dir: absolute(codevalanche_platform::HOME_KEY)?,
        tenant_id: String::new(),
        owner_id: String::new(),
        now: String::new(),
        authorization: None,
    };
    let host = factory(environment)?;
    Some(Arc::new(ProjectsIngress::new(ctx, host)))
}

pub struct ProjectsIngress {
    context: ProjectsContext,
    host: SharedHost,
    deletions: Arc<std::sync::Mutex<Deletions>>,
}
impl ProjectsIngress {
    pub fn new(context: ProjectsContext, host: SharedHost) -> Self {
        Self { context, host, deletions: Default::default() }
    }
}
const METHODS: &[(&str, &str)] = &[
    ("GET", ""),
    ("HEAD", ""),
    ("POST", ""),
    ("PUT", ""),
    ("PATCH", ""),
    ("DELETE", ""),
    ("OPTIONS", ""),
];
const JSON_LIMIT: usize = 1024 * 1024;
const ATTACHMENT_LIMIT: usize = 14 * JSON_LIMIT;

/// The editor's save, read up to `BODY_CEILING`. JSON spells one byte of text
/// in one to six, so the ceiling holds a file of `MAX_BYTES`, the largest the
/// editor opens, unless about three quarters of it are control characters.
fn saves_file(method: &str, route: &http::RouteMatch<'_>) -> bool {
    method == "PUT" && route.definition.path.ends_with("/[workspaceId]/files")
}

pub(crate) fn response(native: NativeResponse) -> ExtensionResponse {
    let body = native.encoded_body();
    ExtensionResponse {
        status: native.status,
        headers: native.headers.into_iter().collect(),
        body,
    }
}
fn decoded_path(path: &str) -> Result<String, &'static str> {
    let mut decoded = Vec::new();
    for segment in path.split('/') {
        let value = percent_encoding::percent_decode_str(segment)
            .decode_utf8()
            .map_err(|_| "projects_path")?;
        if value.contains(['/', '\\']) {
            return Err("projects_path");
        }
        decoded.push(value.into_owned());
    }
    Ok(decoded.join("/"))
}
fn invalid_json(error: &str) -> ExtensionResponse {
    response(NativeResponse::json(
        400,
        json!({"ok":false,"error":error,"issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}),
    ))
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c as u32, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff))
}

fn body_too_large() -> ExtensionResponse {
    response(NativeResponse::json(
        413,
        json!({"ok":false,"error":"Request body is too large."}),
    ))
}

impl ExtensionHandler for ProjectsIngress {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        METHODS
    }
    fn matches(&self, path: &str) -> bool {
        artifact_versions::owns(path) || decoded_path(path)
            .ok()
            .is_some_and(|path| http::route_for(&path).is_some())
    }
    fn max_body(&self, method: &Method, _action: &'static str) -> usize {
        match *method {
            Method::POST => ATTACHMENT_LIMIT,
            Method::PUT | Method::PATCH | Method::DELETE => JSON_LIMIT,
            _ => 0,
        }
    }
    fn max_body_at(&self, path: &str, method: &Method, action: &'static str) -> usize {
        if artifact_versions::owns(path) {
            return if *method == Method::POST { artifact_versions::BODY_LIMIT } else { 0 };
        }
        if decoded_path(path).is_ok_and(|path| {
            http::route_for(&path).is_some_and(|route| saves_file(method.as_str(), &route))
        }) {
            return BODY_CEILING;
        }
        self.max_body(method, action)
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let _serving = Serving::enter(request.session);
        // F07: one result, from its own place, with its versions.
        if artifact_versions::owns(request.uri.path()) {
            return artifact_versions::serve(&self.context, request);
        }
        let path = decoded_path(request.uri.path())?;
        let route = http::route_for(&path).ok_or("projects_route")?;
        let method = request.method.as_str();
        let mut ctx = self.context.clone();
        // The cookie was verified by ingress, including revocations and the
        // account/tenant relationship. Environment and request JSON have no say.
        ctx.tenant_id = request.session.tenant_id.clone();
        ctx.owner_id = request.session.user_id.clone();
        ctx.now = super::fn4::canonical_now()
            .map_err(|_| "projects_clock")?;
        let mut query = BTreeMap::new();
        for (key, value) in
            url::form_urlencoded::parse(request.uri.query().unwrap_or("").as_bytes())
        {
            query
                .entry(key.into_owned())
                .or_insert_with(|| value.into_owned());
        }
        ctx.authorization = Some(self.host.workspace_authorization());
        let mut domain_request = ProjectsRequest {
            method: method.into(),
            path: path.clone(),
            query,
            headers: BTreeMap::new(),
            body: Value::Null,
        };
        for (name, value) in request.headers {
            let value: String = value
                .as_bytes()
                .iter()
                .map(|byte| char::from(*byte))
                .collect();
            domain_request
                .headers
                .entry(name.as_str().into())
                .and_modify(|current| {
                    current.push_str(", ");
                    current.push_str(&value);
                })
                .or_insert(value);
        }
        // HTTP's extension contract exposes a method-level read allowance.
        // POST needs 14 MiB for create-with-screenshot; the domain boundary
        // enforces 1 MiB for all other POSTs before any mutation is invoked.
        let mut pending = None;
        let mutating = !matches!(
            *request.method,
            Method::GET | Method::HEAD | Method::OPTIONS
        );
        if mutating && route.definition.action(method).is_some() {
            let attachment_route = method == "POST" && path == "/api/codevalanche/workspaces";
            let file_save = saves_file(method, &route);
            let limit = if attachment_route {
                ATTACHMENT_LIMIT
            } else if file_save {
                BODY_CEILING
            } else {
                JSON_LIMIT
            };
            let empty_allowed =
                path.ends_with("/git") || path.ends_with("/session-recovery/continue");
            let body = if request.body.len() > limit {
                pending = Some(body_too_large());
                Value::Null
            } else {
                let text = String::from_utf8_lossy(request.body);
                let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
                if empty_allowed && js_trim(text).is_empty() {
                    json!({})
                } else {
                    match serde_json::from_str(text) {
                        Ok(body) => body,
                        Err(_) if route.snapshot_id.is_some() => json!({}),
                        Err(_)
                            if path.ends_with("/onboarding")
                                || path.ends_with("/snapshot")
                                || path.ends_with("/selective-apply")
                                || path.ends_with("/search-replace")
                                || path.ends_with("/snapshots") =>
                        {
                            Value::Null
                        }
                        Err(_)
                            if method == "DELETE"
                                || path.ends_with("/session-recovery/end-run") =>
                        {
                            Value::Null
                        }
                        Err(_) => {
                            pending =
                                Some(invalid_json(if path == "/api/codevalanche/workspaces" {
                                    "Invalid workspace request"
                                } else if path.ends_with("/files/operation") {
                                    "Invalid file operation request"
                                } else if path.ends_with("/studio-ui-state") {
                                    "Invalid Studio UI state update."
                                } else if path.ends_with("/claude-settings-trust") {
                                    "claude_project_trust_invalid"
                                } else {
                                    "Invalid request body"
                                }));
                            Value::Null
                        }
                    }
                }
            };
            if pending.is_none()
                && path.ends_with("/session-recovery/continue")
                && !body.is_object()
            {
                pending = Some(response(NativeResponse::json(
                    400,
                    json!({"ok":false,"error":"Invalid request body"}),
                )));
            }
            if attachment_route
                && body["startScreenshot"].is_null()
                && request.body.len() > JSON_LIMIT
            {
                pending = Some(body_too_large());
            }
            // Only the text of a file that would open again may pass JSON_LIMIT;
            // the other fields together stay within it.
            if file_save
                && request.body.len() > JSON_LIMIT
                && !body.as_object().is_some_and(|fields| {
                    let rest = fields.iter().filter(|(key, _)| *key != "content");
                    body["content"].as_str().is_some_and(|text| text.len() as u64 <= MAX_BYTES)
                        && rest.map(|(key, value)| key.len() + value.to_string().len()).sum::<usize>() <= JSON_LIMIT
                })
            {
                pending = Some(body_too_large());
            }
            domain_request.body = body;
        }
        // Decode without acting, then admit once with the actual body and
        // headers. Even malformed-body answers must follow live authorization.
        let facts = if method != "OPTIONS" && route.definition.action(method).is_some() {
            match self.host.admit(&ctx, &domain_request, &route) {
                Ok(mut facts) => {
                    if let Some(id) = domain_request
                        .headers
                        .get("x-request-id")
                        .map(|s| js_trim(s))
                        .filter(|s| {
                            !s.is_empty()
                                && s.len() <= 128
                                && s.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
                        })
                    {
                        facts.request_id = id.into();
                    }
                    facts.auth_provider = request.session.provider.clone();
                    Some(facts)
                }
                Err(error) => {
                    let mut denied = http::error_response(error);
                    denied.suppress_body = *request.method == Method::HEAD;
                    return Ok(response(denied));
                }
            }
        } else {
            None
        };
        if let Some(response) = pending {
            return Ok(response);
        }
        let host = RequestHost {
            inner: self.host.as_ref(),
            facts,
            shared: &self.host,
            deletions: &self.deletions,
        };
        codevalanche_projects::read_scope::serve(
            method,
            route.definition.path,
            crate::proxy::http_ingress::client_gone::current(),
            || {
                // Admission has completed. Skip an abandoned read before disk
                // access and check again before serializing a potentially large
                // answer. A status code alone never proves a disconnect.
                if codevalanche_projects::read_scope::is_cancelled() {
                    return Ok(response(NativeResponse::empty(499)));
                }
                let native = http::dispatch(&ctx, &domain_request, &host).ok_or("projects_route")?;
                if codevalanche_projects::read_scope::is_cancelled() {
                    return Ok(response(NativeResponse::empty(499)));
                }
                Ok(response(native))
            },
        )
    }
}

/// Preserve the host's live authorization while attaching the ingress's
/// trusted transport identity to mutation receipts.
struct RequestHost<'a> {
    inner: &'a dyn NativeProjectsHost,
    facts: Option<http::TrustedRequestFacts>,
    shared: &'a SharedHost,
    deletions: &'a Arc<std::sync::Mutex<Deletions>>,
}
/// Bug 10: the accounts whose deletions left from an earlier run were resumed, and the
/// deletions this run has under way (a list read meanwhile does not start them twice).
#[derive(Default)]
struct Deletions {
    resumed: std::collections::BTreeSet<String>,
    running: std::collections::BTreeSet<(String, String)>,
}
/// Bug 10 (Maintainer, 5 Dec 2026): Remove project's deletion, after its answer, on its own thread
/// with the session the request was served for. One refused (a file in use, a conversation still
/// running) stays asked for and is tried again at the next start.
fn delete_projects_later(host: SharedHost, deletions: Arc<std::sync::Mutex<Deletions>>, ctx: ProjectsContext, ids: Vec<String>) {
    let ids: Vec<String> = match deletions.lock() {
        Ok(mut state) => ids.into_iter().filter(|id| state.running.insert((ctx.tenant_id.clone(), id.clone()))).collect(),
        Err(_) => return,
    };
    if ids.is_empty() {
        return;
    }
    let session = serving_session();
    let _ = std::thread::Builder::new().name("project-deletion".into()).spawn(move || {
        let _serving = session.as_ref().map(Serving::enter);
        for id in ids {
            let started = std::time::Instant::now();
            let deleted = codevalanche_projects::registry::delete_removed_with_services(&ctx, &id, host.automations(), host.lifecycle());
            let line = json!({ "elapsedMs": started.elapsed().as_millis() as u64, "code": deleted.as_ref().err().map(|e| e.code.clone()) });
            match deleted {
                Ok(_) => crate::logging::info("Project deleted after its answer", Some(line)),
                Err(_) => crate::logging::warn("Project deletion left for the next start", Some(line)),
            }
            if let Ok(mut state) = deletions.lock() {
                state.running.remove(&(ctx.tenant_id.clone(), id));
            }
        }
    });
}
impl NativeProjectsHost for RequestHost<'_> {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        self.inner.workspace_authorization()
    }
    fn admit(
        &self,
        _: &ProjectsContext,
        _: &ProjectsRequest,
        _: &http::RouteMatch<'_>,
    ) -> codevalanche_projects::ProjectsResult<http::TrustedRequestFacts> {
        let facts = self.facts.as_ref().ok_or_else(|| {
            codevalanche_projects::ProjectsError::new(
                500,
                "projects_admission_missing",
                "Projects admission is unavailable.",
            )
        })?;
        Ok(http::TrustedRequestFacts {
            request_id: facts.request_id.clone(),
            auth_provider: facts.auth_provider.clone(),
            entitlement_source: facts.entitlement_source.clone(),
        })
    }
    fn check_project_root(
        &self,
        c: &ProjectsContext,
        p: &std::path::Path,
        id: Option<&str>,
    ) -> codevalanche_projects::ProjectsResult<()> {
        self.inner.check_project_root(c, p, id)
    }
    fn readiness_facts(&self) -> http::ReadinessFacts {
        self.inner.readiness_facts()
    }
    fn onboarding_model(
        &self,
        c: &ProjectsContext,
    ) -> codevalanche_projects::ProjectsResult<(PathBuf, Value)> {
        self.inner.onboarding_model(c)
    }
    fn recovery(&self) -> &dyn codevalanche_projects::recovery::RecoveryHost {
        self.inner.recovery()
    }
    fn notifications(&self) -> &dyn codevalanche_projects::notifications::NotificationSources {
        self.inner.notifications()
    }
    fn settings(&self) -> &dyn codevalanche_projects::preferences::ProjectsSettingsService {
        self.inner.settings()
    }
    fn automations(&self) -> &dyn codevalanche_projects::registry::ProjectAutomationService {
        self.inner.automations()
    }
    fn lifecycle(&self) -> &dyn codevalanche_projects::registry::ProjectLifecycleService {
        self.inner.lifecycle()
    }
    fn prepare_projects(
        &self,
        c: &ProjectsContext,
        id: Option<&str>,
    ) -> codevalanche_projects::ProjectsResult<()> {
        self.inner.prepare_projects(c, id)
    }
    fn checkpoint_runtime_sources(
        &self,
        c: &ProjectsContext,
        m: &Value,
    ) -> codevalanche_projects::ProjectsResult<
        codevalanche_projects::snapshots::CheckpointRuntimeSources,
    > {
        self.inner.checkpoint_runtime_sources(c, m)
    }
    fn preview_session(
        &self,
        c: &ProjectsContext,
        m: &Value,
    ) -> codevalanche_projects::ProjectsResult<Value> {
        self.inner.preview_session(c, m)
    }
    fn git_external_operation(
        &self,
        c: &ProjectsContext,
        m: &Value,
        method: &str,
        q: &BTreeMap<String, String>,
        b: &Value,
    ) -> codevalanche_projects::ProjectsResult<NativeResponse> {
        self.inner.git_external_operation(c, m, method, q, b)
    }
    fn deletes_projects_later(&self) -> bool {
        true
    }
    fn delete_project_later(&self, c: &ProjectsContext, id: &str) {
        delete_projects_later(self.shared.clone(), self.deletions.clone(), c.clone(), vec![id.to_owned()]);
    }
    fn resume_project_deletions(&self, c: &ProjectsContext) {
        let first = self.deletions.lock().map(|mut state| state.resumed.insert(c.tenant_id.clone())).unwrap_or(false);
        if first {
            let ids = codevalanche_projects::registry::requested_deletions(c);
            delete_projects_later(self.shared.clone(), self.deletions.clone(), c.clone(), ids);
        }
    }
}

#[cfg(test)]
#[path = "projects_ingress_tests.rs"]
mod ingress_tests;
