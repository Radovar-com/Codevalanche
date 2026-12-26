mod current_session_tests {
    include!("../mobile_bridge_current_session_tests.rs");
}
mod feature_gate_tests {
    include!("../mobile_bridge_feature_gate_tests.rs");
}

#[path = "tests/activation.rs"]
mod activation;
#[path = "tests/transport.rs"]
mod transport;
#[path = "tests/shutdown_races.rs"]
mod shutdown_races;
#[path = "tests/in_process.rs"]
mod in_process;
#[path = "tests/local_pc_state.rs"]
mod local_pc_state;

use activation::*;
#[test]
fn a_wrong_bridge_reply_id_is_a_protocol_failure_not_retained_backlog() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("wrong_reply.rs");
    let executable = root.path().join(if cfg!(windows) {
        "wrong_reply.exe"
    } else {
        "wrong_reply"
    });
    std::fs::write(
        &source,
        r#"
            use std::io::{BufRead,Write};
            fn main() {
                std::io::stdin().lock().lines().next().unwrap().unwrap();
                println!("{{\"id\":99,\"result\":{{\"ok\":true}}}}");
                std::io::stdout().flush().unwrap();
            }
        "#,
    )
    .unwrap();
    assert!(std::process::Command::new("rustc")
        .arg(source)
        .arg("-o")
        .arg(&executable)
        .status()
        .unwrap()
        .success());
    let mut host = super::HostProcess::spawn(&executable, &[]).unwrap();
    assert_eq!(
        super::call(
            &mut host,
            1,
            "getState",
            serde_json::json!({}),
            std::time::Duration::from_secs(1)
        ),
        Err(super::HostProcessError::FrameInvalid)
    );
    host.shutdown();
}
use super::*;

/// F-1 (WORKER2-ACCEPTANCE-E2E-20260903.md). Six boots of an isolated
/// profile reported `mobile.ready: degraded` and the timeline did not say
/// why. The cause was `port_in_use` -- the owner's own installed
/// Codevalanche was holding 7788 -- and the fact a reader has to act on,
/// WHICH PORT, was exactly the one the event omitted.
#[test]
fn every_bring_up_failure_names_the_port_and_what_to_do() {
    let advice = describe_bridge_bring_up_failure("port_in_use", 7788);
    assert!(advice.contains("7788"), "{advice}");
    assert!(advice.contains("CODEVALANCHE_BRIDGE_PORT"), "{advice}");
    assert!(advice.contains("second Codevalanche"), "{advice}");

    // Every code `classify_start_answer` can produce, plus the two
    // `bring_up` returns before it, has a sentence -- and an unrecognized
    // code still names the port rather than reading as an empty reason.
    for code in [
        "port_in_use",
        "bridge_module_missing",
        "invalid_configuration",
        "registry_unreadable",
        "remote_relay_unavailable",
        "unknown",
        "something_nobody_has_written_yet",
    ] {
        let sentence = describe_bridge_bring_up_failure(code, 7788);
        assert!(!sentence.is_empty(), "{code}");
        assert!(
            sentence.ends_with('.'),
            "a reason is a sentence, not a code: {code} -> {sentence}"
        );
    }
    assert!(describe_bridge_bring_up_failure("unknown", 7788).contains("7788"));
}

/// Audit B, D12. Only the boot-restore attempt wrote anything; an explicit
/// enable that failed left main.log silent, while the Connections card
/// (`settings.connections.error.unknown`) told the user to look for
/// "mobile bridge start failed" — a line nothing wrote.
#[test]
fn an_explicit_enable_logs_its_outcome_with_the_port_and_reason() {
    let started = describe_bridge_start_log(StartOrigin::Enable, Ok(()), 7788)
        .expect("an enable that started is logged");
    assert!(!started.warn);
    assert_eq!(started.message, "mobile bridge started");
    assert_eq!(started.details["origin"], json!("enable"));
    assert_eq!(started.details["port"], json!(7788));

    let failed = describe_bridge_start_log(
        StartOrigin::Enable,
        Err(("port_in_use", Some("EADDRINUSE"))),
        7788,
    )
    .expect("an enable that failed is logged");
    assert!(failed.warn);
    assert_eq!(failed.message, "mobile bridge start failed");
    assert_eq!(failed.details["code"], json!("port_in_use"));
    assert_eq!(failed.details["detail"], json!("EADDRINUSE"));
    assert!(failed.details["reason"]
        .as_str()
        .is_some_and(|reason| reason.contains("7788")));
    // The settings copy now directs the person to restart/contact support;
    // logging remains independently useful even when no UI quotes its text.

    // A supervisor recovery is news; its failures are the rate-limited
    // "did not bind" lines already, and boot has its own timeline event.
    let recovered = describe_bridge_start_log(StartOrigin::Supervisor, Ok(()), 7788)
        .expect("a recovery is logged");
    assert_eq!(recovered.details["origin"], json!("retry"));
    assert_eq!(
        describe_bridge_start_log(StartOrigin::Supervisor, Err(("unknown", None)), 7788),
        None
    );
    assert_eq!(
        describe_bridge_start_log(StartOrigin::BootRestore, Ok(()), 7788),
        None
    );
    assert_eq!(
        describe_bridge_start_log(StartOrigin::BootRestore, Err(("unknown", None)), 7788),
        None
    );
}

/// The retry loop is right to keep trying a busy port -- a freed port must
/// be picked up without a relaunch -- but the acceptance profile collected
/// an identical "did not bind" line every 15-30 seconds for the whole
/// session. A change is news; the 35th repetition of a permanent condition
/// is not.
#[test]
fn a_permanently_busy_port_is_logged_on_change_and_then_rationed() {
    let mut filter = BridgeBindFailureLog::default();
    assert_eq!(
        filter.observe("port_in_use"),
        Some(0),
        "the first is always news"
    );
    for repeat in 1..BRIDGE_BIND_FAILURE_LOG_EVERY {
        assert_eq!(filter.observe("port_in_use"), None, "repeat {repeat}");
    }
    assert_eq!(
        filter.observe("port_in_use"),
        Some(BRIDGE_BIND_FAILURE_LOG_EVERY),
        "a long-running failure still says so, with its count"
    );

    // A DIFFERENT failure is never suppressed, and resets the ration.
    assert_eq!(filter.observe("registry_unreadable"), Some(0));
    assert_eq!(filter.observe("registry_unreadable"), None);
    assert_eq!(filter.observe("port_in_use"), Some(0));
}

#[test]
fn the_repeat_filter_fails_open_rather_than_silencing_a_first_failure() {
    // The process-wide entry point must log an unseen code, whatever the
    // static's prior state: dropping a failure is the one outcome worse
    // than logging it twice.
    let code = "a_code_only_this_test_uses";
    assert_eq!(observe_bridge_bind_failure(code), Some(0));
    assert_eq!(observe_bridge_bind_failure(code), None);
}

fn test_app_root() -> PathBuf {
    dunce::canonicalize(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")).expect("app root")
}

/// Keep the hook handshakes bounded: a missing satellite or an early
/// startup refusal must fail the test instead of hanging the entire suite.
struct TestGate {
    state: Mutex<(usize, u64)>,
    changed: std::sync::Condvar,
}

impl TestGate {
    fn new() -> Self {
        Self { state: Mutex::new((0, 0)), changed: std::sync::Condvar::new() }
    }

    fn wait(&self) {
        let mut state = self.state.lock().expect("test gate");
        let generation = state.1;
        state.0 += 1;
        if state.0 == 2 {
            state.0 = 0;
            state.1 += 1;
            self.changed.notify_all();
            return;
        }
        let (state, _) = self.changed.wait_timeout_while(
            state, Duration::from_secs(10), |state| state.1 == generation,
        ).expect("test gate");
        assert_ne!(state.1, generation, "fixture hook did not arrive within ten seconds");
    }
}

fn test_tls_host(app_root: &Path) -> PathBuf {
    // A shared CARGO_TARGET_DIR puts sibling satellite binaries in the profile
    // folder above this test, which Cargo 1.100 moved from deps to build/<crate>/<hash>/out.
    let sibling = std::env::current_exe().ok().and_then(|exe| {
        exe.ancestors().skip(1).map(|dir| dir.join(tls_host_executable_name())).find(|host| host.is_file())
    });
    sibling.or_else(|| resolve_tls_host(None, Some(app_root)))
        .expect("build codevalanche-bridge-tls-host in the shell's CARGO_TARGET_DIR before TLS tests")
}

fn test_node_executable() -> PathBuf {
    #[cfg(windows)]
    let output = std::process::Command::new("where.exe")
        .arg("node")
        .output()
        .expect("where node");
    #[cfg(unix)]
    let output = std::process::Command::new("which")
        .arg("node")
        .output()
        .expect("which node");
    assert!(output.status.success(), "node is required for bridge tests");
    PathBuf::from(
        String::from_utf8(output.stdout)
            .expect("node path utf8")
            .lines()
            .next()
            .expect("node path"),
    )
}

impl MobileBridgeAuthorityImpl {
    /// The host in custody, if any: the in-process host has no PID, so the
    /// lifecycle tests ask for its custody lease instead.
    fn host_lease(&self) -> Option<ActiveHostLease> {
        self.core
            .active_host
            .lock()
            .ok()
            .and_then(|active| active.current_lease())
    }
}

/// The shell's own Rust bridge host (LAN only), started on a free loopback port.
fn ready_bridge_host(directory: &Path) -> Box<dyn InProcessBridgeHost> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("reserve port");
    let port = listener.local_addr().expect("address").port();
    drop(listener);
    let mut host = rust_host::rust_bridge_factory_lan_only()().expect("bridge host");
    let started = host
        .call(
            "start",
            json!({
                "target": "http://127.0.0.1:1",
                "launchToken": "test",
                "registryPath": directory.join("devices.json").to_string_lossy(),
                "port": port,
            }),
            Duration::from_secs(10),
        )
        .expect("start response");
    assert_eq!(started["status"], json!("ready"), "{started}");
    host
}

/// In-process hosts that answer `start` with `ready` and everything else with
/// `ok`, except ONE method, which blocks until the host is killed (then fails as
/// a dead pipe did). Every host the factory builds shares these flags.
struct BlockingFakeHosts {
    method: &'static str,
    entered: Arc<AtomicBool>,
    killed: Arc<AtomicBool>,
    builds: Arc<AtomicU64>,
}

struct BlockingFakeHost {
    method: &'static str,
    entered: Arc<AtomicBool>,
    killed: Arc<AtomicBool>,
}

impl BlockingFakeHosts {
    fn blocking_on(method: &'static str) -> Self {
        Self {
            method,
            entered: Arc::new(AtomicBool::new(false)),
            killed: Arc::new(AtomicBool::new(false)),
            builds: Arc::new(AtomicU64::new(0)),
        }
    }

    fn factory(&self) -> InProcessBridgeFactory {
        let (method, entered, killed, builds) = (
            self.method,
            Arc::clone(&self.entered),
            Arc::clone(&self.killed),
            Arc::clone(&self.builds),
        );
        Arc::new(move || {
            builds.fetch_add(1, Ordering::SeqCst);
            killed.store(false, Ordering::SeqCst);
            Ok(Box::new(BlockingFakeHost {
                method,
                entered: Arc::clone(&entered),
                killed: Arc::clone(&killed),
            }) as Box<dyn InProcessBridgeHost>)
        })
    }
}

impl InProcessBridgeHost for BlockingFakeHost {
    fn call(&mut self, method: &str, _params: Value, _timeout: Duration) -> Result<Value, HostProcessError> {
        if method == self.method {
            self.entered.store(true, Ordering::SeqCst);
            while !self.killed.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(5));
            }
            return Err(HostProcessError::Exited);
        }
        if self.killed.load(Ordering::SeqCst) {
            return Err(HostProcessError::Exited);
        }
        Ok(if method == "start" { json!({ "status": "ready" }) } else { json!({ "ok": true }) })
    }

    fn kill_switch(&self) -> Arc<dyn Fn() + Send + Sync> {
        let killed = Arc::clone(&self.killed);
        Arc::new(move || killed.store(true, Ordering::SeqCst))
    }

    fn shutdown(&mut self) {
        self.killed.store(true, Ordering::SeqCst);
    }

    fn has_exited(&self) -> bool {
        self.killed.load(Ordering::SeqCst)
    }
}

/// A child that blocks reading stdin and exits on the first line or on EOF:
/// a generic supervised process for the custody tests (no Node needed).
fn line_reading_process() -> (PathBuf, Vec<String>) {
    #[cfg(windows)]
    {
        let command = PathBuf::from(std::env::var_os("ComSpec").expect("ComSpec"));
        (command, vec!["/D".to_owned(), "/Q".to_owned(), "/C".to_owned(), "set /p first=".to_owned()])
    }
    #[cfg(unix)]
    {
        (PathBuf::from("/bin/sh"), vec!["-c".to_owned(), "IFS= read -r first".to_owned()])
    }
}

#[cfg(windows)]
fn process_exists_for_test(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: the PID is passed by value; null handles are rejected, the
    // output code is writable and the acquired handle is closed exactly once.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0u32;
        let active = GetExitCodeProcess(handle, &mut code) != 0 && code == STILL_ACTIVE as u32;
        CloseHandle(handle);
        active
    }
}

#[cfg(unix)]
fn process_exists_for_test(pid: u32) -> bool {
    // SAFETY: signal zero only queries the by-value PID and accesses no memory.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

fn shutdown_during_spawn_hook(
    authority: &Arc<MobileBridgeAuthorityImpl>,
    reached: &Arc<TestGate>,
    release: &Arc<TestGate>,
) {
    reached.wait();
    let shutdown_authority = Arc::clone(authority);
    let (done_sender, done_receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        shutdown_authority.shutdown();
        let _ = done_sender.send(());
    });
    let deadline = Instant::now() + Duration::from_secs(2);
    while !authority.core.stopping.load(Ordering::SeqCst) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        authority.core.stopping.load(Ordering::SeqCst),
        "shutdown did not linearize"
    );
    release.wait();
    done_receiver
        .recv_timeout(Duration::from_secs(2))
        .expect("shutdown did not return after spawn gate released");
    authority.shutdown();
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["errorDetail"], json!("shell_stopping"));
}

fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("reserve port");
    listener.local_addr().expect("reserved address").port()
}

/// An authority wired to a throwaway profile and a reserved port.
///
/// `access_enabled` is TRUE here for the tests that exercise the transport:
/// they are about what happens once the owner has said yes, and the inert
/// path has its own tests that go through the real `enable`.
fn authority_for_test(config: MobileBridgeConfig, port: u16) -> MobileBridgeAuthorityImpl {
    let settings_path = preferences_path(&config.user_data_path);
    MobileBridgeAuthorityImpl {
        core: Arc::new(BridgeCore {
            slot: Mutex::new(Slot::Starting),
            bound_host: Mutex::new("127.0.0.1"),
            config: Arc::new(config),
            active_host: Mutex::new(ActiveHostRegistry::default()),
            spawn_gate: Mutex::new(()),
            stopping: Arc::new(AtomicBool::new(false)),
            access_enabled: AtomicBool::new(true),
            start_generation: Arc::new(AtomicU64::new(1)),
            restart_after: Mutex::new(None),
            supervisor_running: AtomicBool::new(false),
            temporary_activation: Mutex::new(None),
            temporary_window_ms: AtomicU64::new(TEMPORARY_ACTIVATION_WINDOW_MS),
            account_principal: Mutex::new(None),
            settings_path,
            port,
            suspended_by_feature_gate: AtomicBool::new(false),
        }),
        next_id: AtomicI64::new(1),
        after_call_hook: Mutex::new(None),
        after_stop_publication_hook: Mutex::new(None),
    }
}

fn started_authority_for_test(config: MobileBridgeConfig) -> (MobileBridgeAuthorityImpl, u16) {
    let port = free_port();
    let authority = authority_for_test(config, port);
    let lease = authority.core.open_attempt();
    spawn_start(&authority.core, StartOrigin::BootRestore, lease);
    (authority, port)
}

#[test]
fn a_pin_is_accepted_only_in_the_shape_both_phone_platforms_compare() {
    // 43 payload characters and the padding byte: SHA-256 in standard
    // base64. base64url would parse here and then never match the digest the
    // iOS and Android comparators compute.
    let valid = format!("{}=", "A".repeat(43));
    assert!(is_spki_pin(&valid));
    assert!(!is_spki_pin(&"A".repeat(44)));
    assert!(!is_spki_pin(&format!("{}=", "-".repeat(43))));
    assert!(!is_spki_pin(&format!("{}=", "_".repeat(43))));
    assert!(!is_spki_pin(""));
}

#[test]
fn every_contract_path_maps_to_a_host_method_and_nothing_else_does() {
    // `enable` and `disable` are the two exceptions, and deliberately so:
    // they are the authority's OWN lifecycle, answered before any host
    // exists. Forwarding them would mean asking a process that is not
    // running whether it may be started.
    for path in ["mobileBridge.enable", "mobileBridge.disable"] {
        assert!(
            frame_for(path, &Value::Null).is_none(),
            "{path} was forwarded to the host"
        );
    }
    for path in crate::commands::mobile_bridge::PATHS
        .iter()
        .filter(|path| !matches!(**path, "mobileBridge.enable" | "mobileBridge.disable"))
    {
        assert!(
            frame_for(path, &Value::Null).is_some(),
            "{path} has no host method"
        );
    }
    assert!(frame_for("mobileBridge.stop", &Value::Null).is_none());
    assert!(frame_for("pty.start", &Value::Null).is_none());
}

#[test]
fn a_null_request_becomes_an_object_the_host_can_read() {
    // The bridge JS sends `null` for no-argument calls, and the adapter's
    // `empty_request` accepts exactly that. The host reads `params?.limit`,
    // so a null must not reach it as null.
    let (method, params) = frame_for("mobileBridge.getState", &Value::Null).expect("mapped");
    assert_eq!(method, "getState");
    assert!(params.is_object());
}

/// An authority with no host behind it: every offline path is reachable
/// from here, and nothing spawns.
fn headless_authority() -> MobileBridgeAuthorityImpl {
    authority_for_test(
        MobileBridgeConfig {
            mode: BridgeMode::Phone,
            user_data_path: PathBuf::from("."),
            sidecar_origin: "http://127.0.0.1:0".to_owned(),
            launch_token: "test".to_owned(),
            session_secret: None,
            tls_host: None,
            tls_spawn_hook: None,
            tls_result_hook: None,
            tls_before_spawn_hook: None,
            tls_after_spawn_hook: None,
            in_process_host: None,
        },
        DEFAULT_BRIDGE_PORT,
    )
}

/// A config pointing at a throwaway profile with the REAL Rust bridge host
/// (LAN only), so `enable` genuinely binds and `disable` genuinely stops it.
fn profile_config(profile: &Path) -> MobileBridgeConfig {
    MobileBridgeConfig {
        mode: BridgeMode::for_profile(profile),
        user_data_path: profile.to_path_buf(),
        sidecar_origin: "http://127.0.0.1:1".to_owned(),
        launch_token: "test".to_owned(),
        session_secret: None,
        tls_host: None,
        tls_spawn_hook: None,
        tls_result_hook: None,
        tls_before_spawn_hook: None,
        tls_after_spawn_hook: None,
        in_process_host: Some(rust_host::rust_bridge_factory_lan_only()),
    }
}

/// The checkout root (the test harness scripts live under it).
fn repository_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("repository root")
        .to_path_buf()
}

fn inert_authority(profile: &Path) -> MobileBridgeAuthorityImpl {
    let authority = authority_for_test(profile_config(profile), free_port());
    // `authority_for_test` hands the transport tests a slot that is already
    // starting; the lifecycle tests want the state a fresh install is in.
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);
    authority
}

fn wait_for_ready(authority: &MobileBridgeAuthorityImpl) -> Value {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let state = authority.invoke("mobileBridge.getState", &Value::Null);
        if state["status"] == json!("ready") || Instant::now() > deadline {
            return state;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

