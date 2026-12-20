//! The native dispatcher behind the production proxy: phase-1 GETs are
//! answered without an upstream request, and every fallback row relays the
//! request exactly once to the upstream, with its reason counted. Only the
//! cases that hold a domain call open on a FIFO, and the kernel-child replay
//! of POSIX-path vectors, are Unix-only.
use codevalanche_desktop_shell::{
    host_capability,
    proxy::{
        cookies::{mint_local_owner_cookie, now_ms, SessionAuthority, SessionCookieJar},
        http_ingress::{
            extensions::{
                Admission, ExtensionHandler, ExtensionRequest, ExtensionResponse, ExtensionRoute,
                PreSessionRequest,
            },
            live_state::{register_for, LiveStateRegister},
            native::MAX_BLOCKING_CALLS,
            routes::NativeRoute,
            HttpIngress, NativeRoutesConfig,
        },
        AuthenticatedProxy, ProxyConfig,
    },
    sidecar_supervisor::{demand::DemandConfig, SidecarSupervisor, SupervisedChild, SupervisorPolicy},
};
use serde_json::{json, Value};
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const SECRET: &str = "isolated-native-dispatch-secret-32-characters";
const GENERATION: &str = "astra131-dispatch-generation";
const PID: u32 = 4242;
const API_POLICY_SOURCE: &str =
    include_str!("../../../../desktop/src-tauri/src/proxy/http_ingress/refusal.generated.json");
const VARY: &str =
    "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch";
const LOGOUT: &str = "/api/codevalanche/auth/logout";
#[cfg(all(unix, any(target_os = "macos", target_os = "ios", target_os = "freebsd")))]
const O_NONBLOCK: i32 = 0x4;
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))))]
const O_NONBLOCK: i32 = 0o4000;

struct Profile {
    _root: tempfile::TempDir,
    /// Exists, so Node's resolver takes this override as the kernel host.
    kernel_host: PathBuf,
    standalone: PathBuf,
    user_data: PathBuf,
    workspace: PathBuf,
}
impl Profile {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let standalone = root.path().join("app/.next/standalone");
        let user_data = root.path().join("user-data");
        let workspace = root.path().join("workspaces");
        for directory in [&standalone, &user_data, &workspace] {
            fs::create_dir_all(directory).unwrap();
        }
        let kernel_host = root.path().join("kernel-host");
        fs::write(&kernel_host, b"").unwrap();
        Self {
            _root: root,
            kernel_host,
            standalone,
            user_data,
            workspace,
        }
    }

    /// The sidecar environment of a packaged desktop launch.
    fn environment(&self) -> BTreeMap<String, String> {
        BTreeMap::from([
            (
                "CODEVALANCHE_IDENTITY_ADAPTER".into(),
                "desktop-cookie".into(),
            ),
            ("NODE_ENV".into(), "production".into()),
            ("CODEVALANCHE_SESSION_SECRET".into(), SECRET.into()),
            (
                "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
                self.kernel_host.to_str().unwrap().into(),
            ),
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                self.user_data.to_str().unwrap().into(),
            ),
            (
                "CODEVALANCHE_WORKSPACE_ROOT".into(),
                self.workspace.to_str().unwrap().into(),
            ),
        ])
    }

    fn notices(&self, bytes: &[u8]) {
        let path = self.standalone.join("desktop/src-tauri/build-info");
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("THIRD-PARTY-NOTICES.txt"), bytes).unwrap();
    }
}

/// A Node stand-in that records each request head and answers it once.
struct Upstream {
    origin: String,
    seen: Arc<Mutex<Vec<String>>>,
    /// Each request's body as Node received it, decoded from its framing.
    bodies: Arc<Mutex<Vec<Vec<u8>>>>,
    /// The `Set-Cookie` the next logout answer carries.
    logout_cookie: Arc<Mutex<Option<String>>>,
    /// How long Node takes to answer a logout once it has read it.
    logout_delay: Arc<Mutex<Duration>>,
}
impl Upstream {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let logout_cookie = Arc::new(Mutex::new(None::<String>));
        let logout_delay = Arc::new(Mutex::new(Duration::ZERO));
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let (records, cookie, delay) = (seen.clone(), logout_cookie.clone(), logout_delay.clone());
        let received = bodies.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut head = Vec::new();
                let mut byte = [0; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    if stream.read_exact(&mut byte).is_err() {
                        break;
                    }
                    head.push(byte[0]);
                }
                let head = String::from_utf8(head).unwrap();
                received
                    .lock()
                    .unwrap()
                    .push(read_request_body(&mut stream, &head));
                let set_cookie = if head.contains(LOGOUT) {
                    cookie.lock().unwrap().take()
                } else {
                    None
                };
                let logout = head.contains(LOGOUT);
                records.lock().unwrap().push(head);
                if logout {
                    thread::sleep(*delay.lock().unwrap());
                }
                let extra = set_cookie
                    .map(|value| format!("Set-Cookie: {value}\r\n"))
                    .unwrap_or_default();
                let _ = stream.write_all(
                    format!("HTTP/1.1 200 OK\r\n{extra}Content-Length: 4\r\nConnection: close\r\n\r\nnode")
                        .as_bytes(),
                );
            }
        });
        Self {
            origin,
            seen,
            bodies,
            logout_cookie,
            logout_delay,
        }
    }

    fn requests(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }

    fn bodies(&self) -> Vec<Vec<u8>> {
        self.bodies.lock().unwrap().clone()
    }
}

/// The body after `head`, by its `Content-Length` or chunked framing.
fn read_request_body(stream: &mut TcpStream, head: &str) -> Vec<u8> {
    let field = |name: &str| {
        head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name)
                .then(|| value.trim().to_ascii_lowercase())
        })
    };
    let mut body = Vec::new();
    if let Some(length) = field("content-length").and_then(|value| value.parse::<usize>().ok()) {
        body.resize(length, 0);
        stream.read_exact(&mut body).unwrap();
    } else if field("transfer-encoding").is_some_and(|value| value.contains("chunked")) {
        let line = |stream: &mut TcpStream| {
            let mut line = Vec::new();
            let mut byte = [0; 1];
            while !line.ends_with(b"\r\n") {
                stream.read_exact(&mut byte).unwrap();
                line.push(byte[0]);
            }
            String::from_utf8(line).unwrap()
        };
        loop {
            let size =
                usize::from_str_radix(line(stream).trim().split(';').next().unwrap(), 16).unwrap();
            if size == 0 {
                while line(stream) != "\r\n" {}
                break;
            }
            let start = body.len();
            body.resize(start + size, 0);
            stream.read_exact(&mut body[start..]).unwrap();
            line(stream);
        }
    }
    body
}

struct Fixture {
    proxy: AuthenticatedProxy,
    ingress: Arc<HttpIngress>,
    upstream: Upstream,
    jar: Arc<SessionCookieJar>,
    live: Arc<LiveStateRegister>,
}
impl Fixture {
    fn start(
        environment: &BTreeMap<String, String>,
        native_flag: Option<&str>,
        standalone: &Path,
        jar: SessionCookieJar,
        max_concurrent_requests: Option<usize>,
    ) -> Self {
        let upstream = Upstream::start();
        let ingress = HttpIngress::from_values(Some("1"), environment)
            .unwrap()
            .with_native_routes(NativeRoutesConfig::from_values(
                native_flag,
                environment,
                Some(standalone),
            ));
        let mut config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
            .with_http_ingress(Some(ingress.clone()));
        if let Some(limit) = max_concurrent_requests {
            config.max_concurrent_requests = limit;
        }
        let jar = Arc::new(jar);
        let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
        let live = register_for(proxy.origin());
        Self {
            proxy,
            ingress,
            upstream,
            jar,
            live,
        }
    }

    fn canonical(profile: &Profile) -> Self {
        Self::start(
            &profile.environment(),
            Some("1"),
            &profile.standalone,
            local_owner(),
            None,
        )
    }

    fn connect(&self, method: &str, path: &str, headers: &str) -> TcpStream {
        let authority = self.proxy.origin().trim_start_matches("http://");
        let mut stream = TcpStream::connect(authority).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let framed = ["content-length:", "transfer-encoding:"]
            .iter()
            .any(|name| headers.to_ascii_lowercase().contains(name));
        let length = if method == "POST" && !framed {
            "Content-Length: 0\r\n"
        } else {
            ""
        };
        write!(
            stream,
            "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\n{length}{headers}Connection: close\r\n\r\n",
            host_capability(self.proxy.origin()).unwrap()
        )
        .unwrap();
        stream
    }

    fn call(&self, method: &str, path: &str, headers: &str) -> Answer {
        Answer::read(self.connect(method, path, headers))
    }

    fn get(&self, path: &str) -> Answer {
        self.call("GET", path, "x-request-id: fixed-131\r\n")
    }

    fn relays(&self) -> BTreeMap<&'static str, u64> {
        self.ingress.native_routes().unwrap().relays.snapshot()
    }

    fn answers(&self) -> BTreeMap<&'static str, u64> {
        self.ingress.native_routes().unwrap().answers.snapshot()
    }

    /// Node's publisher: a new generation, then each key fenced and settled.
    fn publish(&self, values: &[(&str, u64, Value)]) {
        self.live.begin_generation_at(GENERATION, started_at());
        for (key, seq, value) in values {
            self.settle(key, *seq, value.clone());
        }
    }

    fn settle(&self, key: &str, seq: u64, value: Value) {
        let now = Instant::now();
        let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":GENERATION,"pid":PID,"key":key,"seq":seq});
        assert_eq!(self.live.apply(&fence, now).0, 200);
        let settle = json!({"kind":"liveStateSettle","protocolVersion":1,"generation":GENERATION,"pid":PID,"key":key,"seq":seq,"value":value,"sentAtMs":(now - started_at()).as_millis() as u64});
        assert_eq!(self.live.apply(&settle, now).0, 200);
    }
}

/// Where every generation in this file starts, as the shell installed it.
fn started_at() -> Instant {
    static STARTED_AT: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    *STARTED_AT.get_or_init(Instant::now)
}

fn local_owner() -> SessionCookieJar {
    SessionCookieJar::new(SessionAuthority::local_owner(SECRET))
}

fn accounts_with(cookie: Option<String>) -> SessionCookieJar {
    let jar = SessionCookieJar::new(SessionAuthority::Accounts);
    if let Some(cookie) = cookie {
        jar.adopt(cookie, None);
    }
    jar
}

struct Answer {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}
impl Answer {
    fn read(mut stream: TcpStream) -> Self {
        let mut bytes = Vec::new();
        stream.read_to_end(&mut bytes).unwrap();
        Self::parse(&bytes)
    }

    fn parse(bytes: &[u8]) -> Self {
        let split = bytes
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("response head");
        let head = String::from_utf8(bytes[..split].to_vec()).unwrap();
        let mut lines = head.split("\r\n");
        let status = lines.next().unwrap()[9..12].parse().unwrap();
        let mut headers = BTreeMap::new();
        for line in lines {
            let (name, value) = line.split_once(':').unwrap();
            let previous = headers.insert(name.to_lowercase(), value.trim().to_owned());
            assert!(previous.is_none(), "repeated {name}");
        }
        Self {
            status,
            headers,
            body: bytes[split + 4..].to_vec(),
        }
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }

    fn from_node(&self) -> bool {
        self.status == 200 && self.body == b"node"
    }
}

fn api_policy() -> String {
    let templates: Value = serde_json::from_str(API_POLICY_SOURCE).unwrap();
    templates["apiPolicy"].as_str().unwrap().to_owned()
}

fn remote_kill_switch(fixture: &Fixture, seq: u64, disabled: bool) {
    fixture.settle("phoneCompanionRemoteDisabled", seq, json!(disabled));
}

#[test]
fn phase_one_routes_are_answered_without_an_upstream_request() {
    let profile = Profile::new();
    let notices = b"Example notices \xff\n".to_vec();
    profile.notices(&notices);
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    let api_policy = api_policy();
    let frame = codevalanche_desktop_route_domains::visual_frame();

    let visual = fixture.get("/api/codevalanche-desktop/visual-frame");
    assert_eq!(visual.status, 200);
    assert_eq!(visual.body, frame["body"].as_str().unwrap().as_bytes());
    let own_policy = frame["headers"]
        .as_object()
        .unwrap()
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-security-policy"))
        .map(|(_, value)| value.as_str().unwrap())
        .unwrap();
    assert_eq!(visual.header("content-security-policy"), Some(own_policy));
    assert_ne!(own_policy, api_policy);

    let page = fixture.get("/api/codevalanche-desktop/page-frame");
    let page_shell = codevalanche_desktop_route_domains::page_frame();
    assert_eq!(page.status, 200);
    assert_eq!(page.body, page_shell["body"].as_str().unwrap().as_bytes());
    assert_ne!(page.body, visual.body);
    assert_eq!(page_shell["headers"], frame["headers"]);

    let notices_answer = fixture.get("/api/codevalanche-desktop/third-party-notices");
    assert_eq!(notices_answer.status, 200);
    assert_eq!(
        notices_answer.body,
        String::from_utf8_lossy(&notices).as_bytes()
    );
    assert_eq!(
        notices_answer.header("content-type"),
        Some("text/plain; charset=utf-8")
    );

    let studio = fixture.get("/api/codevalanche/studio-ui-state");
    assert_eq!(studio.status, 200);
    assert!(studio.body.starts_with(b"{\"ok\":true,"));

    let flags = fixture.get("/api/codevalanche-desktop/feature-flags");
    assert_eq!(flags.status, 200);
    assert!(flags.json().is_object());

    let health = fixture.get("/api/health");
    assert_eq!(health.status, 200);
    let health_body = health.json();
    assert_eq!(health_body["status"], "pass");
    assert_eq!(health_body["readiness"]["agentJournal"], "not_configured");

    for (answer, route_policy) in [
        (&visual, own_policy),
        (&page, own_policy),
        (&notices_answer, api_policy.as_str()),
        (&studio, api_policy.as_str()),
        (&flags, api_policy.as_str()),
        (&health, api_policy.as_str()),
    ] {
        assert_eq!(answer.header("x-request-id"), Some("fixed-131"));
        assert_eq!(answer.header("vary"), Some(VARY));
        assert_eq!(answer.header("content-security-policy"), Some(route_policy));
        assert_eq!(
            answer.header("content-length").map(str::to_owned),
            Some(answer.body.len().to_string())
        );
        // Every one is session-bearing: health because the jar has a cookie.
        assert!(
            answer
                .header("cache-control")
                .is_some_and(|value| value.contains("no-store")),
            "{:?}",
            answer.headers
        );
        assert!(answer.header("set-cookie").is_none());
        assert!(answer.header("x-codevalanche-legacy-route").is_none());
    }
    assert!(fixture.upstream.requests().is_empty());
    assert!(fixture.relays().is_empty());
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([
            ("feature_flags", 1),
            ("health", 1),
            ("page_frame", 1),
            ("studio_ui_state", 1),
            ("third_party_notices", 1),
            ("visual_frame", 1),
        ])
    );
}

#[test]
fn feature_flags_answer_the_settled_kill_switch_value() {
    let profile = Profile::new();
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[]);
    let mut bodies = Vec::new();
    for (seq, disabled) in [(1, false), (2, true), (3, false)] {
        remote_kill_switch(&fixture, seq, disabled);
        let answer = fixture.get("/api/codevalanche-desktop/feature-flags");
        assert_eq!(answer.status, 200);
        bodies.push(answer.body);
    }
    // The body follows the value settled at the time of each request.
    assert_ne!(bodies[0], bodies[1]);
    assert_eq!(bodies[0], bodies[2]);
    assert!(fixture.upstream.requests().is_empty());
    assert_eq!(fixture.answers(), BTreeMap::from([("feature_flags", 3)]));
}

/// One request through a fixture, the reason it must relay with, and nothing else.
fn relays_once(fixture: &Fixture, method: &str, path: &str, headers: &str, reason: Option<&str>) {
    let before = fixture.upstream.requests().len();
    let answer = fixture.call(method, path, headers);
    if method == "HEAD" {
        assert_eq!(answer.status, 200, "{path}");
    } else {
        assert!(answer.from_node(), "{method} {path}: {}", answer.status);
    }
    let requests = fixture.upstream.requests();
    assert_eq!(requests.len(), before + 1, "{method} {path}");
    assert!(
        requests[before].starts_with(&format!("{method} {path} HTTP/1.1\r\n")),
        "{}",
        requests[before]
    );
    match reason {
        Some(reason) => assert_eq!(
            fixture.relays(),
            BTreeMap::from([(reason, 1)]),
            "{method} {path}"
        ),
        None => assert!(fixture.ingress.native_routes().is_none()),
    }
    if reason.is_some() {
        assert!(fixture.answers().is_empty(), "{method} {path}");
    }
}

#[test]
fn every_fallback_row_relays_exactly_once() {
    let profile = Profile::new();
    let canonical = profile.environment();
    let visual = "/api/codevalanche-desktop/visual-frame";

    // F1: the native-routes flag off is today's path.
    for flag in [None, Some("0"), Some("true")] {
        let fixture = Fixture::start(&canonical, flag, &profile.standalone, local_owner(), None);
        relays_once(&fixture, "GET", visual, "", None);
    }

    // F2: Node would not take the native domain owner.
    let mut node_backend = canonical.clone();
    node_backend.insert("CODEVALANCHE_DESKTOP_API_BACKEND".into(), "node".into());
    let fixture = Fixture::start(
        &node_backend,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    relays_once(&fixture, "GET", visual, "", Some("profile_non_canonical"));
    let fixture = Fixture::start(
        &node_backend,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    relays_once(
        &fixture,
        "GET",
        "/api/health",
        "",
        Some("profile_non_canonical"),
    );

    // F3: another method, HEAD, or a header Next varies on.
    for (method, headers) in [
        ("HEAD", ""),
        ("POST", ""),
        ("GET", "x-browser-workspace-policy: 1\r\n"),
        ("GET", "rsc: 1\r\n"),
    ] {
        let fixture = Fixture::canonical(&profile);
        relays_once(&fixture, method, visual, headers, Some("route_unknown"));
    }

    // F4: a signed-out jar, and a jar fenced by a sign-out in flight.
    let fixture = Fixture::start(
        &canonical,
        Some("1"),
        &profile.standalone,
        accounts_with(None),
        None,
    );
    relays_once(&fixture, "GET", visual, "", Some("session_absent"));
    let fixture = Fixture::canonical(&profile);
    fixture.jar.current(now_ms()).unwrap();
    assert!(fixture.call("POST", LOGOUT, "").from_node());
    relays_once(&fixture, "GET", visual, "", Some("session_fenced"));

    // F5: not the canonical token of this secret, or no longer valid.
    let foreign = mint_local_owner_cookie(
        "another-secret-of-thirty-two-characters",
        now_ms(),
        3_600_000,
    )
    .unwrap()
    .value;
    let fixture = Fixture::start(
        &canonical,
        Some("1"),
        &profile.standalone,
        accounts_with(Some(foreign)),
        None,
    );
    relays_once(&fixture, "GET", visual, "", Some("session_non_canonical"));
    let expired = mint_local_owner_cookie(SECRET, now_ms() - 7_200_000, 3_600_000)
        .unwrap()
        .value;
    let fixture = Fixture::start(
        &canonical,
        Some("1"),
        &profile.standalone,
        accounts_with(Some(expired)),
        None,
    );
    relays_once(&fixture, "GET", visual, "", Some("session_invalid"));

    // F6: a mirror Node could not load, and a watermark covering the token.
    let auth = profile.user_data.join("auth");
    fs::create_dir_all(&auth).unwrap();
    let mirror = auth.join("codevalanche-session-revocations.json");
    for (content, reason) in [
        ("{\"version\":1,", "revocation_unparseable"),
        ("{\"version\":3,\"revocations\":{}}", "revocation_version"),
        (
            &*format!(
                "{{\"version\":2,\"revocations\":{{}},\"integrityResetAtMs\":{}}}",
                now_ms() + 60_000
            ),
            "revocation_watermark_covers",
        ),
    ] {
        fs::write(&mirror, content).unwrap();
        let fixture = Fixture::canonical(&profile);
        relays_once(&fixture, "GET", visual, "", Some(reason));
    }
    fs::remove_file(&mirror).unwrap();

    // F7: ai-usage for another tenant (Node answers an audited 404).
    let fixture = Fixture::canonical(&profile);
    relays_once(
        &fixture,
        "GET",
        "/api/ai-usage?tenantId=another-tenant",
        "",
        Some("authz_non_allow"),
    );

    // F8: nothing settled for the current generation. With no generation at
    // all, Node is dormant: health relays and so wakes it (decision D1).
    for path in ["/api/codevalanche-desktop/feature-flags", "/api/health"] {
        let fixture = Fixture::canonical(&profile);
        relays_once(&fixture, "GET", path, "", Some("live_state_unsettled"));
    }
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("journalPreparation", 1, json!("ready"))]);
    relays_once(
        &fixture,
        "GET",
        "/api/codevalanche-desktop/feature-flags",
        "",
        Some("live_state_unsettled"),
    );

    // F9: a domain frame Node turns into a 500 (no tenant storage root).
    let mut no_workspace = canonical.clone();
    no_workspace.remove("CODEVALANCHE_WORKSPACE_ROOT");
    let fixture = Fixture::start(
        &no_workspace,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    relays_once(
        &fixture,
        "GET",
        "/api/codevalanche/studio-ui-state",
        "",
        Some("domain_error"),
    );

    // F11: a phase-2 profile outside the proven ICU subset.
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("icuProfile", 1, json!({"protocolVersion":1,"runtime":{}}))]);
    relays_once(
        &fixture,
        "GET",
        "/api/codevalanche/profile",
        "",
        Some("icu_out_of_subset"),
    );
    // Models: production admits no diagnostic and the catalogue logs one for
    // every request it may send, so it relays before any live state or kernel
    // call (native_models.rs covers the rest); a provider key Node would report.
    let fixture = Fixture::canonical(&profile);
    relays_once(
        &fixture,
        "GET",
        "/api/codevalanche/models",
        "",
        Some("models_diagnostics"),
    );
    let mut with_key = canonical.clone();
    with_key.insert("OPENAI_API_KEY".into(), "test-openai".into());
    let fixture = Fixture::start(
        &with_key,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    relays_once(
        &fixture,
        "GET",
        "/api/codevalanche/models",
        "",
        Some("models_credentials"),
    );
}

/// The domain call is held open on a FIFO in place of the flags file, so a
/// change can land between the reads before and after it.
#[cfg(unix)]
fn blocked_feature_flags(fixture: &Fixture, profile: &Profile, change: impl FnOnce()) -> Answer {
    let fifo = profile.user_data.join("feature-flags.json");
    let _ = fs::remove_file(&fifo);
    assert!(std::process::Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .unwrap()
        .success());
    let stream = fixture.connect(
        "GET",
        "/api/codevalanche-desktop/feature-flags",
        "x-request-id: fixed-131\r\n",
    );
    let reader = thread::spawn(move || Answer::read(stream));
    // A non-blocking open for writing succeeds only once the handler, after
    // its first read of the register, is waiting in its open for reading.
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut writer = loop {
        use std::os::unix::fs::OpenOptionsExt;
        match fs::OpenOptions::new()
            .write(true)
            .custom_flags(O_NONBLOCK)
            .open(&fifo)
        {
            Ok(writer) => break writer,
            Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
            Err(error) => panic!("the handler never opened the flags file: {error}"),
        }
    };
    change();
    writer.write_all(b"{}").unwrap();
    drop(writer);
    let answer = reader.join().unwrap();
    fs::remove_file(&fifo).unwrap();
    answer
}

#[cfg(unix)]
#[test]
fn a_change_during_the_domain_call_relays_with_state_changed() {
    // F10, the jar: a sign-out passes the proxy while the call runs.
    let profile = Profile::new();
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    fixture.jar.current(now_ms()).unwrap();
    let answer = blocked_feature_flags(&fixture, &profile, || {
        assert!(fixture.call("POST", LOGOUT, "").from_node());
    });
    assert!(answer.from_node());
    let requests = fixture.upstream.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests[1].starts_with("GET /api/codevalanche-desktop/feature-flags HTTP/1.1\r\n"));
    assert_eq!(fixture.relays(), BTreeMap::from([("state_changed", 1)]));

    // F10, the live state: the jar replaced, then Node moving the kill switch.
    for change in ["jar", "kill_switch"] {
        let fixture = Fixture::canonical(&profile);
        fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
        fixture.jar.current(now_ms()).unwrap();
        let answer = blocked_feature_flags(&fixture, &profile, || match change {
            "jar" => fixture.jar.clear(),
            _ => remote_kill_switch(&fixture, 2, true),
        });
        assert!(answer.from_node(), "{change}");
        assert_eq!(fixture.upstream.requests().len(), 1, "{change}");
        assert_eq!(
            fixture.relays(),
            BTreeMap::from([("state_changed", 1)]),
            "{change}"
        );
        assert!(fixture.answers().is_empty());
    }
}

#[test]
fn a_sign_out_fences_the_jar_until_its_deletion_cookie() {
    let profile = Profile::new();
    let fixture = Fixture::canonical(&profile);
    let visual = "/api/codevalanche-desktop/visual-frame";
    assert_eq!(fixture.get(visual).status, 200);
    assert!(fixture.upstream.requests().is_empty());

    // Every spelling Next routes under `/auth/` fences; a GET does not.
    for (method, path) in [
        ("POST", LOGOUT),
        ("POST", "/api/creator/auth/logout"),
        ("DELETE", "/api/codevalanche/%61uth/logout"),
        ("POST", "/api/codevalanche/AUTH%2Flogout"),
    ] {
        let fixture = Fixture::canonical(&profile);
        assert_eq!(fixture.get(visual).status, 200);
        let _ = fixture.call(method, path, "");
        let fenced = fixture.get(visual);
        assert!(fenced.from_node(), "{method} {path}");
        assert_eq!(
            fixture.relays().get("session_fenced"),
            Some(&1),
            "{method} {path}"
        );
    }
    let unfenced = Fixture::canonical(&profile);
    let _ = unfenced.call("GET", "/api/codevalanche/auth/session", "");
    assert_eq!(unfenced.get(visual).status, 200);
    assert!(unfenced.get(visual).header("x-request-id").is_some());
    assert_eq!(unfenced.answers(), BTreeMap::from([("visual_frame", 2)]));
    // An `/auth/` write the proxy refuses never reaches Node, so it fences
    // nothing: one the gate refuses, and one whose declared body is too large.
    let refused = Fixture::canonical(&profile);
    assert_eq!(refused.get(visual).status, 200);
    let gate = refused.call("POST", "/api/codevalanche/auth/session", "Sec-Fetch-Site: cross-site\r\n");
    assert_eq!(gate.status, 403);
    let oversized = refused.call("DELETE", "/api/codevalanche/auth/logout", "Content-Length: 300000000\r\n");
    assert_eq!(oversized.status, 413);
    let answer = refused.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.from_node());
    assert!(refused.upstream.requests().is_empty());
    assert!(refused.relays().is_empty());
    assert_eq!(refused.answers(), BTreeMap::from([("visual_frame", 2)]));

    // Node's answer without a deletion keeps the fence on the same value.
    assert!(fixture.call("POST", LOGOUT, "").from_node());
    assert!(fixture.get(visual).from_node());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));
    // The deletion cookie empties the jar; the next value is a new token.
    *fixture.upstream.logout_cookie.lock().unwrap() =
        Some("codevalanche_session=; Path=/; Max-Age=0; HttpOnly".into());
    let logout = fixture.call("POST", LOGOUT, "");
    assert!(logout.from_node());
    assert!(logout.header("set-cookie").is_none());
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.from_node());
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 2)]));
    let requests = fixture.upstream.requests();
    assert_eq!(requests.len(), 3);
    assert!(requests.iter().filter(|r| r.starts_with("POST ")).count() == 2);
}

#[cfg(unix)]
#[test]
fn the_permit_is_held_while_the_native_call_runs() {
    let profile = Profile::new();
    let fixture = Fixture::start(
        &profile.environment(),
        Some("1"),
        &profile.standalone,
        local_owner(),
        Some(1),
    );
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    let mut waiting = None;
    let flags = blocked_feature_flags(&fixture, &profile, || {
        let stream = fixture.connect("GET", "/api/codevalanche-desktop/visual-frame", "");
        stream
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        let mut probe = [0; 1];
        assert!(
            (&stream).read(&mut probe).is_err(),
            "answered while the only permit was held"
        );
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        waiting = Some(stream);
    });
    assert_eq!(flags.status, 200);
    assert!(!flags.from_node());
    let answer = Answer::read(waiting.unwrap());
    assert_eq!(answer.status, 200);
    assert!(fixture.upstream.requests().is_empty());
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("feature_flags", 1), ("visual_frame", 1)])
    );
}

#[cfg(unix)]
fn replace_placeholders(value: &Value, root: &str, kernel: &str) -> Value {
    match value {
        Value::String(text) => {
            Value::String(text.replace("<root>", root).replace("<kernel>", kernel))
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| replace_placeholders(item, root, kernel))
                .collect(),
        ),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, item)| (key.clone(), replace_placeholders(item, root, kernel)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH, else the release build.
#[cfg(unix)]
fn kernel_host(route: &str) -> PathBuf {
    let configured = std::env::var("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH").unwrap_or_default();
    let kernel = if configured.trim().is_empty() {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../desktop/native/rust/target/release/codevalanche-native-host")
    } else {
        PathBuf::from(configured.trim())
    };
    assert!(
        kernel.is_file(),
        "{route} needs the kernel host at {}",
        kernel.display()
    );
    kernel
}

/// Its vectors were generated with POSIX paths.
#[cfg(unix)]
#[test]
fn release_history_is_answered_by_the_kernel_child_through_the_proxy() {
    // Node's release-history answers do not depend on the clock, so each
    // vector replays through the proxy with the profile Node published.
    let kernel = kernel_host("release history");
    let vectors: Value =
        serde_json::from_str(include_str!("../../../fixtures/astra131/icu-vectors.json")).unwrap();
    let profile = Profile::new();
    let mut environment = profile.environment();
    environment.insert(
        "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
        kernel.to_str().unwrap().into(),
    );
    environment.insert("HOME".into(), "/nonexistent".into());
    let fixture = Fixture::start(
        &environment,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    fixture.live.begin_generation_at(GENERATION, started_at());
    let (mut native, mut relayed) = (0, 0);
    let mut seq = 0;
    for vector in vectors["routes"].as_array().unwrap() {
        if vector["route"] != "ReleaseHistory" {
            continue;
        }
        let run = tempfile::tempdir().unwrap();
        let run_root = fs::canonicalize(run.path()).unwrap();
        fs::create_dir_all(run_root.join("profile")).unwrap();
        for (file, text) in vector["files"].as_object().unwrap() {
            let path = run_root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text.as_str().unwrap()).unwrap();
        }
        seq += 1;
        fixture.settle(
            "icuProfile",
            seq,
            replace_placeholders(
                &vector["profile"],
                run_root.to_str().unwrap(),
                kernel.to_str().unwrap(),
            ),
        );
        let requests = fixture.upstream.requests().len();
        let answer = fixture.get("/api/codevalanche-desktop/release-history");
        let name = vector["name"].as_str().unwrap();
        if answer.from_node() {
            relayed += 1;
            assert_eq!(fixture.upstream.requests().len(), requests + 1, "{name}");
            continue;
        }
        native += 1;
        assert_eq!(fixture.upstream.requests().len(), requests, "{name}");
        let node = &vector["node"];
        assert_eq!(node["outcome"], "response", "{name}");
        assert_eq!(node["status"], answer.status, "{name}");
        let digest: String = Sha256::digest(&answer.body)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(node["bodySha256"], digest, "{name}");
        assert_eq!(answer.header("vary"), Some(VARY), "{name}");
        assert_eq!(
            answer.header("content-security-policy"),
            Some(api_policy().as_str())
        );
    }
    assert!(
        native > 0,
        "no release-history vector was answered natively"
    );
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("release_history", native)])
    );
    assert_eq!(fixture.relays().values().sum::<u64>(), relayed);
}

/// Production relays the catalogue's missing-key warning, a line in Node's
/// log; with only that warning admitted (a harness hook), the proxy answers
/// Node's bytes in Node's envelope from the kernel child.
#[cfg(unix)]
#[test]
fn models_relays_each_logged_frame_and_is_otherwise_node_through_the_proxy() {
    let kernel = kernel_host("models");
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../fixtures/astra131/models-vectors.json"
    ))
    .unwrap();
    let keyless = vectors["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|vector| vector["name"] == "credentials 0")
        .unwrap()
        .clone();
    let profile = Profile::new();
    let mut environment = profile.environment();
    environment.insert(
        "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
        kernel.to_str().unwrap().into(),
    );
    environment.insert("HOME".into(), "/nonexistent".into());
    let published =
        json!({"protocolVersion": 1, "kernelHostPath": kernel.to_str().unwrap(), "runtime": {}});

    let fixture = Fixture::start(
        &environment,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    fixture.publish(&[("icuProfile", 1, published.clone())]);
    relays_once(
        &fixture,
        "GET",
        "/api/codevalanche/models",
        "",
        Some("models_diagnostics"),
    );

    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.kernels.models.admit_missing_gemini_warning = true;
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(local_owner());
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    let fixture = Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    };
    fixture.publish(&[("icuProfile", 1, published)]);
    let answer = fixture.get("/api/codevalanche/models");
    assert!(!answer.from_node());
    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.body,
        keyless["node"]["body"].as_str().unwrap().as_bytes()
    );
    assert_eq!(answer.header("content-type"), Some("application/json"));
    assert_eq!(answer.header("x-request-id"), Some("fixed-131"));
    assert_eq!(answer.header("vary"), Some(VARY));
    assert_eq!(
        answer.header("content-security-policy"),
        Some(api_policy().as_str())
    );
    assert!(fixture.upstream.requests().is_empty());
    assert_eq!(fixture.answers(), BTreeMap::from([("models", 1)]));
    assert!(fixture.relays().is_empty());
}

#[test]
fn the_proxy_stays_within_its_line_ceiling() {
    let source = include_str!("../../../../desktop/src-tauri/src/proxy/mod.rs");
    assert!(source.lines().count() <= 1496);
}

#[test]
fn a_value_the_jar_takes_while_a_sign_out_is_in_flight_stays_fenced() {
    let profile = Profile::new();
    let fixture = Fixture::canonical(&profile);
    let visual = "/api/codevalanche-desktop/visual-frame";
    assert_eq!(fixture.get(visual).status, 200);
    *fixture.upstream.logout_delay.lock().unwrap() = Duration::from_millis(400);
    let logout = thread::scope(|scope| {
        let logout = scope.spawn(|| fixture.call("POST", LOGOUT, ""));
        let deadline = Instant::now() + Duration::from_secs(10);
        while !fixture.upstream.requests().iter().any(|head| head.contains(LOGOUT)) {
            assert!(Instant::now() < deadline, "the logout never reached Node");
            thread::sleep(Duration::from_millis(5));
        }
        // Node holds the logout while the jar replaces its value, as a refresh
        // mint or an adoption would; the new value may be the one it revokes.
        fixture.jar.clear();
        fixture.jar.current(now_ms()).unwrap();
        logout.join().unwrap()
    });
    assert!(logout.from_node());
    // Node answered without a deletion: the value taken in flight stays fenced.
    assert!(fixture.get(visual).from_node());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));
    // A value minted once nothing is in flight was never sent to a logout.
    fixture.jar.clear();
    fixture.jar.current(now_ms()).unwrap();
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.from_node());
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 2)]));
    assert_eq!(fixture.upstream.requests().len(), 2);
}

#[test]
fn a_fence_taken_outside_the_proxy_holds_until_the_jar_is_cleared() {
    // The jar's side of decision D3: a fence taken past the proxy, as the
    // account broker's `destroy_session` takes one before it posts the logout
    // to Node, relays from then on until the jar is cleared. This harness does
    // not compile the broker; that it takes the fence before its post is
    // proved by the src-tauri test
    // `private_logout_fences_native_admission_from_before_its_post_until_the_jar_clears`
    // (account_auth_backend_tests/guest_repair.rs).
    let profile = Profile::new();
    // Node's mirror loads and does not list the token: its revocation stayed
    // in memory because the mirror write failed.
    let auth = profile.user_data.join("auth");
    fs::create_dir_all(&auth).unwrap();
    fs::write(
        auth.join("codevalanche-session-revocations.json"),
        "{\"version\":2,\"revocations\":{}}",
    )
    .unwrap();
    let account = |at: u64| {
        mint_local_owner_cookie(SECRET, at, 3_600_000)
            .unwrap()
            .value
    };
    let fixture = Fixture::start(
        &profile.environment(),
        Some("1"),
        &profile.standalone,
        accounts_with(Some(account(now_ms()))),
        None,
    );
    let visual = "/api/codevalanche-desktop/visual-frame";
    // The mirror alone admits the token.
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.from_node());
    let fence = fixture.jar.fence_revocation();
    // Node revoked in memory and has not answered: the GET relays.
    assert!(fixture.get(visual).from_node());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));
    // Node answered (here without a deletion) and the broker released the
    // fence: the value it carried stays fenced until the jar is reset.
    drop(fence);
    assert!(fixture.get(visual).from_node());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 2)]));
    // `clear()`: the signed-out relay.
    fixture.jar.clear();
    assert!(fixture.get(visual).from_node());
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([("session_absent", 1), ("session_fenced", 2)])
    );
    // A later sign-in is a value no sign-out carried.
    fixture.jar.adopt(account(now_ms() + 1), None);
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.from_node());
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 2)]));
    assert_eq!(fixture.upstream.requests().len(), 3);
}

#[test]
fn a_panic_in_the_native_path_relays_with_native_internal() {
    // F12: no input makes the domain call panic, so the harness seam does.
    let profile = Profile::new();
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.before_domain_call = Some(|route| panic!("injected panic before {route:?}"));
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(local_owner());
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    let fixture = Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    };
    for _ in 0..2 {
        assert!(fixture.get("/api/codevalanche-desktop/visual-frame").from_node());
    }
    assert_eq!(fixture.upstream.requests().len(), 2);
    assert_eq!(fixture.relays(), BTreeMap::from([("native_internal", 2)]));
    assert!(fixture.answers().is_empty());
}

/// Domain calls held open in `a_full_blocking_pool_relays_with_native_busy`.
static HELD_CALLS: AtomicUsize = AtomicUsize::new(0);
static RELEASE_CALLS: AtomicBool = AtomicBool::new(false);

#[test]
fn a_full_blocking_pool_relays_with_native_busy() {
    // Every blocking slot taken by a call that does not return, as a wedged
    // kernel child would: the next request relays at once instead of queueing.
    let profile = Profile::new();
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.before_domain_call = Some(|route: NativeRoute| {
        assert_eq!(route, NativeRoute::VisualFrame);
        HELD_CALLS.fetch_add(1, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(20);
        while !RELEASE_CALLS.load(Ordering::SeqCst) {
            assert!(Instant::now() < deadline, "the held calls were never released");
            thread::sleep(Duration::from_millis(5));
        }
    });
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(local_owner());
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    let fixture = Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    };
    let visual = "/api/codevalanche-desktop/visual-frame";
    let held: Vec<_> = (0..MAX_BLOCKING_CALLS)
        .map(|_| {
            let stream = fixture.connect("GET", visual, "");
            thread::spawn(move || Answer::read(stream))
        })
        .collect();
    let deadline = Instant::now() + Duration::from_secs(10);
    while HELD_CALLS.load(Ordering::SeqCst) < MAX_BLOCKING_CALLS {
        assert!(Instant::now() < deadline, "the pool never filled");
        thread::sleep(Duration::from_millis(5));
    }
    let started = Instant::now();
    assert!(fixture.get(visual).from_node());
    assert!(started.elapsed() < Duration::from_secs(5), "the relay waited for a slot");
    assert_eq!(fixture.relays(), BTreeMap::from([("native_busy", 1)]));
    assert_eq!(fixture.upstream.requests().len(), 1);
    RELEASE_CALLS.store(true, Ordering::SeqCst);
    for answer in held {
        let answer = answer.join().unwrap();
        assert_eq!(answer.status, 200);
        assert!(!answer.from_node());
    }
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", MAX_BLOCKING_CALLS as u64)]));
    assert_eq!(HELD_CALLS.load(Ordering::SeqCst), MAX_BLOCKING_CALLS);
}

#[test]
fn signed_out_health_is_native_and_not_credentialed() {
    let profile = Profile::new();
    let fixture = Fixture::start(
        &profile.environment(),
        Some("1"),
        &profile.standalone,
        accounts_with(None),
        None,
    );
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    let health = fixture.get("/api/health");
    assert_eq!(health.status, 200);
    assert!(!health.from_node());
    assert_eq!(health.json()["status"], "pass");
    // As on the relay path without a jar cookie: no forced no-store.
    assert!(
        !health
            .header("cache-control")
            .is_some_and(|value| value.contains("no-store")),
        "{:?}",
        health.headers
    );
    assert_eq!(fixture.answers(), BTreeMap::from([("health", 1)]));
    // The same request with a jar cookie is credentialed.
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    let health = fixture.get("/api/health");
    assert!(!health.from_node());
    assert!(health
        .header("cache-control")
        .is_some_and(|value| value.contains("no-store")));
}

#[test]
fn the_proxy_refuses_an_oversized_body_and_relays_an_upgrade_before_answering() {
    let profile = Profile::new();
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    let oversized = fixture.call("GET", "/api/health", "Content-Length: 300000000\r\n");
    assert_eq!(oversized.status, 413);
    assert!(fixture.upstream.requests().is_empty());
    assert!(fixture.relays().is_empty() && fixture.answers().is_empty());
    for headers in [
        "Upgrade: websocket\r\n",
        "x-request-id: 1\r\nConnection: keep-alive, Upgrade\r\n",
    ] {
        let fixture = Fixture::canonical(&profile);
        relays_once(
            &fixture,
            "GET",
            "/api/codevalanche-desktop/visual-frame",
            headers,
            Some("route_unknown"),
        );
    }
}

#[test]
fn the_bootstrap_asks_node_to_publish_only_to_a_proxy_that_reads_it() {
    let profile = Profile::new();
    let canonical = profile.environment();
    assert!(Fixture::canonical(&profile).live.read_by_proxy());
    let off = Fixture::start(&canonical, None, &profile.standalone, local_owner(), None);
    assert!(!off.live.read_by_proxy());
    let mut node_backend = canonical.clone();
    node_backend.insert("CODEVALANCHE_DESKTOP_API_BACKEND".into(), "node".into());
    let rollback = Fixture::start(&node_backend, Some("1"), &profile.standalone, local_owner(), None);
    assert!(!rollback.live.read_by_proxy());
}

/// Node, launched by the supervisor only when a request needs it.
struct DormantNode {
    stop: Arc<AtomicBool>,
}
impl SupervisedChild for DormantNode {
    fn pid(&self) -> u32 {
        PID
    }
    fn exit_code(&self) -> Option<u32> {
        None
    }
}
impl Drop for DormantNode {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

#[test]
fn in_demand_mode_health_with_node_dormant_relays_and_wakes_node() {
    // Decision D1: with no generation there is no live state, so health is
    // relayed, and the relay is what wakes Node.
    let profile = Profile::new();
    let environment = profile.environment();
    let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = reserved.local_addr().unwrap();
    drop(reserved);
    let (launches, seen) = (Arc::new(AtomicUsize::new(0)), Arc::new(Mutex::new(Vec::new())));
    let (launched, records) = (launches.clone(), seen.clone());
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(move |_| {
            launched.fetch_add(1, Ordering::SeqCst);
            let listener = TcpListener::bind(address).unwrap();
            listener.set_nonblocking(true).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let (stopped, records) = (stop.clone(), records.clone());
            thread::spawn(move || {
                while !stopped.load(Ordering::SeqCst) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    };
                    stream.set_nonblocking(false).unwrap();
                    let mut head = Vec::new();
                    let mut byte = [0; 1];
                    while !head.ends_with(b"\r\n\r\n") {
                        stream.read_exact(&mut byte).unwrap();
                        head.push(byte[0]);
                    }
                    records.lock().unwrap().push(String::from_utf8(head).unwrap());
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nnode",
                    );
                }
            });
            Ok(Box::new(DormantNode { stop }) as Box<dyn SupervisedChild>)
        }),
        SupervisorPolicy::default(),
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_secs(60),
            wait_timeout: Duration::from_secs(5),
        },
    );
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
    let proxy = AuthenticatedProxy::start(config, Arc::new(local_owner())).unwrap();
    let native = ingress.native_routes().unwrap();
    // Node is dormant: a native route that needs no live state is answered
    // without waking it.
    let authority = proxy.origin().trim_start_matches("http://").to_owned();
    let get = |path: &str| {
        let mut stream = TcpStream::connect(&authority).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        write!(
            stream,
            "GET {path} HTTP/1.1\r\nHost: {authority}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\nConnection: close\r\n\r\n",
            host_capability(proxy.origin()).unwrap()
        )
        .unwrap();
        Answer::read(stream)
    };
    let visual = get("/api/codevalanche-desktop/visual-frame");
    assert_eq!(visual.status, 200);
    assert!(!visual.from_node());
    assert_eq!(launches.load(Ordering::SeqCst), 0);

    let health = get("/api/health");
    assert!(health.from_node(), "{}", health.status);
    assert_eq!(launches.load(Ordering::SeqCst), 1, "the relay woke Node");
    let requests = seen.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].starts_with("GET /api/health HTTP/1.1\r\n"), "{}", requests[0]);
    assert_eq!(native.relays.snapshot(), BTreeMap::from([("live_state_unsettled", 1)]));
    assert_eq!(native.answers.snapshot(), BTreeMap::from([("visual_frame", 1)]));
}

/// Calls of [`FnEcho::serve`], the stand-in for a later lot's handler.
static ECHO_CALLS: AtomicUsize = AtomicUsize::new(0);

struct FnEcho;
impl ExtensionHandler for FnEcho {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "workspace.read"), ("DELETE", "workspace.delete")]
    }
    fn matches(&self, path: &str) -> bool {
        // Also claims a built-in path, which the built-in table keeps.
        path == "/api/codevalanche/fn-echo" || path == "/api/codevalanche-desktop/visual-frame"
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        ECHO_CALLS.fetch_add(1, Ordering::SeqCst);
        let body = json!({
            "method": request.method.as_str(),
            "action": request.action,
            "tenant": request.session.tenant_id,
            "query": request.uri.query(),
        });
        Ok(ExtensionResponse {
            status: 200,
            headers: vec![("content-type".into(), "application/json".into())],
            body: body.to_string().into_bytes(),
        })
    }
}

/// The native ingress with [`FnEcho`] registered, over `jar`.
fn with_echo(profile: &Profile, jar: SessionCookieJar) -> Fixture {
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.extensions.routes.push(ExtensionRoute {
        name: "fn_echo",
        handler: Arc::new(FnEcho),
    });
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(jar);
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    }
}

#[test]
fn a_registered_route_is_answered_after_the_built_in_table_and_relays_otherwise() {
    let profile = Profile::new();
    let fixture = with_echo(&profile, local_owner());
    let echo = "/api/codevalanche/fn-echo";

    let answer = fixture.get(&format!("{echo}?q=1"));
    assert_eq!(answer.status, 200);
    assert!(!answer.from_node());
    assert_eq!(answer.json()["method"], "GET");
    assert_eq!(answer.json()["action"], "workspace.read");
    assert_eq!(answer.json()["query"], "q=1");
    assert!(answer.json()["tenant"].as_str().is_some_and(|tenant| !tenant.is_empty()));
    assert_eq!(answer.header("x-request-id"), Some("fixed-131"));
    assert_eq!(answer.header("vary"), Some(VARY));
    assert_eq!(answer.header("content-security-policy"), Some(api_policy().as_str()));
    let answer = fixture.call("DELETE", echo, "");
    assert!(!answer.from_node());
    assert_eq!(answer.json()["action"], "workspace.delete");
    assert_eq!(fixture.answers(), BTreeMap::from([("fn_echo", 2)]));
    assert!(fixture.upstream.requests().is_empty());

    // An undeclared method, a body, a varying header: Node, before the handler.
    assert!(fixture.call("POST", echo, "").from_node());
    let mut stream = fixture.connect("DELETE", echo, "Content-Length: 2\r\n");
    stream.write_all(b"{}").unwrap();
    assert!(Answer::read(stream).from_node());
    assert!(fixture.call("GET", echo, "rsc: 1\r\n").from_node());
    // Another path, and a built-in path the handler also claims, never reach it.
    assert!(fixture.get(&format!("{echo}/other")).from_node());
    assert!(fixture.call("POST", "/api/codevalanche-desktop/visual-frame", "").from_node());
    assert_eq!(ECHO_CALLS.load(Ordering::SeqCst), 2);
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([("extension_body", 1), ("extension_method", 1), ("route_unknown", 2)])
    );
    assert_eq!(fixture.upstream.requests().len(), 5);
    assert_eq!(fixture.answers(), BTreeMap::from([("fn_echo", 2)]));

    // Without a session in the jar, Node answers and the handler never runs.
    let signed_out = with_echo(&profile, accounts_with(None));
    assert!(signed_out.get(echo).from_node());
    assert_eq!(signed_out.relays(), BTreeMap::from([("session_absent", 1)]));
    assert_eq!(ECHO_CALLS.load(Ordering::SeqCst), 2);
}

/// Calls of [`FnStore::serve`].
static STORE_CALLS: AtomicUsize = AtomicUsize::new(0);

/// A later lot's route that reads a body: at most 8 bytes. It declines the
/// body `decline` before acting, answers a header it cannot send for
/// `badhdr`, and panics for `panic`.
struct FnStore;
impl ExtensionHandler for FnStore {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "workspace.read"), ("POST", "workspace.write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche/fn-store"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        8
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        if request.body == b"decline" {
            return Err("store_declines");
        }
        STORE_CALLS.fetch_add(1, Ordering::SeqCst);
        assert!(request.body != b"panic", "the handler fails after acting");
        let header = match request.body {
            b"badhdr" => ("bad header".into(), "x".into()),
            _ => ("content-type".into(), "application/json".into()),
        };
        Ok(ExtensionResponse {
            status: 200,
            headers: vec![header],
            body: json!({ "stored": String::from_utf8_lossy(request.body) })
                .to_string()
                .into_bytes(),
        })
    }
}

fn with_store(profile: &Profile, jar: SessionCookieJar) -> Fixture {
    let fixture = with_echo(profile, jar);
    let mut native = NativeRoutesConfig::from_values(
        Some("1"),
        &profile.environment(),
        Some(&profile.standalone),
    )
    .unwrap();
    native.extensions.routes.push(ExtensionRoute {
        name: "fn_store",
        handler: Arc::new(FnStore),
    });
    let ingress = HttpIngress::from_values(Some("1"), &profile.environment())
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&fixture.upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let proxy = AuthenticatedProxy::start(config, fixture.jar.clone()).unwrap();
    Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        ..fixture
    }
}

/// Sends `chunks` as a chunked body, with `trailer` after the last chunk.
fn post_chunked(fixture: &Fixture, path: &str, chunks: &[&[u8]], trailer: Option<&str>) -> Answer {
    let mut stream = fixture.connect("POST", path, "Transfer-Encoding: chunked\r\n");
    for chunk in chunks {
        write!(stream, "{:x}\r\n", chunk.len()).unwrap();
        stream.write_all(chunk).unwrap();
        stream.write_all(b"\r\n").unwrap();
    }
    write!(
        stream,
        "0\r\n{}\r\n",
        trailer
            .map(|line| format!("{line}\r\n"))
            .unwrap_or_default()
    )
    .unwrap();
    Answer::read(stream)
}

fn post_sized(fixture: &Fixture, path: &str, body: &[u8]) -> Answer {
    send_sized(fixture, "POST", path, body)
}

fn send_sized(fixture: &Fixture, method: &str, path: &str, body: &[u8]) -> Answer {
    let length = format!("Content-Length: {}\r\n", body.len());
    let mut stream = fixture.connect(method, path, &length);
    stream.write_all(body).unwrap();
    Answer::read(stream)
}

#[test]
fn a_route_reads_a_bounded_body_and_any_relay_carries_every_byte_to_node() {
    let profile = Profile::new();
    let fixture = with_store(&profile, local_owner());
    let store = "/api/codevalanche/fn-store";

    let answer = post_sized(&fixture, store, b"hello");
    assert!(!answer.from_node());
    assert_eq!(answer.json()["stored"], "hello");
    let answer = post_chunked(&fixture, store, &[b"ab", b"cd"], None);
    assert_eq!(answer.json()["stored"], "abcd");
    assert_eq!(STORE_CALLS.load(Ordering::SeqCst), 2);
    assert!(fixture.upstream.requests().is_empty());

    // Over the allowance as declared: relayed unread. Over it while
    // chunked (the rest still unread), declined by the handler, ending in
    // trailers, or a safe method's answer that cannot be framed: relayed with
    // the bytes already read sent first.
    assert!(post_sized(&fixture, store, b"123456789").from_node());
    assert!(post_chunked(&fixture, store, &[b"abc", b"def", b"ghi", b"jkl"], None).from_node());
    assert!(post_sized(&fixture, store, b"decline").from_node());
    assert!(post_chunked(&fixture, store, &[b"xy"], Some("x-sum: 1")).from_node());
    assert!(send_sized(&fixture, "GET", store, b"badhdr").from_node());
    assert_eq!(STORE_CALLS.load(Ordering::SeqCst), 3);
    assert_eq!(
        fixture.upstream.bodies(),
        vec![
            b"123456789".to_vec(),
            b"abcdefghijkl".to_vec(),
            b"decline".to_vec(),
            b"xy".to_vec(),
            b"badhdr".to_vec(),
        ]
    );
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([
            ("extension_body_large", 2),
            ("extension_body_trailers", 1),
            ("extension_header", 1),
            ("store_declines", 1),
        ])
    );
    assert_eq!(fixture.answers(), BTreeMap::from([("fn_store", 2)]));

    // A method with effects that may have acted is answered by the shell,
    // never run again in Node.
    for body in [&b"badhdr"[..], b"panic"] {
        let answer = post_sized(&fixture, store, body);
        assert_eq!(answer.status, 500);
        assert_eq!(answer.json()["error"], "extension_answer_invalid");
    }
    assert_eq!(STORE_CALLS.load(Ordering::SeqCst), 5);
    assert_eq!(fixture.upstream.bodies().len(), 5);
    assert_eq!(fixture.answers(), BTreeMap::from([("fn_store", 4)]));

    // A body is not read for a jar without a session: Node gets it whole.
    let signed_out = with_store(&profile, accounts_with(None));
    assert!(post_sized(&signed_out, store, b"hello").from_node());
    assert_eq!(signed_out.upstream.bodies(), vec![b"hello".to_vec()]);
    assert_eq!(signed_out.relays(), BTreeMap::from([("session_absent", 1)]));
    assert_eq!(STORE_CALLS.load(Ordering::SeqCst), 5);
}

/// The native ingress with `routes` registered, over `jar`.
fn with_routes(profile: &Profile, jar: SessionCookieJar, routes: Vec<ExtensionRoute>) -> Fixture {
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.extensions.routes.extend(routes);
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(jar);
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    }
}

fn json_answer(status: u16, body: Value, cookie: Option<String>) -> ExtensionResponse {
    let mut headers = vec![("content-type".into(), "application/json".into())];
    headers.extend(cookie.map(|cookie| ("set-cookie".to_owned(), cookie)));
    ExtensionResponse {
        status,
        headers,
        body: body.to_string().into_bytes(),
    }
}

/// Another method than the built-in GET on a migrated path.
struct FnFlags;
impl ExtensionHandler for FnFlags {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "settings.read"), ("PUT", "settings.write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche-desktop/feature-flags"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        64
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(json_answer(
            200,
            json!({ "lot": request.action, "body": String::from_utf8_lossy(request.body) }),
            None,
        ))
    }
}

#[test]
fn a_later_lot_answers_another_method_on_a_built_in_path_and_never_its_get() {
    let profile = Profile::new();
    let fixture = with_routes(
        &profile,
        local_owner(),
        vec![ExtensionRoute { name: "fn_flags", handler: Arc::new(FnFlags) }],
    );
    let flags = "/api/codevalanche-desktop/feature-flags";
    fixture.publish(&[]);
    remote_kill_switch(&fixture, 1, false);
    let answer = send_sized(&fixture, "PUT", flags, b"{\"a\":1}");
    assert!(!answer.from_node());
    assert_eq!(answer.json()["lot"], "settings.write");
    assert_eq!(answer.json()["body"], "{\"a\":1}");
    // The GET stays the built-in route's, declared or not.
    let answer = fixture.get(flags);
    assert_eq!(answer.status, 200);
    assert!(answer.json().get("lot").is_none());
    // An undeclared method, and a declared one with a varying header, relay.
    assert!(fixture.call("POST", flags, "").from_node());
    assert!(fixture.call("PUT", flags, "rsc: 1\r\nContent-Length: 0\r\n").from_node());
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("feature_flags", 1), ("fn_flags", 1)])
    );
    assert_eq!(fixture.relays(), BTreeMap::from([("route_unknown", 2)]));
    assert_eq!(fixture.upstream.requests().len(), 2);
}

static SIGN_IN_CALLS: AtomicUsize = AtomicUsize::new(0);

/// A sign-in route: no session needed, the new session handed to the jar.
struct FnSignIn(String);
impl ExtensionHandler for FnSignIn {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "auth.callback"), ("POST", "auth.login")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche/auth/fn-login"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        64
    }
    fn admission(&self, _: &http::Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        panic!("a pre-session route is never served with a session")
    }
    fn serve_pre_session(
        &self,
        request: &PreSessionRequest<'_>,
    ) -> Result<ExtensionResponse, &'static str> {
        if request.body == b"bad-state" {
            return Err("sign_in_state");
        }
        SIGN_IN_CALLS.fetch_add(1, Ordering::SeqCst);
        Ok(json_answer(
            200,
            json!({ "action": request.action }),
            (*request.method == http::Method::POST).then(|| {
                format!("codevalanche_session={}; Path=/; Max-Age=600; HttpOnly", self.0)
            }),
        ))
    }
}

/// A route that declares pre-session admission and never answers it.
struct FnUnfinished;
impl ExtensionHandler for FnUnfinished {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "terminal.stop")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche-desktop/fn-stop"
    }
    fn admission(&self, _: &http::Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        panic!("never served with a session")
    }
}

fn account_cookie(at: u64) -> String {
    mint_local_owner_cookie(SECRET, at, 3_600_000).unwrap().value
}

/// HMAC-SHA256, as Node's `createHmac("sha256", secret)` signs the cookie.
fn hmac_sha256(key: &[u8], message: &[u8]) -> Vec<u8> {
    use sha2::Digest;
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&sha2::Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let inner: Vec<u8> = block.iter().map(|byte| byte ^ 0x36).chain(message.iter().copied()).collect();
    let inner = sha2::Sha256::digest(&inner);
    let outer: Vec<u8> = block.iter().map(|byte| byte ^ 0x5c).chain(inner.iter().copied()).collect();
    sha2::Sha256::digest(&outer).to_vec()
}

/// Unpadded base64url, the canonical spelling Node's `base64url` writes.
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut text = String::new();
    for chunk in bytes.chunks(3) {
        let word = chunk.iter().enumerate().fold(0u32, |word, (index, byte)| word | u32::from(*byte) << (16 - 8 * index));
        for index in 0..=chunk.len() {
            text.push(ALPHABET[(word >> (18 - 6 * index) & 63) as usize] as char);
        }
    }
    text
}

/// The cookie Node's grant redemption signs for an online account.
fn online_cookie(reference: &str, subject: &str, now: u64) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(subject.as_bytes());
    let tenant: String = digest[..8].iter().map(|byte| format!("{byte:02x}")).collect();
    let expires = time_iso(now + 3_600_000);
    let envelope = json!({
        "claims": {"tenantId": format!("acct-{tenant}"), "userId": subject, "email": "account@example.invalid", "displayName": null, "avatarUrl": null, "groups": [], "provider": "supabase", "expiresAt": expires, "source": "supabase-account", "sourceVersion": reference},
        "jti": "6f1c2a7e-0b5d-4c3e-9a8f-1d2e3f4a5b6c",
        "issuedAtMs": now - 1_000,
    });
    let payload = base64url(&serde_json::to_vec(&envelope).unwrap());
    format!("{payload}.{}", base64url(&hmac_sha256(SECRET.as_bytes(), payload.as_bytes())))
}

/// `new Date(ms).toISOString()` for an instant after 1970.
fn time_iso(epoch_ms: u64) -> String {
    let (days, rest) = ((epoch_ms / 86_400_000) as i64, epoch_ms % 86_400_000);
    // Civil date from days (proleptic Gregorian).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1_000 % 60,
        rest % 1_000
    )
}

#[test]
fn an_online_account_is_answered_natively_only_while_node_confirms_it() {
    let profile = Profile::new();
    with_account_mirror(&profile);
    let (reference, subject, now) = ("3f0c2b6e-8d1a-4e7b-9c5d-2a6f1e8b7c40", "account-subject-0001", now_ms());
    let fixture = Fixture::start(
        &profile.environment(),
        Some("1"),
        &profile.standalone,
        accounts_with(Some(online_cookie(reference, subject, now))),
        None,
    );
    let visual = "/api/codevalanche-desktop/visual-frame";
    let entry = |verified_until: u64| json!({ reference: {"subject": subject, "verifiedUntil": verified_until, "expires": now + 3_600_000} });
    // Nothing published yet: only Node knows whether it holds the credential.
    assert!(fixture.get(visual).from_node());
    assert_eq!(fixture.relays(), BTreeMap::from([("online_sessions_unpublished", 1)]));
    // Node confirmed it and published that: the shell answers.
    fixture.publish(&[("supabaseSessions", 1, entry(now + 60_000))]);
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.from_node());
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 1)]));
    // The confirmation ran out: Node answers, and rechecks.
    fixture.settle("supabaseSessions", 2, entry(now - 1));
    assert!(fixture.get(visual).from_node());
    // Confirmed again, then fenced before Node removes the entry.
    fixture.settle("supabaseSessions", 3, entry(now + 60_000));
    assert!(!fixture.get(visual).from_node());
    let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":GENERATION,"pid":PID,"key":"supabaseSessions","seq":4});
    assert_eq!(fixture.live.apply(&fence, Instant::now()).0, 200);
    assert!(fixture.get(visual).from_node());
    // Another account's entry under the same reference is not this cookie's.
    fixture.settle("supabaseSessions", 5, json!({ reference: {"subject": "account-subject-0002", "verifiedUntil": now + 60_000, "expires": now + 3_600_000} }));
    assert!(fixture.get(visual).from_node());
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([
            ("online_session_recheck", 1),
            ("online_session_subject", 1),
            ("online_sessions_unpublished", 2),
        ])
    );
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 2)]));
    assert_eq!(fixture.upstream.requests().len(), 4);
}

fn with_account_mirror(profile: &Profile) {
    let auth = profile.user_data.join("auth");
    fs::create_dir_all(&auth).unwrap();
    fs::write(
        auth.join("codevalanche-session-revocations.json"),
        "{\"version\":2,\"revocations\":{}}",
    )
    .unwrap();
}

#[test]
fn a_pre_session_write_is_answered_only_from_the_proxy_page() {
    use codevalanche_desktop_shell::proxy::http_ingress::extensions::same_page;
    use http::{HeaderMap, HeaderValue, Method};
    let origin = "http://127.0.0.1:4100";
    let page = |pairs: &[(&'static str, &'static str)]| {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.append(*name, HeaderValue::from_static(value));
        }
        same_page(&Method::POST, &headers, origin)
    };
    assert!(same_page(&Method::GET, &HeaderMap::new(), origin));
    assert!(page(&[("origin", "http://127.0.0.1:4100")]));
    assert!(page(&[("sec-fetch-site", "same-origin")]));
    assert!(page(&[("origin", "http://127.0.0.1:4100"), ("sec-fetch-site", "same-origin")]));
    // Neither, another page, a cross-site fetch, or a header sent twice.
    assert!(!page(&[]));
    assert!(!page(&[("origin", "http://127.0.0.1:4101")]));
    assert!(!page(&[("origin", "null"), ("sec-fetch-site", "same-origin")]));
    assert!(!page(&[("origin", "http://127.0.0.1:4100"), ("sec-fetch-site", "cross-site")]));
    assert!(!page(&[("sec-fetch-site", "none")]));
    assert!(!page(&[("sec-fetch-site", "same-origin"), ("sec-fetch-site", "same-origin")]));
}

#[test]
fn a_pre_session_route_signs_in_without_a_session_only_from_the_proxy_page() {
    let profile = Profile::new();
    with_account_mirror(&profile);
    let minted = account_cookie(now_ms());
    let fixture = with_routes(
        &profile,
        accounts_with(None),
        vec![
            ExtensionRoute { name: "fn_sign_in", handler: Arc::new(FnSignIn(minted.clone())) },
            ExtensionRoute { name: "fn_unfinished", handler: Arc::new(FnUnfinished) },
        ],
    );
    let login = "/api/codevalanche/auth/fn-login";
    let visual = "/api/codevalanche-desktop/visual-frame";
    // Signed out: Node answers the built-in route.
    assert!(fixture.get(visual).from_node());

    // Another page's origin, or a browser that marks the fetch cross-site,
    // relays the body unread and untouched.
    let mut stream = fixture.connect(
        "POST",
        login,
        "Origin: http://127.0.0.1:1\r\nContent-Length: 2\r\n",
    );
    stream.write_all(b"{}").unwrap();
    assert!(Answer::read(stream).from_node());
    // A GET needs neither, and runs without a session.
    let answer = fixture.get(login);
    assert!(!answer.from_node());
    assert_eq!(answer.json()["action"], "auth.callback");
    // The handler's own refusal before acting relays with what it read.
    let origin = format!("Origin: {}\r\n", fixture.proxy.origin());
    let mut stream = fixture.connect("POST", login, &format!("{origin}Content-Length: 9\r\n"));
    stream.write_all(b"bad-state").unwrap();
    assert!(Answer::read(stream).from_node());
    assert_eq!(SIGN_IN_CALLS.load(Ordering::SeqCst), 1);

    // From the proxy's page: answered here, and the new session goes into the
    // jar, never to the page.
    let mut stream = fixture.connect("POST", login, &format!("{origin}Content-Length: 2\r\n"));
    stream.write_all(b"{}").unwrap();
    let answer = Answer::read(stream);
    assert!(!answer.from_node());
    assert_eq!(answer.json()["action"], "auth.login");
    assert!(answer.header("set-cookie").is_none());
    assert_eq!(fixture.jar.current(now_ms()), Some(minted));
    assert_eq!(SIGN_IN_CALLS.load(Ordering::SeqCst), 2);
    // A value no sign-out carried: the built-in route admits it.
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.from_node());

    // A route that declares the admission without its answer relays.
    assert!(fixture
        .call("POST", "/api/codevalanche-desktop/fn-stop", &origin)
        .from_node());
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([
            ("extension_pre_session", 1),
            ("extension_pre_session_origin", 1),
            ("session_absent", 1),
            ("sign_in_state", 1),
        ])
    );
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("fn_sign_in", 2), ("visual_frame", 1)])
    );
    let sent: Vec<_> = fixture.upstream.bodies().into_iter().filter(|body| !body.is_empty()).collect();
    assert_eq!(sent, vec![b"{}".to_vec(), b"bad-state".to_vec()]);
}

static SIGN_OUT_CALLS: AtomicUsize = AtomicUsize::new(0);

/// A sign-out route: admitted with the value from before its own fence, it
/// answers the deletion unless asked to keep the value.
struct FnSignOut;
impl ExtensionHandler for FnSignOut {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "auth.logout")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche/auth/fn-logout"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        16
    }
    fn revokes_session(&self, _: &http::Method, _: &'static str) -> bool {
        true
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        if request.body == b"decline" {
            return Err("sign_out_declines");
        }
        SIGN_OUT_CALLS.fetch_add(1, Ordering::SeqCst);
        let deletion = (request.body != b"keep")
            .then(|| "codevalanche_session=; Path=/; Max-Age=0; HttpOnly".to_owned());
        Ok(json_answer(
            200,
            json!({ "tenant": request.session.tenant_id }),
            deletion,
        ))
    }
}

#[test]
fn a_sign_out_route_is_admitted_with_the_value_its_own_fence_covers() {
    let profile = Profile::new();
    with_account_mirror(&profile);
    let logout = "/api/codevalanche/auth/fn-logout";
    let visual = "/api/codevalanche-desktop/visual-frame";
    let start = |cookie: Option<String>| {
        with_routes(
            &profile,
            accounts_with(cookie),
            vec![ExtensionRoute { name: "fn_sign_out", handler: Arc::new(FnSignOut) }],
        )
    };

    // Declining before acting relays the body to Node and the fence stays.
    let fixture = start(Some(account_cookie(now_ms())));
    assert!(!fixture.get(visual).from_node());
    assert!(send_sized(&fixture, "POST", logout, b"decline").from_node());
    assert!(fixture.get(visual).from_node());
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([("session_fenced", 1), ("sign_out_declines", 1)])
    );
    let sent = |fixture: &Fixture| {
        fixture.upstream.bodies().into_iter().filter(|body| !body.is_empty()).collect::<Vec<_>>()
    };
    assert_eq!(sent(&fixture), vec![b"decline".to_vec()]);

    // Answered with the deletion: the jar is empty, and the sign-out never
    // reached Node.
    let fixture = start(Some(account_cookie(now_ms())));
    assert!(!fixture.get(visual).from_node());
    let answer = send_sized(&fixture, "POST", logout, b"{}");
    assert!(!answer.from_node());
    assert!(answer.json()["tenant"].as_str().is_some_and(|tenant| !tenant.is_empty()));
    assert!(answer.header("set-cookie").is_none());
    assert_eq!(fixture.jar.current(now_ms()), None);
    assert!(fixture.get(visual).from_node());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_absent", 1)]));
    assert_eq!(fixture.upstream.requests().len(), 1);

    // Answered without the deletion: the value it carried stays fenced.
    let fixture = start(Some(account_cookie(now_ms())));
    assert!(!send_sized(&fixture, "POST", logout, b"keep").from_node());
    assert!(fixture.jar.current(now_ms()).is_some());
    assert!(fixture.get(visual).from_node());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));

    // A value an earlier sign-out already fenced is not admitted again.
    let fixture = start(Some(account_cookie(now_ms())));
    drop(fixture.jar.fence_revocation());
    assert!(send_sized(&fixture, "POST", logout, b"{}").from_node());
    // Signed out: Node.
    let signed_out = start(None);
    assert!(send_sized(&signed_out, "POST", logout, b"{}").from_node());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));
    assert_eq!(signed_out.relays(), BTreeMap::from([("session_absent", 1)]));
    assert_eq!(SIGN_OUT_CALLS.load(Ordering::SeqCst), 2);
}
