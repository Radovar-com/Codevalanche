//! L5c: the native engine-control starter over the real
//! `codevalanche-engine-control` binary (`FN3_ENGINE_CONTROL`; skipped when
//! unset). Each test runs a private profile on a free loopback port: start on
//! demand, adoption by a second starter, one child under concurrent starts,
//! crash reclaim and restart, explicit recovery, and the app-exit stop.
#![cfg(unix)]
use codevalanche_agent_runtime::provider_routes::engine::{
    self,
    control::{ControlConfig, EngineControl},
};
use codevalanche_ai_connections::transport::NativeTransport;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

fn control_plane() -> Option<PathBuf> {
    let path = std::env::var_os("FN3_ENGINE_CONTROL").map(PathBuf::from)?;
    assert!(path.is_file(), "FN3_ENGINE_CONTROL names no file: {}", path.display());
    Some(path)
}

fn free_port() -> u16 {
    std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port()
}

struct Profile {
    _dir: tempfile::TempDir,
    root: PathBuf,
    env: BTreeMap<String, String>,
    lines: Arc<Mutex<Vec<String>>>,
}

impl Profile {
    fn new(executable: &Path) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let mut env = BTreeMap::new();
        env.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), root.join("user-data").to_string_lossy().into_owned());
        env.insert("CODEVALANCHE_MANAGED_ENGINE_PORT".to_owned(), free_port().to_string());
        env.insert("CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE".to_owned(), executable.to_string_lossy().into_owned());
        env.insert("PATH".to_owned(), std::env::var("PATH").unwrap_or_default());
        env.insert("HOME".to_owned(), root.join("home").to_string_lossy().into_owned());
        std::fs::create_dir_all(root.join("user-data")).unwrap();
        std::fs::create_dir_all(root.join("home")).unwrap();
        Self { _dir: dir, root, env, lines: Arc::new(Mutex::new(Vec::new())) }
    }

    fn control(&self) -> EngineControl {
        let mut config = ControlConfig::new(self.env.clone(), self.root.clone(), Arc::new(NativeTransport::new().unwrap()));
        let lines = Arc::clone(&self.lines);
        config.log = Arc::new(move |line: &str| lines.lock().unwrap().push(line.to_owned()));
        config.ready_timeout = Duration::from_secs(20);
        config.stop_grace = Duration::from_secs(5);
        EngineControl::new(config)
    }

    fn engine_root(&self) -> PathBuf {
        engine::engine_root(&self.env).unwrap()
    }
    fn port(&self) -> u16 {
        engine::port(&self.env)
    }
    fn lock(&self) -> Option<engine::Lock> {
        engine::read_lock(&self.engine_root())
    }
    fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().clone()
    }
}

fn listening(port: u16) -> bool {
    std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(200)).is_ok()
}

fn alive(pid: u32) -> bool {
    // A zombie still answers kill(0); /proc tells the state.
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => !stat.rsplit(')').next().unwrap_or_default().trim_start().starts_with('Z'),
        Err(_) => false,
    }
}

fn until(budget: Duration, mut check: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + budget;
    while Instant::now() < end {
        if check() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    check()
}

#[test]
fn starts_on_demand_is_adopted_and_stops_only_what_it_started() {
    let Some(exe) = control_plane() else { return };
    let profile = Profile::new(&exe);
    let first = profile.control();
    assert!(!first.trusted());
    assert!(profile.lock().is_none());

    first.ensure_started().expect("the control plane starts");
    let pid = first.owned_pid().expect("this starter owns the child");
    let lock = profile.lock().expect("the control plane wrote its lock");
    assert_eq!(lock.pid, f64::from(pid));
    assert_eq!(lock.port, f64::from(profile.port()));
    assert!(first.trusted());
    // Ready means trusted: nothing to start the second time.
    first.ensure_started().unwrap();
    assert_eq!(first.owned_pid(), Some(pid));

    // The run path's grant: the starter starts nothing more and the token is
    // the lock's.
    let grant = engine::grant(&profile.env, &first, &NativeTransport::new().unwrap(), true).unwrap_or_else(|(code, _)| panic!("grant refused: {code}"));
    assert_eq!(grant.token, lock.token);
    assert_eq!(grant.base, format!("http://127.0.0.1:{}", profile.port()));

    // A second starter on the same profile adopts the running one.
    let second = profile.control();
    second.ensure_started().unwrap();
    assert_eq!(second.owned_pid(), None);
    second.shutdown();
    assert!(alive(pid), "a starter never stops a control plane it did not start");
    assert!(listening(profile.port()));

    // App exit: the authenticated stop, the child reaped, the port freed and
    // the lock released.
    first.shutdown();
    assert_eq!(first.owned_pid(), None);
    assert!(until(Duration::from_secs(5), || !alive(pid)), "the child is gone");
    assert!(until(Duration::from_secs(5), || !listening(profile.port())), "the port is free");
    assert!(profile.lock().is_none(), "no live lock is left behind");
    assert!(profile.lines().is_empty(), "{:?}", profile.lines());
}

#[test]
fn concurrent_starts_share_one_child() {
    let Some(exe) = control_plane() else { return };
    let profile = Profile::new(&exe);
    let control = Arc::new(profile.control());
    let threads: Vec<_> = (0..6)
        .map(|_| {
            let control = Arc::clone(&control);
            std::thread::spawn(move || control.ensure_started())
        })
        .collect();
    for thread in threads {
        thread.join().unwrap().expect("every concurrent start succeeds");
    }
    let pid = control.owned_pid().expect("one child");
    assert_eq!(profile.lock().unwrap().pid, f64::from(pid));
    // Only one control plane was ever spawned on this profile: the lock was
    // written once (generation 1) and nothing reclaimed it.
    assert_eq!(profile.lock().unwrap().generation, 1.0);
    assert!(profile.lines().is_empty(), "{:?}", profile.lines());
    control.shutdown();
    assert!(until(Duration::from_secs(5), || !alive(pid)));
}

#[test]
fn a_crashed_control_plane_is_reclaimed_and_replaced_on_the_next_start() {
    let Some(exe) = control_plane() else { return };
    let profile = Profile::new(&exe);
    let control = profile.control();
    control.ensure_started().unwrap();
    let pid = control.owned_pid().unwrap();
    let generation = profile.lock().unwrap().generation;

    // SIGKILL: no release marker, the lock still names the dead pid.
    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    assert!(until(Duration::from_secs(5), || control.owned_pid().is_none()), "the exit is observed");
    assert!(!alive(pid));
    assert_eq!(profile.lock().map(|lock| lock.pid), Some(f64::from(pid)), "the dead owner's lock remains");
    assert!(!control.trusted());

    // Node does not restart on exit; the next start reclaims and replaces.
    control.ensure_started().expect("the replacement starts");
    let replacement = control.owned_pid().unwrap();
    assert_ne!(replacement, pid);
    let lock = profile.lock().unwrap();
    assert_eq!(lock.pid, f64::from(replacement));
    assert_eq!(lock.generation, generation + 1.0, "the reclaim marker carries the generation forward");
    assert_eq!(
        profile.lines(),
        vec!["[codevalanche-engine-control] reclaimed a stale engine.lock (owner_pid_gone) before starting a replacement".to_owned()]
    );
    control.shutdown();
    assert!(until(Duration::from_secs(5), || !alive(replacement)));
}

#[test]
fn recovery_after_a_crash_restarts_and_reports_what_node_reports() {
    let Some(exe) = control_plane() else { return };
    let profile = Profile::new(&exe);
    let control = profile.control();
    control.ensure_started().unwrap();
    let pid = control.owned_pid().unwrap();
    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    assert!(until(Duration::from_secs(5), || control.owned_pid().is_none()));

    let recovery = control.recover_after_crash();
    assert!(recovery.recovered, "{}", recovery.message);
    assert_eq!(recovery.status, 200);
    assert_eq!(recovery.error, None);
    assert!(recovery.reclamation.reclaimed);
    assert_eq!(recovery.reclamation.ownership.reason(), "owner_pid_gone");
    let replacement = control.owned_pid().expect("recovery started a replacement");
    assert!(control.trusted());

    // A healthy engine: Node's recovery refuses to touch a lock whose owner
    // is alive and answering, and keeps it.
    let healthy = control.recover_after_crash();
    assert!(!healthy.recovered);
    assert_eq!((healthy.status, healthy.error), (409, Some("codevalanche_local_engine_lock_owner_unresolved")));
    assert_eq!(healthy.message, "The Codevalanche local engine is running and holds its lock.");
    assert!(!healthy.reclamation.reclaimed);
    assert_eq!(healthy.reclamation.ownership.state(), "held");
    assert!(alive(replacement));
    control.shutdown();
    assert!(until(Duration::from_secs(5), || !alive(replacement)));
}

#[test]
fn a_port_held_by_something_else_fails_the_start_with_the_control_planes_own_words() {
    let Some(exe) = control_plane() else { return };
    let profile = Profile::new(&exe);
    let _squatter = std::net::TcpListener::bind(("127.0.0.1", profile.port())).unwrap();
    let control = profile.control();
    let error = control.ensure_started().expect_err("an untrusted occupant is never adopted");
    assert!(error.starts_with("The Rust engine control plane crashed on start (exited with code "), "{error}");
    assert!(error.contains("bind_failed: 127.0.0.1:"), "{error}");
    assert_eq!(control.owned_pid(), None);
}

struct NoCustody;
impl codevalanche_ai_connections::SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}

fn settings_owner(profile: &Profile, control: &Arc<EngineControl>) -> engine::one_engine::OneEngine {
    let transport = Arc::new(NativeTransport::new().unwrap());
    let ctx = codevalanche_ai_connections::Context::new(profile.root.join("user-data"), profile.env.clone(), 0, transport, Arc::new(NoCustody)).unwrap();
    engine::one_engine::OneEngine::new(Arc::clone(control), profile.env.clone(), ctx)
}

/// Settings › Recover and Restart with the engine gone: it is started, and success is
/// answered only when it answers again; one that cannot start is a visible failure.
#[test]
fn recover_from_settings_starts_an_engine_that_is_gone_or_says_it_could_not() {
    use codevalanche_ai_connections::local_ai::engine::EngineOwner;
    let Some(exe) = control_plane() else { return };
    let owner = settings_owner;
    let profile = Profile::new(&exe);
    let control = Arc::new(profile.control());
    let settings = owner(&profile, &control);
    assert!(settings.status().is_none());
    settings.recover().unwrap();
    let pid = control.owned_pid().expect("the engine was started");
    assert!(settings.status().is_some());
    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    assert!(until(Duration::from_secs(5), || control.owned_pid().is_none()));
    settings.recover().unwrap();
    assert!(settings.status().is_some());
    control.shutdown();

    let blocked = Profile::new(&exe);
    let _squatter = std::net::TcpListener::bind(("127.0.0.1", blocked.port())).unwrap();
    let control = Arc::new(blocked.control());
    let error = owner(&blocked, &control).recover().expect_err("nothing answers");
    assert_eq!((error.status, error.code.as_str()), (503, "codevalanche_local_engine_unreachable"));
}

/// The lock's owner runs but cannot prove it is the engine: Settings says so,
/// with the code of the unresolved owner, and leaves the lock alone.
#[test]
fn recover_from_settings_names_a_lock_owner_that_cannot_be_identified() {
    use codevalanche_ai_connections::local_ai::engine::EngineOwner;
    let Some(exe) = control_plane() else { return };
    let profile = Profile::new(&exe);
    let control = Arc::new(profile.control());
    control.ensure_started().unwrap();
    let pid = control.owned_pid().unwrap();
    let key = codevalanche_loopback_http::proof::key_for(profile.port()).unwrap();
    // As after an app restart: the engine runs, and its key is not known here.
    codevalanche_loopback_http::proof::forget_key(profile.port());
    let error = settings_owner(&profile, &Arc::new(profile.control())).recover().expect_err("nothing answers");
    codevalanche_loopback_http::proof::register_key(profile.port(), &key);
    let kept = profile.lock().map(|lock| lock.pid);
    control.shutdown();
    assert_eq!((error.status, error.code.as_str()), (409, "codevalanche_local_engine_lock_owner_unresolved"));
    assert_eq!(error.message, "A process still holds the local engine's lock but will not identify itself, so it was left alone.");
    assert_eq!(kept, Some(f64::from(pid)));
}
