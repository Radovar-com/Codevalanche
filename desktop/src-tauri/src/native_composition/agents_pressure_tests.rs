//! A real FN-3 start through the production HTTP proxy under native pool pressure.
//! No provider is impersonated: POST /runs admits and persists the prompt; the
//! separate /input call that acquires a model and launches a CLI is outside this
//! test. All live owners use an explicit temporary profile and empty homes.
use super::*;
use crate::{
    commands::authorities::update::{UpdateAuthorityImpl, UpdateConfig},
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::{
            native::MAX_BLOCKING_CALLS, routes::NativeRoute, HttpIngress, NativeRoutesConfig,
        },
        AuthenticatedProxy, ProxyConfig, DEFAULT_MAX_CONCURRENT_REQUESTS,
    },
};
use codevalanche_projects::registry;
use serde_json::json;
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

const TEST: &str = "native_composition::agents::pressure_tests::real_native_agent_start_waits_for_a_full_native_pool";
const STOP_TEST: &str = "native_composition::agents::pressure_tests::stop_cancels_a_pending_input_while_reads_hold_the_native_pool";
const CHILD: &str = "CODEVALANCHE_REAL_START_PRESSURE_TEST_CHILD";
const SECRET: &str = "isolated-real-start-pressure-session-secret";
const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
const VISUAL: &str = "/api/codevalanche-desktop/visual-frame";
static HOLD: AtomicBool = AtomicBool::new(false);
static ENTERED: AtomicUsize = AtomicUsize::new(0);

struct Release;
impl Drop for Release {
    fn drop(&mut self) {
        HOLD.store(false, Ordering::SeqCst);
    }
}

fn hold_visual_frame(route: NativeRoute) {
    assert_eq!(route, NativeRoute::VisualFrame);
    ENTERED.fetch_add(1, Ordering::SeqCst);
    // A bounded failsafe also releases worker threads if the assertion thread dies.
    let deadline = Instant::now() + Duration::from_secs(15);
    while HOLD.load(Ordering::SeqCst) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
}

struct World {
    proxy: AuthenticatedProxy,
    jar: Arc<SessionCookieJar>,
    ingress: Arc<HttpIngress>,
    runtime: Arc<NativeRuntime>,
    projects: ProjectsContext,
    workspace: String,
    root: PathBuf,
    // A bound but unserved socket detects any accidental upstream connection.
    upstream: TcpListener,
    _update: Arc<UpdateAuthorityImpl>,
    _temp: tempfile::TempDir,
}

impl World {
    fn new() -> Self {
        Self::with_request_limit(DEFAULT_MAX_CONCURRENT_REQUESTS)
    }

    fn with_request_limit(limit: usize) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let profile = base.join("profile");
        let storage = base.join("workspaces");
        let home = base.join("home");
        for dir in [&profile, &storage, &home] {
            std::fs::create_dir_all(dir).unwrap();
        }
        // VisualFrame uses handlers compiled into the shell. This file satisfies
        // the canonical-profile presence check; it is never executed.
        let kernel = base.join("kernel-host-presence-marker");
        std::fs::write(&kernel, b"").unwrap();
        let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
        let values: BTreeMap<String, String> = [
            ("NODE_ENV", "production".into()),
            ("CODEVALANCHE_IDENTITY_ADAPTER", "desktop-cookie".into()),
            ("CODEVALANCHE_SESSION_SECRET", SECRET.into()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", text(&profile)),
            ("CODEVALANCHE_WORKSPACE_ROOT", text(&storage)),
            ("HOME", text(&home)),
            ("USERPROFILE", text(&home)),
            ("CODEX_HOME", text(&home.join(".codex"))),
            ("CLAUDE_CONFIG_DIR", text(&home.join(".claude"))),
            ("CODEVALANCHE_NATIVE_FN4_HOME_DIR", text(&home)),
            ("CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY", text(&home)),
            ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "a".repeat(64)),
            (
                "CODEVALANCHE_DESKTOP_ADMISSION_SECRET",
                "isolated-real-start-admission-secret".into(),
            ),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", text(&kernel)),
            (
                "CODEVALANCHE_AGENT_EVENT_LOG_ROOT",
                text(&profile.join("agent-events-v2")),
            ),
            (
                crate::native_route_extensions::ai_connections::FLAG,
                "1".into(),
            ),
            (crate::native_route_extensions::agents::FLAG, "1".into()),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value))
        .collect();

        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET)));
        let mut owners = live_owners(&values);
        owners.session_jar = Some(jar.clone());
        assert!(
            owners.missing().is_empty(),
            "missing production owners: {:?}",
            owners.missing()
        );
        let composed = compose_runtime(owners).expect("real native run composition");
        let runtime = composed.runtime.clone();
        assert_eq!(supply_seams(&composed, &values), "rust");
        let update = Arc::new(UpdateAuthorityImpl::new(UpdateConfig {
            proxy_origin: String::new(),
            user_data_path: profile.clone(),
            current_version: "1.1.25".into(),
            handoff: None,
        }));
        update
            .set_activity_for_test(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
        assert_eq!(
            update.register_backend_generation("4c2a7e8e-2b65-4f0b-9a55-5d1a9d0f6e21")["ok"],
            true
        );
        assert!(super::super::agents_owners_host::bind_update_authority(
            &update
        ));
        assert!(
            publish_composed_for_test(composed),
            "isolated process owns the composition"
        );

        let projects = ProjectsContext {
            storage_root: storage,
            profile_dir: profile,
            home_dir: home,
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: iso_now(),
            authorization: None,
        };
        let made = registry::handle(
            &projects,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":"Real start pressure"}),
        )
        .unwrap();
        let workspace = made["workspace"]["id"].as_str().unwrap().to_owned();
        let root = PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
        let mut native = NativeRoutesConfig::from_values(Some("1"), &values, Some(&base)).unwrap();
        assert!(native.session.profile_ok);
        native.before_domain_call = Some(hold_visual_frame);
        let ingress = HttpIngress::from_values(Some("1"), &values)
            .unwrap()
            .with_native_routes(Some(native));
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        upstream.set_nonblocking(true).unwrap();
        let mut config = ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "a".repeat(64),
        )
        .with_http_ingress(Some(ingress.clone()));
        config.max_concurrent_requests = limit;
        let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
        Self {
            proxy,
            jar,
            ingress,
            runtime,
            projects,
            workspace,
            root,
            upstream,
            _update: update,
            _temp: temp,
        }
    }

    fn connect(&self, method: &str, path: &str, body: &[u8]) -> TcpStream {
        let authority = self.proxy.origin().strip_prefix("http://").unwrap();
        let mut stream = TcpStream::connect(authority).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        write!(stream,
            "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nOrigin: {}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.proxy.origin(), crate::proxy::host_capability_for_origin(self.proxy.origin()).unwrap(), body.len(),
        ).unwrap();
        stream.write_all(body).unwrap();
        stream
    }

    fn start(&self, key: &str) -> TcpStream {
        self.connect("POST", RUNS, &serde_json::to_vec(&json!({
            "id": format!("req_{key}"), "admissionKey": key,
            "acceptedPrompt": key, "goal": key,
            "workspace": {"id": self.workspace, "rootRef": format!("local:{}", self.root.display())},
        })).unwrap())
    }

    fn assert_admitted(&self, response: &Reply, prompt: &str) -> String {
        assert_eq!(response.status, 200, "start response: {}", response.body);
        assert_eq!(
            response.body["ok"], true,
            "start response: {}",
            response.body
        );
        let run = response.body["runId"].as_str().expect("real run id");
        let events = self.runtime.store.read_run(run).unwrap();
        assert_eq!(events[0]["kind"], "run.started");
        assert_eq!(events[0]["payload"]["goal"], prompt);
        assert_eq!(events[0]["payload"]["actor"]["id"], "local-user");
        assert_eq!(events[0]["payload"]["workspace"]["id"], self.workspace);
        let conversation = response.body["state"]["workspace"]["conversationId"]
            .as_str()
            .expect("real FN-4 conversation");
        let messages = codevalanche_conversations::messages::list(
            &codevalanche_conversations::Context::new(self.projects.clone()),
            &self.workspace,
            conversation,
        )
        .unwrap();
        let message = messages
            .iter()
            .find(|message| message.id == format!("desktop-run-user:{run}"))
            .expect("persisted accepted prompt");
        assert_eq!(serde_json::to_value(&message.body).unwrap(), json!(prompt));
        run.to_owned()
    }
}

#[test]
fn stop_cancels_a_pending_input_while_reads_hold_the_native_pool() {
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", STOP_TEST, "--nocapture"])
            .env(CHILD, "1")
            .output()
            .unwrap();
        assert!(
            output.status.success()
                && String::from_utf8_lossy(&output.stdout).contains("running 1 test"),
            "isolated Stop test failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        print!("{}", String::from_utf8_lossy(&output.stdout));
        return;
    }
    let world = World::with_request_limit(MAX_BLOCKING_CALLS);
    let run = world.assert_admitted(
        &reply(world.start("stop-before-input"), true),
        "stop-before-input",
    );
    ENTERED.store(0, Ordering::SeqCst);
    HOLD.store(true, Ordering::SeqCst);
    let _release_on_panic = Release;
    let held: Vec<_> = (0..MAX_BLOCKING_CALLS)
        .map(|_| {
            let stream = world.connect("GET", VISUAL, &[]);
            thread::spawn(move || reply(stream, false).status)
        })
        .collect();
    let deadline = Instant::now() + Duration::from_secs(5);
    while ENTERED.load(Ordering::SeqCst) != MAX_BLOCKING_CALLS {
        assert!(
            Instant::now() < deadline,
            "ordinary request and native worker pools did not fill"
        );
        thread::yield_now();
    }

    let input = world.connect(
        "POST",
        &format!("{RUNS}/{run}/input"),
        br#"{"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"stop-before-input"}}"#,
    );
    let pending_input = thread::spawn(move || reply(input, true));
    let stop = world.connect(
        "POST",
        &format!("{RUNS}/{run}/cancel"),
        br#"{"reason":"user"}"#,
    );
    let (send_stop, recv_stop) = mpsc::channel();
    let stop_worker = thread::spawn(move || send_stop.send(reply(stop, true)).unwrap());
    let early_stop = recv_stop.recv_timeout(Duration::from_secs(5));
    let input_still_waiting = !pending_input.is_finished();
    let while_held = world.runtime.store.read_run(&run).unwrap();
    HOLD.store(false, Ordering::SeqCst);
    for request in held {
        assert_eq!(request.join().unwrap(), 200);
    }
    stop_worker.join().unwrap();
    let input_result = pending_input.join().unwrap();
    let stop = early_stop.expect("Stop waited for the ordinary reads to release their permits");
    assert_eq!(stop.status, 200, "{}", stop.body);
    assert_eq!(stop.body["state"]["status"], "cancelled", "{}", stop.body);
    assert!(input_still_waiting, "ordinary input borrowed the Stop lane");
    let ordered_stop: Vec<_> = while_held
        .iter()
        .filter_map(|event| {
            let kind = event["kind"].as_str()?;
            matches!(kind, "run.cancel.requested" | "run.cancelled").then_some(kind)
        })
        .collect();
    assert_eq!(ordered_stop, ["run.cancel.requested", "run.cancelled"]);
    assert_eq!(
        input_result.body["ok"], false,
        "late input was admitted: {}", input_result.body
    );
    let _ = reply(
        world.connect("POST", &format!("{RUNS}/{run}/run"), b"{}"),
        true,
    );
    let events = world.runtime.store.read_run(&run).unwrap();
    let count = |kind: &str| events.iter().filter(|event| event["kind"] == kind).count();
    let (tool_requests, tool_starts) = (count("tool.requested"), count("tool.started"));
    assert_eq!((tool_requests, tool_starts), (0, 0));
    println!(
        "ordinary_reads_held={MAX_BLOCKING_CALLS} stop_before_release={ordered_stop:?} tool_requests={tool_requests} tool_starts={tool_starts}"
    );
}

#[path = "agents_private_tick_tests.rs"]
mod private_tick;

struct Reply {
    status: u16,
    body: Value,
}

fn reply(mut stream: TcpStream, json: bool) -> Reply {
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).unwrap();
    let at = bytes
        .windows(4)
        .position(|bytes| bytes == b"\r\n\r\n")
        .expect("HTTP headers");
    let head = std::str::from_utf8(&bytes[..at]).unwrap();
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    // These routes have complete native bodies, so Hyper emits Content-Length.
    assert!(
        !head.to_ascii_lowercase().contains("transfer-encoding:"),
        "{head}"
    );
    Reply {
        status,
        body: if json {
            serde_json::from_slice(&bytes[at + 4..]).unwrap()
        } else {
            Value::Null
        },
    }
}

#[test]
fn real_native_agent_start_waits_for_a_full_native_pool() {
    // Native composition binds process-wide production seams once. Keep this
    // test valid when run alongside the other lib tests, which bind their own.
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env(CHILD, "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "isolated real-start test failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            String::from_utf8_lossy(&output.stdout).contains("running 1 test"),
            "isolated test filter must execute the behavioral test: {}",
            String::from_utf8_lossy(&output.stdout)
        );
        return;
    }
    let world = World::new();
    let baseline = world.assert_admitted(
        &reply(world.start("before-pressure"), true),
        "before-pressure",
    );
    ENTERED.store(0, Ordering::SeqCst);
    HOLD.store(true, Ordering::SeqCst);
    let _release_on_panic = Release;
    let held: Vec<_> = (0..MAX_BLOCKING_CALLS)
        .map(|_| {
            let stream = world.connect("GET", VISUAL, &[]);
            thread::spawn(move || reply(stream, false).status)
        })
        .collect();
    let deadline = Instant::now() + Duration::from_secs(5);
    while ENTERED.load(Ordering::SeqCst) != MAX_BLOCKING_CALLS {
        assert!(
            Instant::now() < deadline,
            "production native pool did not fill"
        );
        thread::sleep(Duration::from_millis(2));
    }

    let pending = world.start("during-pressure");
    let queued = thread::spawn(move || reply(pending, true));
    thread::sleep(Duration::from_millis(150));
    let answered_while_full = queued.is_finished();
    HOLD.store(false, Ordering::SeqCst);
    let response = queued.join().unwrap();
    for request in held {
        assert_eq!(request.join().unwrap(), 200);
    }
    assert!(
        !answered_while_full,
        "start must wait for native capacity; premature response: {} {}",
        response.status, response.body
    );
    let pressured = world.assert_admitted(&response, "during-pressure");
    assert_ne!(baseline, pressured);
    assert_eq!(
        world
            .ingress
            .native_routes()
            .unwrap()
            .relays
            .count("native_busy"),
        0
    );
    assert!(
        matches!(world.upstream.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
        "real agent start contacted the retired backend"
    );
}
