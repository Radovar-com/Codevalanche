//! Exercise native admission through the production HTTP proxy, without a Node process.
use crate::{
    proxy::{
        host_capability_for_origin,
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::{native::MAX_BLOCKING_CALLS, routes::NativeRoute, HttpIngress, NativeRoutesConfig,
            extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse, ExtensionRoute}},
        AuthenticatedProxy, ProxyConfig,
    },
};
use codevalanche_agent_runtime::http::routes::route_for;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{atomic::{AtomicBool, AtomicUsize, Ordering}, Arc, Barrier, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

const VISUAL: &str = "/api/codevalanche-desktop/visual-frame";
const LOGOUT: &str = "/api/codevalanche/auth/logout";
static TEST_LOCK: Mutex<()> = Mutex::new(());
static HOLD: AtomicBool = AtomicBool::new(false);
static ENTERED: AtomicUsize = AtomicUsize::new(0);

struct ReleaseHeldCalls;
impl Drop for ReleaseHeldCalls {
    fn drop(&mut self) { HOLD.store(false, Ordering::SeqCst); }
}

fn slow_domain(_: NativeRoute) { thread::sleep(Duration::from_millis(80)); }
fn held_domain(_: NativeRoute) {
    ENTERED.fetch_add(1, Ordering::SeqCst);
    let deadline = Instant::now() + Duration::from_secs(25);
    while HOLD.load(Ordering::SeqCst) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
}

struct Fixture {
    proxy: AuthenticatedProxy,
    ingress: Arc<HttpIngress>,
    upstream_seen: Arc<AtomicUsize>,
    stop_upstream: Arc<AtomicBool>,
    upstream_thread: Option<thread::JoinHandle<()>>,
    jar: Arc<SessionCookieJar>,
    mutation_marker: std::path::PathBuf,
    revocation_marker: std::path::PathBuf,
    _root: tempfile::TempDir,
}
impl Fixture {
    fn new(hook: fn(NativeRoute)) -> Self {
        Self::with_request_limit(hook, super::DEFAULT_MAX_CONCURRENT_REQUESTS)
    }
    fn with_request_limit(hook: fn(NativeRoute), request_limit: usize) -> Self {
        Self::with_limits(hook, request_limit, None)
    }
    fn with_limits(hook: fn(NativeRoute), request_limit: usize, body_limit: Option<u64>) -> Self {
        Self::with_native(hook, request_limit, body_limit, |_| {})
    }
    fn with_native(
        hook: fn(NativeRoute), request_limit: usize, body_limit: Option<u64>,
        add_fixture: impl FnOnce(&mut NativeRoutesConfig),
    ) -> Self {
        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("profile");
        std::fs::create_dir(&profile).unwrap();
        let kernel = root.path().join("kernel-host-presence-marker");
        std::fs::write(&kernel, b"").unwrap();
        let environment = BTreeMap::from([
            ("NODE_ENV".to_owned(), "production".to_owned()),
            ("CODEVALANCHE_IDENTITY_ADAPTER".to_owned(), "desktop-cookie".to_owned()),
            ("CODEVALANCHE_SESSION_SECRET".to_owned(), "owned-native-pressure-fixture-secret".to_owned()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_str().unwrap().to_owned()),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".to_owned(), kernel.to_str().unwrap().to_owned()),
        ]);
        // A trap for accidental retired-backend forwarding: it is an owned HTTP
        // sentinel, not a Node runtime or an agent implementation.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let upstream_origin = format!("http://{}", listener.local_addr().unwrap());
        let upstream_seen = Arc::new(AtomicUsize::new(0));
        let stop_upstream = Arc::new(AtomicBool::new(false));
        let (seen, stop) = (upstream_seen.clone(), stop_upstream.clone());
        let upstream_thread = thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        seen.fetch_add(1, Ordering::SeqCst);
                        stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                        let mut head = Vec::new();
                        let mut byte = [0];
                        while !head.ends_with(b"\r\n\r\n") && stream.read_exact(&mut byte).is_ok() { head.push(byte[0]); }
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nretired");
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(2)),
                    Err(error) => panic!("owned sentinel accept failed: {error}"),
                }
            }
        });
        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner("owned-native-pressure-fixture-secret"))
            .with_verified_mutation_renewals("owned-native-pressure-fixture-secret".into()));
        let mut native = NativeRoutesConfig::from_values(Some("1"), &environment, Some(root.path())).unwrap();
        assert!(native.session.profile_ok, "isolated fixture must satisfy canonical desktop admission");
        native.before_domain_call = Some(hook);
        let mutation_marker = root.path().join("mutation-marker");
        let revocation_marker = root.path().join("revocation-marker");
        native.extensions.routes.push(ExtensionRoute { name: "pressure-mutation", handler: Arc::new(MutationSink(mutation_marker.clone())) });
        native.extensions.routes.push(ExtensionRoute { name: "pressure-logout", handler: Arc::new(RevokingSink { marker: revocation_marker.clone(), jar: jar.clone() }) });
        add_fixture(&mut native);
        let ingress = HttpIngress::from_values(Some("1"), &environment).unwrap().with_native_routes(Some(native));
        let mut config = ProxyConfig::new(&upstream_origin, "a".repeat(64)).with_http_ingress(Some(ingress.clone()));
        config.max_concurrent_requests = request_limit;
        if let Some(limit) = body_limit { config.max_request_bytes = limit; }
        let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
        Self { proxy, ingress, upstream_seen, stop_upstream, upstream_thread: Some(upstream_thread), jar, mutation_marker, revocation_marker, _root: root }
    }
    fn connect(&self, path: &str) -> TcpStream {
        self.connect_method("GET", path)
    }
    fn connect_method(&self, method: &str, path: &str) -> TcpStream {
        self.connect_body(method, path, &[])
    }
    fn connect_body(&self, method: &str, path: &str, body: &[u8]) -> TcpStream {
        let authority = self.proxy.origin().strip_prefix("http://").unwrap();
        let mut stream = TcpStream::connect(authority).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
        let content_type = if body.is_empty() { "" } else { "Content-Type: application/json\r\n" };
        write!(stream, "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\n{content_type}Content-Length: {}\r\nConnection: close\r\n\r\n", host_capability_for_origin(self.proxy.origin()).unwrap(), body.len()).unwrap();
        stream.write_all(body).unwrap();
        stream
    }
}

struct RevokingSink {
    marker: std::path::PathBuf,
    jar: Arc<SessionCookieJar>,
}
impl ExtensionHandler for RevokingSink {
    fn methods(&self) -> &'static [(&'static str, &'static str)] { &[("POST", "workspace.edit")] }
    fn matches(&self, path: &str) -> bool { path == LOGOUT }
    fn revokes_session(&self, _: &http::Method, _: &'static str) -> bool { true }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        std::fs::write(&self.marker, b"revoked").map_err(|_| "fixture_write_failed")?;
        self.jar.clear();
        Ok(ExtensionResponse { status: 200, headers: vec![], body: br#"{"ok":true}"#.to_vec() })
    }
}

struct MutationSink(std::path::PathBuf);
impl ExtensionHandler for MutationSink {
    fn methods(&self) -> &'static [(&'static str, &'static str)] { &[("POST", "update")] }
    fn matches(&self, path: &str) -> bool { path == "/api/codevalanche/studio-ui-state" }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        std::fs::write(&self.0, b"applied").map_err(|_| "fixture_write_failed")?;
        Ok(ExtensionResponse { status: 200, headers: vec![], body: br#"{"ok":true}"#.to_vec() })
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop_upstream.store(true, Ordering::SeqCst);
        if let Some(worker) = self.upstream_thread.take() { worker.join().unwrap(); }
    }
}

fn status(mut stream: TcpStream) -> u16 {
    let mut response = Vec::new();
    stream.read_to_end(&mut response).unwrap();
    assert!(response.starts_with(b"HTTP/1.1 "), "missing HTTP response");
    std::str::from_utf8(&response[9..12]).unwrap().parse().unwrap()
}

#[test]
fn fifty_simultaneous_native_requests_complete_without_503() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let fixture = Arc::new(Fixture::new(slow_domain));
    assert_eq!(status(fixture.connect(VISUAL)), 200, "unpressured native baseline");
    let start = Arc::new(Barrier::new(51));
    let requests: Vec<_> = (0..50).map(|_| {
        let (fixture, start) = (fixture.clone(), start.clone());
        thread::spawn(move || { start.wait(); status(fixture.connect(VISUAL)) })
    }).collect();
    start.wait();
    let statuses: Vec<_> = requests.into_iter().map(|request| request.join().unwrap()).collect();
    assert_eq!(statuses.iter().filter(|&&status| status == 503).count(), 0, "valid native requests must queue: {statuses:?}");
    assert!(statuses.iter().all(|&status| status == 200), "{statuses:?}");
    assert_eq!(fixture.upstream_seen.load(Ordering::SeqCst), 0);
    assert_eq!(fixture.ingress.native_routes().unwrap().relays.count("native_busy"), 0);
}

#[test]
fn a_full_native_pool_waits_until_work_finishes_instead_of_refusing() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    ENTERED.store(0, Ordering::SeqCst);
    HOLD.store(true, Ordering::SeqCst);
    let _release_on_panic = ReleaseHeldCalls;
    let fixture = Fixture::new(held_domain);
    let held: Vec<_> = (0..MAX_BLOCKING_CALLS).map(|_| {
        let stream = fixture.connect(VISUAL);
        thread::spawn(move || status(stream))
    }).collect();
    let deadline = Instant::now() + Duration::from_secs(5);
    while ENTERED.load(Ordering::SeqCst) != MAX_BLOCKING_CALLS {
        assert!(Instant::now() < deadline, "native pool did not fill");
        thread::sleep(Duration::from_millis(2));
    }
    let extra = fixture.connect(VISUAL);
    let queued = thread::spawn(move || status(extra));
    thread::sleep(Duration::from_millis(120));
    let refused_before_release = queued.is_finished();
    HOLD.store(false, Ordering::SeqCst);
    let queued_status = queued.join().unwrap();
    for request in held { assert_eq!(request.join().unwrap(), 200); }
    assert!(!refused_before_release, "a full pool returned before any native work released its permit; status {queued_status}");
    assert_eq!(queued_status, 200);
    assert_eq!(fixture.upstream_seen.load(Ordering::SeqCst), 0);
}

#[test]
fn an_unhandled_route_never_contacts_the_retired_backend() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let fixture = Fixture::new(slow_domain);
    let response = status(fixture.connect("/api/retired-backend-probe"));
    assert_eq!(fixture.upstream_seen.load(Ordering::SeqCst), 0, "native-only product contacted a retired backend");
    assert_eq!(response, 404);
}

fn fill_pool(fixture: &Fixture) -> Vec<thread::JoinHandle<u16>> {
    hold_native_reads(fixture, MAX_BLOCKING_CALLS)
}

fn hold_native_reads(fixture: &Fixture, count: usize) -> Vec<thread::JoinHandle<u16>> {
    ENTERED.store(0, Ordering::SeqCst);
    HOLD.store(true, Ordering::SeqCst);
    let requests = (0..count).map(|_| {
        let stream = fixture.connect(VISUAL);
        thread::spawn(move || status(stream))
    }).collect();
    let deadline = Instant::now() + Duration::from_secs(5);
    while ENTERED.load(Ordering::SeqCst) < count {
        assert!(Instant::now() < deadline, "pool never filled");
        thread::sleep(Duration::from_millis(2));
    }
    requests
}

#[derive(Default)]
struct AgentPressureState {
    active: BTreeSet<String>,
    released: bool,
}

struct AgentPressure {
    stream_pattern: &'static str,
    cancel_pattern: &'static str,
    state: Mutex<AgentPressureState>,
    changed: Condvar,
}

impl ExtensionHandler for AgentPressure {
    fn methods(&self) -> &'static [(&'static str, &'static str)] { &[("POST", "agent.run")] }
    fn matches(&self, path: &str) -> bool {
        route_for(path).is_some_and(|route| {
            [self.stream_pattern, self.cancel_pattern].contains(&route.definition.path)
        })
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize { 1024 }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let route = route_for(request.uri.path()).ok_or("fixture_route_missing")?;
        let run_id = route.params.get("runId").copied().ok_or("fixture_run_missing")?;
        let mut state = self.state.lock().unwrap();
        let body = if route.definition.path == self.cancel_pattern {
            let body: serde_json::Value = serde_json::from_slice(request.body).map_err(|_| "fixture_bad_cancel_body")?;
            if body["reason"] != "user" || body["autoCancelIfSafe"] != true || !state.active.remove(run_id) {
                return Err("fixture_cancel_did_not_target_an_active_run");
            }
            self.changed.notify_all();
            serde_json::json!({"ok": true, "requestId": body["id"], "runId": run_id,
                "stoppedRunId": run_id, "state": {"status": "cancelled"}})
        } else {
            if !state.released && state.active.insert(run_id.to_owned()) {
                self.changed.notify_all();
                let (_state, wait) = self.changed.wait_timeout_while(state, Duration::from_secs(20), |state| {
                    !state.released && state.active.contains(run_id)
                }).unwrap();
                if wait.timed_out() { return Err("fixture_run_not_released"); }
            }
            serde_json::json!({"ok": true, "runId": run_id})
        };
        Ok(ExtensionResponse { status: 200, headers: vec![("content-type".into(), "application/json".into())], body: body.to_string().into_bytes() })
    }
}

struct ReleaseAgentPressure<'a>(&'a AgentPressure);
impl Drop for ReleaseAgentPressure<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.released = true;
        self.0.changed.notify_all();
    }
}

#[test]
fn stop_is_admitted_with_ten_active_runs_and_saturated_ordinary_capacity() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let contract: serde_json::Value = serde_json::from_str(include_str!(
        "../../../native/rust/codevalanche-agent-runtime/src/http/message_contract.json"
    )).unwrap();
    // Resolve the operation by its contract key and use the registered Rust pattern.
    let pattern = |operation: &str| {
        let operation = &contract["operations"][operation];
        let template = operation["path"].as_str().unwrap();
        let route = route_for(template).unwrap();
        assert_eq!(operation["method"], "POST");
        assert_eq!(route.definition.action("POST"), operation["action"].as_str());
        assert_eq!(route.params.get("runId"), Some(&"{runId}"));
        route.definition.path
    };
    let runs = Arc::new(AgentPressure {
        stream_pattern: pattern("runs.execute.stream"),
        cancel_pattern: pattern("runs.cancel"),
        state: Mutex::default(),
        changed: Condvar::new(),
    });
    let fixture = Fixture::with_native(held_domain, MAX_BLOCKING_CALLS, None, |native| {
        native.extensions.routes.insert(0, ExtensionRoute { name: "agents", handler: runs.clone() });
    });
    let release_runs = ReleaseAgentPressure(runs.as_ref());
    let release_reads = ReleaseHeldCalls;
    let run_ids: BTreeSet<_> = (0..10).map(|index| format!("pressure-run-{index}")).collect();
    let streams: Vec<_> = run_ids.iter().map(|run_id| {
        let path = runs.stream_pattern.replace("[runId]", run_id);
        let stream = fixture.connect_method("POST", &path);
        thread::spawn(move || status(stream))
    }).collect();
    {
        let state = runs.state.lock().unwrap();
        let (state, _) = runs.changed.wait_timeout_while(state, Duration::from_secs(5), |state| {
            state.active.len() < run_ids.len()
        }).unwrap();
        assert_eq!(state.active, run_ids, "ten runs must already hold ordinary request and worker permits");
    }
    let reads = hold_native_reads(&fixture, MAX_BLOCKING_CALLS - run_ids.len());
    assert!(reads.iter().all(|request| !request.is_finished()));

    let target = "pressure-run-4";
    let request_id = "req_0123456789ab";
    let body = serde_json::json!({"id": request_id, "reason": "user", "autoCancelIfSafe": true}).to_string();
    let path = runs.cancel_pattern.replace("[runId]", target);
    let mut stop = fixture.connect_body("POST", &path, body.as_bytes());
    stop.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut reply = Vec::new();
    stop.read_to_end(&mut reply).expect("Stop must answer while the ordinary pool is still held");
    assert!(reply.starts_with(b"HTTP/1.1 200 "), "Stop was refused: {}", String::from_utf8_lossy(&reply));
    let body_at = reply.windows(4).position(|bytes| bytes == b"\r\n\r\n").unwrap() + 4;
    let receipt: serde_json::Value = serde_json::from_slice(&reply[body_at..]).unwrap();
    assert_eq!(receipt["requestId"], request_id);
    assert_eq!(receipt["stoppedRunId"], target);
    assert_eq!(receipt["state"]["status"], "cancelled");
    let mut survivors = run_ids;
    survivors.remove(target);
    assert_eq!(runs.state.lock().unwrap().active, survivors, "only the named run is stopped");
    assert!(reads.iter().all(|request| !request.is_finished()), "ordinary work has not been released");
    assert_eq!(fixture.upstream_seen.load(Ordering::SeqCst), 0);

    drop(release_reads);
    drop(release_runs);
    for request in streams.into_iter().chain(reads) { assert_eq!(request.join().unwrap(), 200); }
}

#[test]
fn a_queued_write_cannot_apply_after_its_session_is_replaced() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _release_on_panic = ReleaseHeldCalls;
    let fixture = Fixture::new(held_domain);
    let held = fill_pool(&fixture);
    let stream = fixture.connect_method("POST", "/api/codevalanche/studio-ui-state");
    let write = thread::spawn(move || status(stream));
    thread::sleep(Duration::from_millis(120));
    fixture.jar.clear();
    HOLD.store(false, Ordering::SeqCst);
    let write_status = write.join().unwrap();
    for request in held { let _ = request.join().unwrap(); }
    assert_eq!(write_status, 409, "queued writes stay bound to their admitted identity");
    assert!(!fixture.mutation_marker.exists(), "queued mutation acted on the replacement session");
}

#[test]
fn an_exhausted_native_pool_answers_a_bounded_timeout_without_upstream() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _release_on_panic = ReleaseHeldCalls;
    let fixture = Fixture::new(held_domain);
    let held = fill_pool(&fixture);
    let started = Instant::now();
    let response = status(fixture.connect(VISUAL));
    HOLD.store(false, Ordering::SeqCst);
    for request in held { assert_eq!(request.join().unwrap(), 200); }
    assert_eq!(response, 504, "capacity exhaustion is a bounded timeout, not a failed backend");
    assert!(started.elapsed() < Duration::from_secs(15));
    assert_eq!(fixture.upstream_seen.load(Ordering::SeqCst), 0);
}

#[test]
fn a_write_queued_before_outer_admission_cannot_inherit_another_session() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    ENTERED.store(0, Ordering::SeqCst);
    HOLD.store(true, Ordering::SeqCst);
    let _release_on_panic = ReleaseHeldCalls;
    let fixture = Fixture::with_request_limit(held_domain, 1);
    let first = fixture.connect(VISUAL);
    let held = thread::spawn(move || status(first));
    let deadline = Instant::now() + Duration::from_secs(5);
    while ENTERED.load(Ordering::SeqCst) == 0 {
        assert!(Instant::now() < deadline, "first request never occupied admission");
        thread::sleep(Duration::from_millis(2));
    }
    let write = fixture.connect_method("POST", "/api/codevalanche/studio-ui-state");
    let queued = thread::spawn(move || status(write));
    thread::sleep(Duration::from_millis(120));
    assert!(!queued.is_finished(), "write must wait for outer admission");
    fixture.jar.clear();
    HOLD.store(false, Ordering::SeqCst);
    let _ = held.join().unwrap();
    assert_eq!(queued.join().unwrap(), 409, "outer queue must preserve the original mutation identity");
    assert!(!fixture.mutation_marker.exists(), "the replacement session received an old queued mutation");
}

fn hold_one_outer_read(fixture: &Fixture) -> thread::JoinHandle<u16> {
    ENTERED.store(0, Ordering::SeqCst);
    HOLD.store(true, Ordering::SeqCst);
    let first = fixture.connect(VISUAL);
    let held = thread::spawn(move || status(first));
    let deadline = Instant::now() + Duration::from_secs(5);
    while ENTERED.load(Ordering::SeqCst) == 0 {
        assert!(Instant::now() < deadline, "read never occupied outer admission");
        thread::sleep(Duration::from_millis(2));
    }
    held
}

#[test]
fn a_logout_queued_before_outer_admission_cannot_revoke_a_replacement_session() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _release_on_panic = ReleaseHeldCalls;
    let fixture = Fixture::with_request_limit(held_domain, 1);
    let (_, identity_a) = fixture.jar.current_bound(crate::proxy::cookies::now_ms()).unwrap();
    let held = hold_one_outer_read(&fixture);
    let logout = fixture.connect_method("POST", LOGOUT);
    let queued = thread::spawn(move || status(logout));
    thread::sleep(Duration::from_millis(120));
    assert!(!queued.is_finished(), "logout must wait behind the outer admission holder");
    fixture.jar.clear();
    let (cookie_b, identity_b) = fixture.jar.current_bound(crate::proxy::cookies::now_ms()).unwrap();
    assert_ne!(identity_a.mutation_id(), identity_b.mutation_id());
    HOLD.store(false, Ordering::SeqCst);
    let _ = held.join().unwrap();
    let response = queued.join().unwrap();
    let snapshot = fixture.jar.native_snapshot(crate::proxy::cookies::now_ms());
    let replacement_intact = snapshot.as_ref().is_some_and(|(cookie, identity, fenced)|
        cookie == &cookie_b && identity.mutation_id() == identity_b.mutation_id() && !*fenced);
    assert_eq!(response, 409,
        "stale logout must fail before fencing or invoking its handler; replacement intact={replacement_intact}, handler invoked={}",
        fixture.revocation_marker.exists());
    assert!(replacement_intact, "the replacement login must remain present and unfenced");
    assert!(!fixture.revocation_marker.exists(), "a stale logout handler must not run");
    assert_eq!(fixture.upstream_seen.load(Ordering::SeqCst), 0);
}

#[test]
fn a_queued_logout_allows_verified_renewal_of_the_same_mutation_identity() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _release_on_panic = ReleaseHeldCalls;
    let fixture = Fixture::with_request_limit(held_domain, 1);
    let (_, identity_a) = fixture.jar.current_bound(crate::proxy::cookies::now_ms()).unwrap();
    let held = hold_one_outer_read(&fixture);
    let logout = fixture.connect_method("POST", LOGOUT);
    let queued = thread::spawn(move || status(logout));
    thread::sleep(Duration::from_millis(120));
    assert!(!queued.is_finished(), "logout must remain queued while the session renews");
    let now = crate::proxy::cookies::now_ms();
    let renewed = crate::proxy::cookies::mint_local_owner_cookie("owned-native-pressure-fixture-secret", now, 60_000).unwrap();
    assert!(fixture.jar.adopt_verified_renewal_cookie(
        &format!("codevalanche_session={}; Path=/; Max-Age=60", renewed.value), now));
    let (_, renewed_identity) = fixture.jar.current_bound(now).unwrap();
    assert_eq!(identity_a.mutation_id(), renewed_identity.mutation_id());
    assert_ne!(identity_a.opaque_id(), renewed_identity.opaque_id());
    HOLD.store(false, Ordering::SeqCst);
    let _ = held.join().unwrap();
    assert_eq!(queued.join().unwrap(), 200, "verified same-identity renewal must not cancel the logout");
    assert!(fixture.revocation_marker.exists(), "the valid renewed-session logout must run");
    assert_eq!(fixture.jar.diagnostic_state(crate::proxy::cookies::now_ms()), "absent");
    assert_eq!(fixture.upstream_seen.load(Ordering::SeqCst), 0);
}

#[test]
fn a_declared_oversized_known_native_post_is_413_without_waiting_for_its_body() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let fixture = Fixture::with_limits(slow_domain, super::DEFAULT_MAX_CONCURRENT_REQUESTS, Some(64));
    let (original, identity) = fixture.jar.current_bound(crate::proxy::cookies::now_ms()).unwrap();
    let authority = fixture.proxy.origin().strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    write!(stream,
        "POST {LOGOUT} HTTP/1.1\r\nHost: {authority}\r\nx-codevalanche-proxy-host-capability: {}\r\nContent-Type: application/json\r\nContent-Length: 65\r\nConnection: close\r\n\r\n",
        host_capability_for_origin(fixture.proxy.origin()).unwrap(),
    ).unwrap();
    // Leave the write side open and send ZERO declared payload bytes: the
    // production proxy must answer from the headers, without awaiting a body.
    let response = status(stream);
    assert!(!fixture.revocation_marker.exists(), "an oversized request must not invoke its native handler");
    assert!(fixture.jar.native_snapshot(crate::proxy::cookies::now_ms()).is_some_and(|(cookie, current, fenced)|
        cookie == original && current == identity && !fenced), "an oversized logout must not fence the current session");
    assert_eq!(response, 413, "known native routes must retain the declared-body limit after Node retirement");
    assert_eq!(fixture.upstream_seen.load(Ordering::SeqCst), 0);
}
