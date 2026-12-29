//! L5c: replays `tests/fixtures/fn3-agent-runtime/engine-control-node.json`
//! (the retired engine-control oracle, Node's real starter) against the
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

/// The names are written out: the engine reads exactly these, so a renamed setting is a lost one.
#[test]
fn the_engine_is_sent_its_settings_under_the_names_it_reads() {
    let dir = tempfile::tempdir().unwrap();
    let user = dir.path().join("user-data");
    let show = |path: PathBuf| path.to_string_lossy().into_owned();
    let at = |name: &str| show(dir.path().join(name));
    std::fs::write(dir.path().join("host"), "").unwrap();
    let sent = |settings: &[(&str, String)]| {
        let mut source: BTreeMap<String, String> = settings.iter().map(|(k, v)| ((*k).to_owned(), v.clone())).collect();
        source.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), show(user.clone()));
        control_over(source, dir.path(), Arc::default()).child_environment().unwrap()
    };
    let expected = |rows: &[(&str, String)]| -> BTreeMap<String, String> {
        let always = [
            ("NODE_ENV", "production".to_owned()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", show(user.clone())),
            ("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH", show(user.join("codevalanche-local-ai-runtime-settings.json"))),
            ("CODEVALANCHE_REMOTE_KILL_SWITCH_PATH", show(user.join("remote-kill-switch.json"))),
            ("CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_DEFAULT_SECONDS", "3600".to_owned()),
        ];
        always.iter().chain(rows).map(|(k, v)| ((*k).to_owned(), v.clone())).collect()
    };
    let chosen = [
        ("CODEVALANCHE_MANAGED_ENGINE_PORT", "11999".to_owned()),
        ("CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE", at("models")),
        ("CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS", "90".to_owned()),
        ("CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS", "8192".to_owned()),
        ("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE", at("host")),
        ("CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE", at("llama")),
        ("CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT", "11777".to_owned()),
        ("CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR", at("templates")),
        ("CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH", at("facade.jsonl")),
    ];
    assert_eq!(sent(&chosen), expected(&chosen));
    // Nothing chosen: the defaults, and an empty choice is no choice.
    let defaults = expected(&[
        ("CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT", "11541".to_owned()),
        ("CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR", show(dir.path().join("desktop").join("chat-templates"))),
        ("CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH", show(user.join("logs").join("engine-control-facade.jsonl"))),
    ]);
    assert_eq!(sent(&[]), defaults);
    assert_eq!(
        sent(&[
            ("CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS", " ".to_owned()),
            ("CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS", String::new()),
            ("CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT", "0".to_owned()),
        ]),
        defaults
    );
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

/// Who owns the lock, decided from evidence alone, and what the person is told about it.
#[test]
fn the_owner_of_a_lock_is_decided_as_recorded() {
    let recorded = fixture();
    let cases = recorded["ownership"].as_array().unwrap();
    assert_eq!(cases.len(), 36, "every combination of the four facts");
    for case in cases {
        let decided = control::decide_ownership(
            case["present"] == true,
            case["endpointTrusted"] == true,
            liveness(case["liveness"].as_str().unwrap()),
            fingerprint(case["executableFingerprint"].as_str().unwrap()),
        );
        assert_eq!(ownership_json(&decided), case["verdict"], "{case}");
        assert_eq!(decided.describe(), case["describe"], "{case}");
    }
}

#[test]
fn the_engine_file_a_lock_names_is_compared_as_recorded() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("exe")).unwrap();
    for case in fixture()["fingerprintCases"].as_array().unwrap() {
        let file = std::fs::File::create(dir.path().join("exe/engine-control")).unwrap();
        file.set_len(case["size"].as_u64().unwrap()).unwrap();
        file.set_modified(std::time::UNIX_EPOCH + Duration::from_millis(case["mtimeMs"].as_u64().unwrap())).unwrap();
        let lock = Lock {
            executable: with_root(case["executable"].as_str().unwrap(), dir.path()),
            executable_identity: case["executableIdentity"].as_str().unwrap().into(),
            ..sample_lock(3.0)
        };
        assert_eq!(control::executable_fingerprint(&lock).as_str(), case["verdict"], "{case}");
    }
}

/// Signal 0 to a process that ended, to this one, and to numbers that name no process (0 and below are groups).
#[test]
fn only_a_process_that_is_gone_reads_as_dead() {
    let mut child = std::process::Command::new(std::env::current_exe().unwrap()).arg("--list").stdout(std::process::Stdio::null()).spawn().unwrap();
    let gone = f64::from(child.id());
    child.wait().unwrap();
    assert_eq!(control::process::liveness(gone), Liveness::Dead);
    assert_eq!(control::process::liveness(f64::from(std::process::id())), Liveness::Alive);
    for number in [0.0, -1.0, -39_820.0, 1.0, 1.5, f64::NAN] {
        assert_eq!(control::process::liveness(number), Liveness::Unknown, "{number}");
    }
}

/// An engine file that cannot be looked at is not proof that the engine was replaced.
#[test]
fn an_engine_file_that_cannot_be_read_says_nothing_about_its_owner() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("plain-file"), "x").unwrap();
    // Windows reads a path through a plain file as missing; a name it cannot open is the refusal there.
    let refused = if cfg!(windows) { "engine<control" } else { "plain-file/engine-control" };
    let lock = Lock {
        executable: dir.path().join(refused).to_string_lossy().into_owned(),
        executable_identity: "10:1700000000456".into(),
        ..sample_lock(3.0)
    };
    assert_eq!(control::executable_fingerprint(&lock).as_str(), "unknown");
}

/// An antivirus or another program that holds the engine file for itself does not make it another file.
#[cfg(windows)]
#[test]
fn an_engine_file_held_by_another_program_is_still_the_same_file() {
    use std::os::windows::fs::OpenOptionsExt as _;
    let dir = tempfile::tempdir().unwrap();
    let engine = dir.path().join("engine-control.exe");
    let held = std::fs::OpenOptions::new().write(true).create_new(true).share_mode(0).open(&engine).unwrap();
    held.set_len(10).unwrap();
    held.set_modified(std::time::UNIX_EPOCH + Duration::from_millis(1_700_000_000_456)).unwrap();
    assert!(std::fs::read(&engine).is_err(), "the file is not held");
    let lock = Lock {
        executable: engine.to_string_lossy().into_owned(),
        executable_identity: "10:1700000000456".into(),
        ..sample_lock(3.0)
    };
    assert_eq!(control::executable_fingerprint(&lock).as_str(), "match");
}

/// A process of another person refuses the signal; it runs all the same. (Under root the signal is
/// allowed, and the answer is the same.)
#[cfg(target_os = "linux")]
#[test]
fn a_process_of_another_user_reads_as_alive() {
    use std::os::unix::fs::MetadataExt as _;
    let own = std::fs::metadata("/proc/self").unwrap().uid();
    let others = std::fs::read_dir("/proc").unwrap().flatten().filter_map(|entry| {
        let pid = entry.file_name().to_str()?.parse::<u32>().ok().filter(|pid| *pid > 1)?;
        (entry.metadata().ok()?.uid() != own).then_some(pid)
    }).collect::<Vec<_>>();
    // One of them may end meanwhile; not all of them.
    assert!(others.is_empty() || others.iter().any(|pid| control::process::liveness(f64::from(*pid)) == Liveness::Alive));
}

/// Only proof that the owner is gone replaces its lock; the marker carries the generation on and grants nothing.
#[test]
fn a_stale_lock_is_reclaimed_as_recorded() {
    for case in fixture()["reclaims"].as_array().unwrap() {
        let script = &case["script"];
        let calls = RefCell::new(Vec::<Value>::new());
        let outcome = |answer: &Value| if *answer == "ok" { Ok(()) } else { Err(answer.as_str().unwrap().to_owned()) };
        let done = control::reclaim(&ReclaimDeps {
            read_lock: &|| {
                calls.borrow_mut().push(json!("readLock"));
                script["lock"].is_object().then(|| sample_lock(script["lock"]["generation"].as_f64().unwrap()))
            },
            endpoint_trusted: &|| {
                calls.borrow_mut().push(json!("trusted"));
                script["trusted"] == true
            },
            liveness: &|lock| {
                calls.borrow_mut().push(json!(["liveness", lock.pid as u64]));
                liveness(script["liveness"].as_str().unwrap())
            },
            fingerprint: &|_| {
                calls.borrow_mut().push(json!("fingerprint"));
                fingerprint(script["fingerprint"].as_str().unwrap())
            },
            remove_lock: &|| {
                calls.borrow_mut().push(json!(["remove", "/engine/engine.lock"]));
                outcome(&script["remove"])
            },
            write_marker: &|text| {
                calls.borrow_mut().push(json!(["write", "/engine/engine.lock", serde_json::from_str::<Value>(text).unwrap()]));
                outcome(&script["write"])
            },
            now_iso: &|| "2026-11-03T08:00:00.000Z".into(),
        });
        // The marker is a document: its fields are compared, not their order.
        let recorded: Vec<Value> = case["calls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|call| match call[0].as_str() {
                Some("write") => json!([call[0], call[1], serde_json::from_str::<Value>(call[2].as_str().unwrap()).unwrap()]),
                _ => call.clone(),
            })
            .collect();
        assert_eq!(*calls.borrow(), recorded, "{script}");
        let result = json!({
            "ownership": ownership_json(&done.ownership), "reclaimed": done.reclaimed, "spawnable": done.spawnable,
            "removalError": done.removal_error, "nextGeneration": done.next_generation,
        });
        assert_eq!(result, case["result"], "{script}");
    }
}

#[test]
fn a_reclaim_marker_is_written_as_recorded_and_never_read_as_a_lock() {
    let dir = tempfile::tempdir().unwrap();
    for case in fixture()["markers"].as_array().unwrap() {
        let marker = control::reclaim_marker(case["previousGeneration"].as_u64(), case["reason"].as_str().unwrap(), "2026-11-03T08:00:00.000Z");
        let fields = |text: &str| serde_json::from_str::<Value>(text).unwrap();
        assert_eq!(fields(&marker), fields(case["text"].as_str().unwrap()));
        std::fs::write(dir.path().join("engine.lock"), marker).unwrap();
        assert!(engine::read_lock(dir.path()).is_none(), "{case}");
    }
}

#[test]
fn a_recovery_answers_as_recorded() {
    for case in fixture()["recoveryCases"].as_array().unwrap() {
        let (script, recorded) = (&case["script"], &case["script"]["reclamation"]);
        let ownership = match (recorded["ownership"]["state"].as_str().unwrap(), recorded["ownership"]["reason"].as_str().unwrap()) {
            ("absent", _) => control::Ownership::Absent,
            ("reclaimable", "owner_pid_gone") => control::Ownership::Reclaimable { reason: "owner_pid_gone", spawnable: true },
            ("undecidable", "owner_liveness_unknown") => control::Ownership::Undecidable { reason: "owner_liveness_unknown" },
            other => panic!("a new recorded owner: {other:?}"),
        };
        let reclamation = control::Reclamation {
            ownership,
            reclaimed: recorded["reclaimed"] == true,
            spawnable: recorded["spawnable"] == true,
            removal_error: None,
            next_generation: recorded["nextGeneration"].as_u64(),
        };
        let started = reclamation.spawnable.then(|| if script["start"] == "ok" { Ok(()) } else { Err(script["start"].as_str().unwrap().to_owned()) });
        let done = control::recovery_outcome(reclamation, started);
        assert_eq!(json!({"recovered": done.recovered, "message": done.message, "error": done.error, "status": done.status}), case["result"], "{script}");
    }
}
