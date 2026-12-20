mod support;
use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_host::*;
use codevalanche_computer_use_protocol::*;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};
use support::*;

struct Blocking {
    inner: Backend,
    entered: mpsc::Sender<()>,
    gate: mpsc::Receiver<()>,
    block: Arc<AtomicBool>,
}

struct Escaping {
    inner: Backend,
    escape: Arc<AtomicBool>,
}
impl ComputerUseBackend for Escaping {
    fn capabilities(&self) -> Result<CapabilitySnapshot> {
        self.inner.capabilities()
    }
    fn list_apps(&mut self) -> Result<Vec<Application>> {
        self.inner.list_apps()
    }
    fn list_windows(&mut self, id: Option<&str>) -> Result<Vec<Target>> {
        self.inner.list_windows(id)
    }
    fn launch_app(&mut self, id: &str) -> Result<()> {
        self.inner.launch_app(id)
    }
    fn observe(&mut self, t: &Target) -> Result<BackendObservation> {
        self.inner.observe(t)
    }
    fn act(&mut self, t: &Target, a: &ComputerUseAction) -> Result<()> {
        self.inner.act(t, a)
    }
    fn release_inputs(&mut self) {}
    fn emergency_stop_requested(&self) -> bool {
        self.escape.swap(false, Ordering::SeqCst)
    }
}
impl ComputerUseBackend for Blocking {
    fn capabilities(&self) -> Result<CapabilitySnapshot> {
        self.inner.capabilities()
    }
    fn list_apps(&mut self) -> Result<Vec<Application>> {
        self.inner.list_apps()
    }
    fn list_windows(&mut self, id: Option<&str>) -> Result<Vec<Target>> {
        self.inner.list_windows(id)
    }
    fn launch_app(&mut self, id: &str) -> Result<()> {
        self.inner.launch_app(id)
    }
    fn observe(&mut self, t: &Target) -> Result<BackendObservation> {
        if self.block.swap(false, Ordering::SeqCst) {
            self.entered.send(()).unwrap();
            self.gate.recv_timeout(Duration::from_secs(10)).unwrap();
        }
        self.inner.observe(t)
    }
    fn act(&mut self, t: &Target, a: &ComputerUseAction) -> Result<()> {
        self.inner.act(t, a)
    }
    fn release_inputs(&mut self) {}
}
fn blocked() -> (
    Arc<ComputerUseRuntime>,
    mpsc::Receiver<()>,
    mpsc::Sender<()>,
    Arc<AtomicBool>,
) {
    let (entered, events) = mpsc::channel();
    let (release, gate) = mpsc::channel();
    let block = Arc::new(AtomicBool::new(false));
    let flag = block.clone();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/.tmp")
        .join(format!("computer-use-races-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let host = NativeHost::with_backend(move || {
        Ok(ComputerUseHost::new(
            Blocking {
                inner: Backend {
                    effects: Arc::new(AtomicUsize::new(0)),
                },
                entered,
                gate,
                block: flag,
            },
            ComputerUseGrantStore::empty(root.join("rules.json")),
        )
        .with_control_port(NativeControl::new(uuid::Uuid::new_v4().to_string(), || {
            OwnedInputCleanup::Complete
        })))
    });
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| Ok(false)),
        Collaborators::default(),
    );
    r.bind_run_workspace("run", "workspace").unwrap();
    r.attach_run_approver("run", Arc::new(Allow));
    (r, events, release, block)
}
#[test]
fn stop_fences_blocked_capture_without_waiting_for_dispatch_thread() {
    let (r, entered, release, block) = blocked();
    let session = started_session(&r.request(begin()));
    block.store(true, Ordering::SeqCst);
    let worker = r.clone();
    let id = session.id.clone();
    let task = std::thread::spawn(move || {
        worker.request(envelope(
            "run",
            ComputerUseRequest::Observe {
                session_id: id,
                include_screenshot: true,
                include_accessibility: true,
            },
        ))
    });
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let start = Instant::now();
    let stopped = r.stop_active_session();
    let elapsed = start.elapsed();
    let snapshot = r.read_snapshot();
    release.send(()).unwrap();
    let response = task.join().unwrap();
    assert!(
        elapsed < Duration::from_millis(300),
        "Stop waited {elapsed:?}"
    );
    assert!(!stopped.ok);
    assert!(matches!(
        snapshot.authority.applied_state,
        AppliedState::Stopping | AppliedState::Unknown
    ));
    assert!(snapshot.latest_observation.is_none());
    assert_error(&response, ComputerUseErrorCode::Interrupted);
    let deadline = Instant::now() + Duration::from_secs(2);
    while r.read_snapshot().active_session.is_some() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(r.read_snapshot().active_session.is_none());
}

#[test]
fn physical_escape_withdraws_projection_while_capture_is_blocked() {
    let (r, entered, release, block) = blocked();
    let session = started_session(&r.request(begin()));
    block.store(true, Ordering::SeqCst);
    let worker = r.clone();
    let task = std::thread::spawn(move || {
        worker.request(envelope(
            "run",
            ComputerUseRequest::Observe {
                session_id: session.id,
                include_screenshot: true,
                include_accessibility: true,
            },
        ))
    });
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    r.native_host().control().unwrap().latch_physical_escape();
    let deadline = Instant::now() + Duration::from_millis(500);
    while r.read_snapshot().authority.applied_state == AppliedState::Active
        && Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(10));
    }
    let snapshot = r.read_snapshot();
    release.send(()).unwrap();
    let response = task.join().unwrap();
    assert_ne!(
        snapshot.authority.applied_state,
        AppliedState::Active,
        "Esc must withdraw UI authority before capture returns"
    );
    assert!(snapshot.latest_observation.is_none());
    assert_error(&response, ComputerUseErrorCode::Interrupted);
}

#[test]
fn run_retirement_never_stops_a_different_live_owner() {
    let f = fixture(true);
    f.runtime.attach_run_approver("run", Arc::new(Allow));
    let session = started_session(&f.runtime.request(begin()));
    f.runtime
        .bind_run_workspace("other", "other-workspace")
        .unwrap();
    f.runtime.end_run("other", StopReason::OwnerExited);
    assert_eq!(
        f.runtime.read_snapshot().active_session.unwrap().id,
        session.id
    );
    assert!(f.runtime.stop_active_session().ok);
}

#[test]
fn initial_listener_reentry_delivers_strictly_increasing_cursors() {
    let f = fixture(true);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let weak = Arc::downgrade(&f.runtime);
    let subscription = f.runtime.subscribe_authority(
        0,
        Arc::new(move |a| {
            let first = {
                let mut seen = sink.lock().unwrap();
                let first = seen.is_empty();
                seen.push(a.seq);
                first
            };
            if first {
                weak.upgrade().unwrap().computer_use_enabled_changed(true);
            }
        }),
    );
    f.runtime.computer_use_enabled_changed(false);
    drop(subscription);
    assert!(seen.lock().unwrap().windows(2).all(|p| p[0] < p[1]));
}

#[test]
fn timed_out_native_admission_is_fenced_before_the_worker_returns() {
    let (entered, events) = mpsc::channel();
    let (release, gate) = mpsc::channel();
    let block = Arc::new(AtomicBool::new(true));
    let flag = block.clone();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/.tmp")
        .join(format!("computer-use-timeout-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let host = NativeHost::with_backend(move || {
        Ok(ComputerUseHost::new(
            Blocking {
                inner: Backend {
                    effects: Arc::new(AtomicUsize::new(0)),
                },
                entered,
                gate,
                block: flag,
            },
            ComputerUseGrantStore::empty(root.join("rules.json")),
        )
        .with_control_port(NativeControl::new(uuid::Uuid::new_v4().to_string(), || {
            OwnedInputCleanup::Complete
        })))
    })
    .with_request_timeout(Duration::from_millis(500));
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| Ok(false)),
        Collaborators::default(),
    );
    r.bind_run_workspace("run", "workspace").unwrap();
    r.attach_run_approver("run", Arc::new(Allow));
    // First begin/approval does not capture. The first observation remains in flight.
    let session = started_session(&r.request(begin()));
    let worker = r.clone();
    let task = std::thread::spawn(move || {
        worker.request(envelope(
            "run",
            ComputerUseRequest::Observe {
                session_id: session.id,
                include_screenshot: true,
                include_accessibility: true,
            },
        ))
    });
    events.recv_timeout(Duration::from_secs(5)).unwrap();
    let response = task.join().unwrap();
    let fenced = r
        .native_host()
        .control()
        .unwrap()
        .snapshot()
        .admission_closed;
    release.send(()).unwrap();
    assert_error(&response, ComputerUseErrorCode::Unavailable);
    assert!(fenced, "A timed-out worker must not retain control");
}

#[test]
fn stop_during_lazy_native_startup_is_not_reported_as_confirmed_cleanup() {
    let (entered, events) = mpsc::channel();
    let (release, gate) = mpsc::channel();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/.tmp")
        .join(format!("computer-use-startup-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let host = NativeHost::with_backend(move || {
        entered.send(()).unwrap();
        gate.recv_timeout(Duration::from_secs(5)).unwrap();
        Ok(ComputerUseHost::new(
            Backend {
                effects: Arc::new(AtomicUsize::new(0)),
            },
            ComputerUseGrantStore::empty(root.join("rules.json")),
        )
        .with_control_port(NativeControl::new(uuid::Uuid::new_v4().to_string(), || {
            OwnedInputCleanup::Complete
        })))
    });
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| Ok(false)),
        Collaborators::default(),
    );
    r.bind_run_workspace("run", "workspace").unwrap();
    let worker = r.clone();
    let task = std::thread::spawn(move || worker.request(begin()));
    events.recv_timeout(Duration::from_secs(5)).unwrap();
    let result = r.stop_active_session();
    let state = r.read_snapshot().authority.applied_state;
    release.send(()).unwrap();
    assert_error(&task.join().unwrap(), ComputerUseErrorCode::Interrupted);
    assert!(!result.ok);
    assert_eq!(state, AppliedState::Stopping);
    assert!(r.read_snapshot().active_session.is_none());
}

#[test]
fn native_event_subscriber_can_read_status_without_deadlocking_dispatch() {
    let escape = Arc::new(AtomicBool::new(false));
    let flag = escape.clone();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/.tmp")
        .join(format!("computer-use-reentry-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let host = NativeHost::with_backend(move || {
        Ok(ComputerUseHost::new(
            Escaping {
                inner: Backend {
                    effects: Arc::new(AtomicUsize::new(0)),
                },
                escape: flag,
            },
            ComputerUseGrantStore::empty(root.join("rules.json")),
        )
        .with_control_port(NativeControl::new(uuid::Uuid::new_v4().to_string(), || {
            OwnedInputCleanup::Complete
        })))
    })
    .with_request_timeout(Duration::from_millis(500));
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| Ok(false)),
        Collaborators::default(),
    );
    r.bind_run_workspace("run", "workspace").unwrap();
    r.attach_run_approver("run", Arc::new(Allow));
    started_session(&r.request(begin()));
    let (tx, rx) = mpsc::channel();
    let weak = Arc::downgrade(&r);
    let subscription = r.subscribe_authority(
        r.read_snapshot().authority.seq,
        Arc::new(move |a| {
            if a.applied_state == AppliedState::Stopped {
                let result = weak.upgrade().unwrap().status().is_ok();
                let _ = tx.send(result);
            }
        }),
    );
    escape.store(true, Ordering::SeqCst);
    let result = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    drop(subscription);
    assert!(result, "A projection listener's native read must complete");
}
