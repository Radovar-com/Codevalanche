use super::*;
use std::{
    collections::HashMap,
    sync::{mpsc, OnceLock, Weak},
    thread,
};

struct Gate {
    first: AtomicBool,
    entered: AtomicBool,
    released: Mutex<bool>,
    changed: Condvar,
}
static GATES: OnceLock<Mutex<HashMap<u32, Weak<Gate>>>> = OnceLock::new();
struct ArmedGate(Arc<Gate>);
impl ArmedGate {
    fn new(pid: u32) -> Self {
        let gate = Arc::new(Gate {
            first: AtomicBool::new(true),
            entered: AtomicBool::new(false),
            released: Mutex::new(false),
            changed: Condvar::new(),
        });
        GATES
            .get_or_init(Default::default)
            .lock()
            .unwrap()
            .insert(pid, Arc::downgrade(&gate));
        Self(gate)
    }
    fn wait(&self) {
        let deadline = Instant::now() + Duration::from_secs(3);
        while !self.0.entered.load(Ordering::Acquire) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(2));
        }
        assert!(
            self.0.entered.load(Ordering::Acquire),
            "owned stop did not reach its pre-kill gate"
        );
    }
    fn release(&self) {
        *self.0.released.lock().unwrap() = true;
        self.0.changed.notify_all();
    }
}
impl Drop for ArmedGate {
    fn drop(&mut self) {
        self.release();
    }
}
pub(super) fn before_kill(pid: u32) {
    let gate = GATES
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .get(&pid)
        .and_then(Weak::upgrade);
    if let Some(gate) = gate.filter(|gate| gate.first.swap(false, Ordering::AcqRel)) {
        gate.entered.store(true, Ordering::Release);
        let mut released = gate.released.lock().unwrap();
        while !*released {
            released = gate.changed.wait(released).unwrap();
        }
    }
}
fn fixture(published: bool) -> (tempfile::TempDir, Arc<ProcessHost>, Arc<Owned>) {
    let test_root =
        PathBuf::from(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required"))
            .canonicalize()
            .unwrap();
    let own_tools = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
        .join(".fn4-tools")
        .canonicalize()
        .unwrap();
    assert!(test_root.starts_with(own_tools));
    let target =
        PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").expect("CARGO_TARGET_DIR required"))
            .canonicalize()
            .unwrap();
    let executable = std::env::current_exe().unwrap();
    // In the profile folder; how far above the test it is depends on the Cargo version.
    let probe = executable
        .ancestors()
        .skip(1)
        .map(|dir| dir.join(format!("fn4-voice-engine-probe{}", std::env::consts::EXE_SUFFIX)))
        .find(|probe| probe.is_file())
        .expect("build the fn4-voice-engine target first so its owned process probe exists");
    assert!(probe.canonicalize().unwrap().starts_with(target));
    let temp = tempfile::tempdir_in(test_root).unwrap();
    let model = temp.path().join("model.bin");
    std::fs::write(&model, b"model").unwrap();
    let mut cfg = VoiceConfig::for_profile(temp.path().into(), temp.path().join("unused-ort.dll"));
    #[cfg(windows)]
    for key in ["SystemRoot", "windir"] {
        cfg.engine_options.base_environment.insert(
            key.into(),
            std::env::var(key).expect("Windows system directory required"),
        );
    }
    cfg.engine_options.readiness_timeout_ms = 2000;
    cfg.engine_options.poll_ms = 10;
    cfg.engine_options.stop_timeout_ms = 1000;
    cfg.engine_options.gpu_backend = Some(temp.path().join("absent-gpu.dll"));
    cfg.engine_options.on_event = Some(Arc::new(|_| {}));
    let cfg = Arc::new(cfg);
    let host = Arc::new(ProcessHost::new(cfg.clone()));
    let owned = if published {
        host.start(&probe, &model, "fixture", &AtomicBool::new(false))
            .unwrap();
        host.current.lock().unwrap().as_ref().unwrap().clone()
    } else {
        host.spawn(
            &probe,
            &model,
            "fixture",
            &AtomicBool::new(false),
            &[],
            &cfg.engine_options.base_environment,
        )
        .unwrap()
    };
    (temp, host, owned)
}
#[test]
fn concurrent_host_stop_waits_for_taken_child_cleanup_to_complete() {
    let (_temp, host, owned) = fixture(true);
    let gate = ArmedGate::new(owned.info.pid);
    let a = host.clone();
    let first = thread::spawn(move || a.stop());
    gate.wait();
    let alive_at_gate = codevalanche_projects::recovery::process_alive(owned.info.pid);
    let b = host.clone();
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let (done_tx, done_rx) = mpsc::sync_channel(1);
    let second = thread::spawn(move || {
        entered_tx.send(()).unwrap();
        done_tx.send(b.stop()).unwrap();
    });
    entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let premature = done_rx.recv_timeout(Duration::from_millis(100)).ok();
    gate.release();
    first.join().unwrap().unwrap();
    if premature.is_none() {
        done_rx
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap();
    }
    second.join().unwrap();
    assert_eq!(alive_at_gate, Some(true));
    assert!(
        premature.is_none(),
        "second stop reported success while the taken child was still alive"
    );
    assert_eq!(
        codevalanche_projects::recovery::process_alive(owned.info.pid),
        Some(false)
    );
}
#[test]
fn startup_retirement_waits_for_direct_owned_stop_completion() {
    let (_temp, host, owned) = fixture(false);
    let gate = ArmedGate::new(owned.info.pid);
    let a = owned.clone();
    let first = thread::spawn(move || a.stop());
    gate.wait();
    let alive_at_gate = codevalanche_projects::recovery::process_alive(owned.info.pid);
    let b = host.clone();
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let (done_tx, done_rx) = mpsc::sync_channel(1);
    let second = thread::spawn(move || {
        entered_tx.send(()).unwrap();
        done_tx.send(b.retire()).unwrap();
    });
    entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let premature = done_rx.recv_timeout(Duration::from_millis(100)).ok();
    gate.release();
    first.join().unwrap().unwrap();
    if premature.is_none() {
        done_rx
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap();
    }
    second.join().unwrap();
    host.stop().unwrap();
    assert_eq!(alive_at_gate, Some(true));
    assert!(
        premature.is_none(),
        "startup retirement treated stop-requested as stop-completed"
    );
    assert_eq!(
        codevalanche_projects::recovery::process_alive(owned.info.pid),
        Some(false)
    );
}
