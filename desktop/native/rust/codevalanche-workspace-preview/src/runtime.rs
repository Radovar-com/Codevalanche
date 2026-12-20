mod isolation;
use super::*;
use codevalanche_static_preview::StaticPreviewServer;
use codevalanche_workspace_web_core::{CommandSpec, NodePurpose, RunningProcess};
use policy::Kind;
use std::{
    collections::BTreeMap,
    io::Write,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
};

pub(super) struct RuntimeResources {
    static_server: Option<StaticPreviewServer>,
    process: Option<Box<dyn RunningProcess>>,
    borrowed_target: Option<std::net::SocketAddr>,
    pub(super) proxy: proxy::PreviewProxy,
    // Release scratch only after the process, proxy and any held browser have closed.
    _space: Option<isolation::Space>,
}
pub(super) struct Runtime {
    resources: Option<RuntimeResources>,
    browser_cleanup: Arc<BrowserCleanup>,
}
impl RuntimeResources {
    fn stop(&mut self) {
        if let Some(p) = &mut self.process {
            let _ = p.stop();
        }
        self.proxy.shutdown();
        if let Some(s) = &mut self.static_server {
            let _ = s.shutdown();
        }
    }
}
impl std::ops::Deref for Runtime {
    type Target = RuntimeResources;
    fn deref(&self) -> &RuntimeResources {
        self.resources.as_ref().expect("owned Preview resources")
    }
}
impl std::ops::DerefMut for Runtime {
    fn deref_mut(&mut self) -> &mut RuntimeResources {
        self.resources.as_mut().expect("owned Preview resources")
    }
}
// A destructor cannot return a close failure. Keep failed resources owned
// rather than making an unconfirmed browser's port reusable, but only until
// the browser close is confirmed: every later Preview start retries it and
// releases what it confirms (Astra 3 Dec 2026, Z4 P2: they used to stay owned
// until the whole Studio restarted).
trait ConfirmRelease: Send + Sync {
    /// True once the browser that used these resources is confirmed closed.
    fn confirm_release(&self) -> bool;
}
impl ConfirmRelease for BrowserCleanup {
    fn confirm_release(&self) -> bool {
        self.dispose_once().is_ok()
    }
}
trait Release {
    fn release(&mut self);
}
impl Release for RuntimeResources {
    fn release(&mut self) {
        self.stop()
    }
}
struct Quarantine<R> {
    held: Mutex<Vec<(Arc<dyn ConfirmRelease>, R)>>,
}
impl<R: Release> Quarantine<R> {
    const fn new() -> Self {
        Self {
            held: Mutex::new(Vec::new()),
        }
    }
    fn hold(&self, cleanup: Arc<dyn ConfirmRelease>, resources: R) {
        self.held
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((cleanup, resources));
    }
    /// Retries each held close once; releases the confirmed ones. Returns how
    /// many stay held. The lock is not held while confirming or releasing.
    fn retry(&self) -> usize {
        let taken = std::mem::take(&mut *self.held.lock().unwrap_or_else(|e| e.into_inner()));
        let mut kept = Vec::new();
        for (cleanup, mut resources) in taken {
            if cleanup.confirm_release() {
                resources.release();
            } else {
                kept.push((cleanup, resources));
            }
        }
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        held.extend(kept);
        held.len()
    }
}
static QUARANTINE: Quarantine<RuntimeResources> = Quarantine::new();
fn quarantine(cleanup: Arc<BrowserCleanup>, resources: RuntimeResources) {
    QUARANTINE.hold(cleanup, resources);
}
/// Retries the held closes; how many Preview runtimes are still held.
pub(super) fn retry_quarantined() -> usize {
    QUARANTINE.retry()
}
impl Runtime {
    pub(super) fn protect_owned_upstream(&self) -> bool {
        if self.borrowed_target.is_some() {
            return false;
        }
        if self.proxy.has_owned_upstream() {
            return true;
        }
        if self.static_server.is_some() {
            #[cfg(windows)]
            return self.proxy.arm_owned_upstream(
                codevalanche_workspace_web_core::process::in_process_peer_proof(),
            );
            #[cfg(not(windows))]
            return cfg!(unix);
        }
        self.process
            .as_ref()
            .and_then(|process| process.connected_peer_proof())
            .is_some_and(|proof| self.proxy.arm_owned_upstream(proof))
    }
    fn stop(&mut self) {
        RuntimeResources::stop(self)
    }
    pub(super) fn alive(&mut self) -> bool {
        self.proxy.alive()
            && self.static_server.as_ref().is_none_or(StaticPreviewServer::alive)
            && self.borrowed_alive()
            && self
                .process
                .as_mut()
                .is_none_or(|p| matches!(p.try_wait(), Ok(None)))
    }
    pub(super) fn ended(&mut self) -> Option<(&'static str, Option<String>)> {
        if !self.borrowed_alive() {
            return Some(("stopped", None));
        }
        if let Some(process) = &mut self.process {
            match process.try_wait() {
                Ok(None) => (),
                Ok(Some(0)) => return Some(("stopped", None)),
                Ok(Some(code)) => {
                    return Some((
                        "failed",
                        Some(format!(
                            "Preview process exited unexpectedly (code={}, signal=null)",
                            if code == -1 {
                                "null".to_string()
                            } else {
                                code.to_string()
                            }
                        )),
                    ))
                }
                Err(error) => {
                    return Some((
                        "failed",
                        Some(format!(
                            "Preview process could not start: {}",
                            error.message
                        )),
                    ))
                }
            }
        }
        if !self.proxy.alive() || self.static_server.as_ref().is_some_and(|server| !server.alive()) {
            return Some((
                "stopped",
                Some("Preview browser proxy stopped unexpectedly.".into()),
            ));
        }
        None
    }
    fn borrowed_alive(&self) -> bool {
        self.borrowed_target.is_none_or(|target| {
            std::net::TcpStream::connect_timeout(&target, Duration::from_millis(100)).is_ok()
        })
    }
}
impl Drop for Runtime {
    fn drop(&mut self) {
        // A cancelled boot may still own this runtime locally. Coordinate with
        // bulk cleanup before releasing its child/listener, not just Entry's.
        if self.browser_cleanup.requested.load(Ordering::Acquire) {
            if self.browser_cleanup.dispose_once().is_err() {
                if let Some(resources) = self.resources.take() {
                    quarantine(self.browser_cleanup.clone(), resources);
                }
                return;
            }
        }
        self.stop()
    }
}

fn append(
    inner: &Inner,
    key: &Key,
    launch: &str,
    ctx: &Context,
    m: &Value,
    text: &str,
) -> WebResult<()> {
    let sessions = inner.sessions.lock().unwrap();
    if !sessions
        .get(key)
        .is_some_and(|e| e.session["launchId"] == launch && !e.cancel.load(Ordering::Acquire))
    {
        return Ok(());
    }
    let path = log_path(ctx, m, true)?;
    let mut f = codevalanche_fs_journal::atomic::open_append(&path)?;
    writeln!(f, "{text}")?;
    Ok(())
}
pub(super) fn boot(
    inner: Arc<Inner>,
    ctx: &Context,
    m: &Value,
    key: &Key,
    launch: &str,
    cancel: Arc<AtomicBool>,
    static_only: bool,
    browser_cleanup: Arc<BrowserCleanup>,
    port: Option<u16>,
) {
    // A new start is the moment a port may be needed again: retry closes
    // that earlier runtimes could not confirm.
    retry_quarantined();
    let result = (|| -> WebResult<Option<Runtime>> {
        let authorized = ctx.workspace(&key.1, "workspace.edit")?;
        if registered_root(&authorized)? != registered_root(m)? {
            return Err(isolation::unavailable());
        }
        let root = runtime_root(m)?;
        append(
            &inner,
            key,
            launch,
            ctx,
            m,
            &format!("[codevalanche-preview] boot {launch}"),
        )?;
        let mut policy = policy::inspect_root(&root)?;
        if static_only {
            policy.kind = Kind::None
        }
        if policy.kind == Kind::None {
            let index = codevalanche_projects::fs::checked_path(&root, "index.html", false)?;
            if !index.is_file() {
                update(&inner, key, launch, |e| {
                    e.session["status"] = json!("stopped");
                    e.session["error"]=json!("Preview runtime is not applicable because this workspace has no supported Next.js or Vite dev server.");
                    e.session["updatedAt"] = json!(ctx.now());
                });
                return Ok(None);
            }
            let (mut child_port, mut proxy_port) = ports::Reservation::pair(ctx, port)?;
            child_port.release_listener();
            let server = StaticPreviewServer::start(&root, child_port.port, launch)?;
            let proxy = proxy::PreviewProxy::from_listener(
                proxy_port.take_listener(),
                server.port(),
                proxy_timeout(ctx),
                vec![],
            )?;
            if !proxy::probe(
                server.port(),
                server.readiness_path(),
                Some(&format!("creator-preview:{launch}")),
                Duration::from_secs(1),
            ) {
                return Err(ProjectsError::new(
                    500,
                    "",
                    "Static preview did not become reachable within 10 seconds.",
                ));
            }
            update(&inner, key, launch, |e| {
                e.session["runtimeKind"] = json!("static");
                e.session["sourceEntrypoint"] = json!("index.html");
            });
            return Ok(Some(Runtime {
                resources: Some(RuntimeResources {
                    static_server: Some(server),
                    process: None,
                    borrowed_target: None,
                    proxy,
                    _space: None,
                }),
                browser_cleanup: browser_cleanup.clone(),
            }));
        }
        // A server started elsewhere cannot inherit this launch's data or job.
        let space = if policy.isolated {
            if cancel.load(Ordering::Acquire) || !current(&inner, key, launch) {
                return Ok(None);
            }
            let space = isolation::Space::create(&inner, ctx, &key.1, launch)?;
            append(&inner, key, launch, ctx, m, &format!("[codevalanche-preview] space {}", space.id))?;
            Some(space)
        } else {
            None
        };
        // Agent output identifies an owned candidate; the random file proves
        // that this listener is actually serving this workspace, not another
        // application on localhost. Adoption must precede Node/install/spawn.
        if let Some(runtime) = adopt(
            &inner,
            ctx,
            m,
            key,
            launch,
            &cancel,
            &browser_cleanup,
            &root,
            &policy,
            port,
        )? {
            return Ok(Some(runtime));
        }
        if cancel.load(Ordering::Acquire) || !current(&inner, key, launch) {
            return Ok(None);
        }
        let runtime = ctx.nodes.resolve(
            match policy.kind {
                Kind::Next => NodePurpose::PreviewNext,
                Kind::Angular => NodePurpose::PreviewAngular,
                _ => NodePurpose::PreviewVite,
            },
            &cancel,
        )?;
        if cancel.load(Ordering::Acquire) || !current(&inner, key, launch) {
            return Ok(None);
        }
        let bin = match policy.kind {
            Kind::Vite => "node_modules/vite/bin/vite.js",
            Kind::Next => "node_modules/next/dist/bin/next",
            Kind::Angular => "node_modules/@angular/cli/bin/ng.js",
            _ => unreachable!(),
        };
        if !root.join(bin).is_file() {
            let npm = npm_cli(&runtime.executable, &runtime.env, &ctx.environment)?;
            let mut command = CommandSpec::new(&runtime.executable, &root);
            command.cwd = node_path(&root).into();
            command.args = vec![
                node_path(&npm),
                "install".into(),
                "--ignore-scripts".into(),
                "--package-lock=false".into(),
                "--include=dev".into(),
                "--userconfig".into(),
                if cfg!(windows) {
                    "NUL".into()
                } else {
                    "/dev/null".into()
                },
                "--no-fund".into(),
                "--no-audit".into(),
            ];
            command.env = policy::spawn_env(&ctx.environment);
            if let Some(space) = &space {
                space.environment(&mut command.env, None);
            }
            command.timeout_ms = 300_000;
            command.max_output = 8 * 1024 * 1024;
            let output = ctx.processes.run(&command, &cancel)?;
            append(&inner, key, launch, ctx, m, &output.stdout)?;
            append(&inner, key, launch, ctx, m, &output.stderr)?;
            if output.exit_code != Some(0) {
                return Err(ProjectsError::new(
                    500,
                    "",
                    "Preview dependency installation failed.",
                ));
            }
        }
        let current_workspace = ctx.workspace(&key.1, "workspace.edit")?;
        if registered_root(&current_workspace)? != registered_root(m)? || runtime_root(m)? != root {
            return Err(isolation::unavailable());
        }
        let current_policy = policy::inspect_root(&root)?;
        if policy.isolated != current_policy.isolated || policy.kind != current_policy.kind {
            return Err(isolation::unavailable());
        }
        if cancel.load(Ordering::Acquire) || !current(&inner, key, launch) {
            return Ok(None);
        }
        // Dependency preparation may have taken time while the agent started
        // its server. Re-check immediately before claiming another process.
        if let Some(runtime) = adopt(
            &inner,
            ctx,
            m,
            key,
            launch,
            &cancel,
            &browser_cleanup,
            &root,
            &policy,
            port,
        )? {
            return Ok(Some(runtime));
        }
        if cancel.load(Ordering::Acquire) || !current(&inner, key, launch) {
            return Ok(None);
        }
        let (mut reservation, mut proxy_port) = ports::Reservation::pair(ctx, port)?;
        let child = reservation.port;
        let marker = ReadinessMarker::create(&root, launch, policy.kind)?;
        let origins = if policy.isolated {
            vec![]
        } else {
            connect_origins(&root, policy.kind)?
        };
        update(&inner, key, launch, |e| {
            e.session["status"] = json!("starting");
            e.session["runtimeKind"] = json!(policy.kind.as_str());
            e.session["updatedAt"] = json!(ctx.now());
        });
        let executable = codevalanche_projects::fs::checked_path(&root, bin, false)?;
        let mut command = CommandSpec::new(&runtime.executable, &root);
        // Node's JS module loader does not accept the extended Win32 spelling
        // returned by canonical containment. Identity was checked above; only
        // this argv/cwd representation is converted back to the native path.
        command.cwd = node_path(&root).into();
        command.args = vec![node_path(&executable)];
        if policy.kind == Kind::Next {
            command.args.push("dev".into())
        }
        if policy.kind == Kind::Angular {
            command.args.push("serve".into())
        }
        command.args.extend([
            if policy.kind == Kind::Next {
                "--hostname".into()
            } else {
                "--host".into()
            },
            "127.0.0.1".into(),
            "--port".into(),
            child.to_string(),
        ]);
        if policy.kind == Kind::Vite {
            command.args.push("--strictPort".into())
        }
        command.env = policy::spawn_env(&ctx.environment);
        for (k, v) in policy::spawn_env(&runtime.env) {
            command.env.insert(k, v);
        }
        if let Some(space) = &space {
            space.environment(&mut command.env, Some(proxy_port.port));
        }
        command.env.insert("PORT".into(), child.to_string());
        command.env.insert("HOSTNAME".into(), "127.0.0.1".into());
        command.max_output = 8 * 1024 * 1024;
        reservation.release_listener();
        let process = ctx.processes.spawn(&command, &log_path(ctx, m, true)?)?;
        let pid = process.id();
        let target = SocketAddr::from((Ipv4Addr::LOCALHOST, child));
        let proof = if policy.isolated {
            Some(process.connected_peer_proof().ok_or_else(isolation::unavailable)?)
        } else {
            None
        };
        // Install the Windows job check before accepting the first connection.
        // Readiness and every later HTTP or WebSocket request use that same gate.
        let proxy = proxy::PreviewProxy::from_listener_target(
            proxy_port.take_listener(),
            target,
            proxy_timeout(ctx),
            origins,
            proof,
        )?;
        let probe = if policy.isolated {
            SocketAddr::from((Ipv4Addr::LOCALHOST, proxy.port()))
        } else {
            target
        };
        let mut owned = Runtime {
            resources: Some(RuntimeResources {
                static_server: None,
                process: Some(process),
                borrowed_target: None,
                proxy,
                _space: space,
            }),
            browser_cleanup: browser_cleanup.clone(),
        };
        update(&inner, key, launch, |e| e.session["pid"] = json!(pid));
        Ok(wait_ready(
            &inner,
            key,
            launch,
            &cancel,
            &mut owned,
            probe,
            &marker,
            policy.kind,
        )?
        .then_some(owned))
    })();
    match result {
        Ok(Some(runtime)) => {
            let port = runtime.proxy.port();
            let url = format!("http://127.0.0.1:{port}");
            let mut runtime = Some(runtime);
            if update(&inner, key, launch, |e| {
                e.session["status"] = json!("running");
                e.session["url"] = json!(url);
                e.session["port"] = json!(port);
                e.session["updatedAt"] = json!(ctx.now());
                e.runtime = runtime.take();
            }) {
                let _ = append(
                    &inner,
                    key,
                    launch,
                    ctx,
                    m,
                    &format!("[codevalanche-preview] ready {url}"),
                );
            }
        }
        Ok(None) => (),
        Err(error) => {
            if update(&inner, key, launch, |e| {
                e.session["status"] = json!("failed");
                e.session["error"] = json!(policy::redact(&error.message));
                e.session["url"] = Value::Null;
                e.session["port"] = Value::Null;
                e.session["pid"] = Value::Null;
                e.session["updatedAt"] = json!(ctx.now());
            }) {
                let _ = append(
                    &inner,
                    key,
                    launch,
                    ctx,
                    m,
                    &format!("[codevalanche-preview] failed {}", error.message),
                );
            }
        }
    }
}
fn adopt(
    inner: &Arc<Inner>,
    ctx: &Context,
    m: &Value,
    key: &Key,
    launch: &str,
    cancel: &AtomicBool,
    cleanup: &Arc<BrowserCleanup>,
    root: &Path,
    package: &policy::PackagePolicy,
    port: Option<u16>,
) -> WebResult<Option<Runtime>> {
    if package.isolated {
        return Ok(None);
    }
    let kind = package.kind;
    let candidates =
        cleanup
            .authority
            .workspace_dev_servers(ctx, m["id"].as_str().unwrap(), root)?;
    if candidates.is_empty() {
        return Ok(None);
    }
    let marker = ReadinessMarker::create(root, launch, kind)?;
    for server in candidates
        .into_iter()
        .filter(|server| server.port != 0)
        .take(16)
    {
        if cancel.load(Ordering::Acquire) || !current(inner, key, launch) {
            return Ok(None);
        }
        // Vite's public-file watcher may observe the fresh nonce after the
        // first request. Wait briefly before starting a competing server.
        let deadline = Instant::now() + Duration::from_secs(2);
        let targets = [
            SocketAddr::from((Ipv4Addr::LOCALHOST, server.port)),
            SocketAddr::from((Ipv6Addr::LOCALHOST, server.port)),
        ];
        let matched = 'proof: loop {
            if cancel.load(Ordering::Acquire) || !current(inner, key, launch) {
                return Ok(None);
            }
            for target in targets {
                if proxy::probe_target(
                    target,
                    &marker.url,
                    Some(&marker.content),
                    Duration::from_millis(250),
                ) {
                    break 'proof Some(target);
                }
            }
            if Instant::now() >= deadline {
                break None;
            }
            thread::sleep(Duration::from_millis(25));
        };
        let Some(target) = matched else {
            continue;
        };
        let mut reservation = ports::Reservation::acquire_preferred(ctx, port)?;
        let proxy = proxy::PreviewProxy::from_listener_target(
            reservation.take_listener(),
            target,
            proxy_timeout(ctx),
            connect_origins(root, kind)?,
            None,
        )?;
        let mut owned = Runtime {
            resources: Some(RuntimeResources {
                static_server: None,
                process: None,
                borrowed_target: Some(target),
                proxy,
                _space: None,
            }),
            browser_cleanup: cleanup.clone(),
        };
        update(inner, key, launch, |entry| {
            entry.session["status"] = json!("starting");
            entry.session["runtimeKind"] = json!(kind.as_str());
            entry.session["updatedAt"] = json!(ctx.now());
        });
        return Ok(wait_ready(
            inner, key, launch, cancel, &mut owned, target, &marker, kind,
        )?
        .then_some(owned));
    }
    Ok(None)
}
fn wait_ready(
    inner: &Inner,
    key: &Key,
    launch: &str,
    cancel: &AtomicBool,
    owned: &mut Runtime,
    target: SocketAddr,
    marker: &ReadinessMarker,
    kind: Kind,
) -> WebResult<bool> {
    let deadline = Instant::now() + Duration::from_secs(90);
    while Instant::now() < deadline
        && !cancel.load(Ordering::Acquire)
        && current(inner, key, launch)
    {
        if !owned.alive() {
            return Err(ProjectsError::new(
                500,
                "",
                "Preview process exited before readiness (code=null, signal=null)",
            ));
        }
        if proxy::probe_target(
            target,
            &marker.url,
            Some(&marker.content),
            Duration::from_millis(500),
        ) && (kind != Kind::Vite || readiness::vite_ready(target, Duration::from_millis(800)))
        {
            return Ok(true);
        }
        thread::sleep(Duration::from_millis(50));
    }
    if cancel.load(Ordering::Acquire) || !current(inner, key, launch) {
        return Ok(false);
    }
    Err(ProjectsError::new(
        500,
        "",
        "Preview did not become reachable within 90 seconds.",
    ))
}
fn proxy_timeout(ctx: &Context) -> Duration {
    Duration::from_millis(
        policy::environment(
            &ctx.environment,
            "CODEVALANCHE_WORKSPACE_PREVIEW_PROXY_TARGET_TIMEOUT_MS",
        )
        .and_then(policy::parse_int)
        .filter(|n| *n > 0.0)
        .map(|n| n.clamp(50.0, 60_000.0) as u64)
        .unwrap_or(60_000),
    )
}
fn node_path(path: &Path) -> String {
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
fn npm_cli(
    node: &Path,
    runtime: &BTreeMap<String, String>,
    source: &BTreeMap<String, String>,
) -> WebResult<PathBuf> {
    let mut directories = vec![];
    if let Some(parent) = node.parent() {
        directories.push(parent.to_path_buf())
    }
    if let Some(path) =
        policy::environment(runtime, "PATH").or_else(|| policy::environment(source, "PATH"))
    {
        directories.extend(
            std::env::split_paths(path)
                .filter(|p| p.is_absolute())
                .take(1024),
        )
    }
    for directory in directories {
        for relative in [
            "node_modules/npm/bin/npm-cli.js",
            "../lib/node_modules/npm/bin/npm-cli.js",
            "../share/nodejs/npm/bin/npm-cli.js",
        ] {
            let candidate = directory.join(relative);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(ProjectsError::new(
        500,
        "",
        "workspace_preview_npm_not_installed",
    ))
}
struct ReadinessMarker {
    root: PathBuf,
    path: PathBuf,
    directory: PathBuf,
    asset: PathBuf,
    existed: bool,
    url: String,
    content: String,
}
impl ReadinessMarker {
    fn create(root: &Path, launch: &str, kind: Kind) -> WebResult<Self> {
        let asset = if kind == Kind::Angular {
            "src/assets"
        } else {
            "public"
        };
        let existed = root.join(asset).exists();
        let relative = format!("{asset}/__codevalanche-preview-readiness/{launch}.txt");
        let path = codevalanche_projects::fs::checked_path(root, &relative, true)?;
        codevalanche_projects::fs::write_atomic(
            &path,
            format!("creator-preview:{launch}").as_bytes(),
        )?;
        Ok(Self {
            root: root.to_path_buf(),
            directory: path.parent().unwrap().into(),
            path,
            asset: root.join(asset),
            existed,
            url: format!(
                "{}/__codevalanche-preview-readiness/{launch}.txt",
                if kind == Kind::Angular { "/assets" } else { "" }
            ),
            content: format!("creator-preview:{launch}"),
        })
    }
}
impl Drop for ReadinessMarker {
    fn drop(&mut self) {
        if codevalanche_projects::fs::assert_physical_directory(&self.root).is_ok()
            && codevalanche_projects::fs::assert_physical_directory(&self.directory).is_ok()
        {
            let _ = fs::remove_file(&self.path);
            let _ = fs::remove_dir(&self.directory);
            if !self.existed {
                let _ = fs::remove_dir(&self.asset);
            }
        }
    }
}
fn connect_origins(root: &Path, kind: Kind) -> WebResult<Vec<String>> {
    if kind != Kind::Vite {
        return Ok(vec![]);
    }
    let Some(source) = policy::read_text(root, ".env", 1024 * 1024)? else {
        return Ok(vec![]);
    };
    let values: BTreeMap<_, _> = source
        .lines()
        .filter_map(|s| s.trim().split_once('='))
        .map(|(k, v)| {
            let v = v.trim();
            let v = if v.len() >= 2
                && (v.starts_with('"') && v.ends_with('"')
                    || v.starts_with('\'') && v.ends_with('\''))
            {
                &v[1..v.len() - 1]
            } else {
                v
            };
            (k.trim(), v)
        })
        .collect();
    if values.get("VITE_APP_ENABLE_API_MOCKING") == Some(&"true") {
        if let Some(value) = values.get("VITE_APP_API_URL") {
            if let Ok(u) = url::Url::parse(value) {
                if matches!(u.scheme(), "http" | "https") {
                    return Ok(vec![u.origin().ascii_serialization()]);
                }
            }
        }
    }
    Ok(vec![])
}
pub fn detect_visual_proof(root: &Path, known: Option<&str>) -> (bool, Option<String>) {
    if let Some(url) = known.filter(|s| policy::local_url(s)) {
        return (true, Some(url.into()));
    }
    // A configured localhost port alone never identifies an isolated copy.
    let package = match policy::read_text(root, "package.json", 1024 * 1024) {
        Ok(Some(source)) => match serde_json::from_str::<Value>(source.trim_start_matches('\u{feff}')) {
            Ok(v) => v,
            Err(_) => return (false, None),
        },
        Ok(None) => Value::Null,
        Err(_) => return (false, None),
    };
    match policy::isolated(&package) {
        Ok(true) => {
            let supported = policy::inspect_package(&package).is_ok_and(|p| p.kind != Kind::None);
            return (supported, None);
        }
        Err(_) => return (false, None),
        Ok(false) => {}
    }
    if let Ok(Some(source)) = policy::read_text(root, ".claude/launch.json", 1024 * 1024) {
        if let Ok(v) = serde_json::from_str::<Value>(source.trim_start_matches('\u{feff}')) {
            let mut seen = std::collections::BTreeSet::new();
            for c in v["configurations"].as_array().into_iter().flatten() {
                let port = c["port"]
                    .as_u64()
                    .or_else(|| {
                        c["port"]
                            .as_str()
                            .filter(|s| s.len() <= 5 && s.bytes().all(|b| b.is_ascii_digit()))
                            .and_then(|s| s.parse().ok())
                    })
                    .filter(|p| *p > 0 && *p <= 65535);
                let Some(port) = port else { continue };
                if !seen.insert(port) {
                    continue;
                }
                if seen.len() > 24 {
                    break;
                }
                let fallback = format!("http://localhost:{port}/");
                let url = c["url"]
                    .as_str()
                    .and_then(|s| url::Url::parse(s.trim()).ok())
                    .filter(|u| {
                        policy::local_url(u.as_str())
                            && u.port_or_known_default() == Some(port as u16)
                    })
                    .map(|u| format!("{}/", u.origin().ascii_serialization()))
                    .unwrap_or(fallback);
                let reachable = if url.starts_with("https:") {
                    probe_https(&url)
                } else {
                    proxy::probe(port as u16, "/", None, Duration::from_millis(500))
                };
                if reachable {
                    return (true, Some(url));
                }
            }
        }
    }
    let v = package;
    let dev = v["scripts"]["dev"].as_str().unwrap_or("").trim();
    let deps =
        |name: &str| v["dependencies"][name].is_string() || v["devDependencies"][name].is_string();
    (
        (deps("next") && (dev == "next dev" || dev.starts_with("next dev ")))
            || (deps("vite") && (dev == "vite" || dev.starts_with("vite "))),
        None,
    )
}
fn probe_https(value: &str) -> bool {
    let Ok(mut url) = url::Url::parse(value) else {
        return false;
    };
    if !policy::local_url(value)
        || url.scheme() != "https"
        || url.set_host(Some("127.0.0.1")).is_err()
    {
        return false;
    }
    let Ok(client) = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(500))
        .timeout(Duration::from_millis(500))
        .build()
    else {
        return false;
    };
    client.get(url).send().is_ok_and(|r| {
        r.status().is_success()
            && r.headers()
                .get("content-type")
                .is_some_and(|s| s.to_str().is_ok_and(|s| s.contains("text/html")))
    })
}

#[cfg(test)]
mod quarantine_tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct FailsThenConfirms(AtomicUsize);
    impl ConfirmRelease for FailsThenConfirms {
        fn confirm_release(&self) -> bool {
            self.0.fetch_sub(1, Ordering::AcqRel) == 0
        }
    }
    struct Counted(Arc<AtomicUsize>);
    impl Release for Counted {
        fn release(&mut self) {
            self.0.fetch_add(1, Ordering::AcqRel);
        }
    }

    #[test]
    fn a_close_that_fails_several_times_then_confirms_releases_its_resources() {
        let quarantine = Quarantine::<Counted>::new();
        let released = Arc::new(AtomicUsize::new(0));
        let stubborn: Arc<dyn ConfirmRelease> = Arc::new(FailsThenConfirms(AtomicUsize::new(3)));
        let never: Arc<dyn ConfirmRelease> =
            Arc::new(FailsThenConfirms(AtomicUsize::new(usize::MAX / 2)));
        quarantine.hold(stubborn, Counted(released.clone()));
        quarantine.hold(never, Counted(released.clone()));
        // Three refused confirmations: both stay held, nothing is released.
        for _ in 0..3 {
            assert_eq!(quarantine.retry(), 2);
        }
        assert_eq!(released.load(Ordering::Acquire), 0);
        // The fourth confirms: its resources are released exactly once.
        assert_eq!(quarantine.retry(), 1);
        assert_eq!(released.load(Ordering::Acquire), 1);
        assert_eq!(quarantine.retry(), 1);
        assert_eq!(released.load(Ordering::Acquire), 1);
    }
}
