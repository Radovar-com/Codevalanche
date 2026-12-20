//! The live owners FN-1's Projects host delegates to, one adapter per lot.
//! Each adapter calls its owner in-process; none answers for a missing owner.
use codevalanche_desktop_domain_api::{automations, settings};
use codevalanche_projects::{
    http::{NativeResponse, ProjectsRequest, ReadinessFacts, RouteMatch, TrustedRequestFacts},
    notifications::{Conversation, NotificationSources, PausedRun, PersistedSources, TerminalRun},
    preferences::ProjectsSettingsService,
    registry::ProjectAutomationService,
    ProjectsContext, ProjectsError, ProjectsResult, WorkspaceAuthorization,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Arc,
};

fn unavailable(code: &str, message: &str) -> ProjectsError {
    ProjectsError::new(503, code, message)
}

// ---------------------------------------------------------------------------
// Admission and workspace authorization: the shell's native session authority.
// ---------------------------------------------------------------------------

/// The 131 ingress admits only sessions Node resolves with LocalDev
/// entitlements (`proxy::http_ingress::session::SessionConfig::profile_ok`):
/// global roles `owner` and `tenant_admin` in the signed session's own tenant,
/// no local constraints. Node's `AuthorizationService.decide` then allows every
/// Projects action on an in-tenant resource; the tenant is checked by
/// `ProjectsContext::authorize_workspace` before this policy runs.
pub struct LocalDevWorkspaceAuthorization;
impl WorkspaceAuthorization for LocalDevWorkspaceAuthorization {
    fn authorize(&self, ctx: &ProjectsContext, manifest: &Value, _: &str) -> ProjectsResult<()> {
        if !ctx.tenant_id.is_empty()
            && !ctx.owner_id.is_empty()
            && manifest["tenantId"] == ctx.tenant_id.as_str()
        {
            Ok(())
        } else {
            Err(ProjectsError::new(404, "", "Not found."))
        }
    }
}

const BROWSER_POLICY_HEADER: &str = "x-browser-workspace-policy";

/// `withSession` + `withRateLimit` for the Projects routes, in Node's order:
/// authorization decision, the permanently-deleted conversation door, then the
/// route's own rate-limit class (only `POST /workspaces`: "upload-heavy").
pub struct SessionAdmission {
    upload_heavy_per_minute: f64,
}
impl SessionAdmission {
    pub fn from_environment(env: &BTreeMap<String, String>) -> Self {
        let configured = env
            .get("CODEVALANCHE_RATE_LIMIT_UPLOAD_HEAVY_PER_MINUTE")
            .and_then(|value| js_parse_int(value))
            .filter(|value| *value > 0);
        Self {
            upload_heavy_per_minute: configured.unwrap_or(20) as f64,
        }
    }
    pub fn admit(
        &self,
        ctx: &ProjectsContext,
        request: &ProjectsRequest,
        route: &RouteMatch<'_>,
        now_ms: f64,
    ) -> ProjectsResult<TrustedRequestFacts> {
        if ctx.tenant_id.is_empty() || ctx.owner_id.is_empty() {
            return Err(ProjectsError::new(401, "", "Authentication required."));
        }
        // The ingress relays every request carrying the browser policy header
        // (`routes::varies`); Node's root boundary applies only to those.
        if request.headers.contains_key(BROWSER_POLICY_HEADER) {
            return Err(ProjectsError::new(
                403,
                "",
                "Browser access to app-private workspace roots is refused.",
            ));
        }
        if let Some(workspace_id) = route.workspace_id {
            if let Some(conversation_id) = conversation_id(request) {
                assert_conversation_not_deleted(ctx, workspace_id, &conversation_id)?;
            }
        }
        if request.method == "POST" && route.definition.path == "/api/codevalanche/workspaces" {
            self.consume_upload_heavy(ctx, now_ms)?;
        }
        Ok(TrustedRequestFacts {
            request_id: uuid::Uuid::new_v4().to_string(),
            auth_provider: String::new(),
            entitlement_source: "local-dev".into(),
        })
    }
    /// The process's shared `upload-heavy` bucket (`super::upload_heavy`),
    /// so Projects and FN-4's uploads drain one allowance as in Node.
    fn consume_upload_heavy(&self, ctx: &ProjectsContext, now: f64) -> ProjectsResult<()> {
        let capacity = self.upload_heavy_per_minute;
        let outcome = super::upload_heavy::consume(&ctx.tenant_id, &ctx.owner_id, capacity, now);
        if outcome.allowed {
            return Ok(());
        }
        let retry_after = outcome.retry_after_seconds;
        Err(ProjectsError::new(429, "", "rate_limit_exceeded").with_details(json!({
            "errorInfo": {"code":"rate_limit_exceeded","area":"limits","messageKey":"errors.limits.exceeded","retryable":true},
            "rateLimit": {"class":"upload-heavy","limit":capacity as u64,"retryAfterSeconds":retry_after},
        })))
    }
}
pub(super) fn js_parse_int(value: &str) -> Option<i64> {
    let text = value.trim_start();
    let (sign, digits) = match text.as_bytes().first() {
        Some(b'-') => (-1, &text[1..]),
        Some(b'+') => (1, &text[1..]),
        _ => (1, text),
    };
    let end = digits.bytes().take_while(u8::is_ascii_digit).count();
    digits[..end].parse::<i64>().ok().map(|n| n * sign)
}
/// `withSession`'s conversation lookup: the query, else a JSON body's field.
fn conversation_id(request: &ProjectsRequest) -> Option<String> {
    if let Some(id) = request.query.get("conversationId").filter(|s| !s.is_empty()) {
        return Some(id.clone());
    }
    let json = request
        .headers
        .get("content-type")
        .is_some_and(|value| value.contains("application/json"));
    (request.method != "GET" && json)
        .then(|| request.body["conversationId"].as_str().map(str::to_owned))
        .flatten()
        .filter(|s| !s.is_empty())
}
/// FN-4's canonical deletion ledger: a permanently deleted conversation is
/// "not found" (Node's `notFoundAuthzError`). A workspace the domain cannot
/// open is left for the domain to report, as Node's resource resolver does.
fn assert_conversation_not_deleted(
    ctx: &ProjectsContext,
    workspace_id: &str,
    conversation_id: &str,
) -> ProjectsResult<()> {
    let conversations = codevalanche_conversations::Context::new(ctx.clone());
    match codevalanche_conversations::conversations::get(&conversations, workspace_id, conversation_id) {
        Err(error) if error.code == "conversation_permanently_deleted" => {
            Err(ProjectsError::new(404, "", "Not found."))
        }
        Err(error) if error.status == 404 => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Ok(()),
    }
}

/// Node's root boundary (`isCodevalancheBrowserWorkspaceRootAllowed`) only
/// restricts requests carrying the browser policy header, which never reach
/// this host; for every admitted request it requires an existing physical
/// directory, the same precondition the domain's `ctx.root` already holds.
pub fn check_project_root(root: &Path) -> ProjectsResult<()> {
    codevalanche_projects::fs::assert_physical_directory(root)
}

/// `/api/readiness` facts from the sidecar environment, as Node reads them.
pub fn readiness_facts(env: &BTreeMap<String, String>) -> ReadinessFacts {
    let value = |key: &str| env.get(key).map(String::as_str).unwrap_or("");
    let enterprise = value("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH") == "1";
    let adapter = value("CODEVALANCHE_IDENTITY_ADAPTER").trim().to_lowercase();
    let identity_adapter = if ["local-dev", "desktop-cookie", "hmac-proxy", "enterprise-oidc"]
        .contains(&adapter.as_str())
    {
        adapter
    } else if enterprise {
        "hmac-proxy".into()
    } else {
        "local-dev".into()
    };
    let local_chain = value("CODEVALANCHE_AUDIT_LOCAL_CHAIN") == "1"
        && !(if value("CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT").is_empty() {
            value("CODEVALANCHE_WORKSPACE_ROOT")
        } else {
            value("CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT")
        })
        .trim()
        .is_empty();
    ReadinessFacts {
        development: matches!(value("NODE_ENV"), "development" | "test"),
        identity_adapter,
        allow_local_dev: value("CODEVALANCHE_ALLOW_LOCAL_DEV") == "1",
        enterprise_required: enterprise,
        enterprise_secret_present: !value("CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET")
            .trim()
            .is_empty(),
        durable_audit_sink: !value("CODEVALANCHE_AUDIT_SIEM_URL").trim().is_empty() || local_chain,
    }
}

// ---------------------------------------------------------------------------
// FN-2 / Local AI: onboarding model facts.
// ---------------------------------------------------------------------------

pub struct LocalAiOnboarding {
    pub user_data: PathBuf,
    pub env: BTreeMap<String, String>,
    pub working_directory: PathBuf,
}
impl LocalAiOnboarding {
    pub fn model(&self) -> ProjectsResult<(PathBuf, Value)> {
        use codevalanche_ai_connections::local_ai::onboarding;
        let root = onboarding::model_store_root(&self.user_data, &self.env, &self.working_directory)
            .ok_or_else(|| unavailable("settings_unavailable", "The model store path is unavailable."))?;
        let facts = onboarding::starter_facts();
        Ok((
            root,
            json!({
                "starterModelLabel": facts.label,
                "starterModelSizeBytes": facts.size_bytes,
                "starterModelMemoryBytes": facts.memory_bytes,
                "starterModelMemoryKind": facts.memory_kind,
            }),
        ))
    }
}

// ---------------------------------------------------------------------------
// FN-4: canonical conversation projection for notifications.
// ---------------------------------------------------------------------------

/// Conversations come from FN-4's canonical summary reader (deleted, archived,
/// voice-child and archive-deleted rows excluded, FN-4's order). Run rows are
/// the durable run ledgers the Agent runtime writes, read and validated by
/// Projects' own projection reader exactly as Node's notification route does.
pub struct CanonicalNotifications;
impl NotificationSources for CanonicalNotifications {
    fn conversations(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<Conversation>> {
        let id = manifest["id"].as_str().unwrap_or("");
        let conversations = codevalanche_conversations::Context::new(ctx.clone());
        codevalanche_conversations::conversations::list(&conversations, id, "exclude")?
            .into_iter()
            .map(|row| {
                serde_json::from_value(row).map_err(|_| {
                    ProjectsError::new(
                        500,
                        "notification_projection_invalid",
                        "Invalid workspace conversation summary.",
                    )
                })
            })
            .collect()
    }
    fn terminal_runs(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<TerminalRun>> {
        PersistedSources.terminal_runs(ctx, manifest)
    }
    fn paused_runs(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<PausedRun>> {
        PersistedSources.paused_runs(ctx, manifest)
    }
}

// ---------------------------------------------------------------------------
// FN-7: the Settings domain owns first-run bootstrap and validation.
// ---------------------------------------------------------------------------

pub struct SettingsDomainProjects {
    store: settings::SettingsStore,
    evidence: Arc<dyn settings::SettingsProjection>,
}
impl SettingsDomainProjects {
    pub fn new(env: &BTreeMap<String, String>, evidence: Arc<dyn settings::SettingsProjection>) -> Self {
        let mut environment = settings::SettingsEnvironment::default();
        for key in [
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH",
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR",
            "LOCALAPPDATA",
            "APPDATA",
            "HOME",
            "USERPROFILE",
        ] {
            if let Some(value) = env.get(key) {
                environment.values.insert(key.into(), value.clone());
            }
        }
        environment.platform = std::env::consts::OS.into();
        Self {
            store: settings::SettingsStore::new(environment),
            evidence,
        }
    }
}
impl ProjectsSettingsService for SettingsDomainProjects {
    fn desktop_settings_store(&self) -> Option<&settings::SettingsStore> {
        Some(&self.store)
    }

    fn remembered_add_project_directory(&self, _: &ProjectsContext) -> Option<String> {
        let snapshot = self.store.read_strict().ok()?;
        let directory = snapshot.settings["projects"]["lastAddProjectDirectory"].as_str()?;
        (!directory.is_empty()).then(|| directory.to_owned())
    }

    /// `recordCodevalancheDesktopAddProjectDirectory`: a strict update in Settings
    /// that retains fields outside `projects.lastAddProjectDirectory`.
    fn remember_add_project_directory(&self, _: &ProjectsContext, root: &Path) -> ProjectsResult<()> {
        let directory = root.parent().unwrap_or(root).to_string_lossy().into_owned();
        if !Path::new(&directory).is_absolute() {
            return Err(ProjectsError::new(400, "", "not_absolute"));
        }
        let result = self
            .store
            .mutate_lossless(None, self.evidence.as_ref(), |current| {
                let mut next = current.clone();
                if next["projects"]["lastAddProjectDirectory"] == directory.as_str() {
                    return next;
                }
                if !next.get("projects").is_some_and(|projects| projects.is_object()) {
                    next["projects"] = json!({}).into();
                }
                next["projects"]["lastAddProjectDirectory"] = json!(directory).into();
                next
            })
            .map_err(|_| unavailable("settings_unwritable", "settings_unwritable"))?;
        if result["ok"] == true {
            Ok(())
        } else {
            Err(unavailable("settings_unwritable", "settings_unwritable"))
        }
    }
}

// ---------------------------------------------------------------------------
// Scheduler owner: the automation delivery authority store.
// ---------------------------------------------------------------------------

/// Project deletion against the scheduler's own locked store
/// (`<profile>/automation-delivery`), the store FN-7's automation domain and
/// the delivery host mutate. Retirement follows Node's proof rule
/// (`codevalancheDesktopAutomationAuthorityRetirement.ts`) conservatively: an
/// entry of the deleted folder is retired only when no remaining registration
/// in any registry root names that folder and every registration was read.
/// Anything else is kept, which never runs a delivery.
pub struct SchedulerRetirement {
    pub profile: PathBuf,
    pub registry_roots: Vec<PathBuf>,
}
fn scheduler_error(error: automations::delivery::AuthorityError) -> ProjectsError {
    unavailable("project_automation_service_unavailable", error.code())
}
impl SchedulerRetirement {
    fn store(&self) -> ProjectsResult<automations::delivery::AuthorityStore> {
        automations::delivery::AuthorityStore::open(&self.profile.join("automation-delivery"))
            .map_err(scheduler_error)
    }
    fn digests(roots: &[PathBuf]) -> BTreeSet<String> {
        roots
            .iter()
            .map(|root| automations::workspace_digest(&root.to_string_lossy()))
            .collect()
    }
    /// Code folders of every remaining registration, or None when one of them
    /// could not be determined (it could be the deleted folder).
    fn registered_digests(&self, ctx: &ProjectsContext) -> Option<BTreeSet<String>> {
        let mut digests = BTreeSet::new();
        for root in &self.registry_roots {
            let tenants = match std::fs::read_dir(root) {
                Ok(entries) => entries,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return None,
            };
            for tenant in tenants {
                let tenant = tenant.ok()?;
                let name = tenant.file_name().to_string_lossy().into_owned();
                if !tenant.file_type().ok()?.is_dir() || !codevalanche_projects::context::valid_tenant(&name) {
                    continue;
                }
                let mut scope = ctx.clone();
                scope.storage_root = root.clone();
                scope.tenant_id = name;
                for workspace in std::fs::read_dir(tenant.path()).ok()? {
                    let workspace = workspace.ok()?;
                    let id = workspace.file_name().to_string_lossy().into_owned();
                    if !workspace.file_type().ok()?.is_dir()
                        || !codevalanche_projects::context::valid_workspace_id(&id)
                    {
                        continue;
                    }
                    let manifest = codevalanche_projects::registry::read_manifest_raw(&scope, &id).ok()?;
                    let code = manifest["rootDir"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from)
                        .unwrap_or_else(|| workspace.path());
                    digests.insert(automations::workspace_digest(&code.to_string_lossy()));
                }
            }
        }
        Some(digests)
    }
}
impl ProjectAutomationService for SchedulerRetirement {
    fn prepare_project_deletion(&self, _: &ProjectsContext, roots: &[PathBuf]) -> ProjectsResult<()> {
        let state = self.store()?.read().map_err(scheduler_error)?;
        let keys = Self::digests(roots);
        let running = state.active.as_ref().is_some_and(|lease| {
            keys.is_empty()
                || state
                    .authorities
                    .get(lease.authority_id.as_str())
                    .is_none_or(|record| keys.contains(&record.projection.workspace_root_digest))
        });
        if running {
            return Err(ProjectsError::new(409, "project_delete_running", "project_delete_running")
                .with_details(json!({"paths":[]})));
        }
        Ok(())
    }
    fn retire_project_authorities(&self, ctx: &ProjectsContext, roots: &[PathBuf]) -> ProjectsResult<Vec<String>> {
        let keys = Self::digests(roots);
        if keys.is_empty() {
            return Ok(vec![]);
        }
        let Some(registered) = self.registered_digests(ctx) else {
            return Ok(vec![]);
        };
        let keys: BTreeSet<_> = keys.difference(&registered).cloned().collect();
        let now = chrono_now_ms();
        self.store()?
            .transact(|state| {
                let mut authority = automations::delivery::AutomationDeliveryAuthority::new(state.clone());
                let mut retired = vec![];
                let candidates: Vec<_> = authority
                    .state()
                    .authorities
                    .values()
                    .filter(|record| keys.contains(&record.projection.workspace_root_digest))
                    .filter(|record| {
                        authority
                            .state()
                            .active
                            .as_ref()
                            .is_none_or(|lease| lease.authority_id != record.projection.authority_id)
                    })
                    .map(|record| (record.projection.authority_id.clone(), record.projection.fingerprint.clone()))
                    .collect();
                for (id, fingerprint) in candidates {
                    authority.retire_authority(&id, &fingerprint, now)?;
                    retired.push(id.as_str().to_owned());
                }
                *state = authority.into_state();
                Ok(retired)
            })
            .map_err(scheduler_error)
    }
}
fn chrono_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// FN-6 (and FN-2 through FN-6's context): preview, pull request, commit text.
// ---------------------------------------------------------------------------

/// The FN-6 operations Projects needs, through FN-6's mounted live owner.
pub trait ProjectsWebOwner: Send + Sync {
    fn preview_session(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Value>;
    fn pull_request(&self, ctx: &ProjectsContext, manifest: &Value, query: &BTreeMap<String, String>) -> ProjectsResult<NativeResponse>;
    fn suggest_commit_message(&self, ctx: &ProjectsContext, manifest: &Value, body: &Value) -> ProjectsResult<NativeResponse>;
}

/// FN-6 not mounted (no GitHub CLI, or it is signed out): the web-only parts
/// of a project (pull request, suggested commit text) refuse, no preview is running,
/// and everything local in Projects keeps working.
pub struct WorkspaceWebUnavailable;
impl ProjectsWebOwner for WorkspaceWebUnavailable {
    /// No preview running (null), so the Studio panels still load.
    fn preview_session(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Value> {
        Ok(Value::Null)
    }
    fn pull_request(&self, _: &ProjectsContext, _: &Value, _: &BTreeMap<String, String>) -> ProjectsResult<NativeResponse> {
        Err(unavailable("workspace_web_owner_unavailable", "The native workspace web owner is unavailable."))
    }
    fn suggest_commit_message(&self, _: &ProjectsContext, _: &Value, _: &Value) -> ProjectsResult<NativeResponse> {
        Err(unavailable("workspace_web_owner_unavailable", "The native workspace web owner is unavailable."))
    }
}

/// Resolves FN-6's mounted owner for the session this thread serves, with
/// FN-6's own binding checks; the pull request read uses FN-2's governed
/// `remote_api` transport.
pub struct MountedWorkspaceWeb {
    pub profile: PathBuf,
    pub transport: Arc<dyn codevalanche_ai_connections::HttpTransport>,
}
impl MountedWorkspaceWeb {
    fn resolve(
        &self,
        ctx: &ProjectsContext,
    ) -> ProjectsResult<(Arc<codevalanche_workspace_web::WebServices>, codevalanche_workspace_web::ingress::ResolvedContext)> {
        let session = crate::native_route_extensions::projects::serving_session()
            .ok_or_else(|| unavailable("workspace_web_owner_unavailable", "The native workspace web owner is unavailable."))?;
        if session.tenant_id != ctx.tenant_id || session.user_id != ctx.owner_id {
            return Err(ProjectsError::new(404, "", "Not found."));
        }
        let identity = codevalanche_workspace_web::ingress::AdmittedIdentity {
            tenant_id: session.tenant_id.clone(),
            user_id: session.user_id.clone(),
            provider: session.provider.clone(),
            source: session.source.name().into(),
            jti: session.jti.clone(),
            issued_at_ms: session.issued_at_ms,
            expires_at_ms: session.expires_at_ms,
        };
        let (services, mut resolved) = codevalanche_workspace_web::ingress::resolve_mounted(&self.profile, &identity)
            .map_err(|_| unavailable("workspace_web_owner_unavailable", "The native workspace web owner is unavailable."))?;
        resolved.context.projects.authorization = Some(resolved.host.workspace_authorization());
        Ok((services, resolved))
    }
    fn request(manifest: &Value, method: &str, query: &str, body: &Value) -> ProjectsResult<codevalanche_workspace_web_core::Request> {
        let id = manifest["id"].as_str().unwrap_or("");
        let target = format!("http://creator.invalid/api/codevalanche/workspaces/{id}/git{query}");
        let raw = if body.is_null() { vec![] } else { serde_json::to_vec(body)? };
        codevalanche_workspace_web_core::Request::new(
            method,
            &target,
            BTreeMap::from([("content-type".into(), "application/json".into())]),
            raw,
        )
    }
}
impl ProjectsWebOwner for MountedWorkspaceWeb {
    fn preview_session(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Value> {
        let (services, resolved) = self.resolve(ctx)?;
        services.preview.session_manifest(&resolved.context, manifest)
    }
    fn pull_request(&self, ctx: &ProjectsContext, manifest: &Value, _: &BTreeMap<String, String>) -> ProjectsResult<NativeResponse> {
        let (services, resolved) = self.resolve(ctx)?;
        let request = Self::request(manifest, "GET", "?view=pull-request", &Value::Null)?;
        let mut http = activity_http::RemoteApi::new(self.transport.clone(), crate::proxy::http_ingress::client_gone::current());
        services.github.current_pull_request(
            &resolved.context,
            &request,
            manifest["id"].as_str().unwrap_or(""),
            &mut http,
        )
    }
    fn suggest_commit_message(&self, ctx: &ProjectsContext, manifest: &Value, body: &Value) -> ProjectsResult<NativeResponse> {
        let (services, resolved) = self.resolve(ctx)?;
        let request = Self::request(manifest, "POST", "", body)?;
        services
            .github
            .suggest_commit_message(&resolved.context, &request, manifest["id"].as_str().unwrap_or(""), body)
    }
}

#[path = "activity_http.rs"]
mod activity_http;
