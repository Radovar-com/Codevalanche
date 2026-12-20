mod support;
use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_host::*;
use codevalanche_computer_use_protocol::*;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc,
};
use std::time::Duration;
use support::*;

struct Discovery {
    inner: Backend,
    block: Arc<AtomicBool>,
    entered: mpsc::Sender<()>,
    gate: mpsc::Receiver<()>,
}
impl ComputerUseBackend for Discovery {
    fn capabilities(&self) -> Result<CapabilitySnapshot> {
        self.inner.capabilities()
    }
    fn list_apps(&mut self) -> Result<Vec<Application>> {
        if self.block.swap(false, Ordering::SeqCst) {
            self.entered.send(()).unwrap();
            self.gate.recv_timeout(Duration::from_secs(5)).unwrap();
        }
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
}
#[test]
fn superseded_answer_cannot_write_a_persistent_grant_after_discovery_returns() {
    let (entered, events) = mpsc::channel();
    let (release, gate) = mpsc::channel();
    let block = Arc::new(AtomicBool::new(false));
    let flag = block.clone();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/.tmp")
        .join(format!("computer-use-consent-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let host = NativeHost::with_backend(move || {
        Ok(ComputerUseHost::new(
            Discovery {
                inner: Backend {
                    effects: Arc::new(AtomicUsize::new(0)),
                },
                block: flag,
                entered,
                gate,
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
    let (asker, questions) = deferred_approver();
    r.attach_run_approver("run", asker);
    let worker = r.clone();
    let first = std::thread::spawn(move || worker.request(begin()));
    let (_, answer) = questions.recv_timeout(Duration::from_secs(5)).unwrap();
    block.store(true, Ordering::SeqCst);
    answer.respond(ApprovalDecision::AllowAlways);
    events.recv_timeout(Duration::from_secs(5)).unwrap();
    // Revocation cancels this nonce while native discovery is still blocked.
    // The run itself remains registered: its generation cannot hide a missing nonce fence.
    let revoker = r.clone();
    let revoked = std::thread::spawn(move || revoker.revoke_rule("grant"));
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while r.read_snapshot().authority.pending_approvals != 0 && std::time::Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(5));
    }
    release.send(()).unwrap();
    let _ = revoked.join().unwrap();
    assert_error(&first.join().unwrap(), ComputerUseErrorCode::Interrupted);
    assert!(
        r.status().unwrap()["rules"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["decision"] != "allow")
    );
}
