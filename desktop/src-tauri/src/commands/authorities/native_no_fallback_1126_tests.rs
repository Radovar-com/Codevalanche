//! Production registration must never select the retired origin for native payloads.
use super::*;
use serde_json::json;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

struct Trap {
    origin: String,
    calls: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Trap {
    fn new(native: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let observed = calls.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let thread = std::thread::spawn(move || while !stopped.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                    let mut bytes = [0; 8192];
                    let count = socket.read(&mut bytes).unwrap_or(0);
                    if count > 0 { observed.fetch_add(1, Ordering::SeqCst); }
                    let body = if native { r#"{"ok":true,"source":"native-fixture"}"# } else { r#"{"ok":false}"# };
                    let status = if native { "200 OK" } else { "503 Service Unavailable" };
                    let _ = write!(socket, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(2)),
                Err(_) => break,
            }
        });
        Self { origin, calls, stop, thread: Some(thread) }
    }
}
impl Drop for Trap {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() { thread.join().unwrap(); }
    }
}

fn isolated(name: &str, flag: &str, run: impl FnOnce()) {
    if std::env::var("CV1126_REGISTRATION_CASE").ok().as_deref() == Some(name) {
        run();
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", name.split_once("::").unwrap().1, "--test-threads=1"])
        .env("CV1126_REGISTRATION_CASE", name)
        .env(crate::native_route_extensions::connections_runtime::FLAG, flag)
        .output().unwrap();
    assert!(output.status.success(), "isolated registration regression failed:\n{}\n{}",
        String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    assert!(String::from_utf8_lossy(&output.stdout).contains("running 1 test"), "the child must execute this exact regression");
}

#[test]
fn v1126_native_publication_without_feature_flag_never_uses_legacy_http() {
    isolated(concat!(module_path!(), "::v1126_native_publication_without_feature_flag_never_uses_legacy_http"), "0", || {
        let root = tempfile::tempdir().unwrap();
        let legacy = Trap::new(false);
        let mut config = tests::headless_config(root.path().to_path_buf());
        assert!(config.node_executable.is_none());
        config.sidecar_origin = legacy.origin.clone();
        let registered = register_all(&HostAuthorities::default(), config);
        let published = registered.security.republish_connections();
        registered.shutdown();
        assert_eq!(legacy.calls.load(Ordering::SeqCst), 0, "a missing native feature flag sent publication to retired Node");
        assert!(published, "the empty native snapshot must be confirmed by the in-process authority");
    });
}

#[test]
fn v1126_native_idle_without_agent_runtime_uses_the_proxy_not_retired_origin() {
    isolated(concat!(module_path!(), "::v1126_native_idle_without_agent_runtime_uses_the_proxy_not_retired_origin"), "1", || {
        let root = tempfile::tempdir().unwrap();
        let native = Trap::new(true);
        let legacy = Trap::new(false);
        let mut config = tests::headless_config(root.path().to_path_buf());
        assert!(!crate::native_composition::agents::runtime_composed());
        config.proxy_origin = native.origin.clone();
        config.sidecar_origin = legacy.origin.clone();
        let registered = register_all(&HostAuthorities::default(), config);
        let idle = registered.backend_lifecycle.observe_update_idle();
        registered.shutdown();
        assert_eq!(legacy.calls.load(Ordering::SeqCst), 0, "missing agent runtime selected retired Node for the update census");
        assert_eq!(idle.unwrap()["source"], "native-fixture");
        assert_eq!(native.calls.load(Ordering::SeqCst), 1);
    });
}

/// RV1 N1 (TR-13): the shipped payload has no Node. Registration then
/// publishes the empty connections snapshot to the shell's own authority, in
/// process, and the update handoff's idle census crosses only the native
/// proxy origin; the retired sidecar origin sees nothing at all.
#[test]
fn n10_tr13_registration_without_node_publishes_in_process_and_reads_the_census_through_the_proxy() {
    isolated(concat!(module_path!(), "::n10_tr13_registration_without_node_publishes_in_process_and_reads_the_census_through_the_proxy"), "1", || {
        use super::update_handoff::fixtures::{manifest_for, write_verifier};
        let root = tempfile::tempdir().unwrap();
        let native_dir = root.path().join("native");
        std::fs::create_dir_all(&native_dir).unwrap();
        let verifier = b"MZ registration verifier fixture\n";
        write_verifier(&native_dir, verifier, Some(manifest_for(verifier)));
        let mut config = tests::headless_config(root.path().join("profile"));
        assert!(config.node_executable.is_none(), "the shipped payload runs without Node");
        config.packaged_native_dir = Some(native_dir);
        config.update_verifier_sha256 = Some(super::update_handoff::fixtures::sha256_hex(verifier));
        config.update_trusted_signer_pins = Some(
            super::update_handoff::TrustedSignerPins::new("a".repeat(64), "b".repeat(64)).unwrap(),
        );
        let legacy = Trap::new(false);
        config.sidecar_origin = legacy.origin.clone();

        // The native proxy origin answers the census; anything else it sees is counted.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        config.proxy_origin = format!("http://{}", listener.local_addr().unwrap());
        let (idle_reads, other_reads) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let stop = Arc::new(AtomicBool::new(false));
        let proxy = {
            let (idle_reads, other_reads, stop) = (idle_reads.clone(), other_reads.clone(), stop.clone());
            std::thread::spawn(move || while !stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut socket, _)) => {
                        socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                        let mut request = Vec::new();
                        let mut byte = [0];
                        while !request.ends_with(b"\r\n\r\n") && request.len() <= 8192 && socket.read_exact(&mut byte).is_ok() {
                            request.push(byte[0]);
                        }
                        let request = String::from_utf8_lossy(&request).to_ascii_lowercase();
                        let (status, body) = if request.starts_with("get /api/codevalanche-desktop/update/idle http/1.1\r\n") {
                            assert!(!request.contains("cookie:") && !request.contains("origin:"), "browser headers reached the census");
                            idle_reads.fetch_add(1, Ordering::SeqCst);
                            ("200 OK", json!({"schema":"codevalanche.update-idle@1","status":"idle","liveWorkers":0,
                                "unknownWorkers":0,"runnableQueues":0,"pausedQueues":0,"unknownSources":0}).to_string())
                        } else {
                            other_reads.fetch_add(1, Ordering::SeqCst);
                            ("404 Not Found", r#"{"ok":false,"error":"route_not_found"}"#.to_owned())
                        };
                        let _ = write!(socket, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(2)),
                    Err(_) => break,
                }
            })
        };

        let shared = codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared();
        assert!(!shared.has_native_snapshot(), "this process starts with a cold authority");
        let authorities = HostAuthorities::default();
        let registered = register_all(&authorities, config);
        // The startup publication runs on its own thread and lands in process.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !shared.has_native_snapshot() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(shared.has_native_snapshot(), "registration without Node never published to the in-process authority");

        let update = authorities.get(HostGroup::Update).unwrap();
        assert_eq!(update("updates.openStagedInstaller", &json!({"version":"0.2.0"}))["error"],
            "update_activity_unavailable", "missing renderer coverage stays unknown");
        let power = authorities.get(HostGroup::Power).unwrap();
        assert_eq!(power("power.publishActivity", &json!({"claims":[]}))["ok"], true);
        let answer = update("updates.openStagedInstaller", &json!({"version":"0.2.0"}));
        registered.shutdown();
        stop.store(true, Ordering::SeqCst);
        proxy.join().unwrap();
        assert_eq!(answer["error"], json!(super::update_handoff::STAGED_METADATA_MISSING));
        assert_eq!(idle_reads.load(Ordering::SeqCst), 2, "both census reads (pre-cut and final) cross the native proxy");
        assert_eq!(other_reads.load(Ordering::SeqCst), 0, "only the census reaches the proxy origin here");
        assert_eq!(legacy.calls.load(Ordering::SeqCst), 0, "registration without Node reached the retired sidecar origin");
    });
}
