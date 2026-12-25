//! L5c: replays `tests/fixtures/fn3-agent-runtime/engine-control-node.json`
//! (scripts/fn3/engine-control-oracle.mts, Node's real starter) against the
//! native engine-control starter.
use codevalanche_agent_runtime::provider_routes::engine::{
    self,
    control::{self, child_env, ControlConfig, EngineControl, Fingerprint, Liveness, ReclaimDeps},
    Lock,
};
use codevalanche_ai_connections::{HttpRequest, HttpResponse, HttpTransport, TransportError};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

const ROOT: &str = "<ROOT>";

fn fixture() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/engine-control-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("the oracle's fixture")).expect("json")
}
fn map(value: &Value) -> BTreeMap<String, String> {
    value.as_object().map(|o| o.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_owned())).collect()).unwrap_or_default()
}
fn with_root(value: &str, root: &Path) -> String {
    value.replace(ROOT, &root.to_string_lossy())
}
fn map_with_root(value: &Value, root: &Path) -> BTreeMap<String, String> {
    map(value).into_iter().map(|(k, v)| (k, with_root(&v, root))).collect()
}
fn rel_map(env: &BTreeMap<String, String>, root: &Path) -> BTreeMap<String, String> {
    let root = root.to_string_lossy().into_owned();
    env.iter().map(|(k, v)| (k.clone(), v.replace(&root, ROOT))).collect()
}

/// Nothing listens: every loopback request fails.
struct Refused;
impl HttpTransport for Refused {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}

#[test]
fn the_sidecar_environment_is_the_allowlist_alone() {
    let mut source = BTreeMap::new();
    for (k, v) in [
        ("PATH", "/p"),
        ("Path", "/q"),
        ("HOME", "/h"),
        ("SECRET_TOKEN", "x"),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", "/u"),
        ("CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT", "/a"),
        ("CODEVALANCHE_MANAGED_ENGINE_PORT", "11999"),
        ("CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS", "24"),
    ] {
        source.insert(k.to_owned(), v.to_owned());
    }
    let child = child_env::sidecar_env(&source);
    let expected: BTreeMap<String, String> = [
        ("NODE_ENV", "production"),
        ("PATH", "/p"),
        ("Path", "/q"),
        ("HOME", "/h"),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", "/u"),
        ("CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT", "/a"),
        ("CODEVALANCHE_MANAGED_ENGINE_PORT", "11999"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.to_owned()))
    .collect();
    assert_eq!(child, expected, "no secret and no per-model GPU request is inherited");
}

fn liveness(name: &str) -> Liveness {
    match name {
        "alive" => Liveness::Alive,
        "dead" => Liveness::Dead,
        _ => Liveness::Unknown,
    }
}
fn fingerprint(name: &str) -> Fingerprint {
    match name {
        "match" => Fingerprint::Match,
        "mismatch" => Fingerprint::Mismatch,
        _ => Fingerprint::Unknown,
    }
}
fn ownership_json(o: &control::Ownership) -> Value {
    match o {
        control::Ownership::Reclaimable { reason, spawnable } => json!({"state": "reclaimable", "reason": reason, "spawnable": spawnable}),
        other => json!({"state": other.state(), "reason": other.reason()}),
    }
}
fn sample_lock(generation: f64) -> Lock {
    Lock {
        pid: 4242.0,
        port: 11540.0,
        generation,
        process_started_at_ms: 1.0,
        token: "synthetic-engine-token-0001".into(),
        engine_name: "node-llama-cpp".into(),
        executable: "/e".into(),
        executable_identity: "1:2".into(),
    }
}

/// A crashed engine's number, given out again to a program that runs (here: this one), does not keep
/// its lock; an engine that runs and will not identify itself still does.
#[cfg(any(windows, target_os = "linux"))]
#[test]
fn a_stranger_with_the_dead_engine_s_number_is_not_the_engine() {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as f64;
    let runs = std::env::current_exe().unwrap().to_string_lossy().into_owned();
    let own = |started, executable: &str| Lock {
        pid: f64::from(std::process::id()),
        process_started_at_ms: started,
        executable: executable.into(),
        ..sample_lock(3.0)
    };
    assert_eq!(control::process::owner_liveness(&own(now, &runs)), Liveness::Alive);
    let long_ago = now - 86_400_000.0;
    assert_eq!(control::process::owner_liveness(&own(long_ago, "/opt/engine-control")), Liveness::Dead);
    // On Linux the clock may have been moved since the engine started: the time proves nothing.
    #[cfg(target_os = "linux")]
    {
        assert_eq!(control::process::owner_liveness(&own(long_ago, &runs)), Liveness::Alive);
        // Another user's program, whose executable cannot be read. Where every program is ours
        // (a small container) there is none to ask about.
        use std::os::unix::fs::MetadataExt as _;
        let ours = std::fs::metadata("/proc/self").unwrap().uid();
        let theirs = std::fs::read_dir("/proc").unwrap().flatten().find_map(|entry| {
            let pid = entry.file_name().to_str()?.parse::<u32>().ok().filter(|pid| *pid > 1)?;
            (entry.metadata().ok()?.uid() != ours).then_some(pid)
        });
        if let Some(pid) = theirs {
            let lock = Lock { pid: f64::from(pid), ..own(now, "/opt/engine-control") };
            assert_eq!(control::process::owner_liveness(&lock), Liveness::Dead);
        }
    }
    let reclaimed = control::decide_ownership(true, false, Liveness::Dead, Fingerprint::Match);
    assert_eq!(reclaimed, control::Ownership::Reclaimable { reason: "owner_pid_gone", spawnable: true });
}

/// The oracle's scratch tree, rebuilt: the same fake control planes.
fn fake_tree(root: &Path) {
    let fake = root.join("fake");
    std::fs::create_dir_all(&fake).unwrap();
    std::fs::create_dir_all(root.join("user-data/codevalanche-engine")).unwrap();
    std::fs::create_dir_all(root.join("home")).unwrap();
    let scripts = [
        ("crash", "#!/bin/sh\necho 'first line' >&2\necho '   ' >&2\nprintf '  second  \\r\\nthird\\n' >&2\necho fourth >&2\necho fifth >&2\necho sixth >&2\necho seventh >&2\necho 'eighth with ünïcödé and a long tail' >&2\nexit 3\n"),
        ("quiet", "#!/bin/sh\nexit 0\n"),
        ("signal", "#!/bin/sh\necho boom >&2\nkill -TERM $$\n"),
        ("env", "#!/bin/sh\nenv > \"$(dirname \"$0\")/../child-env.txt\"\nexit 1\n"),
    ];
    for (name, body) in scripts {
        let path = fake.join(name);
        std::fs::write(&path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
}

fn control_over(env: BTreeMap<String, String>, cwd: &Path, lines: Arc<Mutex<Vec<String>>>) -> EngineControl {
    let mut config = ControlConfig::new(env, cwd.to_path_buf(), Arc::new(Refused));
    config.log = Arc::new(move |line: &str| lines.lock().unwrap().push(line.to_owned()));
    config.ready_poll = Duration::from_millis(50);
    EngineControl::new(config)
}

#[test]
fn the_starter_is_the_run_paths_starter() {
    // An engine root with no lock: the grant refuses with Node's sentence
    // after the starter ran (and failed: there is no binary).
    let dir = tempfile::tempdir().unwrap();
    let env: BTreeMap<String, String> = [
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), dir.path().to_string_lossy().into_owned()),
        ("CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE".to_owned(), dir.path().join("missing").to_string_lossy().into_owned()),
    ]
    .into_iter()
    .collect();
    let lines = Arc::new(Mutex::new(Vec::new()));
    let control = control_over(env.clone(), dir.path(), Arc::clone(&lines));
    let refusal = engine::grant(&env, &control, &Refused, true).err().expect("no engine");
    assert_eq!(refusal.0, "local_engine_unavailable");
    let logged = lines.lock().unwrap().join("\n");
    assert!(logged.contains("The Rust engine control plane was selected but its executable is not present."), "{logged}");
}
