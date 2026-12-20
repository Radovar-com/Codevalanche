//! Native, tenant-scoped preview lifecycle and Studio HTTP contracts.
mod diagnostics;
mod owned;
pub use owned::{OwnedPreviewBrowser, OwnedPreviewPin, OwnedPreviewProof};
pub mod html;
pub mod policy;
mod ports;
pub mod proxy;
mod readiness;
mod registered;
mod runtime;
pub use registered::REGISTERED_ROOT_DIR;
use registered::{registered_manifest, registered_root, runtime_root};
use runtime::Runtime;
use codevalanche_workspace_web_core::{
    error_response, Context, Params, Request, Response, RouteDefinition,
};
pub use codevalanche_workspace_web_core::{ProjectsError, WebResult};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const ROUTES: &[RouteDefinition] = &[
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/preview",
        methods: &[("GET", "workspace.preview"), ("POST", "workspace.edit")],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/preview/logs",
        methods: &[("GET", "workspace.read")],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/visual-proof",
        methods: &[("GET", "workspace.preview"), ("POST", "workspace.edit")],
    },
];
/// Ingress supplies human-control/lease authority and the browser session owner.
/// Agent callers use `start` directly, matching existing in-process tools.
pub trait PreviewAuthority: Send + Sync {
    /// Candidates come only from currently owned agent output in this admitted
    /// workspace. A nonce served from the workspace must still prove the folder.
    fn workspace_dev_servers(
        &self,
        _ctx: &Context,
        _id: &str,
        _root: &Path,
    ) -> WebResult<Vec<WorkspaceDevServer>> {
        Ok(vec![])
    }
    fn approve_start(&self, _ctx: &Context, id: &str, grant: &Value) -> WebResult<()> {
        if policy::preview_approval(grant, id) {
            Ok(())
        } else {
            Err(ProjectsError::new(
                403,
                "",
                "Browser preview start requires a one-time approval.",
            )
            .with_details(json!({"permissionStatus":"approval_required"})))
        }
    }
    fn human_control(&self, ctx: &Context, id: &str, reason: &str) -> WebResult<()>;
    fn dispose_browser_sessions(&self, ctx: &Context, id: &str) -> WebResult<()>;
    fn capture_for_launch(&self) -> WebResult<Option<Arc<dyn PreviewAuthority>>> {
        Ok(None)
    }
    fn dispose_launch(&self, ctx: &Context, id: &str, _launch: &str) -> WebResult<()> {
        self.dispose_browser_sessions(ctx, id)
    }
}
#[derive(Clone, Debug)]
pub struct WorkspaceDevServer {
    pub port: u16,
}
struct MissingAuthority;
impl PreviewAuthority for MissingAuthority {
    fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
        Err(ProjectsError::new(
            503,
            "preview_authority_unavailable",
            "Preview human-control authority is not available.",
        ))
    }
    fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
        Err(ProjectsError::new(
            503,
            "preview_authority_unavailable",
            "Preview browser-session authority is not available.",
        ))
    }
    fn dispose_launch(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
        // This explicit no-browser service has no legacy browser owner. Any
        // native capability it issued is still retired by the launch gate.
        Ok(())
    }
}
type Key = (String, String);
enum CleanupProgress {
    Pending,
    Running,
    Done,
}
/// Captured from native admission, never reconstructed from a request or by
/// reopening a workspace. Unrelated command credentials are not retained.
struct BrowserCleanup {
    context: Context,
    workspace_id: String,
    launch: String,
    authority: Arc<dyn PreviewAuthority>,
    requested: AtomicBool,
    gate: Arc<owned::Gate>,
    progress: Mutex<CleanupProgress>,
    completed: Condvar,
}
impl BrowserCleanup {
    fn new(
        ctx: &Context,
        workspace_id: &str,
        launch: &str,
        authority: Arc<dyn PreviewAuthority>,
    ) -> WebResult<Arc<Self>> {
        let context = Context {
            projects: ctx.projects.clone(),
            processes: ctx.processes.clone(),
            nodes: ctx.nodes.clone(),
            github: None,
            git_executable: PathBuf::new(),
            secrets: None,
            environment: Default::default(),
            locale: ctx.locale.clone(),
            desktop_launch_token: ctx.desktop_launch_token.clone(),
            github_import_root: None,
            root_guard: ctx.root_guard.clone(),
            clock: ctx.clock.clone(),
            generation: ctx.generation.clone(),
            default_model_id: None,
        };
        Ok(Arc::new(Self {
            context,
            workspace_id: workspace_id.into(),
            launch: launch.into(),
            authority: authority.capture_for_launch()?.unwrap_or(authority),
            requested: AtomicBool::new(false),
            gate: Arc::new(owned::Gate::default()),
            progress: Mutex::new(CleanupProgress::Pending),
            completed: Condvar::new(),
        }))
    }
    fn request(&self) {
        self.requested.store(true, Ordering::Release);
        self.gate.revoke();
    }
    fn is_done(&self) -> bool {
        matches!(
            *self.progress.lock().unwrap_or_else(|e| e.into_inner()),
            CleanupProgress::Done
        )
    }
    fn dispose_once(&self) -> WebResult<()> {
        let mut progress = self.progress.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            match *progress {
                CleanupProgress::Done => return Ok(()),
                CleanupProgress::Running => {
                    progress = self
                        .completed
                        .wait(progress)
                        .unwrap_or_else(|e| e.into_inner());
                }
                CleanupProgress::Pending => {
                    *progress = CleanupProgress::Running;
                    break;
                }
            }
        }
        drop(progress);
        struct Complete<'a>(&'a BrowserCleanup, bool);
        impl Drop for Complete<'_> {
            fn drop(&mut self) {
                *self.0.progress.lock().unwrap_or_else(|e| e.into_inner()) = if self.1 {
                    CleanupProgress::Done
                } else {
                    CleanupProgress::Pending
                };
                self.0.completed.notify_all();
            }
        }
        let mut complete = Complete(self, false);
        let result = self.gate.retire().and_then(|()| {
            self.authority
                .dispose_launch(&self.context, &self.workspace_id, &self.launch)
        });
        complete.1 = result.is_ok();
        result
    }
}
struct Entry {
    session: Value,
    cancel: Arc<AtomicBool>,
    runtime: Option<Runtime>,
    /// The folder this launch runs (a nested project for agent tools).
    root: PathBuf,
    /// The registered workspace folder; a change means the folder was replaced.
    registered: PathBuf,
    completed: Arc<(Mutex<bool>, Condvar)>,
    browser_cleanup: Arc<BrowserCleanup>,
}
struct Retirement {
    cleanup: Arc<BrowserCleanup>,
    completed: Arc<(Mutex<bool>, Condvar)>,
}
impl Entry {
    fn revoke(&self) -> Retirement {
        self.browser_cleanup.request();
        self.cancel.store(true, Ordering::Release);
        Retirement {
            cleanup: self.browser_cleanup.clone(),
            completed: self.completed.clone(),
        }
    }
    fn cleanup_pending(&self) -> bool {
        self.browser_cleanup.requested.load(Ordering::Acquire) && !self.browser_cleanup.is_done()
    }
}
struct Inner {
    sessions: Mutex<HashMap<Key, Entry>>,
    workers: Mutex<Vec<JoinHandle<()>>>,
    preview_directory: Mutex<()>,
}
pub struct PreviewService {
    inner: Arc<Inner>,
    authority: Arc<dyn PreviewAuthority>,
}
impl Default for PreviewService {
    fn default() -> Self {
        Self::new()
    }
}
impl PreviewService {
    pub fn new() -> Self {
        Self::with_authority(Arc::new(MissingAuthority))
    }
    pub fn with_authority(authority: Arc<dyn PreviewAuthority>) -> Self {
        Self {
            inner: Arc::new(Inner {
                sessions: Mutex::new(HashMap::new()),
                workers: Mutex::new(vec![]),
                preview_directory: Mutex::new(()),
            }),
            authority,
        }
    }
    pub fn handle(&self, ctx: &Context, req: &Request, params: &Params) -> Response {
        self.handle_result(ctx, req, params)
            .unwrap_or_else(error_response)
    }
    fn handle_result(&self, ctx: &Context, req: &Request, params: &Params) -> WebResult<Response> {
        let id = params
            .workspace_id
            .as_deref()
            .ok_or_else(|| ProjectsError::new(404, "", "Workspace not found."))?;
        let logs = req.path.ends_with("/preview/logs");
        let proof = req.path.ends_with("/visual-proof");
        let action = if req.method == "POST" {
            "workspace.edit"
        } else if logs {
            "workspace.read"
        } else {
            "workspace.preview"
        };
        let manifest = ctx.workspace(id, action)?;
        if logs {
            return Ok(Response::json(
                200,
                self.logs_manifest(ctx, &manifest, policy::line_limit(req.query("lines")))?,
            ));
        }
        let mut body = Value::Null;
        if req.method == "POST" && !proof {
            body = match req.json() {
                Ok(body) => body,
                Err(_) => {
                    return Ok(invalid_action(
                        json!({"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}),
                    ))
                }
            };
            if !body.is_object() || !matches!(body["action"].as_str(), Some("start" | "stop")) {
                return Ok(invalid_action(if body.is_object() {
                    json!({"code":"invalid_enum_value","path":["action"],"message":"Invalid enum value. Expected 'start' | 'stop'."})
                } else {
                    let received = match body {
                        Value::Null => "null",
                        Value::Array(_) => "array",
                        Value::Bool(_) => "boolean",
                        Value::Number(_) => "number",
                        _ => "string",
                    };
                    json!({"code":"invalid_type","path":[],"message":format!("Invalid input: expected object, received {received}")})
                }));
            }
        }
        if req
            .query("expectedWorkspaceId")
            .is_some_and(|s| !s.trim().is_empty() && s.trim() != id.trim())
        {
            return Ok(if proof {
                Response::json(409, json!({"ok":false}))
            } else {
                Response::json(
                    409,
                    json!({"ok":false,"code":"workspace_authority_mismatch","error":"This request was made for a different workspace.","workspaceId":id}),
                )
            });
        }
        if proof {
            return self.visual_proof(ctx, req, &manifest);
        }
        let session = if req.method == "POST" {
            if body["action"] == "start" {
                self.authority
                    .approve_start(ctx, id, &body["permissionGrant"])?;
                self.authority.human_control(ctx, id, "preview_start")?;
                self.start_manifest(ctx, &manifest, None, false)?
            } else {
                self.authority.human_control(ctx, id, "preview_stop")?;
                self.stop_manifest(ctx, &manifest, None)?
            }
        } else {
            self.session_manifest(ctx, &manifest)?
        };
        Ok(Response::json(
            200,
            json!({"ok":true,"workspaceId":id,"session":session}),
        ))
    }
    /// Native-only capability; callers cannot construct it through JSON.
    pub fn owned_browser(
        &self,
        ctx: &Context,
        m: &Value,
        run: &str,
        root: &Path,
        url: &str,
    ) -> WebResult<Option<OwnedPreviewProof>> {
        ctx.projects.authorize_workspace(m, "workspace.preview")?;
        if run.is_empty() || run.len() > 256 {
            return Ok(None);
        }
        let key = key(ctx, m);
        let Some(root) = fs::canonicalize(root).ok() else {
            return Ok(None);
        };
        if fs::canonicalize(runtime_root(m)?).ok().as_ref() != Some(&root) {
            return Ok(None);
        }
        ctx.root_guard
            .check(&ctx.projects, &registered_root(m)?, Some(&key.1))?;
        let mut sessions = self.inner.sessions.lock().unwrap();
        let Some(entry) = sessions.get_mut(&key) else {
            return Ok(None);
        };
        if entry.browser_cleanup.context.projects.owner_id != ctx.projects.owner_id
            || entry.cancel.load(Ordering::Acquire)
            || entry.session["status"] != "running"
            || fs::canonicalize(&entry.root).ok().as_ref() != Some(&root)
            || !entry.runtime.as_mut().is_some_and(Runtime::alive)
        {
            return Ok(None);
        }
        let Some(runtime) = entry.runtime.as_ref() else {
            return Ok(None);
        };
        let canonical = format!("http://127.0.0.1:{}", runtime.proxy.port());
        if (url != canonical && url != format!("{canonical}/"))
            || entry.session["url"] != canonical
            || entry.session["port"].as_u64() != Some(runtime.proxy.port() as u64)
        {
            return Ok(None);
        }
        let Some(launch) = entry.session["launchId"]
            .as_str()
            .filter(|id| !id.is_empty())
        else {
            return Ok(None);
        };
        // Arm before issuing the capability. This stays in force for this
        // proxy's lifetime, including every future HTTP and WebSocket request.
        if !runtime.protect_owned_upstream() {
            return Ok(None);
        }
        Ok(Some(OwnedPreviewProof {
            owner: Arc::downgrade(&self.inner),
            gate: entry.browser_cleanup.gate.clone(),
            key,
            user: ctx.projects.owner_id.clone(),
            run: run.into(),
            root,
            launch: launch.into(),
            url: canonical,
        }))
    }
    pub fn session(&self, ctx: &Context, id: &str) -> WebResult<Value> {
        let m = ctx.workspace(id, "workspace.preview")?;
        self.session_manifest(ctx, &m)
    }
    pub fn session_manifest(&self, ctx: &Context, m: &Value) -> WebResult<Value> {
        let key = key(ctx, m);
        // Studio sees its nested project. Two distinct nested folders never share a URL.
        let ended = {
            let mut sessions = self.inner.sessions.lock().unwrap();
            let Some(entry) = sessions.get_mut(&key) else {
                return idle(ctx, m);
            };
            entry.check_folder(m)?;
            if entry.cancel.load(Ordering::Acquire) {
                return Ok(entry.session.clone());
            }
            let ended = if entry.session["status"] == "running" {
                entry.runtime.as_mut().map(Runtime::ended).unwrap_or_else(|| Some(("stopped",
                    Some("Preview session is stale; the dev server or browser proxy is no longer running.".into()))))
            } else {
                None
            };
            let Some((status, error)) = ended else {
                return Ok(entry.session.clone());
            };
            (status, error, entry.revoke())
        };
        // Natural process exit needs the same browser retirement fence as Stop.
        self.finish_session(ctx, m, &key, ended.2, ended.0, ended.1, false)
    }
    pub fn start(
        &self,
        ctx: &Context,
        id: &str,
        launch_id: Option<&str>,
        static_only: bool,
    ) -> WebResult<Value> {
        let m = ctx.workspace(id, "workspace.edit")?;
        self.start_manifest(ctx, &m, launch_id, static_only)
    }
    pub fn start_manifest(
        &self,
        ctx: &Context,
        m: &Value,
        launch_id: Option<&str>,
        static_only: bool,
    ) -> WebResult<Value> {
        self.start_manifest_at(ctx, m, launch_id, static_only, None)
    }
    /// `start_manifest` on the port asked for when it is free (owner incident
    /// 12 Nov 2026); a preview already running keeps its port.
    pub fn start_manifest_at(
        &self,
        ctx: &Context,
        m: &Value,
        launch_id: Option<&str>,
        static_only: bool,
        port: Option<u16>,
    ) -> WebResult<Value> {
        if [
            "CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH",
            "CODEVALANCHE_REQUIRE_PREVIEW_HARD_SANDBOX",
        ]
        .iter()
        .any(|k| policy::environment(&ctx.environment, k).is_some_and(|v| v == "1"))
        {
            return Err(ProjectsError::new(500,"","preview_hard_sandbox_required: Preview isolation is blocked for enterprise use because hard process/filesystem/network sandboxing is not implemented."));
        }
        if self
            .inner
            .sessions
            .lock()
            .unwrap()
            .get(&key(ctx, m))
            .is_some_and(Entry::cleanup_pending)
        {
            return Err(ProjectsError::new(
                503,
                "preview_cleanup_pending",
                "The previous Preview browser has not confirmed closure.",
            ));
        }
        let previous = self.session_manifest(ctx, m)?;
        if matches!(
            previous["status"].as_str(),
            Some("installing" | "starting" | "running")
        ) {
            return Ok(previous);
        }
        let key = key(ctx, m);
        let root = runtime_root(m)?;
        let registered = registered_root(m)?;
        if launch_id.is_some_and(|s| {
            s.is_empty()
                || s.len() > 128
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        }) {
            return Err(ProjectsError::new(
                400,
                "preview_launch_invalid",
                "Preview launch identity is invalid.",
            ));
        }
        let launch = launch_id
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let cancel = Arc::new(AtomicBool::new(false));
        let completed = Arc::new((Mutex::new(false), Condvar::new()));
        let browser_cleanup = BrowserCleanup::new(
            ctx,
            m["id"].as_str().unwrap(),
            &launch,
            self.authority.clone(),
        )?;
        let mut sessions = self.inner.sessions.lock().unwrap();
        if let Some(entry) = sessions.get(&key) {
            entry.check_folder(m)?;
            if entry.cleanup_pending() {
                return Err(ProjectsError::new(
                    503,
                    "preview_cleanup_pending",
                    "The previous Preview browser has not confirmed closure.",
                ));
            }
            if matches!(
                entry.session["status"].as_str(),
                Some("installing" | "starting" | "running")
            ) {
                return Ok(entry.session.clone());
            }
        }
        let log = log_path(ctx, m, true)?;
        codevalanche_fs_journal::atomic::write_scratch_file(&log, &[])?;
        let mut session = idle(ctx, m)?;
        session["status"] = json!("installing");
        session["startedAt"] = json!(ctx.now());
        session["updatedAt"] = json!(ctx.now());
        session["launchId"] = json!(launch);
        sessions.insert(
            key.clone(),
            Entry {
                session: session.clone(),
                cancel: cancel.clone(),
                runtime: None,
                root,
                registered,
                completed: completed.clone(),
                browser_cleanup: browser_cleanup.clone(),
            },
        );
        drop(sessions);
        let inner = self.inner.clone();
        let ctx = ctx.clone();
        let m = m.clone();
        let failed_completed = completed.clone();
        let failed_key = key.clone();
        let worker = thread::Builder::new()
            .name("workspace-preview-boot".into())
            .spawn(move || {
                struct Done(Arc<(Mutex<bool>, Condvar)>);
                impl Drop for Done {
                    fn drop(&mut self) {
                        let (lock, wake) = &*self.0;
                        *lock.lock().unwrap_or_else(|e| e.into_inner()) = true;
                        wake.notify_all();
                    }
                }
                let _done = Done(completed);
                runtime::boot(
                    inner,
                    &ctx,
                    &m,
                    &key,
                    &launch,
                    cancel,
                    static_only,
                    browser_cleanup,
                    port,
                )
            });
        match worker {
            Ok(w) => {
                let mut workers = self.inner.workers.lock().unwrap();
                let mut i = 0;
                while i < workers.len() {
                    if workers[i].is_finished() {
                        let _ = workers.swap_remove(i).join();
                    } else {
                        i += 1
                    }
                }
                workers.push(w);
            }
            Err(e) => {
                let (lock, wake) = &*failed_completed;
                *lock.lock().unwrap() = true;
                wake.notify_all();
                self.inner.sessions.lock().unwrap().remove(&failed_key);
                return Err(e.into());
            }
        }
        Ok(session)
    }
    pub fn stop(&self, ctx: &Context, id: &str, expected_launch: Option<&str>) -> WebResult<Value> {
        let m = ctx.workspace(id, "workspace.edit")?;
        self.stop_manifest(ctx, &m, expected_launch)
    }
    pub fn stop_manifest(
        &self,
        ctx: &Context,
        m: &Value,
        expected: Option<&str>,
    ) -> WebResult<Value> {
        let key = key(ctx, m);
        let cleanup = {
            let mut sessions = self.inner.sessions.lock().unwrap();
            let Some(entry) = sessions.get_mut(&key) else {
                drop(sessions);
                self.authority
                    .dispose_browser_sessions(ctx, m["id"].as_str().unwrap())?;
                let mut session = idle(ctx, m)?;
                session["status"] = json!("stopped");
                session["updatedAt"] = json!(ctx.now());
                return Ok(session);
            };
            entry.check_folder(m)?;
            if expected.is_some_and(|e| entry.session["launchId"].as_str() != Some(e)) {
                return Ok(entry.session.clone());
            }
            entry.revoke()
        };
        self.finish_session(ctx, m, &key, cleanup, "stopped", None, true)
    }
    fn confirm_retirement(&self, key: &Key, retirement: &Retirement, laps: &mut codevalanche_projects::answer_steps::Laps) -> WebResult<()> {
        // Reentrant browser callbacks run outside the owner mutex; the waits are the answer's laps.
        let closed = retirement.cleanup.dispose_once();
        laps.lap("preview_browser_closed");
        if let Err(error) = closed {
            if let Some(entry) = self.inner.sessions.lock().unwrap().get_mut(key) {
                if Arc::ptr_eq(&entry.browser_cleanup, &retirement.cleanup) {
                    entry.session["error"] = json!(error.message);
                }
            }
            return Err(error);
        }
        wait_completed(&retirement.completed);
        laps.lap("preview_boot_ended");
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    fn finish_session(
        &self,
        ctx: &Context,
        m: &Value,
        key: &Key,
        retirement: Retirement,
        status: &str,
        error: Option<String>,
        rotate_launch: bool,
    ) -> WebResult<Value> {
        self.confirm_retirement(key, &retirement, &mut codevalanche_projects::answer_steps::Laps::start())?;
        let (runtime, value) = {
            let mut sessions = self.inner.sessions.lock().unwrap();
            let Some(entry) = sessions.get_mut(key) else {
                let mut session = idle(ctx, m)?;
                session["status"] = json!(status);
                session["error"] = json!(error);
                session["updatedAt"] = json!(ctx.now());
                return Ok(session);
            };
            if !Arc::ptr_eq(&entry.browser_cleanup, &retirement.cleanup) {
                entry.check_folder(m)?;
                return Ok(entry.session.clone());
            }
            let runtime = entry.runtime.take();
            if rotate_launch {
                entry.session["launchId"] = json!(Uuid::new_v4().to_string());
            }
            for field in ["url", "port", "pid"] {
                entry.session[field] = Value::Null;
            }
            entry.session["status"] = json!(status);
            entry.session["error"] = json!(error);
            entry.session["updatedAt"] = json!(ctx.now());
            (runtime, entry.session.clone())
        };
        drop(runtime);
        Ok(value)
    }
    pub fn logs(&self, ctx: &Context, id: &str, lines: usize) -> WebResult<Value> {
        let m = ctx.workspace(id, "workspace.read")?;
        self.logs_manifest(ctx, &m, lines.clamp(10, 400))
    }
    pub fn logs_manifest(&self, ctx: &Context, m: &Value, lines: usize) -> WebResult<Value> {
        let sessions = self.inner.sessions.lock().unwrap();
        let session = match sessions.get(&key(ctx, m)) {
            Some(entry) => {
                entry.check_folder(m)?;
                entry.session.clone()
            }
            None => idle(ctx, m)?,
        };
        let path = log_path(ctx, m, false)?;
        let (log, reason) = match read_tail(&path, 64 * 1024) {
            Ok(text) => {
                let text = text.replace("\r\n", "\n");
                let log = text
                    .split('\n')
                    .rev()
                    .take(lines)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n")
                    .trim()
                    .to_string();
                let reason = if log.is_empty() {
                    json!("empty_log_file")
                } else {
                    Value::Null
                };
                (policy::redact(&log), reason)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                (String::new(), json!("missing_log_file"))
            }
            Err(e) => return Err(e.into()),
        };
        let launch = json!({"error":session["error"].as_str().map(policy::redact),"launchId":session.get("launchId").unwrap_or(&Value::Null),"startedAt":session["startedAt"],"status":session["status"],"url":session["url"],"workspaceId":m["id"]});
        Ok(json!({"ok":true,"log":log,"unavailableReason":reason,"launch":launch}))
    }
    pub fn diagnostic(&self, ctx: &Context, id: &str, lines: usize) -> WebResult<Value> {
        let session = self.session(ctx, id)?;
        let logs = self.logs(ctx, id, lines)?;
        Ok(diagnostics::report(
            id,
            &session,
            logs["log"].as_str().unwrap_or(""),
            &ctx.now(),
        ))
    }
    /// `diagnostic` for a resolved manifest, with the caller's exact line
    /// count (the agent tool's `logLineLimit`, not the route's clamp).
    pub fn diagnostic_manifest(&self, ctx: &Context, m: &Value, lines: usize) -> WebResult<Value> {
        let session = self.session_manifest(ctx, m)?;
        let logs = self.logs_manifest(ctx, m, lines)?;
        Ok(diagnostics::report(
            m["id"].as_str().unwrap_or(""),
            &session,
            logs["log"].as_str().unwrap_or(""),
            &ctx.now(),
        ))
    }
    pub fn dispose_tenant(&self, tenant: &str) {
        let keys = self
            .inner
            .sessions
            .lock()
            .unwrap()
            .keys()
            .filter(|(t, _)| t == tenant)
            .cloned()
            .collect();
        self.dispose_keys(keys);
    }
    /// Called by an already-admitted Projects deletion/cleanup lifecycle.
    pub fn dispose_workspace(&self, ctx: &Context, id: &str) {
        self.dispose_keys(vec![(ctx.projects.tenant_id.clone(), id.to_owned())]);
    }
    fn dispose_keys(&self, keys: Vec<Key>) {
        let pending = {
            let sessions = self.inner.sessions.lock().unwrap();
            keys.into_iter()
                .filter_map(|key| {
                    let retirement = sessions.get(&key)?.revoke();
                    Some((key, retirement))
                })
                .collect::<Vec<_>>()
        };
        // DRUM-ZI-28n: a project deletion stops its preview here, and the
        // in-app browser may take up to 30 s to confirm the tab closed. The
        // slow-answer line names the two waits apart.
        let mut laps = codevalanche_projects::answer_steps::Laps::start();
        for (key, retirement) in pending {
            let confirmed = self.confirm_retirement(&key, &retirement, &mut laps);
            if confirmed.is_err() {
                continue;
            }
            let removed = {
                let mut sessions = self.inner.sessions.lock().unwrap();
                if sessions
                    .get(&key)
                    .is_some_and(|e| Arc::ptr_eq(&e.browser_cleanup, &retirement.cleanup))
                {
                    sessions.remove(&key)
                } else {
                    None
                }
            };
            drop(removed);
        }
    }
    pub fn authoritative_pids(&self, tenant: &str) -> Vec<u32> {
        self.inner
            .sessions
            .lock()
            .unwrap()
            .iter()
            .filter(|((t, _), e)| {
                t == tenant && matches!(e.session["status"].as_str(), Some("starting" | "running"))
            })
            .filter_map(|(_, e)| e.session["pid"].as_u64().map(|n| n as u32))
            .collect()
    }
    pub fn shutdown(&self) {
        let keys = self
            .inner
            .sessions
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        self.dispose_keys(keys);
        let workers = std::mem::take(&mut *self.inner.workers.lock().unwrap());
        for w in workers {
            let _ = w.join();
        }
    }
    fn visual_proof(&self, ctx: &Context, req: &Request, m: &Value) -> WebResult<Response> {
        let id = m["id"].as_str().unwrap();
        let session = self.session_manifest(ctx, m)?;
        let known = if session["status"] == "running" {
            session["url"].as_str()
        } else {
            None
        };
        let (web, url) = detect_visual_proof(&runtime_root(m)?, known);
        if !web {
            return Ok(Response::json(200, json!({"ok":true,"web":false})));
        }
        if req.method == "GET" {
            return Ok(Response::json(
                200,
                json!({"ok":true,"web":true,"url":url,"session":session}),
            ));
        }
        if req.json().ok().is_none_or(|b| b["enabled"] != true) {
            return Ok(Response::json(200, json!({"ok":true,"status":"off"})));
        }
        if let Some(url) = url {
            return Ok(Response::json(
                200,
                json!({"ok":true,"status":"ready","launchId":if session["status"]=="running"&&session["url"]==url{session.get("launchId").cloned().unwrap_or(Value::Null)}else{Value::Null},"url":url}),
            ));
        }
        let token = Uuid::new_v4().to_string();
        let mut owned = false;
        let deadline = Instant::now() + Duration::from_secs(30);
        let result = (|| -> WebResult<Value> {
            let mut session = session;
            if !matches!(
                session["status"].as_str(),
                Some("running" | "starting" | "installing")
            ) {
                if req.cancelled.load(Ordering::Acquire) {
                    return Ok(json!({"status":"unavailable"}));
                }
                session = self.start_manifest(ctx, m, Some(&token), false)?;
                owned = session["launchId"] == token;
            }
            while !req.cancelled.load(Ordering::Acquire) && Instant::now() < deadline {
                if session["status"] == "running"
                    && session["url"].as_str().is_some_and(policy::local_url)
                {
                    return Ok(
                        json!({"status":"ready","url":session["url"],"launchId":session.get("launchId").cloned().unwrap_or(Value::Null)}),
                    );
                }
                if matches!(
                    session["status"].as_str(),
                    Some("failed" | "stopped" | "error")
                ) {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
                ctx.workspace(id, "workspace.edit")?;
                session = self.session_manifest(ctx, m)?;
            }
            Ok(json!({"status":"unavailable"}))
        })();
        let mut result = result.unwrap_or(json!({"status":"unavailable"}));
        if result["status"] != "ready" && owned {
            let _ = self.stop_manifest(ctx, m, Some(&token));
        }
        result["ok"] = json!(true);
        Ok(Response::json(200, result))
    }
}
impl Drop for PreviewService {
    fn drop(&mut self) {
        self.shutdown()
    }
}
fn invalid_action(issue: Value) -> Response {
    Response::json(
        400,
        json!({"ok":false,"error":"Invalid preview action request","issues":[issue]}),
    )
}
fn key(ctx: &Context, m: &Value) -> Key {
    (
        ctx.projects.tenant_id.clone(),
        m["id"].as_str().unwrap_or("").to_string(),
    )
}
fn wait_completed(completed: &(Mutex<bool>, Condvar)) {
    let (lock, wake) = completed;
    let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
    while !*done {
        done = wake.wait(done).unwrap_or_else(|e| e.into_inner());
    }
}
fn log_path(ctx: &Context, m: &Value, write: bool) -> WebResult<PathBuf> {
    let metadata = ctx.metadata(&registered_manifest(m))?;
    codevalanche_projects::fs::checked_path(&metadata, ".creator/preview.log", write)
}
fn idle(ctx: &Context, m: &Value) -> WebResult<Value> {
    Ok(
        json!({"workspaceId":m["id"],"status":"idle","url":null,"port":null,"pid":null,"logPath":public_path(&log_path(ctx,m,false)?),"startedAt":null,"updatedAt":m["updatedAt"],"error":null,"runtimeKind":null,"sourceEntrypoint":null}),
    )
}
fn public_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(plain) = text.strip_prefix(r"\\?\") {
            return plain.into();
        }
    }
    text.into_owned()
}
fn read_tail(path: &Path, max: u64) -> std::io::Result<String> {
    let mut f = fs::File::open(path)?;
    let size = f.metadata()?.len();
    let start = size.saturating_sub(max);
    f.seek(SeekFrom::Start(start))?;
    let mut bytes = vec![];
    f.take(max).read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if start == 0 {
        Ok(text)
    } else {
        Ok(text
            .find('\n')
            .map(|i| text[i + 1..].to_owned())
            .unwrap_or_default())
    }
}
fn current(inner: &Inner, key: &Key, launch: &str) -> bool {
    inner
        .sessions
        .lock()
        .unwrap()
        .get(key)
        .is_some_and(|e| e.session["launchId"] == launch && !e.cancel.load(Ordering::Acquire))
}
fn update(inner: &Inner, key: &Key, launch: &str, change: impl FnOnce(&mut Entry)) -> bool {
    let mut sessions = inner.sessions.lock().unwrap();
    if let Some(e) = sessions
        .get_mut(key)
        .filter(|e| e.session["launchId"] == launch && !e.cancel.load(Ordering::Acquire))
    {
        change(e);
        true
    } else {
        false
    }
}
pub use runtime::detect_visual_proof;
