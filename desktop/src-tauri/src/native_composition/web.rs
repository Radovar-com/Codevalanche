//! FN-6 (GitHub, preview, publishing) composed with the app's live owners.
//!
//! One `NativeWebRuntime` serves both the ingress rows and the background pull
//! request watches for the account the jar currently holds. It is started
//! before the proxy is built, kept for the app's lifetime, and its
//! `sidecar_environment()` reaches Node so Node's duplicate watch timer stays
//! off only while this owner holds. GitHub credentials are optional here.
//! The GitHub transport checks them per operation, independently of Preview
//! and Vercel. Session and browser authority remain mandatory.
use super::shared::{self, LiveSession, TenantAdminAuthorization};
use crate::commands::authorities::{
    secrets_custody::OsCryptCustody, workspace_roots::WorkspaceRootRegistry,
};
use crate::proxy::{cookies::SessionCookieJar, http_ingress::session::AdmittedSession};
use codevalanche_browser_runtime::{BrowserAuthority, BrowserRequest, BrowserSubject};
use codevalanche_desktop_domain_api::local_host::local_servers::{
    AgentListener, PreviewPidSource, WorkspaceRegistry,
};
use codevalanche_workspace_web::{
    ingress::{self, AdmittedIdentity, ContextProvider, ResolvedContext},
    runtime::{BackendSelection, NativeWebRuntime},
    PreviewAuthority, WebServices,
};
use codevalanche_workspace_web_core::{
    CommandSpec, Context, GithubAccess, HumanNodeProvider,
    NativeProcessService, NativeWebHost, Params, ProcessService, ProjectsContext, ProjectsError,
    Request, RootGuard, RouteDefinition, SecretProtector, SystemClock,
    TrustedRequestFacts, WebResult,
};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc, Mutex, Weak},
    time::{Duration, Instant},
};

/// GitHub access for the current account. Node's `gh` authenticates from its
/// own credential store (`codevalancheGithubCredentialAuthority.ts`); the
/// native routes need that same credential handed in explicitly.
pub trait GithubCredentials: Send + Sync {
    fn access(&self) -> Option<GithubAccess>;
}

struct MissingGithubCli;
impl GithubCredentials for MissingGithubCli {
    fn access(&self) -> Option<GithubAccess> {
        None
    }
}

/// Asks the GitHub CLI's own credential store, with exactly the store
/// environment Node projects (never `GH_TOKEN`/`GITHUB_TOKEN` from the host).
/// A signed-out store is `None`; it is never replaced by a guess.
pub struct GhCredentialStore {
    executable: PathBuf,
    environment: BTreeMap<String, String>,
    cwd: PathBuf,
    cache: Mutex<Option<(Option<String>, Instant)>>,
}
const TOKEN_TTL: Duration = Duration::from_secs(60);
const MISS_TTL: Duration = Duration::from_secs(10);
impl GhCredentialStore {
    pub fn new(executable: PathBuf, values: &BTreeMap<String, String>, cwd: PathBuf) -> Self {
        let keys: &[&str] = if cfg!(windows) {
            &["APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME", "SystemRoot"]
        } else {
            &["HOME", "XDG_CONFIG_HOME"]
        };
        let mut environment: BTreeMap<String, String> = values
            .iter()
            .filter(|(key, _)| keys.iter().any(|k| k.eq_ignore_ascii_case(key)))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (key, value) in [
            ("GH_PROMPT_DISABLED", "1"),
            ("GH_NO_UPDATE_NOTIFIER", "1"),
            ("NO_COLOR", "1"),
        ] {
            environment.insert(key.into(), value.into());
        }
        Self {
            executable,
            environment,
            cwd,
            cache: Mutex::new(None),
        }
    }
    fn read_token(&self) -> Option<String> {
        let mut spec = CommandSpec::new(&self.executable, &self.cwd);
        spec.args = ["auth", "token", "--hostname", "github.com"]
            .map(String::from)
            .to_vec();
        spec.env = self.environment.clone();
        spec.timeout_ms = 10_000;
        spec.max_output = 64 * 1024;
        let output = NativeProcessService
            .run(&spec, &AtomicBool::new(false))
            .ok()?;
        let token = output.stdout.trim();
        (output.exit_code == Some(0)
            && !token.is_empty()
            && token.len() <= 255
            && token.bytes().all(|b| b.is_ascii_graphic()))
        .then(|| token.to_owned())
    }
}
impl GithubCredentials for GhCredentialStore {
    fn access(&self) -> Option<GithubAccess> {
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        let fresh = cache.as_ref().is_some_and(|(token, at)| {
            at.elapsed() < if token.is_some() { TOKEN_TTL } else { MISS_TTL }
        });
        if !fresh {
            *cache = Some((self.read_token(), Instant::now()));
        }
        let token = cache.as_ref().and_then(|(token, _)| token.clone())?;
        Some(GithubAccess {
            executable: self.executable.clone(),
            token,
        })
    }
}

/// Vercel's sealed token uses the profile's OSCrypt custody, the same blob
/// the older TypeScript builds wrote.
struct ProfileSecrets(PathBuf);
fn custody_unavailable() -> ProjectsError {
    ProjectsError::new(503, "secret_custody_unavailable", "Secure credential storage is unavailable.")
}
impl SecretProtector for ProfileSecrets {
    fn seal(&self, plain: &[u8]) -> WebResult<Vec<u8>> {
        let text = std::str::from_utf8(plain).map_err(|_| custody_unavailable())?;
        OsCryptCustody::open_or_mint(&self.0)
            .and_then(|custody| custody.encrypt_value(text))
            .map_err(|_| custody_unavailable())
    }
    fn open(&self, sealed: &[u8]) -> WebResult<Vec<u8>> {
        OsCryptCustody::open(&self.0)
            .and_then(|custody| custody.decrypt_blob(sealed))
            .map(String::into_bytes)
            .map_err(|_| custody_unavailable())
    }
}

/// Workspace roots the host admits: the storage root and the durable external
/// pointers the product wrote when a folder was adopted.
struct RegisteredRoots(WorkspaceRootRegistry);
impl RootGuard for RegisteredRoots {
    fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
        if root.is_absolute() && self.0.is_admitted(root) {
            Ok(())
        } else {
            Err(ProjectsError::new(404, "workspace_not_found", "Workspace not found."))
        }
    }
}

/// FN-5's live browser authority. It is constructed after the proxy's
/// ingress, so the bootstrap attaches it once it exists.
static BROWSER: Mutex<Option<Weak<BrowserAuthority>>> = Mutex::new(None);
pub fn attach_browser(authority: &Arc<BrowserAuthority>) {
    *BROWSER.lock().unwrap_or_else(|p| p.into_inner()) = Some(Arc::downgrade(authority));
}
pub(crate) fn browser_authority() -> Option<Arc<BrowserAuthority>> {
    BROWSER.lock().unwrap_or_else(|p| p.into_inner()).as_ref().and_then(Weak::upgrade)
}
enum BrowserPreview { Live, Captured(Weak<BrowserAuthority>) }
impl BrowserPreview {
    fn authority(&self) -> WebResult<Arc<BrowserAuthority>> {
        match self {
            Self::Live => browser_authority(),
            Self::Captured(owner) => owner.upgrade(),
        }.ok_or_else(|| ProjectsError::new(503, "preview_authority_unavailable",
            "The original Preview browser-session authority is not available."))
    }
    fn control(&self, ctx: &Context, id: &str, body: serde_json::Value) -> WebResult<()> {
        let authority = self.authority()?;
        let answer = authority.answer(BrowserRequest {
            method: "POST".into(),
            path: "/api/codevalanche-desktop/browser/preview".into(),
            query: vec![],
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(&body).expect("static JSON"),
            subject: BrowserSubject {
                tenant_id: ctx.projects.tenant_id.clone(),
                user_id: ctx.projects.owner_id.clone(),
                roles: vec!["owner".into(), "tenant_admin".into()],
                disabled_actions: vec![],
            },
            app_origin: String::new(),
        });
        let _ = id;
        if answer.status == 200 {
            Ok(())
        } else {
            Err(ProjectsError::new(
                503,
                "preview_authority_unavailable",
                "Preview browser-session authority is not available.",
            ))
        }
    }
}
impl PreviewAuthority for BrowserPreview {
    fn workspace_dev_servers(&self, ctx: &Context, id: &str, root: &Path) -> WebResult<Vec<codevalanche_workspace_preview::WorkspaceDevServer>> {
        let Some(runtime) = super::agents::composed_runtime() else { return Ok(vec![]) };
        let context = codevalanche_agent_runtime::AgentContext {
            projects: ctx.projects.clone(), request_id: "native-preview-server-discovery".into(), now: ctx.projects.now.clone(),
        };
        runtime.workspace_dev_server_ports(&context, id, root)
            .map(|ports| ports.into_iter().map(|port| codevalanche_workspace_preview::WorkspaceDevServer { port }).collect())
            .map_err(|e| ProjectsError::new(e.status, e.code, e.message))
    }
    fn human_control(&self, ctx: &Context, id: &str, _: &str) -> WebResult<()> {
        self.control(
            ctx,
            id,
            serde_json::json!({"workspaceId":id,"action":"human_control"}),
        )
    }
    fn capture_for_launch(&self) -> WebResult<Option<Arc<dyn PreviewAuthority>>> {
        let authority = self.authority()?;
        Ok(Some(Arc::new(Self::Captured(Arc::downgrade(&authority)))))
    }
    fn dispose_launch(&self, ctx: &Context, id: &str, launch: &str) -> WebResult<()> {
        self.authority()?.close_preview_launch(&ctx.projects.tenant_id, id, launch)
            .map_err(|error| ProjectsError::new(503, error.code, "Preview browser closure is unconfirmed."))?;
        self.dispose_browser_sessions(ctx, id)
    }
    fn dispose_browser_sessions(&self, ctx: &Context, id: &str) -> WebResult<()> {
        self.control(
            ctx,
            id,
            serde_json::json!({"workspaceId":id,"action":"dispose","allRuns":true}),
        )
    }
}

/// Admission for one admitted identity: its tenant-admin grant, the live
/// session re-check before any owner acts, and receipts' trusted facts.
struct WebHost {
    live: LiveSession,
    tenant: String,
    user: String,
    provider: String,
    source: String,
}
impl WebHost {
    fn for_session(live: &LiveSession, session: &AdmittedSession) -> Self {
        Self {
            live: live.clone(),
            tenant: session.tenant_id.clone(),
            user: session.user_id.clone(),
            provider: session.provider.clone(),
            source: shared::source_name(session.source).into(),
        }
    }
    fn current(&self, ctx: &Context) -> WebResult<AdmittedSession> {
        if ctx.projects.tenant_id != self.tenant || ctx.projects.owner_id != self.user {
            return Err(ProjectsError::new(
                403,
                "",
                "Workspace access denied for current user.",
            ));
        }
        self.live
            .verify(&self.tenant, &self.user)
            .map_err(|_| ProjectsError::new(401, "native_session_changed", "Session changed."))
    }
}
impl NativeWebHost for WebHost {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        Arc::new(TenantAdminAuthorization {
            tenant: self.tenant.clone(),
            user: self.user.clone(),
        })
    }
    fn admit(
        &self,
        ctx: &Context,
        request: &Request,
        route: &RouteDefinition,
        _: &Params,
    ) -> WebResult<TrustedRequestFacts> {
        if route.action(&request.method).is_none() {
            return Err(ProjectsError::new(405, "", "Method not allowed."));
        }
        self.current(ctx)?;
        Ok(shared::request_facts(
            request.header("x-request-id"),
            &self.provider,
            &self.source,
        ))
    }
    fn admit_background(&self, ctx: &Context, task: &str, _: &str) -> WebResult<TrustedRequestFacts> {
        let session = self.current(ctx)?;
        Ok(shared::background_facts(task, &session))
    }
}

/// Resolves the verifier's identity to the current account's context. The
/// identity must still be the jar's account; the profile, roots and stores are
/// the shell's own, never chosen by the request.
struct WebContextProvider {
    live: LiveSession,
    template: Context,
    github: Arc<dyn GithubCredentials>,
}
impl WebContextProvider {
    // Native preview and Vercel run tools never call GitHub. Keep their
    // live project context independent from the GitHub CLI and its store.
    fn preview_context(&self, tenant: &str, user: &str) -> Context {
        let mut context = self.template.clone();
        context.projects.tenant_id = tenant.into();
        context.projects.owner_id = user.into();
        context.projects.now = context.now();
        context.github = None;
        context
    }

    fn context_for(&self, tenant: &str, user: &str) -> Context {
        let mut context = self.preview_context(tenant, user);
        context.github = self.github.access();
        context
    }
}
impl ContextProvider for WebContextProvider {
    fn resolve(&self, identity: &AdmittedIdentity) -> Result<ResolvedContext, &'static str> {
        let session = self.live.verify(&identity.tenant_id, &identity.user_id)?;
        if session.provider != identity.provider {
            return Err("native_account_changed");
        }
        Ok(ResolvedContext {
            context: self.context_for(&identity.tenant_id, &identity.user_id),
            host: Arc::new(WebHost::for_session(&self.live, &session)),
        })
    }
}

/// The composed owner. Dropping it shuts the runtime down and unmounts.
pub struct WebOwner {
    runtime: NativeWebRuntime,
    services: Arc<WebServices>,
    provider: Arc<WebContextProvider>,
    identity: Option<(String, String, crate::proxy::cookies::SessionCookieContext)>,
    pub profile: PathBuf,
}
impl WebOwner {
    pub fn sidecar_environment(&self) -> BTreeMap<String, String> {
        self.runtime.sidecar_environment()
    }
    /// Follows the jar across sign-out, revocation and account switches.
    fn follow_account(&mut self) {
        use crate::fn7_auth::custody::traffic::{self, Reason};
        let live = &self.provider.live;
        if let (Some((tenant, user, epoch)), Some((seen, current))) = (&self.identity, live.observation()) {
            if *epoch == current && seen.owner() == (tenant.clone(), user.clone()) { return; }
        }
        match traffic::during(Reason::Follow, || live.current_bound()) {
            Ok((session, epoch)) => {
                let identity = (session.tenant_id.clone(), session.user_id.clone(), epoch);
                let context = self.provider.context_for(&identity.0, &identity.1);
                let host = WebHost::for_session(live, &session);
                if self.runtime.refresh_authority(context, &host).is_ok() {
                    self.identity = Some(identity);
                }
            }
            Err(_) if self.identity.is_some() => {
                let Some((tenant, user, _)) = self.identity.take() else { return };
                // Admission fails for the stale identity, which suspends its
                // watches; HTTP already relays through `resolve`.
                let context = self.provider.context_for(&tenant, &user);
                let host = WebHost {
                    live: live.clone(),
                    tenant,
                    user,
                    provider: String::new(),
                    source: String::new(),
                };
                let _ = self.runtime.refresh_authority(context, &host);
            }
            Err(_) => {}
        }
    }
}

fn locale(values: &BTreeMap<String, String>) -> String {
    values
        .get("CODEVALANCHE_DESKTOP_LOCALE")
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "en".into())
}

/// Builds the FN-6 owner from the launch environment and live authorities.
/// `Ok(None)` means the lot's flag is off; `Err` names the missing owner.
pub fn compose(
    values: &BTreeMap<String, String>,
    jar: &Arc<SessionCookieJar>,
    github: Arc<dyn GithubCredentials>,
) -> Result<Option<WebOwner>, &'static str> {
    if values.get(ingress::ROUTES_FLAG).map(String::as_str) != Some("1") {
        return Ok(None);
    }
    if values
        .get("CODEVALANCHE_DESKTOP_BROWSER_BACKEND")
        .is_some_and(|v| v == "playwright")
    {
        // Browser sessions are Node's; native preview could not retire them.
        return Err("fn6_browser_owner_node");
    }
    let live = LiveSession::new(jar.clone(), values);
    let (session, epoch) = live.current_bound()?;
    let profile = shared::absolute(values, "CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .ok_or("fn6_profile_unavailable")?;
    let storage = shared::absolute(values, "CODEVALANCHE_WORKSPACE_ROOT")
        .ok_or("fn6_storage_unavailable")?;
    let home = shared::home(values).ok_or("fn6_home_unavailable")?;
    let locale = locale(values);
    let path = values
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| v.clone());
    let probe_env = values
        .iter()
        .filter(|(k, _)| {
            [
                "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "HOME", "USERPROFILE",
                "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR",
            ]
            .contains(&k.to_ascii_uppercase().as_str())
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let template = Context {
        projects: ProjectsContext {
            storage_root: storage.clone(),
            profile_dir: profile.clone(),
            home_dir: home,
            tenant_id: session.tenant_id.clone(),
            owner_id: session.user_id.clone(),
            now: String::new(),
            authorization: None,
        },
        processes: Arc::new(NativeProcessService),
        nodes: Arc::new(HumanNodeProvider {
            input: codevalanche_preview_node::NodeDiscoveryInput {
                framework: codevalanche_preview_node::PreviewFramework::Vite,
                path,
                candidate_paths: vec![],
                env: probe_env,
                locale: locale.clone(),
                probe_timeout_ms: 2_000,
            },
        }),
        github: None, // context_for resolves the current credentials.
        git_executable: shared::path_executable(values, "git").unwrap_or_default(),
        secrets: Some(Arc::new(ProfileSecrets(profile.clone()))),
        environment: values.clone(),
        locale,
        desktop_launch_token: values
            .get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")
            .cloned()
            .unwrap_or_default(),
        github_import_root: None,
        root_guard: Arc::new(RegisteredRoots(WorkspaceRootRegistry::new(storage))),
        clock: Arc::new(SystemClock),
        generation: Arc::new(super::web_generation::NativeGeneration::new(profile.clone(), values.clone())),
        default_model_id: None,
    };
    let provider = Arc::new(WebContextProvider {
        live: live.clone(),
        template,
        github,
    });
    let context = provider.context_for(&session.tenant_id, &session.user_id);
    let host = WebHost::for_session(&live, &session);
    let services = Arc::new(WebServices::with_preview_authority(Arc::new(BrowserPreview::Live)));
    let runtime = NativeWebRuntime::start_with_ingress(
        context,
        services.clone(),
        &host,
        BackendSelection::Native,
        provider.clone(),
    )
    .map_err(|_| "fn6_runtime_start_failed")?
    .ok_or("fn6_runtime_not_selected")?;
    Ok(Some(WebOwner {
        runtime,
        services,
        provider,
        identity: Some((session.tenant_id, session.user_id, epoch)),
        profile,
    }))
}

/// FN-6's preview stop for FN-1's quiescence gate, bound to the live owner.
struct WebPreviewStop {
    services: Arc<WebServices>,
    provider: Arc<WebContextProvider>,
}
impl super::owners::PreviewStop for WebPreviewStop {
    fn stop_workspace(&self, ctx: &ProjectsContext, workspace_id: &str) -> WebResult<()> {
        self.provider
            .live
            .verify(&ctx.tenant_id, &ctx.owner_id)
            .map_err(|_| ProjectsError::new(401, "native_session_changed", "Session changed."))?;
        let context = self.provider.context_for(&ctx.tenant_id, &ctx.owner_id);
        self.services.preview.dispose_workspace(&context, workspace_id);
        Ok(())
    }
}
impl WebOwner {
    pub fn preview_stop(&self) -> Arc<dyn super::owners::PreviewStop> {
        Arc::new(WebPreviewStop {
            services: self.services.clone(),
            provider: self.provider.clone(),
        })
    }
}
/// The live owner's preview stop, when FN-6 is composed (Node owns previews otherwise).
pub fn preview_stop() -> Option<Arc<dyn super::owners::PreviewStop>> {
    OWNER
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map(WebOwner::preview_stop)
}

/// FN-7 local servers read FN-6's preview registry (the only provenance for a
/// dev-server PID) and FN-1's registry for the workspace root, both for the
/// account the jar currently holds.
pub struct WebLocalServers {
    services: Weak<WebServices>,
    provider: Arc<WebContextProvider>,
}
impl PreviewPidSource for WebLocalServers {
    fn authoritative_preview_pids(&self, tenant: &str) -> Result<Vec<u64>, String> {
        let services = self.services.upgrade().ok_or("fn6_owner_stopped")?;
        Ok(services
            .preview
            .authoritative_pids(tenant)
            .into_iter()
            .map(u64::from)
            .collect())
    }
}
impl WorkspaceRegistry for WebLocalServers {
    fn workspace_root(&self, tenant: &str, id: &str) -> Result<PathBuf, String> {
        let session = self.provider.live.current()?;
        if session.tenant_id != tenant {
            return Err("native_account_changed".into());
        }
        let mut projects = self.provider.context_for(tenant, &session.user_id).projects;
        projects.authorization = Some(Arc::new(TenantAdminAuthorization {
            tenant: tenant.into(),
            user: session.user_id,
        }));
        let manifest = codevalanche_projects::registry::get(&projects, id).map_err(|e| e.code)?;
        manifest["rootDir"]
            .as_str()
            .filter(|root| !root.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| "workspace_root_missing".into())
    }    /// The ports the processes of this project's agents listen on, from their helpers' Jobs.
    fn agent_listeners(&self, root: &std::path::Path) -> Vec<AgentListener> {
        codevalanche_agent_process::listening_ports::under(root)
            .into_iter()
            .map(|row| AgentListener {
                pid: u64::from(row.pid),
                port: row.port,
                ipv6: row.ipv6,
            })
            .collect()
    }
}
impl WebOwner {
    pub fn local_servers(&self) -> Arc<WebLocalServers> {
        Arc::new(WebLocalServers {
            services: Arc::downgrade(&self.services),
            provider: self.provider.clone(),
        })
    }
}
/// The live owner's local-servers sources, when FN-6 is composed.
pub fn local_servers() -> Option<Arc<WebLocalServers>> {
    OWNER
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map(WebOwner::local_servers)
}

/// FN-3's preview tools in a native run: the live preview service and the
/// current account's context (Node's tenant/session context for
/// `runPreviewTool`), when FN-6 is composed and an account is signed in.
pub fn preview_tools() -> Option<(Arc<WebServices>, Context)> {
    let owner = OWNER.lock().unwrap_or_else(|p| p.into_inner());
    let owner = owner.as_ref()?;
    let session = owner.provider.live.current().ok()?;
    let mut context = owner
        .provider
        .preview_context(&session.tenant_id, &session.user_id);
    context.projects.authorization = Some(Arc::new(TenantAdminAuthorization {
        tenant: session.tenant_id,
        user: session.user_id,
    }));
    Some((owner.services.clone(), context))
}

static OWNER: Mutex<Option<WebOwner>> = Mutex::new(None);

/// Startup call site. Composes the owner, keeps it for the app's lifetime,
/// merges its sidecar delta and follows account transitions.
pub fn compose_at_boot(values: &mut BTreeMap<String, String>, jar: &Arc<SessionCookieJar>) {
    if values.get(ingress::ROUTES_FLAG).map(String::as_str) != Some("1") {
        return;
    }
    let github: Arc<dyn GithubCredentials> = match (
        shared::path_executable(values, "gh"),
        shared::absolute(values, "CODEVALANCHE_DESKTOP_USER_DATA_DIR"),
    ) {
        (Some(gh), Some(profile)) => Arc::new(GhCredentialStore::new(gh, values, profile)),
        _ => Arc::new(MissingGithubCli),
    };
    match compose(values, jar, github) {
        Ok(Some(owner)) => {
            values.extend(owner.sidecar_environment());
            *OWNER.lock().unwrap_or_else(|p| p.into_inner()) = Some(owner);
            let _ = std::thread::Builder::new()
                .name("fn6-account-follow".into())
                .spawn(|| loop {
                    std::thread::sleep(Duration::from_secs(5));
                    let mut owner = OWNER.lock().unwrap_or_else(|p| p.into_inner());
                    match owner.as_mut() {
                        Some(owner) => owner.follow_account(),
                        None => return,
                    }
                });
            crate::logging::boot_event("native.fn6", "ok", None);
        }
        Ok(None) => {}
        Err(code) => crate::logging::boot_event(
            "native.fn6",
            "unavailable",
            Some(serde_json::json!({ "errorCode": code })),
        ),
    }
}

#[cfg(test)]
#[path = "web_tests.rs"]
mod tests;
