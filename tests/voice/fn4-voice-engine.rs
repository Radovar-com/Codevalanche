use codevalanche_conversations::{
    voice::{
        catalog,
        engine::{models::ModelStore, EngineHost},
        VoiceConfig,
    },
    Context, ProjectsContext,
};
use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
fn owned() -> PathBuf {
    for key in ["CARGO_TARGET_DIR", "FN4_TEST_ROOT", "FN4_NODE_EXECUTABLE"] {
        assert!(
            std::env::var_os(key).is_some(),
            "{key} is required for FN4 voice tests"
        );
    }
    let base = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").unwrap())
        .canonicalize()
        .unwrap();
    let expected = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
        .join(".fn4-tools")
        .canonicalize()
        .unwrap();
    assert!(base.starts_with(expected));
    base
}
fn config(root: &Path) -> VoiceConfig {
    let mut cfg = VoiceConfig::for_profile(root.into(), root.join("unused-ort-library.dll"));
    #[cfg(windows)]
    for name in ["SystemRoot", "windir"] {
        if let Ok(value) = std::env::var(name) {
            cfg.engine_options
                .base_environment
                .insert(name.into(), value);
        }
    }
    cfg.clock = Arc::new(|| 1_793_232_000_000);
    cfg
}
fn context(root: &Path) -> Context {
    Context::new(ProjectsContext {
        storage_root: root.join("storage"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    })
}
#[test]
fn leases_expire_and_completion_resets_idle_clock() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let engine = EngineHost::new(Arc::new(config(temp.path())));
    let first = engine.lease_at("dictation", 10, 100);
    let second = engine.lease_at("prewarm", 10, 1000);
    assert_eq!(engine.lease_count(11), 2);
    first.release_at(20);
    first.release_at(21);
    assert_eq!(engine.lease_count(22), 1);
    assert_eq!(engine.lease_count(1011), 0);
    second.release_at(2000);
    assert_eq!(engine.last_activity_at(), Some(2000));
}

fn package(temp: &Path, model: &str) -> VoiceConfig {
    use sha2::{Digest, Sha256};
    let mut cfg = config(temp);
    let folder = temp.join("package");
    std::fs::create_dir_all(&folder).unwrap();
    let name = if cfg!(windows) {
        "whisper-server.exe"
    } else {
        "whisper-server"
    };
    let executable = folder.join(name);
    std::fs::copy(env!("CARGO_BIN_EXE_fn4-voice-engine-probe"), &executable).unwrap();
    let digest = format!("{:x}", Sha256::digest(std::fs::read(&executable).unwrap()));
    let manifest = folder.join("creator-whisper-server-package.json");
    std::fs::write(&manifest,serde_json::to_vec(&json!({"schema":"codevalanche.whisper-server.package@1","exeFile":name,"exeSha256":digest,"files":{name:digest}})).unwrap()).unwrap();
    cfg.whisper_package = Some(codevalanche_conversations::voice::WhisperPackage {
        executable,
        manifest,
    });
    cfg.engine_options.readiness_timeout_ms = 2000;
    cfg.engine_options.poll_ms = 10;
    cfg.engine_options.stop_timeout_ms = 1000;
    cfg.engine_options.logical_processors = 8;
    let store = ModelStore::new(cfg.model_root.clone(), cfg.variants.clone());
    let variant = &cfg.variants[0];
    let paths = store.paths(&variant.id).unwrap();
    std::fs::create_dir_all(&paths.model_dir).unwrap();
    std::fs::write(&paths.artifact_path, model.as_bytes()).unwrap();
    std::fs::write(&paths.receipt_path,serde_json::to_vec(&json!({"format":"codevalanche-voice-model-receipt/v1","modelId":variant.id,"repo":variant.repo,"file":variant.file,"sizeBytes":model.len(),"sha256":"a".repeat(64),"installedAt":"2026-10-29T00:00:00.000Z"})).unwrap()).unwrap();
    cfg
}
#[test]
fn real_owned_process_uses_private_fresh_key_and_stop_cannot_take_a_pid() {
    use codevalanche_conversations::voice::engine::Residency;
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let cfg = package(temp.path(), "model");
    let host = EngineHost::new(Arc::new(cfg));
    assert_eq!(host.process_count(), 0);
    let running = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
        Residency::Running(r) => r,
        _ => panic!("expected owned process"),
    };
    let private = running
        .base_url
        .split("/_k/")
        .nth(1)
        .unwrap()
        .split('/')
        .next()
        .unwrap();
    assert_eq!(private.len(), 43);
    assert!(!host
        .local_status(false)
        .unwrap()
        .to_string()
        .contains(private));
    let lease = host.lease();
    assert_eq!(host.stop(false).unwrap_err().code, "engine-busy");
    drop(lease);
    host.stop(false).unwrap();
    assert_eq!(
        codevalanche_projects::recovery::process_alive(running.pid),
        Some(false)
    );
    let next = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
        Residency::Running(r) => r,
        _ => panic!("expected owned process"),
    };
    assert_ne!(next.base_url, running.base_url);
    host.stop(false).unwrap();
    assert_eq!(
        codevalanche_projects::recovery::process_alive(next.pid),
        Some(false)
    );
}
#[test]
fn real_owned_process_startup_failure_timeout_and_public_bind_are_refused() {
    for mode in ["crash", "silent", "public"] {
        let temp = tempfile::tempdir_in(owned()).unwrap();
        let mut cfg = package(temp.path(), mode);
        cfg.engine_options.readiness_timeout_ms = if mode == "public" { 2000 } else { 250 };
        let host = EngineHost::new(Arc::new(cfg));
        let started = std::time::Instant::now();
        let error = host
            .ensure_running(None, &AtomicBool::new(false))
            .err()
            .expect("owned startup must be refused");
        assert_eq!(error.code, "engine-start-failed");
        match mode {
            "crash" => assert!(error.message.contains("synthetic engine startup failure")),
            "silent" => assert!(error.message.contains("did not become ready")),
            "public" => assert!(
                error.message.contains("not a loopback address"),
                "{}",
                error.message
            ),
            _ => unreachable!(),
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(3));
        assert_eq!(host.process_count(), 0);
        host.stop(true).unwrap();
    }
}
#[test]
fn real_packaged_hash_failure_is_read_only_and_never_spawns() {
    use codevalanche_conversations::voice::engine::Residency;
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let cfg = package(temp.path(), "model");
    std::fs::write(
        &cfg.whisper_package.as_ref().unwrap().executable,
        b"changed",
    )
    .unwrap();
    let host = EngineHost::new(Arc::new(cfg));
    assert!(matches!(host.inspect(None).unwrap(),Residency::Refused{code,..}if code=="no-binary"));
    assert_eq!(host.process_count(), 0);
}
#[test]
fn zero_idle_policy_never_unloads_a_real_owned_process() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let host = EngineHost::new(Arc::new(package(temp.path(), "model")));
    host.ensure_running(None, &AtomicBool::new(false)).unwrap();
    assert_eq!(host.process_count(), 1);
    assert_eq!(host.stop_if_idle(0, i64::MAX).unwrap(), "disabled");
    assert_eq!(host.process_count(), 1);
    host.stop(true).unwrap();
    assert_eq!(host.process_count(), 0);
}

struct Allow;
impl codevalanche_conversations::voice::VoiceAuthorization for Allow {
    fn authorize(&self, _: &Context, _: &str) -> codevalanche_conversations::Result<()> {
        Ok(())
    }
}
fn call(
    host: &EngineHost,
    ctx: &Context,
    body: &Value,
) -> codevalanche_conversations::http::Response {
    engine_request(host, ctx, body).unwrap()
}
fn engine_request(
    host: &EngineHost,
    ctx: &Context,
    body: &Value,
) -> codevalanche_conversations::Result<codevalanche_conversations::http::Response> {
    let query = std::collections::BTreeMap::new();
    let headers = std::collections::BTreeMap::new();
    let bytes = serde_json::to_vec(body).unwrap();
    let owners = codevalanche_conversations::voice::VoiceOwners {
        authorization: &Allow,
        cloud: None,
        dialogue: None,
    };
    host.handle(
        ctx,
        &codevalanche_conversations::http::Request {
            method: "POST",
            path: "/api/codevalanche-desktop/voice/engine",
            query: &query,
            headers: &headers,
            body: &bytes,
        },
        &AtomicBool::new(false),
        &owners,
    )
}
fn job(host: &EngineHost, id: &str) -> Option<Value> {
    host.local_status(false).unwrap()["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["modelId"] == id)
        .cloned()
}
fn wait_job(host: &EngineHost, id: &str, phase: &str) -> Value {
    let start = std::time::Instant::now();
    loop {
        if let Some(j) = job(host, id) {
            if j["phase"] == phase {
                return j;
            }
            if j["phase"] == "failed" && phase != "failed" {
                panic!("unexpected failed job: {j}")
            }
        }
        assert!(
            start.elapsed() < std::time::Duration::from_secs(10),
            "job phase {phase} did not arrive"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}
struct Origin {
    url: String,
    stop: Arc<AtomicBool>,
    requests: Arc<std::sync::Mutex<Vec<String>>>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Origin {
    fn new(bytes: Vec<u8>, truncate_first: bool, slow: bool) -> Self {
        Self::with_gate(bytes, truncate_first, slow, None)
    }
    fn blocked(bytes: Vec<u8>) -> (Self, Arc<AtomicBool>, Arc<AtomicBool>) {
        let entered = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        (
            Self::with_gate(
                bytes,
                false,
                false,
                Some((entered.clone(), release.clone())),
            ),
            entered,
            release,
        )
    }
    fn with_gate(
        bytes: Vec<u8>,
        truncate_first: bool,
        slow: bool,
        gate: Option<(Arc<AtomicBool>, Arc<AtomicBool>)>,
    ) -> Self {
        use std::{
            io::{Read, Write},
            sync::atomic::Ordering,
        };
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/model", listener.local_addr().unwrap());
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let done = stop.clone();
        let logs = requests.clone();
        let thread = std::thread::spawn(move || {
            let mut first = true;
            while !done.load(Ordering::Acquire) {
                let (mut socket, _) = match listener.accept() {
                    Ok(s) => s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(2));
                        continue;
                    }
                    Err(_) => break,
                };
                socket.set_nonblocking(false).unwrap();
                let _ = socket.set_read_timeout(Some(std::time::Duration::from_secs(2)));
                let _ = socket.set_write_timeout(Some(std::time::Duration::from_secs(2)));
                let mut raw = Vec::new();
                let mut buffer = [0u8; 2048];
                while !raw.windows(4).any(|b| b == b"\r\n\r\n") && raw.len() < 32768 {
                    let n = socket.read(&mut buffer).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buffer[..n]);
                }
                let headers = String::from_utf8_lossy(&raw);
                logs.lock().unwrap().push(headers.to_string());
                let start = headers
                    .lines()
                    .filter_map(|l| l.split_once(':'))
                    .find(|(k, _)| k.eq_ignore_ascii_case("range"))
                    .and_then(|(_, v)| v.trim().strip_prefix("bytes="))
                    .and_then(|v| v.split('-').next())
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(0);
                let status = if start > 0 {
                    "206 Partial Content"
                } else {
                    "200 OK"
                };
                let range = if start > 0 {
                    format!(
                        "Content-Range: bytes {}-{}/{}\r\n",
                        start,
                        bytes.len() - 1,
                        bytes.len()
                    )
                } else {
                    String::new()
                };
                let _=socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\n{range}Connection: close\r\n\r\n",bytes.len()-start).as_bytes());
                if headers.starts_with("HEAD ") {
                    continue;
                }
                let end = if first && truncate_first {
                    first = false;
                    bytes.len() / 4
                } else {
                    bytes.len()
                };
                for (index, chunk) in bytes[start..end].chunks(4096).enumerate() {
                    if socket.write_all(chunk).is_err() {
                        break;
                    }
                    if slow {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    if index == 0 {
                        if let Some((entered, release)) = &gate {
                            entered.store(true, Ordering::Release);
                            while !release.load(Ordering::Acquire) && !done.load(Ordering::Acquire)
                            {
                                std::thread::sleep(std::time::Duration::from_millis(2));
                            }
                        }
                    }
                }
            }
        });
        Self {
            url,
            stop,
            requests,
            thread: Some(thread),
        }
    }
}
impl Drop for Origin {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        if let Some(t) = self.thread.take() {
            t.join().unwrap();
        }
    }
}
fn install_config(temp: &Path, bytes: &[u8], url: &str) -> VoiceConfig {
    use sha2::{Digest, Sha256};
    let mut cfg = config(temp);
    let mut variant = catalog::models().remove(0);
    variant.id = "fixture-model".into();
    variant.file = "fixture.bin".into();
    variant.label = "Fixture".into();
    variant.size_bytes = bytes.len() as u64;
    variant.sha256 = Some(format!("{:x}", Sha256::digest(bytes)));
    cfg.engine_options
        .download_urls
        .insert(variant.id.clone(), url.into());
    cfg.variants = vec![variant];
    cfg
}
#[test]
fn voice_dispose_cancels_and_drains_blocked_install_before_late_publication_or_start() {
    use codevalanche_conversations::voice::{VoiceHost, VoiceOwners};
    use std::{
        collections::BTreeMap,
        sync::atomic::Ordering,
        time::{Duration, Instant},
    };

    let temp = tempfile::tempdir_in(owned()).unwrap();
    let bytes = b"model fixture data".repeat(16000);
    let (origin, entered, release) = Origin::blocked(bytes.clone());
    let mut cfg = install_config(temp.path(), &bytes, &origin.url);
    let packaged = package(&temp.path().join("package-only"), "model");
    cfg.whisper_package = packaged.whisper_package;
    cfg.engine_options.readiness_timeout_ms = 2000;
    cfg.engine_options.poll_ms = 10;
    cfg.engine_options.stop_timeout_ms = 1000;
    let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let captured = events.clone();
    cfg.engine_options.on_event = Some(Arc::new(move |event| {
        captured.lock().unwrap().push(event.clone())
    }));
    let id = cfg.variants[0].id.clone();
    let root = cfg.model_root.clone();
    let paths = ModelStore::new(root.clone(), cfg.variants.clone())
        .paths(&id)
        .unwrap();
    let host = VoiceHost::new(cfg).unwrap();
    let ctx = context(temp.path());
    let query = BTreeMap::new();
    let headers = BTreeMap::new();
    let body = serde_json::to_vec(&json!({"action":"install","modelId":id,"confirmationToken":"codevalanche-voice-model-download-confirmed"})).unwrap();
    let response = host
        .handle(
            &ctx,
            &codevalanche_conversations::http::Request {
                method: "POST",
                path: "/api/codevalanche-desktop/voice/engine",
                query: &query,
                headers: &headers,
                body: &body,
            },
            &AtomicBool::new(false),
            &VoiceOwners {
                authorization: &Allow,
                cloud: None,
                dialogue: None,
            },
        )
        .unwrap();
    assert_eq!(response.status, 200);
    let deadline = Instant::now() + Duration::from_secs(5);
    while !entered.load(Ordering::Acquire) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(2));
    }
    assert!(
        entered.load(Ordering::Acquire),
        "origin never reached the blocked transfer"
    );
    host.dispose().unwrap();
    let partial_remained_after_dispose = paths.staging_dir.exists();
    release.store(true, Ordering::Release);
    let deadline = Instant::now() + Duration::from_millis(1000);
    while !root.join("active.json").exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    let published = paths.model_dir.exists();
    let selected = root.join("active.json").exists();
    let child_started = events
        .lock()
        .unwrap()
        .iter()
        .any(|event| event["event"] == "codevalanche_voice_engine_path");
    // The baseline can create an owned child after the first dispose. Retire it
    // through the owner before reporting the regression, never by a raw PID.
    let deadline = Instant::now() + Duration::from_secs(3);
    while host.dispose().is_err() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        !published,
        "a detached install published a model after VoiceHost::dispose returned"
    );
    assert!(
        !selected,
        "a detached install selected a model after disposal"
    );
    assert!(
        !child_started,
        "a detached install started a child after disposal"
    );
    assert!(
        !partial_remained_after_dispose,
        "disposal did not drain cancellation cleanup"
    );
}
#[test]
fn terminal_engine_dispose_stops_its_owned_child_and_refuses_restart() {
    use codevalanche_conversations::voice::engine::Residency;
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let host = EngineHost::new(Arc::new(package(temp.path(), "model")));
    let running = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
        Residency::Running(r) => r,
        _ => panic!("owned process required"),
    };
    let lease = host.lease();
    assert_eq!(host.dispose().err().unwrap().code, "engine-busy");
    assert!(host.is_disposed());
    assert_eq!(
        codevalanche_projects::recovery::process_alive(running.pid),
        Some(true)
    );
    drop(lease);
    host.dispose().unwrap();
    host.dispose().unwrap();
    assert!(host.is_disposed());
    assert_eq!(host.process_count(), 0);
    assert_eq!(
        codevalanche_projects::recovery::process_alive(running.pid),
        Some(false)
    );
    assert_eq!(
        host.ensure_running(None, &AtomicBool::new(false))
            .err()
            .unwrap()
            .code,
        "native_host_stopped"
    );
    assert_eq!(
        engine_request(
            &host,
            &context(temp.path()),
            &json!({"action":"prewarm","modelId":"whisper-large-v3-turbo-q5"})
        )
        .err()
        .unwrap()
        .status,
        503
    );
}
#[test]
fn concurrent_terminal_disposals_both_observe_the_owned_child_exited() {
    use codevalanche_conversations::voice::engine::Residency;
    use std::sync::Barrier;
    let temp = tempfile::tempdir_in(owned()).unwrap();
    for index in 0..8 {
        let cfg = package(&temp.path().join(index.to_string()), "model");
        let gate = Arc::new(Barrier::new(2));
        let host = EngineHost::new(Arc::new(cfg));
        let pid = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
            Residency::Running(r) => r.pid,
            _ => panic!("owned process required"),
        };
        let (a, b) = (host.clone(), host.clone());
        let first_gate = gate.clone();
        let first = std::thread::spawn(move || {
            first_gate.wait();
            a.dispose().unwrap();
            codevalanche_projects::recovery::process_alive(pid)
        });
        let second = std::thread::spawn(move || {
            gate.wait();
            b.dispose().unwrap();
            codevalanche_projects::recovery::process_alive(pid)
        });
        let results = [first.join().unwrap(), second.join().unwrap()];
        assert_eq!(
            results,
            [Some(false), Some(false)],
            "disposal returned while another cleanup still owned the live child"
        );
    }
}
fn wait_disposed(host: &EngineHost) -> bool {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let observing = host.clone();
    std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !observing.is_disposed() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        let _ = tx.send(observing.is_disposed());
    });
    rx.recv_timeout(std::time::Duration::from_secs(3))
        .unwrap_or(false)
}
#[test]
fn terminal_dispose_drains_startup_admitted_before_a_blocked_clock_without_holding_mutex() {
    use std::{
        sync::{atomic::Ordering, mpsc},
        time::{Duration, Instant},
    };
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let mut cfg = package(temp.path(), "model");
    let first = AtomicBool::new(true);
    let entered = Arc::new(AtomicBool::new(false));
    let release = Arc::new(AtomicBool::new(false));
    let (a, b) = (entered.clone(), release.clone());
    cfg.clock = Arc::new(move || {
        if first.swap(false, Ordering::AcqRel) {
            a.store(true, Ordering::Release);
            while !b.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        1_793_232_000_000
    });
    let host = EngineHost::new(Arc::new(cfg));
    let starting = host.clone();
    let worker = std::thread::spawn(move || starting.ensure_running(None, &AtomicBool::new(false)));
    let deadline = Instant::now() + Duration::from_secs(3);
    while !entered.load(Ordering::Acquire) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(2));
    }
    if !entered.load(Ordering::Acquire) {
        release.store(true, Ordering::Release);
        panic!("startup did not reach clock gate");
    }
    let disposing = host.clone();
    let (done_tx, done_rx) = mpsc::sync_channel(1);
    let cleanup = std::thread::spawn(move || {
        done_tx.send(disposing.dispose()).unwrap();
    });
    let retired_before_release = wait_disposed(&host);
    let returned_before_drain = done_rx.try_recv().is_ok();
    release.store(true, Ordering::Release);
    let startup = worker.join().unwrap();
    if !returned_before_drain {
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap();
    }
    cleanup.join().unwrap();
    assert!(
        retired_before_release,
        "retirement could not enter while startup I/O was blocked"
    );
    assert!(
        !returned_before_drain,
        "dispose returned before its admitted startup drained"
    );
    assert_eq!(startup.err().unwrap().code, "native_host_stopped");
    assert_eq!(host.process_count(), 0);
}
#[test]
fn dispose_drains_installed_job_activation_and_fences_selection_after_ready() {
    use std::{
        sync::{
            atomic::{AtomicU32, Ordering},
            mpsc,
        },
        time::{Duration, Instant},
    };
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let bytes = b"model fixture".repeat(1000);
    let origin = Origin::new(bytes.clone(), false, false);
    let mut cfg = install_config(temp.path(), &bytes, &origin.url);
    cfg.whisper_package = package(&temp.path().join("package-only"), "model").whisper_package;
    cfg.engine_options.readiness_timeout_ms = 2000;
    cfg.engine_options.poll_ms = 10;
    cfg.engine_options.stop_timeout_ms = 1000;
    let ready = Arc::new(AtomicBool::new(false));
    let release = Arc::new(AtomicBool::new(false));
    let pid = Arc::new(AtomicU32::new(0));
    let (a, b, c) = (ready.clone(), release.clone(), pid.clone());
    cfg.engine_options.on_event = Some(Arc::new(move |event| {
        if event["event"] == "codevalanche_voice_engine_path" {
            c.store(event["pid"].as_u64().unwrap() as u32, Ordering::Release);
            a.store(true, Ordering::Release);
            while !b.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }));
    let root = cfg.model_root.clone();
    let id = cfg.variants[0].id.clone();
    let host = EngineHost::new(Arc::new(cfg));
    let installer = host.clone();
    let ctx = context(temp.path());
    let install = std::thread::spawn(move || {
        engine_request(
            &installer,
            &ctx,
            &json!({"action":"install","modelId":id,"confirmationToken":"codevalanche-voice-model-download-confirmed"}),
        )
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready.load(Ordering::Acquire) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(2));
    }
    if !ready.load(Ordering::Acquire) {
        release.store(true, Ordering::Release);
        let _ = install.join();
        host.dispose().unwrap();
        panic!("owned engine did not reach ready gate");
    }
    let disposing = host.clone();
    let (done_tx, done_rx) = mpsc::sync_channel(1);
    let cleanup = std::thread::spawn(move || {
        done_tx.send(disposing.dispose()).unwrap();
    });
    let retired = wait_disposed(&host);
    let returned_before_drain = done_rx.try_recv().is_ok();
    release.store(true, Ordering::Release);
    let response = install.join().unwrap();
    if let Err(error) = response {
        assert_eq!(error.code, "native_host_stopped");
    }
    if !returned_before_drain {
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap();
    }
    cleanup.join().unwrap();
    assert!(retired);
    assert!(
        !returned_before_drain,
        "disposal ignored activation because the download row already said installed"
    );
    assert!(
        !root.join("active.json").exists(),
        "activation selected a model after retirement"
    );
    assert_eq!(host.process_count(), 0);
    assert_eq!(
        codevalanche_projects::recovery::process_alive(pid.load(Ordering::Acquire)),
        Some(false)
    );
}
#[test]
fn native_truncation_preserves_partial_and_resume_uses_range_before_publication() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let bytes = b"model fixture data".repeat(16000);
    let origin = Origin::new(bytes.clone(), true, false);
    let cfg = install_config(temp.path(), &bytes, &origin.url);
    let id = cfg.variants[0].id.clone();
    let paths = ModelStore::new(cfg.model_root.clone(), cfg.variants.clone())
        .paths(&id)
        .unwrap();
    let host = EngineHost::new(Arc::new(cfg));
    let ctx = context(temp.path());
    let install = json!({"action":"install","modelId":id,"confirmationToken":"codevalanche-voice-model-download-confirmed"});
    assert_eq!(call(&host, &ctx, &install).status, 200);
    let failed = wait_job(&host, &id, "failed");
    assert!(failed["error"].as_str().unwrap().contains("declared size"));
    assert_eq!(failed["resumable"], true);
    assert!(!paths.model_dir.exists());
    assert_eq!(call(&host, &ctx, &install).status, 200);
    let started = std::time::Instant::now();
    loop {
        if let Some(j) = job(&host, &id) {
            if j["phase"] == "installed" {
                break;
            }
            if j["phase"] == "failed" {
                panic!(
                    "resume failed {j}; all requests {:?}",
                    origin.requests.lock().unwrap()
                );
            }
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(std::fs::read(paths.artifact_path).unwrap(), bytes);
    assert!(origin
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| r.to_ascii_lowercase().contains("range: bytes=")));
}
#[test]
fn native_cancel_removes_its_partial_and_dismisses_finished_strip() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let bytes = b"model fixture data".repeat(32000);
    let origin = Origin::new(bytes.clone(), false, true);
    let cfg = install_config(temp.path(), &bytes, &origin.url);
    let id = cfg.variants[0].id.clone();
    let paths = ModelStore::new(cfg.model_root.clone(), cfg.variants.clone())
        .paths(&id)
        .unwrap();
    let host = EngineHost::new(Arc::new(cfg));
    let ctx = context(temp.path());
    call(
        &host,
        &ctx,
        &json!({"action":"install","modelId":id,"confirmationToken":"codevalanche-voice-model-download-confirmed"}),
    );
    let start = std::time::Instant::now();
    loop {
        if job(&host, &id).is_some_and(|j| j["receivedBytes"].as_u64().unwrap_or(0) > 0) {
            break;
        }
        assert!(start.elapsed() < std::time::Duration::from_secs(4));
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(
        call(&host, &ctx, &json!({"action":"cancel","modelId":id})).status,
        200
    );
    let canceled = wait_job(&host, &id, "failed");
    assert_eq!(canceled["error"], "The Fixture download was canceled.");
    assert_eq!(canceled["receivedBytes"], 0);
    assert_eq!(canceled["resumable"], false);
    assert!(!paths.model_dir.exists());
    assert!(!paths.staging_dir.exists());
    call(&host, &ctx, &json!({"action":"cancel","modelId":id}));
    assert!(job(&host, &id).is_none());
}

#[test]
fn every_pinned_catalog_model_can_be_selected_and_removed_without_hiding_others() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let cfg = config(temp.path());
    let store = ModelStore::new(cfg.model_root.clone(), cfg.variants.clone());
    for variant in &cfg.variants {
        let paths = store.paths(&variant.id).unwrap();
        std::fs::create_dir_all(&paths.model_dir).unwrap();
        std::fs::write(&paths.artifact_path, b"model").unwrap();
        store.write_pretty(&format!("{}/model.json",variant.id),&json!({"format":"codevalanche-voice-model-receipt/v1","modelId":variant.id,"repo":variant.repo,"file":variant.file,"sizeBytes":5,"sha256":"a".repeat(64),"installedAt":"2026-10-29T00:00:00.000Z"})).unwrap();
    }
    assert_eq!(store.installed().unwrap().len(), 3);
    assert_eq!(
        store.selected().unwrap().as_deref(),
        Some("whisper-large-v3-turbo-q5")
    );
    let chosen = &cfg.variants[2].id;
    store.select(chosen, "2026-10-29T01:00:00.000Z").unwrap();
    assert_eq!(store.selected().unwrap().as_deref(), Some(chosen.as_str()));
    store.remove(chosen).unwrap();
    assert_eq!(store.installed().unwrap().len(), 2);
    assert_eq!(
        store.selected().unwrap().as_deref(),
        Some("whisper-large-v3-turbo-q5")
    );
    assert_eq!(
        store.remove("../outside").unwrap_err().code,
        "unknown-model"
    );
    assert!(store.receipt(&cfg.variants[0].id).unwrap().is_some());
}
#[test]
fn disk_space_and_digest_failures_never_publish_model_bytes() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let bytes = b"model fixture".repeat(100);
    let origin = Origin::new(bytes.clone(), false, false);
    let mut cfg = install_config(temp.path(), &bytes, &origin.url);
    cfg.engine_options.disk_free = Some(Arc::new(|_| Ok(0)));
    let id = cfg.variants[0].id.clone();
    let root = cfg.model_root.clone();
    let host = EngineHost::new(Arc::new(cfg));
    let ctx = context(temp.path());
    assert_eq!(call(&host,&ctx,&json!({"action":"install","modelId":id,"confirmationToken":"codevalanche-voice-model-download-confirmed"})).status,200);
    let failed = wait_job(&host, &id, "failed");
    assert!(failed["error"]
        .as_str()
        .unwrap()
        .contains("Free some space"));
    assert!(origin.requests.lock().unwrap().is_empty());
    assert!(!root.join(&id).exists());
    let temp2 = tempfile::tempdir_in(owned()).unwrap();
    let mut cfg = install_config(temp2.path(), &bytes, &origin.url);
    cfg.variants[0].sha256 = Some("0".repeat(64));
    let root = cfg.model_root.clone();
    let host = EngineHost::new(Arc::new(cfg));
    assert_eq!(call(&host,&context(temp2.path()),&json!({"action":"install","modelId":id,"confirmationToken":"codevalanche-voice-model-download-confirmed"})).status,200);
    let failed = wait_job(&host, &id, "failed");
    assert!(failed["error"]
        .as_str()
        .unwrap()
        .contains("does not match the checksum"));
    assert!(!root.join(&id).exists());
}
#[test]
fn uncaptured_digest_and_duplicate_install_are_synchronous_named_refusals() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let bytes = b"model fixture data".repeat(32000);
    let origin = Origin::new(bytes.clone(), false, true);
    let mut cfg = install_config(temp.path(), &bytes, &origin.url);
    cfg.variants[0].digest_status = "uncaptured".into();
    cfg.variants[0].sha256 = None;
    let host = EngineHost::new(Arc::new(cfg));
    let ctx = context(temp.path());
    let body = json!({"action":"install","modelId":"fixture-model","confirmationToken":"codevalanche-voice-model-download-confirmed"});
    let response = call(&host, &ctx, &body);
    assert_eq!(response.status, 409);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["reason"],
        "digest-uncaptured"
    );
    assert!(!temp.path().join("codevalanche-speech-models").exists());
    let cfg = install_config(temp.path(), &bytes, &origin.url);
    let host = EngineHost::new(Arc::new(cfg));
    assert_eq!(call(&host, &ctx, &body).status, 200);
    let duplicate = call(&host, &ctx, &body);
    assert_eq!(duplicate.status, 409);
    assert_eq!(
        serde_json::from_slice::<Value>(&duplicate.body).unwrap()["reason"],
        "install-busy"
    );
    call(
        &host,
        &ctx,
        &json!({"action":"cancel","modelId":"fixture-model"}),
    );
    wait_job(&host, "fixture-model", "failed");
}

fn gpu_package(temp: &Path, mode: &str) -> VoiceConfig {
    use sha2::{Digest, Sha256};
    let mut cfg = package(temp, mode);
    let bundle = cfg.whisper_package.as_ref().unwrap();
    let backend = bundle
        .executable
        .parent()
        .unwrap()
        .join("whisper-gpu-vulkan.dll");
    std::fs::write(&backend, b"owned fake backend").unwrap();
    let mut manifest: Value =
        serde_json::from_slice(&std::fs::read(&bundle.manifest).unwrap()).unwrap();
    manifest["files"]["whisper-gpu-vulkan.dll"] =
        json!(format!("{:x}", Sha256::digest(b"owned fake backend")));
    std::fs::write(&bundle.manifest, serde_json::to_vec(&manifest).unwrap()).unwrap();
    cfg.engine_options.gpu_backend = Some(backend);
    cfg.engine_options.machine_id = "generated-voice-engine-test-machine".into();
    cfg
}
#[test]
fn gpu_path_proves_discrete_device_and_unprompted_crash_falls_back_to_cpu() {
    use codevalanche_conversations::voice::engine::Residency;
    use std::io::{Read, Write};
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let cfg = gpu_package(temp.path(), "gpu");
    let profile = cfg.profile_root.clone();
    let host = EngineHost::new(Arc::new(cfg));
    let running = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
        Residency::Running(r) => r,
        _ => panic!("expected GPU owned process"),
    };
    assert_eq!(running.engine["kind"], "gpu");
    assert_eq!(running.engine["device"], 1);
    let cache = std::fs::read_to_string(profile.join("codevalanche-speech-engine.json")).unwrap();
    assert!(!cache.contains("/_k/"));
    let url = url::Url::parse(&running.base_url).unwrap();
    let mut socket = std::net::TcpStream::connect(("127.0.0.1", running.port)).unwrap();
    socket
        .write_all(
            format!(
                "GET {}/exit HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                url.path()
            )
            .as_bytes(),
        )
        .unwrap();
    let mut response = Vec::new();
    let _ = socket.read_to_end(&mut response);
    let start = std::time::Instant::now();
    while host.process_count() > 0 {
        assert!(start.elapsed() < std::time::Duration::from_secs(2));
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let next = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
        Residency::Running(r) => r,
        _ => panic!("expected CPU owned process"),
    };
    assert_eq!(next.engine["kind"], "cpu");
    assert_eq!(
        next.engine["reason"],
        "the GPU engine exited on its own while in use"
    );
    host.stop(true).unwrap();
}
/// Starts the GPU engine, asks it for `action`, waits until the app no longer
/// counts it, and returns what the next start runs on.
fn next_engine_after(host: &EngineHost, action: impl FnOnce(&str, u16)) -> Value {
    use codevalanche_conversations::voice::engine::Residency;
    let start = || match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
        Residency::Running(r) => r,
        _ => panic!("expected an owned process"),
    };
    let first = start();
    assert_eq!(first.engine["kind"], "gpu");
    let url = url::Url::parse(&first.base_url).unwrap();
    action(url.path(), first.port);
    let begun = std::time::Instant::now();
    while host.process_count() > 0 {
        assert!(begun.elapsed() < std::time::Duration::from_secs(5));
        std::thread::park_timeout(std::time::Duration::from_millis(5));
    }
    let next = start();
    assert_ne!(next.pid, first.pid);
    host.stop(true).unwrap();
    next.engine
}
fn ask_engine(path: &str, port: u16, what: &str) {
    use std::io::{Read, Write};
    let mut socket = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(
        socket,
        "GET {path}/{what} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let _ = socket.set_read_timeout(Some(std::time::Duration::from_millis(100)));
    let _ = socket.read_to_end(&mut Vec::new());
    // The port is closed before the app looks again.
    let begun = std::time::Instant::now();
    while std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
        assert!(begun.elapsed() < std::time::Duration::from_secs(2));
    }
}
#[test]
fn a_gpu_engine_that_loses_its_port_before_it_is_gone_still_crashed() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let host = EngineHost::new(Arc::new(gpu_package(temp.path(), "gpu")));
    let engine = next_engine_after(&host, |path, port| ask_engine(path, port, "leave"));
    assert_eq!(engine["kind"], "cpu");
    assert_eq!(engine["reason"], "the GPU engine exited on its own while in use");
}
#[test]
fn a_stop_somebody_asked_for_is_never_a_gpu_crash() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let cfg = gpu_package(temp.path(), "gpu");
    let record = cfg.profile_root.join("codevalanche-speech-engine.json");
    let host = EngineHost::new(Arc::new(cfg));
    for _ in 0..3 {
        let engine = next_engine_after(&host, |_, _| host.stop(true).unwrap());
        assert_eq!(engine["kind"], "gpu");
    }
    // Two threads look at the engine all the time, as the app does, while Stop runs.
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| {
                while !done.load(std::sync::atomic::Ordering::Acquire) {
                    host.process_count();
                    std::thread::yield_now();
                }
            });
        }
        for _ in 0..5 {
            let engine = next_engine_after(&host, |_, _| host.stop(true).unwrap());
            assert_eq!(engine["kind"], "gpu");
        }
        done.store(true, std::sync::atomic::Ordering::Release);
    });
    let record: Value = serde_json::from_slice(&std::fs::read(record).unwrap()).unwrap();
    assert_eq!(record["engine"], "gpu");
}
#[test]
fn an_engine_that_hangs_without_its_port_is_stopped_and_is_no_crash() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let host = EngineHost::new(Arc::new(gpu_package(temp.path(), "gpu")));
    let engine = next_engine_after(&host, |path, port| ask_engine(path, port, "hang"));
    assert_eq!(engine["kind"], "gpu");
}
#[test]
fn gpu_refusal_is_remembered_and_next_launch_keeps_the_cpu_path() {
    use codevalanche_conversations::voice::engine::Residency;
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let cfg = gpu_package(temp.path(), "gpu-refuse");
    let host = EngineHost::new(Arc::new(cfg));
    let first = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
        Residency::Running(r) => r,
        _ => panic!("expected CPU fallback"),
    };
    assert_eq!(first.engine["kind"], "cpu");
    assert_eq!(first.engine["remembered"], false);
    assert_eq!(
        first.engine["reason"],
        "the Vulkan backend did not initialise"
    );
    host.stop(true).unwrap();
    let next = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
        Residency::Running(r) => r,
        _ => panic!("expected remembered CPU"),
    };
    assert_eq!(next.engine["kind"], "cpu");
    assert_eq!(next.engine["remembered"], true);
    host.stop(true).unwrap();
}
/// 23 Dec 2026: one slow start on a loaded computer kept voice on the processor for good.
#[test]
fn a_gpu_that_ran_out_of_time_is_asked_again_and_an_old_record_heals() {
    use codevalanche_conversations::voice::engine::Residency;
    use std::sync::atomic::{AtomicI64, Ordering};
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let mut cfg = gpu_package(temp.path(), "gpu-busy");
    cfg.engine_options.readiness_timeout_ms = 1000;
    let now = Arc::new(AtomicI64::new(1_793_232_000_000));
    let clock = now.clone();
    cfg.clock = Arc::new(move || clock.load(Ordering::Relaxed));
    let record = cfg.profile_root.join("codevalanche-speech-engine.json");
    let busy = cfg
        .whisper_package
        .as_ref()
        .unwrap()
        .executable
        .with_file_name("gpu-is-busy");
    let host = EngineHost::new(Arc::new(cfg));
    let start = || {
        let engine = match host.ensure_running(None, &AtomicBool::new(false)).unwrap() {
            Residency::Running(r) => r.engine,
            _ => panic!("expected a running engine"),
        };
        host.stop(true).unwrap();
        engine
    };
    let read = || serde_json::from_slice::<Value>(&std::fs::read(&record).unwrap()).unwrap();

    // One miss: this run is on the processor, the next one asks the GPU again.
    std::fs::write(&busy, b"").unwrap();
    assert_eq!(start()["kind"], "cpu");
    let mut old = read();
    std::fs::remove_file(&busy).unwrap();
    assert_eq!(start()["kind"], "gpu");

    // A record written by an earlier version, which knew nothing of misses.
    old.as_object_mut().unwrap().remove("misses");
    std::fs::write(&record, serde_json::to_vec(&old).unwrap()).unwrap();
    assert_eq!(start()["kind"], "gpu");

    // Two in a row: no wait at every start any more, until a day has passed.
    std::fs::write(&busy, b"").unwrap();
    assert_eq!(start()["remembered"], false);
    assert_eq!(start()["remembered"], false);
    assert_eq!(start()["remembered"], true);
    std::fs::remove_file(&busy).unwrap();
    assert_eq!(start()["remembered"], true);
    now.fetch_add(24 * 60 * 60 * 1000, Ordering::Relaxed);
    assert_eq!(start()["kind"], "gpu");
}
#[test]
fn a_start_called_off_says_nothing_about_the_gpu() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let mut cfg = gpu_package(temp.path(), "gpu-busy");
    cfg.engine_options.readiness_timeout_ms = 20_000;
    let record = cfg.profile_root.join("codevalanche-speech-engine.json");
    let exe = cfg.whisper_package.as_ref().unwrap().executable.clone();
    std::fs::write(exe.with_file_name("gpu-is-busy"), b"").unwrap();
    let host = EngineHost::new(Arc::new(cfg));
    let cancel = Arc::new(AtomicBool::new(false));
    let signal = cancel.clone();
    let asked = exe.with_file_name("gpu-was-asked");
    let caller = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !asked.exists() && std::time::Instant::now() < deadline {
            std::thread::yield_now();
        }
        signal.store(true, std::sync::atomic::Ordering::Release);
    });
    assert!(host.ensure_running(None, &cancel).is_err());
    caller.join().unwrap();
    assert!(!record.exists());
    host.stop(true).unwrap();
}

#[test]
fn prewarm_changes_residency_while_activation_alone_changes_durable_choice() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let cfg = package(temp.path(), "model");
    let first = cfg.variants[0].id.clone();
    let second = cfg.variants[1].clone();
    let root = cfg.model_root.clone();
    let store = ModelStore::new(root.clone(), cfg.variants.clone());
    let paths = store.paths(&second.id).unwrap();
    std::fs::create_dir_all(&paths.model_dir).unwrap();
    std::fs::write(&paths.artifact_path, b"model").unwrap();
    store.write_pretty(&format!("{}/model.json",second.id),&json!({"format":"codevalanche-voice-model-receipt/v1","modelId":second.id,"repo":second.repo,"file":second.file,"sizeBytes":5,"sha256":"b".repeat(64),"installedAt":"2026-10-29T00:00:00.000Z"})).unwrap();
    let host = EngineHost::new(Arc::new(cfg));
    let ctx = context(temp.path());
    assert_eq!(
        call(&host, &ctx, &json!({"action":"activate","modelId":first})).status,
        200
    );
    let marker = std::fs::read(root.join("active.json")).unwrap();
    assert_eq!(
        call(
            &host,
            &ctx,
            &json!({"action":"prewarm","modelId":second.id})
        )
        .status,
        200
    );
    assert_eq!(std::fs::read(root.join("active.json")).unwrap(), marker);
    let status = host.local_status(false).unwrap();
    assert_eq!(status["activeModelId"], second.id);
    assert_eq!(status["selectedModelId"], first);
    host.stop(true).unwrap();
}

#[test]
fn cloud_fallback_is_explicit_and_a_selected_local_failure_never_uploads() {
    use codevalanche_conversations::voice::{
        CloudKeys, CloudResolution, CloudTargetOwner, TargetResolution, VoiceOwners,
    };
    struct Cloud(std::sync::Mutex<Vec<String>>);
    impl CloudTargetOwner for Cloud {
        fn keys(&self, _: &Context) -> codevalanche_conversations::Result<CloudKeys> {
            Ok(CloudKeys {
                groq: true,
                openai: true,
            })
        }
        fn resolve(
            &self,
            _: &Context,
            route: &str,
            model: &str,
        ) -> codevalanche_conversations::Result<CloudResolution> {
            self.0.lock().unwrap().push(format!("{route}:{model}"));
            Ok(CloudResolution::Available {
                target: codevalanche_voice::transcription::Target {
                    base_url: format!("https://{route}.invalid/v1"),
                    model: "whisper".into(),
                    api_key: None,
                    label: format!("Fixture {route}"),
                    timeout_ms: None,
                },
                provider_id: route.into(),
            })
        }
    }
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let cloud = Cloud(std::sync::Mutex::new(Vec::new()));
    let owners = VoiceOwners {
        authorization: &Allow,
        cloud: Some(&cloud),
        dialogue: None,
    };
    let host = EngineHost::new(Arc::new(config(temp.path())));
    let ctx = context(temp.path());
    assert!(matches!(
        host.resolve(
            &ctx,
            &json!({"route":"local","cloudFallback":false,"modelId":"openai:test"}),
            false,
            &AtomicBool::new(false),
            &owners
        )
        .unwrap(),
        TargetResolution::Unavailable {
            selected: false,
            ..
        }
    ));
    assert!(cloud.0.lock().unwrap().is_empty());
    assert!(
        matches!(host.resolve(&ctx,&json!({"route":"local","cloudFallback":true,"modelId":"openai:test"}),false,&AtomicBool::new(false),&owners).unwrap(),TargetResolution::Available{provider_id:Some(provider),..}if provider=="groq")
    );
    assert_eq!(cloud.0.lock().unwrap().as_slice(), ["groq:openai:test"]);
    // 24 Nov 2026 (voice audit P1): the warning named OpenAI and the person
    // accepted; a Groq key that exists too does not take the voice.
    assert!(
        matches!(host.resolve(&ctx,&json!({"route":"local","cloudFallback":true,"cloudFallbackTo":"openai","modelId":"openai:test"}),false,&AtomicBool::new(false),&owners).unwrap(),TargetResolution::Available{provider_id:Some(provider),..}if provider=="openai")
    );
    assert!(
        matches!(host.resolve(&ctx,&json!({"route":"local","cloudFallback":true,"cloudFallbackTo":"groq","modelId":"openai:test"}),false,&AtomicBool::new(false),&owners).unwrap(),TargetResolution::Available{provider_id:Some(provider),..}if provider=="groq")
    );
    assert_eq!(cloud.0.lock().unwrap().as_slice(), ["groq:openai:test", "openai:openai:test", "groq:openai:test"]);
    cloud.0.lock().unwrap().truncate(1);
    let temp2 = tempfile::tempdir_in(owned()).unwrap();
    let mut cfg = package(temp2.path(), "model");
    cfg.whisper_package = None;
    let selected = EngineHost::new(Arc::new(cfg));
    assert!(
        matches!(selected.resolve(&context(temp2.path()),&json!({"route":"local","cloudFallback":true,"modelId":"openai:test"}),false,&AtomicBool::new(false),&owners).unwrap(),TargetResolution::Unavailable{selected:true,code:Some(code),..}if code=="local-engine-failed")
    );
    assert_eq!(cloud.0.lock().unwrap().len(), 1);
    assert_eq!(host.process_count(), 0);
    assert_eq!(selected.process_count(), 0);
}
