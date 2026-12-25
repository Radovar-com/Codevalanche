//! The native dispatcher behind the production proxy: phase-1 GETs are
//! answered without an upstream request, and every fallback row is refused
//! exactly once with its reason counted; since 4573255777 none reaches the
//! upstream. Only the
//! cases that hold a domain call open on a FIFO, and the kernel-child replay
//! of POSIX-path vectors, are Unix-only.
#![cfg(test)]
use crate::{
    proxy::host_capability_for_origin as host_capability,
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

#[path = "native_dispatch_refusals.rs"]
mod refusals;
#[path = "native_dispatch_fences.rs"]
mod fences;
#[cfg(unix)]
#[path = "native_dispatch_kernel.rs"]
mod kernel;
#[path = "native_dispatch_extensions.rs"]
mod extensions;

const SECRET: &str = "isolated-native-dispatch-secret-32-characters";
const GENERATION: &str = "astra131-dispatch-generation";
const PID: u32 = 4242;
const API_POLICY_SOURCE: &str =
    include_str!("../../../../../../desktop/src-tauri/src/proxy/http_ingress/refusal.generated.json");
const VARY: &str =
    "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch";
const LOGOUT: &str = "/api/codevalanche/auth/logout";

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
}
impl Upstream {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let logout_cookie = Arc::new(Mutex::new(None::<String>));
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let (records, cookie) = (seen.clone(), logout_cookie.clone());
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
                records.lock().unwrap().push(head);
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

    /// Where a request was once relayed to Node it is now refused natively
    /// (877124f7fe, 4573255777): the ingress answers the refusal its reason
    /// names (`native::refusal`), or the proxy answers 404
    /// `native_route_not_found`. Nothing is forwarded.
    fn refused_natively(&self) -> bool {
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
}

fn api_policy() -> String {
    let templates: Value = serde_json::from_str(API_POLICY_SOURCE).unwrap();
    templates["apiPolicy"].as_str().unwrap().to_owned()
}

fn remote_kill_switch(fixture: &Fixture, seq: u64, disabled: bool) {
    fixture.settle("phoneCompanionRemoteDisabled", seq, json!(disabled));
}

/// One request through a fixture that the native path does not answer: it is
/// refused natively for `reason`, counted once under it, and nothing reaches
/// the upstream (since 4573255777 nothing is forwarded to Node).
fn refused_once(fixture: &Fixture, method: &str, path: &str, headers: &str, reason: Option<&str>) {
    let before = fixture.upstream.requests().len();
    let answer = fixture.call(method, path, headers);
    if method == "HEAD" {
        assert!((400..600).contains(&answer.status), "{path}: {}", answer.status);
        assert!(answer.body.is_empty(), "{path}");
    } else {
        assert!(
            answer.refused_natively(),
            "{method} {path}: {} {}",
            answer.status,
            String::from_utf8_lossy(&answer.body)
        );
    }
    assert_eq!(fixture.upstream.requests().len(), before, "{method} {path} reached Node");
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
    // An open for writing returns only once the handler, after its first
    // read of the register, is waiting in its open for reading.
    let (opened, open) = std::sync::mpsc::channel();
    let path = fifo.clone();
    thread::spawn(move || {
        let _ = opened.send(codevalanche_fs_journal::atomic::open_with_options(&path, |options| {
            options.write(true);
        }));
    });
    let mut writer = open
        .recv_timeout(Duration::from_secs(10))
        .expect("the handler never opened the flags file")
        .unwrap();
    change();
    writer.write_all(b"{}").unwrap();
    drop(writer);
    // The handler holds the FIFO open by now. A read that lost the race is
    // read again in place (`retry_moved_read`), so the next open finds a
    // plain file with the same flags instead of a FIFO nobody writes.
    fs::remove_file(&fifo).unwrap();
    codevalanche_fs_journal::atomic::write_scratch_file(&fifo, b"{}").unwrap();
    let answer = reader.join().unwrap();
    fs::remove_file(&fifo).unwrap();
    answer
}

/// CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH, else the release build.
#[cfg(unix)]
fn kernel_host(route: &str) -> PathBuf {
    let configured = std::env::var("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH").unwrap_or_default();
    let kernel = if configured.trim().is_empty() {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../desktop/native/rust/target/release/codevalanche-native-host")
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
/// Domain calls held open in `a_full_blocking_pool_queues_the_next_request_and_relays_nothing`
/// and whether they may return, with the change of either signalled.
static HELD_CALLS: Mutex<(usize, bool)> = Mutex::new((0, false));
static HELD_CHANGED: std::sync::Condvar = std::sync::Condvar::new();

#[cfg(feature = "native-route-test-hooks")]
#[test]
fn a_full_blocking_pool_queues_the_next_request_and_relays_nothing() {
    // Every blocking slot taken by a call that does not return, as a wedged
    // kernel child would: the next request queues for a slot.
    let profile = Profile::new();
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.before_domain_call = Some(|route: NativeRoute| {
        assert_eq!(route, NativeRoute::VisualFrame);
        let mut held = HELD_CALLS.lock().unwrap();
        held.0 += 1;
        HELD_CHANGED.notify_all();
        let (held, _) = HELD_CHANGED
            .wait_timeout_while(held, Duration::from_secs(20), |held| !held.1)
            .unwrap();
        assert!(held.1, "the held calls were never released");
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
    let (filled, _) = HELD_CHANGED
        .wait_timeout_while(HELD_CALLS.lock().unwrap(), Duration::from_secs(10), |held| {
            held.0 < MAX_BLOCKING_CALLS
        })
        .unwrap();
    assert_eq!(filled.0, MAX_BLOCKING_CALLS, "the pool never filled");
    drop(filled);
    // Since 4573255777 the next request waits for a slot (up to
    // `CAPACITY_WAIT`) instead of relaying to Node with `native_busy`.
    let (answered, answer) = std::sync::mpsc::channel();
    let queued = {
        let stream = fixture.connect("GET", visual, "");
        thread::spawn(move || {
            let read = Answer::read(stream);
            let _ = answered.send(());
            read
        })
    };
    // While every slot stays held, it stays unanswered: an answer ends this
    // window at once and fails the test.
    assert_eq!(
        answer.recv_timeout(Duration::from_millis(300)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout),
        "the request did not wait for a slot"
    );
    let mut calls = HELD_CALLS.lock().unwrap();
    assert_eq!(calls.0, MAX_BLOCKING_CALLS);
    calls.1 = true;
    HELD_CHANGED.notify_all();
    drop(calls);
    for answer in held.into_iter().chain([queued]) {
        let answer = answer.join().unwrap();
        assert_eq!(answer.status, 200);
        assert!(!answer.refused_natively());
    }
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("visual_frame", MAX_BLOCKING_CALLS as u64 + 1)])
    );
    assert!(fixture.relays().is_empty());
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");
    assert_eq!(HELD_CALLS.lock().unwrap().0, MAX_BLOCKING_CALLS + 1);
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
    assert!(!health.refused_natively());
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
    assert!(!health.refused_natively());
    assert!(health
        .header("cache-control")
        .is_some_and(|value| value.contains("no-store")));
}

#[test]
fn the_proxy_refuses_an_oversized_body_and_an_upgrade_before_answering() {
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
        refused_once(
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
    /// Where its blocked accept waits, woken once `stop` is set.
    listening: std::net::SocketAddr,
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
        let _ = TcpStream::connect(self.listening);
    }
}

#[test]
fn in_demand_mode_an_unsettled_route_is_refused_without_waking_node() {
    // With no generation there is no live state, so health is refused. Under
    // decision D1 it was relayed, and the relay woke Node.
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
            let stop = Arc::new(AtomicBool::new(false));
            let (stopped, records) = (stop.clone(), records.clone());
            thread::spawn(move || {
                while let Ok((mut stream, _)) = listener.accept() {
                    if stopped.load(Ordering::SeqCst) {
                        break;
                    }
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
            Ok(Box::new(DormantNode {
                stop,
                listening: address,
            }) as Box<dyn SupervisedChild>)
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
    assert!(!visual.refused_natively());
    assert_eq!(launches.load(Ordering::SeqCst), 0);

    // A route the native path cannot answer yet is refused natively: since
    // 4573255777 nothing wakes Node or forwards to it.
    let health = get("/api/health");
    assert!(health.refused_natively(), "{}", health.status);
    assert_eq!(launches.load(Ordering::SeqCst), 0, "a refusal woke Node");
    assert!(seen.lock().unwrap().is_empty(), "a request reached Node");
    assert_eq!(native.relays.snapshot(), BTreeMap::from([("live_state_unsettled", 1)]));
    assert_eq!(native.answers.snapshot(), BTreeMap::from([("visual_frame", 1)]));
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

/// The deadline the domain call of `the_request_deadline_counts_the_wait_for_a_blocking_slot` saw.
static SEEN_DEADLINE: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);

#[cfg(feature = "native-route-test-hooks")]
#[test]
fn the_request_deadline_counts_the_wait_for_a_blocking_slot() {
    // A request that queued for a blocking slot carries one deadline, counted
    // from its admission: a wait further down (a kernel host slot) gets only
    // what is left, never a fresh 10 s on top.
    let profile = Profile::new();
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.before_domain_call = Some(|_: NativeRoute| {
        *SEEN_DEADLINE.lock().unwrap() = super::super::client_gone::deadline();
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
    let pool = fixture.ingress.native_routes().unwrap().blocking.ordinary.clone();
    let mut slots: Vec<_> = (0..MAX_BLOCKING_CALLS)
        .map(|_| pool.clone().try_acquire_owned().unwrap())
        .collect();
    let sent = Instant::now();
    let queued = fixture.connect("GET", "/api/codevalanche-desktop/visual-frame", "");
    // Offer one slot at a time. The pool is fair: once the request waits for a
    // slot (its deadline already taken), the offered slot goes to it and
    // cannot be taken back. Before that, it is taken back and offered again.
    // A second request sent after it is no proof: under load the proxy may
    // admit the two in either order.
    let waiting = Instant::now() + Duration::from_secs(10);
    let released = loop {
        let offered = Instant::now();
        drop(slots.pop());
        match pool.clone().try_acquire_owned() {
            Err(_) => break offered,
            Ok(slot) => slots.push(slot),
        }
        assert!(Instant::now() < waiting, "the request never queued for a slot");
        thread::yield_now();
    };
    drop(slots);
    assert_eq!(Answer::read(queued).status, 200);
    let deadline = SEEN_DEADLINE
        .lock()
        .unwrap()
        .expect("the domain call runs under the request's deadline");
    assert!(deadline >= sent + Duration::from_secs(10));
    assert!(
        deadline < released + Duration::from_secs(10),
        "the deadline was counted from the blocking slot, not from admission"
    );
}
