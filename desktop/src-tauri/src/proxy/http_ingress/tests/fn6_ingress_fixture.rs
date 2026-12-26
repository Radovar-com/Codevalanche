//! Synthetic, GUI-free fixture around the unchanged production 131 HTTP proxy.
use crate::{
    proxy::host_capability_for_origin as host_capability,
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::{HttpIngress, NativeRoutesConfig},
        AuthenticatedProxy, ProxyConfig,
    },
    sidecar_supervisor::{
        demand::DemandConfig, SidecarSupervisor, SupervisedChild, SupervisorPolicy,
    },
};
use codevalanche_projects::{registry, OwnerUnboundAuthorization, WorkspaceAuthorization};
use codevalanche_workspace_web::{
    ingress::{AdmittedIdentity, ContextProvider, ResolvedContext},
    PreviewAuthority, WebServices,
};
use codevalanche_workspace_web_core::*;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub const SECRET: &str = "fn6-isolated-ingress-secret-32-characters";
pub const FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_WORKSPACE_WEB_ROUTES";
pub const PRIVATE: &str = "FN6-SYNTHETIC-PRIVATE-MUST-NOT-LEAVE-PROFILE";

pub struct Profile {
    pub _temp: tempfile::TempDir,
    pub standalone: PathBuf,
    pub user_data: PathBuf,
    pub storage: PathBuf,
    pub home: PathBuf,
    pub alternative: PathBuf,
    pub kernel: PathBuf,
}
impl Profile {
    pub fn new() -> Self {
        assert!(
            std::env::var_os("CARGO_TARGET_DIR").is_some(),
            "CARGO_TARGET_DIR must name the authorized external target directory"
        );
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../.fn6-tools/tmp/fn6-ingress-http");
        fs::create_dir_all(&base).unwrap();
        let base = base.canonicalize().unwrap();
        let temp = tempfile::tempdir_in(base).unwrap();
        let standalone = temp.path().join("app/.next/standalone");
        let user_data = temp.path().join("user-data");
        let storage = temp.path().join("workspaces");
        let home = temp.path().join("home");
        let alternative = temp.path().join("alternative-private-profile");
        for dir in [&standalone, &user_data, &storage, &home, &alternative] {
            fs::create_dir_all(dir).unwrap();
        }
        let kernel = temp.path().join("synthetic-kernel-never-launched");
        fs::write(&kernel, []).unwrap();
        fs::write(alternative.join("private-sentinel.txt"), PRIVATE).unwrap();
        Self {
            _temp: temp,
            standalone,
            user_data,
            storage,
            home,
            alternative,
            kernel,
        }
    }
    pub fn environment(&self, enabled: bool) -> BTreeMap<String, String> {
        BTreeMap::from([
            (
                "CODEVALANCHE_IDENTITY_ADAPTER".into(),
                "desktop-cookie".into(),
            ),
            ("NODE_ENV".into(), "production".into()),
            ("CODEVALANCHE_SESSION_SECRET".into(), SECRET.into()),
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                self.user_data.to_string_lossy().into_owned(),
            ),
            (
                "CODEVALANCHE_WORKSPACE_ROOT".into(),
                self.storage.to_string_lossy().into_owned(),
            ),
            (
                "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
                self.kernel.to_string_lossy().into_owned(),
            ),
            (FLAG.into(), if enabled { "1" } else { "0" }.into()),
        ])
    }
}
struct Guard(Arc<AtomicUsize>);
impl RootGuard for Guard {
    fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
        self.0.fetch_add(1, Ordering::SeqCst);
        codevalanche_projects::fs::assert_physical_directory(root)
    }
}
struct FixedClock;
impl Clock for FixedClock {
    fn now(&self) -> String {
        "2026-10-29T01:00:00.000Z".into()
    }
}
pub struct NoProcesses(pub AtomicUsize);
impl ProcessService for NoProcesses {
    fn run(&self, _: &CommandSpec, _: &AtomicBool) -> WebResult<CommandOutput> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Err(ProjectsError::new(
            503,
            "fixture_process_disabled",
            "Synthetic fixture forbids external commands.",
        ))
    }
    fn spawn(&self, _: &CommandSpec, _: &Path) -> WebResult<Box<dyn RunningProcess>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Err(ProjectsError::new(
            503,
            "fixture_process_disabled",
            "Synthetic fixture forbids external children.",
        ))
    }
}
pub struct NoNode(pub AtomicUsize);
impl NodeRuntimeProvider for NoNode {
    fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Err(ProjectsError::new(
            409,
            "node_runtime_missing",
            "Synthetic fixture does not acquire Node.",
        ))
    }
}
struct NoGeneration;
impl TextGeneration for NoGeneration {
    fn generate(
        &self,
        _: &ProjectsContext,
        _: GenerationKind,
        _: &str,
        _: &str,
        _: &str,
        _: &AtomicBool,
    ) -> WebResult<GeneratedText> {
        panic!("HTTP ingress tests must never launch generation")
    }
}
#[derive(Default)]
pub struct PreviewHooks {
    pub human: Mutex<Vec<String>>,
    pub disposed: Mutex<Vec<String>>,
}
impl PreviewAuthority for PreviewHooks {
    fn human_control(&self, _: &Context, _: &str, reason: &str) -> WebResult<()> {
        self.human.lock().unwrap().push(reason.into());
        Ok(())
    }
    fn dispose_browser_sessions(&self, _: &Context, id: &str) -> WebResult<()> {
        self.disposed.lock().unwrap().push(id.into());
        Ok(())
    }
}
#[derive(Clone)]
pub struct Invocation {
    pub method: String,
    pub path: String,
    pub query: BTreeMap<String, String>,
    pub body: Vec<u8>,
    pub tenant: String,
    pub user: String,
    pub action: String,
}
pub struct Gate {
    pub entered: AtomicBool,
    released: Mutex<bool>,
    wake: Condvar,
}
impl Gate {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            entered: AtomicBool::new(false),
            released: Mutex::new(false),
            wake: Condvar::new(),
        })
    }
    pub fn release(&self) {
        *self.released.lock().unwrap() = true;
        self.wake.notify_all();
    }
    /// Until the held call has entered: it sets `entered` under the same
    /// lock and signals, so the wait cannot miss it.
    pub fn wait_entered(&self) {
        let released = self.released.lock().unwrap();
        let (_entered, waited) = self
            .wake
            .wait_timeout_while(released, Duration::from_secs(10), |_| {
                !self.entered.load(Ordering::SeqCst)
            })
            .unwrap();
        assert!(!waited.timed_out(), "synthetic HTTP condition timed out");
    }
}
pub struct Release(pub Arc<Gate>);
impl Drop for Release {
    fn drop(&mut self) {
        self.0.release();
    }
}
pub struct Host {
    pub calls: Mutex<Vec<Invocation>>,
    pub mode: AtomicUsize,
    pub effects: AtomicUsize,
    pub effect_file: PathBuf,
    pub gate: Mutex<Option<Arc<Gate>>>,
}
impl NativeWebHost for Host {
    fn workspace_authorization(&self) -> Arc<dyn WorkspaceAuthorization> {
        Arc::new(OwnerUnboundAuthorization)
    }
    fn admit(
        &self,
        ctx: &Context,
        req: &Request,
        route: &RouteDefinition,
        _: &Params,
    ) -> WebResult<TrustedRequestFacts> {
        self.calls.lock().unwrap().push(Invocation {
            method: req.method.clone(),
            path: req.path.clone(),
            query: req.query.clone(),
            body: req.raw_body.clone(),
            tenant: ctx.projects.tenant_id.clone(),
            user: ctx.projects.owner_id.clone(),
            action: route.action(&req.method).unwrap().into(),
        });
        let mode = self.mode.load(Ordering::SeqCst);
        if mode == 2 {
            fs::write(&self.effect_file, b"native-effect-once").unwrap();
            self.effects.fetch_add(1, Ordering::SeqCst);
        }
        let gate = self.gate.lock().unwrap().take();
        if let Some(gate) = gate {
            let mut released = gate.released.lock().unwrap();
            gate.entered.store(true, Ordering::SeqCst);
            gate.wake.notify_all();
            while !*released {
                released = gate.wake.wait(released).unwrap();
            }
        }
        if mode == 1 {
            return Err(ProjectsError::new(
                403,
                "fn6_fixture_denied",
                "Synthetic live authority denied.",
            ));
        }
        if mode == 2 {
            return Err(ProjectsError::new(
                409,
                "fn6_fixture_after_write",
                "Native effect already recorded.",
            ));
        }
        Ok(TrustedRequestFacts {
            request_id: req.header("x-request-id").unwrap_or("fn6-http").into(),
            auth_provider: "codevalanche-desktop".into(),
            entitlement_source: "synthetic-native-host".into(),
        })
    }
    fn admit_background(&self, _: &Context, _: &str, _: &str) -> WebResult<TrustedRequestFacts> {
        Err(ProjectsError::new(
            403,
            "fixture_background_disabled",
            "No background agents in HTTP fixture.",
        ))
    }
}
pub struct Provider {
    pub context: Context,
    pub host: Arc<Host>,
    pub mode: AtomicUsize,
    pub identities: Mutex<Vec<AdmittedIdentity>>,
    pub alternative: PathBuf,
}
impl ContextProvider for Provider {
    fn resolve(&self, identity: &AdmittedIdentity) -> Result<ResolvedContext, &'static str> {
        self.identities.lock().unwrap().push(identity.clone());
        let mode = self.mode.load(Ordering::SeqCst);
        if mode == 4 {
            return Err("fn6_fixture_factory_unavailable");
        }
        let mut context = self.context.clone();
        match mode {
            1 => context.projects.tenant_id = "synthetic-other-private-tenant".into(),
            2 => context.projects.owner_id = "synthetic-other-private-user".into(),
            3 => context.projects.profile_dir = self.alternative.clone(),
            _ => (),
        }
        Ok(ResolvedContext {
            context,
            host: self.host.clone(),
        })
    }
}
pub struct Domain {
    pub context: Context,
    pub manifest: Value,
    pub provider: Arc<Provider>,
    pub host: Arc<Host>,
    pub services: Arc<WebServices>,
    pub hooks: Arc<PreviewHooks>,
    pub nodes: Arc<NoNode>,
    pub processes: Arc<NoProcesses>,
    pub root_checks: Arc<AtomicUsize>,
}
impl Domain {
    pub fn new(profile: &Profile) -> Self {
        let projects = ProjectsContext {
            storage_root: profile.storage.clone(),
            profile_dir: profile.user_data.clone(),
            home_dir: profile.home.clone(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T01:00:00.000Z".into(),
            authorization: None,
        };
        let manifest = registry::handle(
            &projects,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":"FN6 HTTP synthetic site","fidelityMode":"close"}),
        )
        .unwrap()["workspace"]
            .clone();
        let root = Path::new(manifest["rootDir"].as_str().unwrap());
        fs::write(root.join("index.html"),"<!doctype html><html><head><title>FN6</title></head><body>FN6 native HTTP proof</body></html>").unwrap();
        let nodes = Arc::new(NoNode(AtomicUsize::new(0)));
        let processes = Arc::new(NoProcesses(AtomicUsize::new(0)));
        let root_checks = Arc::new(AtomicUsize::new(0));
        static NEXT_PORT: AtomicUsize = AtomicUsize::new(0);
        let base = loop {
            let value = 20000
                + (std::process::id() as usize % 1000) * 20
                + NEXT_PORT.fetch_add(4, Ordering::SeqCst);
            if value + 1 > 65000 {
                panic!("synthetic port range exhausted")
            }
            let p = value as u16;
            let Ok(a) = TcpListener::bind(("127.0.0.1", p)) else {
                continue;
            };
            let Ok(b) = TcpListener::bind(("127.0.0.1", p + 1)) else {
                continue;
            };
            drop((a, b));
            break p;
        };
        let context = Context {
            projects,
            processes: processes.clone(),
            nodes: nodes.clone(),
            github: None,
            git_executable: profile._temp.path().join("synthetic-git-never-launched"),
            secrets: None,
            environment: BTreeMap::from([
                (
                    "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_BASE".into(),
                    base.to_string(),
                ),
                (
                    "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_COUNT".into(),
                    "2".into(),
                ),
            ]),
            locale: "en".into(),
            desktop_launch_token: "synthetic-native-launch-identity".into(),
            github_import_root: None,
            root_guard: Arc::new(Guard(root_checks.clone())),
            clock: Arc::new(FixedClock),
            generation: Arc::new(NoGeneration),
            default_model_id: None,
        };
        let host = Arc::new(Host {
            calls: Mutex::new(vec![]),
            mode: AtomicUsize::new(0),
            effects: AtomicUsize::new(0),
            effect_file: profile.user_data.join("synthetic-native-effect.txt"),
            gate: Mutex::new(None),
        });
        let hooks = Arc::new(PreviewHooks::default());
        let services = Arc::new(WebServices::with_preview_authority(hooks.clone()));
        let provider = Arc::new(Provider {
            context: context.clone(),
            host: host.clone(),
            mode: AtomicUsize::new(0),
            identities: Mutex::new(vec![]),
            alternative: profile.alternative.clone(),
        });
        Self {
            context,
            manifest,
            provider,
            host,
            services,
            hooks,
            nodes,
            processes,
            root_checks,
        }
    }
    pub fn id(&self) -> &str {
        self.manifest["id"].as_str().unwrap()
    }
    pub fn path(&self, suffix: &str) -> String {
        format!("/api/codevalanche/workspaces/{}/{suffix}", self.id())
    }
}
impl Drop for Domain {
    fn drop(&mut self) {
        self.services.preview.shutdown();
    }
}

#[derive(Clone)]
pub struct NodeRequest {
    pub head: String,
    pub body: Vec<u8>,
}
struct StandinChild {
    stop: Arc<AtomicBool>,
    /// Where the worker's blocked accept waits, woken once `stop` is set.
    listening: std::net::SocketAddr,
    worker: Option<JoinHandle<()>>,
}
impl SupervisedChild for StandinChild {
    fn pid(&self) -> u32 {
        4242
    }
    fn exit_code(&self) -> Option<u32> {
        None
    }
}
impl Drop for StandinChild {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.listening);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
pub struct Proxy {
    pub proxy: AuthenticatedProxy,
    pub ingress: Arc<HttpIngress>,
    pub jar: Arc<SessionCookieJar>,
    pub launches: Arc<AtomicUsize>,
    pub seen: Arc<Mutex<Vec<NodeRequest>>>,
    _supervisor: Option<SidecarSupervisor>,
}
impl Proxy {
    pub fn start(profile: &Profile, enabled: bool, jar: SessionCookieJar) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let reserved = Arc::new(Mutex::new(Some(listener)));
        let launches = Arc::new(AtomicUsize::new(0));
        let seen = Arc::new(Mutex::new(vec![]));
        let (counter, records) = (launches.clone(), seen.clone());
        let supervisor = SidecarSupervisor::dormant(
            Arc::new(move |_| {
                counter.fetch_add(1, Ordering::SeqCst);
                let listener = reserved.lock().unwrap().take().unwrap();
                let listening = listener.local_addr().unwrap();
                let stop = Arc::new(AtomicBool::new(false));
                let stopped = stop.clone();
                let records = records.clone();
                // A blocking accept; dropping the child sets `stop` and
                // connects once to wake it.
                let worker = thread::spawn(move || {
                    loop {
                        let accepted = listener.accept();
                        if stopped.load(Ordering::SeqCst) {
                            break;
                        }
                        match accepted {
                            Ok((mut stream, _)) => {
                                stream
                                    .set_read_timeout(Some(Duration::from_secs(15)))
                                    .unwrap();
                                let head = read_head(&mut stream);
                                if head.is_empty() {
                                    continue;
                                }
                                let body = read_body(&mut stream, &head);
                                let is_head = head.starts_with("HEAD ");
                                records.lock().unwrap().push(NodeRequest { head, body });
                                let body = if is_head { "" } else { "node" };
                                let _=write!(stream,"HTTP/1.1 200 OK\r\nx-fn6-upstream: node\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                            }
                            Err(_) => break,
                        }
                    }
                });
                Ok(Box::new(StandinChild {
                    stop,
                    listening,
                    worker: Some(worker),
                }) as Box<dyn SupervisedChild>)
            }),
            SupervisorPolicy::default(),
            DemandConfig {
                enabled: true,
                idle_timeout: Duration::from_secs(600),
                wait_timeout: Duration::from_secs(5),
            },
        );
        let environment = profile.environment(enabled);
        let ingress = HttpIngress::from_values(Some("1"), &environment)
            .unwrap()
            .with_native_routes(NativeRoutesConfig::from_values(
                Some("1"),
                &environment,
                Some(&profile.standalone),
            ));
        let config = ProxyConfig::new(format!("http://{address}"), "a".repeat(64))
            .supervised_by(supervisor.status())
            .with_node_demand(supervisor.node_demand())
            .with_http_ingress(Some(ingress.clone()));
        let jar = Arc::new(jar);
        let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
        Self {
            proxy,
            ingress,
            jar,
            launches,
            seen,
            _supervisor: Some(supervisor),
        }
    }
    pub fn local(profile: &Profile, enabled: bool) -> Self {
        Self::start(
            profile,
            enabled,
            SessionCookieJar::new(SessionAuthority::local_owner(SECRET)),
        )
    }
    /// Census only: an explicit, already-owned Node recorder supplies upstream.
    pub fn external(profile: &Profile, origin: &str) -> Self {
        let environment = profile.environment(true);
        let ingress = HttpIngress::from_values(Some("1"), &environment)
            .unwrap()
            .with_native_routes(NativeRoutesConfig::from_values(
                Some("1"),
                &environment,
                Some(&profile.standalone),
            ));
        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET)));
        let proxy = AuthenticatedProxy::start(
            ProxyConfig::new(origin, "a".repeat(64)).with_http_ingress(Some(ingress.clone())),
            jar.clone(),
        )
        .unwrap();
        Self {
            proxy,
            ingress,
            jar,
            launches: Arc::new(AtomicUsize::new(0)),
            seen: Arc::new(Mutex::new(vec![])),
            _supervisor: None,
        }
    }
    pub fn phase_call(&self, method: &str, path: &str, body: &[u8], phase: &str) -> Answer {
        let mut stream=self.connect(method,path,&format!("Content-Length: {}\r\nContent-Type: application/json\r\nx-fn6-census-phase: {phase}\r\n",body.len()),true);
        stream.write_all(body).unwrap();
        Answer::read(stream)
    }
    pub fn connect(&self, method: &str, path: &str, extra: &str, capability: bool) -> TcpStream {
        let authority = self.proxy.origin().trim_start_matches("http://");
        let mut stream = TcpStream::connect(authority).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        let auth = if capability {
            format!(
                "x-codevalanche-proxy-host-capability: {}\r\n",
                host_capability(self.proxy.origin()).unwrap()
            )
        } else {
            String::new()
        };
        write!(stream,"{method} {path} HTTP/1.1\r\nHost: {authority}\r\n{auth}Sec-Fetch-Site: same-origin\r\nOrigin: {}\r\nx-request-id: fn6-http-fixed\r\n{extra}Connection: close\r\n\r\n",self.proxy.origin()).unwrap();
        stream
    }
    pub fn call(&self, method: &str, path: &str, body: &[u8]) -> Answer {
        let mut stream = self.connect(
            method,
            path,
            &format!(
                "Content-Length: {}\r\nContent-Type: application/json\r\n",
                body.len()
            ),
            true,
        );
        stream.write_all(body).unwrap();
        Answer::read(stream)
    }
    pub fn chunked(&self, path: &str, chunks: &[&[u8]]) -> Answer {
        let mut stream = self.connect(
            "POST",
            path,
            "Transfer-Encoding: chunked\r\nContent-Type: application/json\r\n",
            true,
        );
        for chunk in chunks {
            if chunk.is_empty() {
                continue;
            }
            write!(stream, "{:x}\r\n", chunk.len()).unwrap();
            stream.write_all(chunk).unwrap();
            stream.write_all(b"\r\n").unwrap();
        }
        stream.write_all(b"0\r\n\r\n").unwrap();
        Answer::read(stream)
    }
    pub fn get(&self, path: &str) -> Answer {
        self.call("GET", path, &[])
    }
    pub fn relays(&self) -> BTreeMap<&'static str, u64> {
        self.ingress.native_routes().unwrap().relays.snapshot()
    }
    pub fn answers(&self) -> BTreeMap<&'static str, u64> {
        self.ingress.native_routes().unwrap().answers.snapshot()
    }
    pub fn zero_node(&self) {
        assert_eq!(
            self.launches.load(Ordering::SeqCst),
            0,
            "native request woke the Node stand-in"
        );
        assert!(
            self.seen.lock().unwrap().is_empty(),
            "native request was replayed upstream"
        );
    }
}
pub struct Answer {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}
impl Answer {
    pub fn read(mut stream: TcpStream) -> Self {
        let mut raw = vec![];
        stream.read_to_end(&mut raw).unwrap();
        let end = raw
            .windows(4)
            .position(|b| b == b"\r\n\r\n")
            .expect("HTTP response headers");
        let head = String::from_utf8(raw[..end].to_vec()).unwrap();
        let mut lines = head.lines();
        let status = lines
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let mut headers = BTreeMap::new();
        for line in lines {
            let (name, value) = line.split_once(':').unwrap();
            headers.insert(name.to_ascii_lowercase(), value.trim().into());
        }
        Self {
            status,
            headers,
            body: raw[end + 4..].to_vec(),
        }
    }
    /// Where a request was once relayed to Node it is now refused natively
    /// (877124f7fe, 4573255777): the ingress answers the refusal its reason
    /// names (`native::refusal`), or the proxy answers 404
    /// `native_route_not_found`. Nothing is forwarded.
    pub fn refused_natively(&self) -> bool {
        let body = String::from_utf8_lossy(&self.body);
        match self.status {
            404 => body == "native_route_not_found",
            405 => self.body.is_empty(),
            503 => body.contains("\"native_route_unavailable\""),
            400 => body.contains("\"request_body_refused\""),
            409 => body.contains("\"session_changed\""),
            413 => body.contains("\"request_body_too_large\""),
            504 => body.contains("\"native_request_timeout\""),
            401 => ["session_", "revocation_", "online_session_"]
                .iter()
                .any(|reason| body.contains(&format!("\"error\":\"{reason}"))),
            _ => false,
        }
    }
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|_| {
            panic!(
                "expected native JSON, status={}, length={}",
                self.status,
                self.body.len()
            )
        })
    }
}
fn read_head(stream: &mut TcpStream) -> String {
    let mut bytes = vec![];
    let mut byte = [0];
    while !bytes.ends_with(b"\r\n\r\n") {
        if stream.read_exact(&mut byte).is_err() {
            return String::new();
        }
        bytes.push(byte[0]);
        assert!(bytes.len() < 65536);
    }
    String::from_utf8(bytes).unwrap()
}
fn read_body(stream: &mut TcpStream, head: &str) -> Vec<u8> {
    let header = |name: &str| {
        head.lines().find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    };
    if let Some(n) = header("content-length").and_then(|s| s.parse::<usize>().ok()) {
        let mut body = vec![0; n];
        stream.read_exact(&mut body).unwrap();
        return body;
    }
    let mut body = vec![];
    if header("transfer-encoding").is_some_and(|s| s.to_ascii_lowercase().contains("chunked")) {
        loop {
            let mut line = vec![];
            let mut one = [0];
            while !line.ends_with(b"\r\n") {
                stream.read_exact(&mut one).unwrap();
                line.push(one[0]);
            }
            let n = usize::from_str_radix(
                String::from_utf8(line)
                    .unwrap()
                    .trim()
                    .split(';')
                    .next()
                    .unwrap(),
                16,
            )
            .unwrap();
            if n == 0 {
                loop {
                    let mut line = vec![];
                    while !line.ends_with(b"\r\n") {
                        stream.read_exact(&mut one).unwrap();
                        line.push(one[0]);
                    }
                    if line == b"\r\n" {
                        break;
                    }
                }
                break;
            }
            let begin = body.len();
            body.resize(begin + n, 0);
            stream.read_exact(&mut body[begin..]).unwrap();
            let mut crlf = [0; 2];
            stream.read_exact(&mut crlf).unwrap();
            assert_eq!(&crlf, b"\r\n");
        }
    }
    body
}
pub fn wait_until(mut condition: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(10);
    while !condition() {
        assert!(Instant::now() < end, "synthetic HTTP condition timed out");
        thread::yield_now();
    }
}
pub fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(root: &Path, at: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in fs::read_dir(at).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.is_dir() {
                walk(root, &path, out)
            } else {
                out.insert(
                    path.strip_prefix(root).unwrap().into(),
                    fs::read(path).unwrap(),
                );
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}
