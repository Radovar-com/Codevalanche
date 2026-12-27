//! HTTP-shaped in-process adapters for the native ingress route table.
//! No transport, session verifier or Node bridge is defined here.
use crate::{error::ProjectsErrorDetails, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub use crate::refusal::refusal;
include!("route_definition.rs");
impl RouteDefinition {
    pub fn action(&self, method: &str) -> Option<&'static str> {
        let method = if method == "HEAD" { "GET" } else { method };
        self.methods
            .iter()
            .find_map(|(m, a)| (*m == method).then_some(*a))
    }
    pub fn allowed_methods(&self) -> Vec<&'static str> {
        let mut methods = self.methods.iter().map(|m| m.0).collect::<Vec<_>>();
        if methods.contains(&"GET") {
            methods.push("HEAD")
        }
        methods.push("OPTIONS");
        methods.sort_unstable();
        methods.dedup();
        methods
    }
}
const READ: &[(&str, &str)] = &[("GET", "workspace.read")];
const READ_EDIT: &[(&str, &str)] = &[("GET", "workspace.read"), ("POST", "workspace.edit")];
const EDIT: &[(&str, &str)] = &[("POST", "workspace.edit")];
pub const ROUTES: &[RouteDefinition] = &[
    RouteDefinition {
        path: "/api/codevalanche-desktop/folders",
        methods: &[("GET", "desktop.settings_read")],
    },
    RouteDefinition {
        path: "/api/codevalanche-desktop/onboarding",
        methods: &[
            ("GET", "desktop.settings_read"),
            ("POST", "desktop.settings_write"),
        ],
    },
    RouteDefinition {
        path: "/api/codevalanche-desktop/session-recovery",
        methods: READ,
    },
    RouteDefinition {
        path: "/api/codevalanche-desktop/session-recovery/continue",
        methods: &[("POST", "agent.run")],
    },
    RouteDefinition {
        path: "/api/codevalanche-desktop/session-recovery/end-run",
        methods: &[("POST", "agent.run")],
    },
    RouteDefinition {
        path: "/api/codevalanche-desktop/session-recovery/snapshot",
        methods: &[("PUT", "workspace.edit")],
    },
    RouteDefinition {
        path: "/api/codevalanche/activity-inbox",
        methods: READ,
    },
    RouteDefinition {
        path: "/api/codevalanche/unread-notifications",
        methods: READ,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces",
        methods: READ_EDIT,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]",
        methods: &[
            ("GET", "workspace.read"),
            ("PATCH", "workspace.edit"),
            ("DELETE", "workspace.delete"),
        ],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/claude-settings-trust",
        methods: &[("GET", "workspace.read"), ("PUT", "workspace.edit")],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/compare",
        methods: READ,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/compare/selective-apply",
        methods: EDIT,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/files",
        methods: &[
            ("GET", "workspace.read"),
            ("POST", "workspace.edit"),
            ("PUT", "workspace.edit"),
        ],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/files/operation",
        methods: EDIT,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/files/status",
        methods: READ,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/git",
        methods: READ_EDIT,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/search-replace",
        methods: READ_EDIT,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/snapshots/[snapshotId]",
        methods: READ_EDIT,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/studio-files",
        methods: READ,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/studio-panels",
        methods: READ,
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/studio-ui-state",
        methods: &[("GET", "workspace.read"), ("PATCH", "workspace.edit")],
    },
    RouteDefinition {
        path: "/api/readiness",
        methods: &[("GET", "")],
    },
];
#[derive(Debug)]
pub struct RouteMatch<'a> {
    pub definition: &'static RouteDefinition,
    pub workspace_id: Option<&'a str>,
    pub snapshot_id: Option<&'a str>,
}
pub fn route_for(path: &str) -> Option<RouteMatch<'_>> {
    let actual = path.split('/').collect::<Vec<_>>();
    ROUTES.iter().find_map(|definition| {
        let pattern = definition.path.split('/').collect::<Vec<_>>();
        if pattern.len() != actual.len() {
            return None;
        }
        let mut workspace = None;
        let mut snapshot = None;
        for (p, a) in pattern.iter().zip(&actual) {
            match *p {
                "[workspaceId]" if !a.is_empty() => workspace = Some(*a),
                "[snapshotId]" if !a.is_empty() => snapshot = Some(*a),
                p if p == *a => (),
                _ => return None,
            }
        }
        Some(RouteMatch {
            definition,
            workspace_id: workspace,
            snapshot_id: snapshot,
        })
    })
}
#[derive(Clone)]
pub struct ProjectsRequest {
    pub method: String,
    pub path: String,
    pub query: BTreeMap<String, String>,
    /// Fetch-normalized request headers for the native authorization owner,
    /// including Content-Type-dependent conversation erasure checks.
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}
/// See [`NativeResponse::mark_held`].
pub const HELD_HEADER: &str = "x-codevalanche-held";
#[derive(Debug)]
pub struct NativeResponse {
    pub status: u16,
    pub body: Value,
    pub headers: BTreeMap<String, String>,
    pub suppress_body: bool,
}
impl NativeResponse {
    /// The ingress writes these bytes verbatim. HEAD/OPTIONS/405 responses skip
    /// serialization, and JSON uses the incumbent JavaScript number spelling.
    pub fn encoded_body(&self) -> Vec<u8> {
        if self.suppress_body {
            vec![]
        } else {
            crate::fs::json_stringify(&self.body, false).into_bytes()
        }
    }
    pub fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            body,
            headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
            suppress_body: false,
        }
    }
    /// n10 H3.3: the route held this answer on purpose (a long poll that
    /// waits for work, such as a browser agent's command read). The shell's
    /// slow-answer trace skips it; the mark is a header the shell removes
    /// before the answer leaves.
    pub fn mark_held(&mut self) {
        self.headers.insert(HELD_HEADER.into(), "1".into());
    }
    pub fn held_on_purpose(&self) -> bool {
        self.headers.get(HELD_HEADER).is_some_and(|v| v == "1")
    }
    pub fn empty(status: u16) -> Self {
        Self {
            status,
            body: Value::Null,
            headers: BTreeMap::new(),
            suppress_body: true,
        }
    }
}
pub fn error_response(error: ProjectsError) -> NativeResponse {
    let mut body = json!({"ok":false,"error":error.message});
    if !error.code.is_empty() {
        body["code"] = json!(error.code)
    }
    if let Some(details) = error.details {
        append_project_error_fields(&mut body, details);
    }
    NativeResponse::json(error.status, body)
}

fn append_project_error_fields(body: &mut Value, details: ProjectsErrorDetails) {
    if let ProjectsErrorDetails::Object(fields) = details {
        for (key, value) in fields {
            if !["ok", "error", "code"].contains(&key.as_str()) {
                body[&key] = value
            }
        }
    }
}
/// Why the project refused to create, save, rename, duplicate or delete a file.
/// The Files panel picks its sentence by these codes, never by the English text.
pub const FILE_WRITE_REFUSAL_CODES: [&str; 3] = ["workspace_file_exists", "unsafe_workspace_path", "protected_workspace_path"];
/// Domain errors retain useful private classifications. Only codes explicitly
/// published by each retained route cross the HTTP adapter boundary.
pub fn route_error_response(
    route: &RouteMatch<'_>,
    method: &str,
    mut error: ProjectsError,
) -> NativeResponse {
    let path = route.definition.path;
    let code = error.code.as_str();
    let public = if path.ends_with("/git") {
        error.message.starts_with("codevalanche_workspace_git_")
            || error.message.starts_with("codevalanche_git_read_model_")
            || [
                "inside_another_repository",
                "git_identity_missing",
                "private_page_staged",
                "git_version_unsupported",
                "external_filter_blocked",
                "git_request_invalid",
                "patch_required",
                "surface_invalid",
                "branch_required",
                "worktree_target_required",
                "original_branch_invalid",
                "action_invalid",
            ]
            .contains(&code)
    } else if path.ends_with("/files") || path.ends_with("/files/operation") {
        [
            "workspace_file_not_found",
            "workspace_file_unsupported",
            "workspace_file_conflict",
            "workspace_file_not_utf8",
            "selective_apply_receipt_rejected",
        ]
        .contains(&code)
            || method != "GET" && FILE_WRITE_REFUSAL_CODES.contains(&code)
    } else if path.ends_with("/search-replace") {
        ![
            "io_error",
            "invalid_json",
            "path_invalid",
            "unsafe_workspace_path",
            "invalid_request",
            "workspace_not_found",
            "conformance_hard_gate",
            "mutation_engine_failed",
            "mutation_recovery_failed",
        ]
        .contains(&code)
    } else if path == "/api/codevalanche/workspaces" && method == "POST" {
        code.starts_with("folder_")
            || [
                "invalid_attachment",
                "attachment_mime_extension_mismatch",
                "start_screenshot_required",
            ]
            .contains(&code)
    } else if path == "/api/codevalanche/workspaces/[workspaceId]" && method == "GET" {
        // The window says that the project's folder was moved or replaced only when it is told so;
        // without the code it took the project for a deleted one and went Home without a word.
        matches!(code, "folder_unavailable" | "folder_replaced")
    } else if path == "/api/codevalanche/workspaces/[workspaceId]" && method == "PATCH" {
        code == "workspace_name_taken"
    } else if path == "/api/codevalanche/workspaces/[workspaceId]" && method == "DELETE" {
        // The Remove dialog names why a deletion was refused; without the code
        // every refusal read as the same "Could not delete the project."
        code.starts_with("project_delete_")
    } else if path.ends_with("/studio-ui-state") && method == "PATCH" {
        // Plan fundație A2: the composer says why a draft was not saved.
        matches!(code, "studio_composer_drafts_full" | "studio_composer_draft_conflict")
    } else {
        false
    };
    if path.ends_with("/git") && code == "git_identity_missing" {
        if let Some(Value::Object(details)) = error.details.as_mut() {
            if let Some(missing) = details.remove("missing") {
                details.insert("missingIdentityFields".into(), missing);
            }
        }
    }
    if !public {
        error.code.clear();
    }
    if path.ends_with("/git") {
        let mut body = refusal(error.message);
        if !error.code.is_empty() {
            body["code"] = json!(error.code);
        }
        if let Some(details) = error.details {
            append_project_error_fields(&mut body, details);
        }
        return NativeResponse::json(error.status, body);
    }
    error_response(error)
}

#[derive(Clone)]
pub struct ReadinessFacts {
    pub development: bool,
    pub identity_adapter: String,
    pub allow_local_dev: bool,
    pub enterprise_required: bool,
    pub enterprise_secret_present: bool,
    pub durable_audit_sink: bool,
}
const SKIP:&str="Production identity checks are skipped only when NODE_ENV explicitly declares development or test.";
pub fn readiness_response(ctx: &ProjectsContext, facts: &ReadinessFacts) -> NativeResponse {
    let check = |name: &str, pass: bool, message: &str| {
        if pass {
            json!({"name":name,"status":"pass"})
        } else {
            json!({"name":name,"status":"fail","message":message})
        }
    };
    let skip = |name: &str, message: &str| json!({"name":name,"status":"skip","message":message});
    let checks = vec![
        crate::readiness::workspace_storage_probe(ctx),
        if facts.enterprise_required {
            check("enterprise_auth_secret",facts.enterprise_secret_present,"CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET is required when enterprise auth is enabled.")
        } else {
            skip("enterprise_auth_secret", "Enterprise auth is not required.")
        },
        if facts.development {
            skip("production_identity_adapter", SKIP)
        } else {
            check(
                "production_identity_adapter",
                facts.identity_adapter != "local-dev",
                "Identity adapter local-dev is forbidden in production.",
            )
        },
        if facts.development {
            skip("production_local_dev_flag", SKIP)
        } else {
            check(
                "production_local_dev_flag",
                !facts.allow_local_dev,
                "CODEVALANCHE_ALLOW_LOCAL_DEV forbidden in production.",
            )
        },
        if facts.enterprise_required {
            check(
                "enterprise_audit_sink",
                facts.durable_audit_sink,
                "Enterprise auth is required but no durable audit sink is configured.",
            )
        } else {
            skip("enterprise_audit_sink", "Enterprise auth is not required.")
        },
    ];
    let ok = checks.iter().all(|v| v["status"] != "fail");
    match ctx.timestamp() {
        Ok(timestamp) => NativeResponse::json(
            if ok { 200 } else { 503 },
            json!({"ok":ok,"status":if ok{"pass"}else{"fail"},"timestamp":timestamp,"checks":checks}),
        ),
        Err(error) => error_response(error),
    }
}

pub struct TrustedRequestFacts {
    pub request_id: String,
    pub auth_provider: String,
    pub entitlement_source: String,
}
/// Native ingress supplies live session/audit/root grants, while the native
/// Settings, Automations and Runs owners supply their respective services.
/// Every method is required: missing live authorities cannot look like success.
pub trait NativeProjectsHost {
    fn workspace_authorization(&self) -> std::sync::Arc<dyn crate::WorkspaceAuthorization>;
    fn admit(
        &self,
        ctx: &ProjectsContext,
        request: &ProjectsRequest,
        route: &RouteMatch<'_>,
    ) -> ProjectsResult<TrustedRequestFacts>;
    fn check_project_root(
        &self,
        ctx: &ProjectsContext,
        root: &Path,
        workspace_id: Option<&str>,
    ) -> ProjectsResult<()>;
    fn readiness_facts(&self) -> ReadinessFacts;
    fn onboarding_model(&self, ctx: &ProjectsContext) -> ProjectsResult<(PathBuf, Value)>;
    fn recovery(&self) -> &dyn crate::recovery::RecoveryHost;
    fn notifications(&self) -> &dyn crate::notifications::NotificationSources;
    fn settings(&self) -> &dyn crate::preferences::ProjectsSettingsService;
    fn automations(&self) -> &dyn crate::registry::ProjectAutomationService;
    fn lifecycle(&self) -> &dyn crate::registry::ProjectLifecycleService;
    /// Bug 10 (5 Dec 2026): `true` when the host finishes a requested project deletion on its own
    /// thread ([`Self::delete_project_later`]); Remove project then answers once the request is durable.
    fn deletes_projects_later(&self) -> bool {
        false
    }
    fn delete_project_later(&self, _ctx: &ProjectsContext, _workspace_id: &str) {}
    /// The deletions asked for before a restart (`registry::requested_deletions`), when a list is read.
    fn resume_project_deletions(&self, _ctx: &ProjectsContext) {}
    fn prepare_projects(
        &self,
        ctx: &ProjectsContext,
        workspace_id: Option<&str>,
    ) -> ProjectsResult<()>;
    fn preview_session(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Value>;
    fn git_external_operation(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
        method: &str,
        query: &BTreeMap<String, String>,
        body: &Value,
    ) -> ProjectsResult<NativeResponse>;
}

pub fn dispatch(
    ctx: &ProjectsContext,
    request: &ProjectsRequest,
    host: &dyn NativeProjectsHost,
) -> Option<NativeResponse> {
    let route = route_for(&request.path)?;
    if request.method == "OPTIONS" {
        let mut response = NativeResponse::empty(204);
        response.headers.insert(
            "allow".into(),
            route.definition.allowed_methods().join(", "),
        );
        return Some(response);
    }
    if route.definition.action(&request.method).is_none() {
        return Some(NativeResponse::empty(405));
    }
    let mut admitted_context = ctx.clone();
    admitted_context.authorization = Some(host.workspace_authorization());
    let ctx = &admitted_context;
    let is_head = request.method == "HEAD";
    let facts = match host.admit(ctx, request, &route) {
        Ok(v) => v,
        Err(error) => {
            let mut response = error_response(error);
            response.suppress_body = is_head;
            return Some(response);
        }
    };
    let actor = json!({"actorUserId":ctx.owner_id,"actorTenantId":ctx.tenant_id,"requestId":facts.request_id,"authProvider":facts.auth_provider,"entitlementSource":facts.entitlement_source});
    let normalized = if is_head {
        let mut normalized = request.clone();
        normalized.method = "GET".into();
        Some(normalized)
    } else {
        None
    };
    let request = normalized.as_ref().unwrap_or(request);
    crate::answer_steps::begin();
    let mut response = crate::files::with_actor_metadata(ctx, actor, || {
        Ok(dispatch_admitted(ctx, request, &route, host))
    })
    .unwrap_or_else(error_response);
    if let Some(steps) = crate::answer_steps::finish() {
        response.headers.insert(crate::answer_steps::STEPS_HEADER.into(), steps);
    }
    response.suppress_body |= is_head;
    if matches!(
        route.definition.path,
        "/api/codevalanche-desktop/folders"
            | "/api/codevalanche-desktop/onboarding"
            | "/api/codevalanche/activity-inbox"
            | "/api/codevalanche/unread-notifications"
    ) {
        response
            .headers
            .insert("cache-control".into(), "no-store".into());
    }
    if route.definition.path.ends_with("/studio-ui-state") {
        response
            .headers
            .insert("cache-control".into(), "no-store, max-age=0".into());
    } else if (route.definition.path.ends_with("/studio-files")
        && (response.status == 200
            || request.query.contains_key("folder")
            || request
                .query
                .get("path")
                .is_some_and(|s| s.chars().count() > 4096)))
        || route.definition.path.ends_with("/studio-panels") && response.status == 200
    {
        response
            .headers
            .insert("cache-control".into(), "no-store".into());
    }
    Some(response)
}
fn dispatch_admitted(
    ctx: &ProjectsContext,
    r: &ProjectsRequest,
    route: &RouteMatch<'_>,
    host: &dyn NativeProjectsHost,
) -> NativeResponse {
    let method = r.method.as_str();
    let body = &r.body;
    let query = &r.query;
    if route.definition.path == "/api/readiness" {
        return readiness_response(ctx, &host.readiness_facts());
    }
    if route.workspace_id.is_some()
        || matches!(
            route.definition.path,
            "/api/codevalanche/workspaces"
                | "/api/codevalanche/activity-inbox"
                | "/api/codevalanche/unread-notifications"
                | "/api/codevalanche-desktop/folders"
        )
    {
        if let Err(error) = host.prepare_projects(ctx, route.workspace_id) {
            return error_response(error);
        }
    }
    if route.definition.path.ends_with("/git")
        && crate::git::requires_external_owner(method, query, body)
    {
        return (|| -> ProjectsResult<NativeResponse> {
            let id = route.workspace_id.unwrap();
            let manifest = ctx.manifest(id)?;
            host.check_project_root(ctx, &ctx.root(&manifest)?, Some(id))?;
            host.git_external_operation(ctx, &manifest, method, query, body)
        })()
        .unwrap_or_else(|e| route_error_response(route, method, e));
    }
    if route.definition.path.ends_with("/claude-settings-trust") {
        // F1: the incumbent answers every store failure, including an
        // unreadable workspace, as 409 `claude_project_trust_unavailable`.
        let id = route.workspace_id.expect("matched workspace route");
        let root = ctx.manifest(id).and_then(|manifest| {
            host.check_project_root(ctx, &ctx.root(&manifest)?, Some(id))?;
            Ok(manifest["rootDir"].as_str().unwrap_or("").to_owned())
        });
        let now = ctx.timestamp().unwrap_or_default();
        let (status, body, no_store) = crate::claude_trust::route(method, root, Some(body), ctx.profile_dir.to_str(), &now);
        let mut response = NativeResponse::json(status, body);
        if no_store {
            response.headers.insert("cache-control".into(), "no-store".into());
        }
        return response;
    }
    if matches!(route.definition.path, "/api/codevalanche/activity-inbox" | "/api/codevalanche/unread-notifications") {
        let root_guard =
            |root: &Path, id: Option<&str>| host.check_project_root(ctx, root, id);
        return crate::notifications::http_reply(
            ctx,
            method,
            route.definition.path.rsplit('/').next().unwrap(),
            query,
            body,
            host.notifications(),
            Some(&root_guard),
        ).unwrap_or_else(|e| route_error_response(route, method, e));
    }
    let creation_status = std::cell::Cell::new(201);
    let result = (|| -> ProjectsResult<Value> {
        match route.definition.path {
            "/api/codevalanche-desktop/folders" => crate::folders::handle_with_cwd_and_settings(
                ctx, query, &std::env::current_dir()?, host.settings(),
            ).or_else(|error| {
                use crate::files::reply::{BrowseFolders, FolderQueryInvalid, No, Writer};
                if error.code == "folders_query_invalid" {
                    Ok(Writer::<BrowseFolders>::send(FolderQueryInvalid { ok: No, error: error.message }))
                } else {
                    Err(error)
                }
            }),
            "/api/codevalanche-desktop/onboarding" => {
                if method == "GET" {
                    let (root, facts) = match host.onboarding_model(ctx) {
                        Ok(input) => input,
                        Err(error) if error.status == 503 && error.details.is_none() => {
                            use crate::files::reply::{OnboardingNo, OnboardingRefused, ReadOnboarding, Writer};
                            return Ok(Writer::<ReadOnboarding>::send(OnboardingRefused {
                                ok: OnboardingNo, error: error.message,
                            }));
                        }
                        Err(error) => return Err(error),
                    };
                    Ok(crate::onboarding::space_report(
                        &facts,
                        crate::onboarding::available_bytes(&root),
                    ))
                } else if body["action"].as_str().is_some_and(|s| {
                    s.chars().count() <= 64 && s.trim() == "create_sample_project"
                }) {
                    Ok(crate::onboarding::create_sample(&ctx.home_dir))
                } else {
                    use crate::files::reply::{CreateSample, OnboardingNo, SampleInvalid, Writer};
                    Ok(Writer::<CreateSample>::send(SampleInvalid {
                        ok: OnboardingNo, error: "Unknown onboarding action.".into(),
                    }))
                }
            }
            "/api/codevalanche-desktop/session-recovery" => {
                // The Studio's boot asks only which project to open; the
                // recovery card asks for the whole plan (speed audit item 6).
                if query.get("scope").map(String::as_str) == Some("selection") {
                    Ok(crate::recovery::read_selection(ctx))
                } else {
                    Ok(crate::recovery::read_plan(ctx, host.recovery()))
                }
            }
            "/api/codevalanche-desktop/session-recovery/snapshot" => {
                Ok(crate::recovery::save_snapshot(ctx, body))
            }
            "/api/codevalanche-desktop/session-recovery/continue" => {
                crate::recovery::continue_session(
                    ctx,
                    body["resumeToken"].as_str().unwrap_or(""),
                    body["runId"].as_str().unwrap_or(""),
                    host.recovery(),
                )
            }
            "/api/codevalanche-desktop/session-recovery/end-run" => {
                crate::recovery::end_session(ctx, host.recovery())
            }
            "/api/codevalanche/workspaces" | "/api/codevalanche/workspaces/[workspaceId]" => {
                if method == "PATCH" && !body.is_object() {
                    return Err(ProjectsError::new(400, "", "Invalid request body"));
                }
                // Bug 10: the deletion runs after the answer; bug 9: the list resumes the ones left.
                match (method, route.workspace_id) {
                    ("DELETE", Some(id)) if host.deletes_projects_later() => {
                        let answer = crate::registry::request_deletion(ctx, id)?;
                        host.delete_project_later(ctx, id);
                        return Ok(answer);
                    }
                    ("GET", None) => host.resume_project_deletions(ctx),
                    _ => {}
                }
                if method != "DELETE" {
                    if let Some(id) = route.workspace_id {
                        let manifest = ctx.manifest(id)?;
                        host.check_project_root(ctx, &ctx.root(&manifest)?, Some(id))?;
                    }
                }
                // Deletion validates retained registry identity/intents even if
                // the code root or live manifest disappeared. Native admission
                // above must authorize this maintenance resource by its ID.
                let root_guard =
                    |root: &Path, id: Option<&str>| host.check_project_root(ctx, root, id);
                crate::registry::handle_with_root_guard_and_creation_status(
                    ctx,
                    method,
                    route.workspace_id,
                    query,
                    body,
                    host.settings(),
                    host.automations(),
                    host.lifecycle(),
                    Some(&root_guard),
                    Some(&|status| creation_status.set(status)),
                )
            }
            _ => {
                let id = route.workspace_id.expect("matched workspace route");
                let manifest = ctx.manifest(id)?;
                let root = ctx.root(&manifest)?;
                host.check_project_root(ctx, &root, Some(id))?;
                let prefix = format!("/api/codevalanche/workspaces/{id}/");
                let tail = r.path.strip_prefix(&prefix).unwrap_or("");
                // SOL-24n 0010: an agent's conversation reads Git and Files in its own copy.
                let copy = query.get(crate::git::AGENT_COPY_QUERY).map(String::as_str);
                match tail.split('/').next().unwrap_or("") {
                    "files" if copy.is_some() => {
                        let scoped = crate::git::scope_to_agent_copy(ctx, manifest.clone(), copy);
                        // Text shown from a copy that is gone by now is not the project folder's either.
                        let from_copy = crate::git::scoped_to_agent_copy(&scoped) || query.contains_key(crate::git::AGENT_COPY_SHOWN_QUERY);
                        if from_copy && method != "GET" {
                            // Edits from Files keep going to the project folder's own paths.
                            Err(ProjectsError::new(409, "agent_copy_scope_refused", "Files in the agent's copy are read-only here."))
                        } else {
                            let mut answer = crate::files::handle(ctx, &scoped, method, tail, query, body)?;
                            crate::git::name_agent_copy(&scoped, &mut answer);
                            Ok(answer)
                        }
                    }
                    "files" => crate::files::handle(ctx, &manifest, method, tail, query, body),
                    "git" => {
                        let scoped = crate::git::scope_to_agent_copy(ctx, manifest.clone(), copy);
                        crate::git::handle_with_settings(ctx, &scoped, method, query, body, host.settings().desktop_settings_store())
                    }
                    "snapshots" => crate::snapshots::handle(ctx, &manifest, method, tail, query, body),
                    "compare" => crate::compare::handle(ctx, &manifest, method, tail, query, body),
                    "search-replace" => {
                        crate::search::handle(ctx, &manifest, method, tail, query, body)
                    }
                    // SOL-24n 0010: the Files tree of an agent's conversation is its copy's.
                    "studio-files" if method == "GET" && copy.is_some() => {
                        let scoped = crate::git::scope_to_agent_copy(ctx, manifest.clone(), copy);
                        let mut answer = crate::studio::handle(ctx, &scoped, method, tail, query, body)?;
                        if let Some(details) = answer.get_mut("details") {
                            crate::git::name_agent_copy(&scoped, details);
                        }
                        Ok(answer)
                    }
                    "studio-files" | "studio-panels" | "studio-ui-state" => {
                        if tail == "studio-panels" {
                            let preview = host.preview_session(ctx, &manifest)?;
                            crate::studio::set_preview_session(ctx, &manifest, preview)?;
                        }
                        crate::studio::handle(ctx, &manifest, method, tail, query, body)
                    }
                    _ => Err(ProjectsError::new(404, "", "Not found")),
                }
            }
        }
    })();
    match result {
        Err(error) => route_error_response(route, method, error),
        Ok(body) => {
            let selector = if route.definition.path == "/api/codevalanche-desktop/folders" {
                &body
            } else {
                &r.body
            };
            let status = if route.definition.path == "/api/codevalanche-desktop/session-recovery/snapshot"
                && body["ok"] == false
            {
                400
            } else if route.definition.path == "/api/codevalanche-desktop/onboarding" {
                crate::files::reply::status(method, route.definition.path, &body)
                    .unwrap_or(400)
            } else if method == "POST" && route.definition.path == "/api/codevalanche/workspaces" {
                creation_status.get()
            } else if let Some(status) = crate::files::reply::status(method, route.definition.path, selector) {
                status
            } else if body["ok"] == false
                && (route.definition.path.ends_with("/git")
                    || route.definition.path.ends_with("/session-recovery/end-run")
                    || route
                        .definition
                        .path
                        .ends_with("/session-recovery/continue"))
            {
                409
            } else {
                200
            };
            NativeResponse::json(status, body)
        }
    }
}
