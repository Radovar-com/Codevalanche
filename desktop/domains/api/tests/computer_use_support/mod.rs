//! The real Computer Use runtime over a scripted operating system, shared by
//! the tests of its guards.
#![allow(dead_code, reason = "each test file uses its own part")]
pub use codevalanche_computer_use_host::*;
pub use codevalanche_desktop_domain_api::computer_use::{protocol::*, *};
pub use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};

pub const WAIT: Duration = Duration::from_secs(10);

/// What the scripted operating system does, changed by a test while it runs.
#[derive(Default)]
pub struct Script {
    pub effects: AtomicUsize,
    pub other_identity: AtomicBool,
    pub cleanup_pending: AtomicBool,
    /// Taken by the next window listing: it reports that it entered, then waits.
    pub hold_windows: Mutex<Option<Hold>>,
    /// The same, for the next application listing.
    pub hold_apps: Mutex<Option<Hold>>,
    /// The same, for the next read of the person's setting: the value it
    /// answers is the one from before the wait.
    pub hold_setting: Mutex<Option<Hold>>,
}
pub type Hold = (mpsc::Sender<()>, mpsc::Receiver<()>);
/// Arms one hold: the first end says it was reached, the second lets it go on.
pub fn hold(slot: &Mutex<Option<Hold>>) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
    let (entered, entries) = mpsc::channel();
    let (release, released) = mpsc::channel();
    *slot.lock().unwrap() = Some((entered, released));
    (entries, release)
}
fn pass(slot: &Mutex<Option<Hold>>) {
    let hold = slot.lock().unwrap().take();
    if let Some((entered, release)) = hold {
        entered.send(()).unwrap();
        release.recv_timeout(WAIT).unwrap();
    }
}
/// What the workspace card and the log were told.
#[derive(Default)]
pub struct Records {
    pub activity: Mutex<Vec<ActivityRecord>>,
    pub journal: Mutex<Vec<String>>,
    pub on_settle: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}
impl WorkspaceActivity for Records {
    fn record(&self, record: ActivityRecord) {
        self.activity.lock().unwrap().push(record);
    }
    fn settle(&self, _: &str, _: &str, _: ApprovalDecision) -> Result<()> {
        let hook = self.on_settle.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
        Ok(())
    }
}
impl RunJournal for Records {
    fn record(&self, _: &str, event: &str, fields: BTreeMap<String, String>) {
        self.journal.lock().unwrap().push(format!("{event} {fields:?}"));
    }
}
struct Backend(Arc<Script>);
pub fn window() -> Target {
    Target {
        id: "window".into(),
        app_id: "editor".into(),
        title: Some("Test document".into()),
        bounds: Rect { x: 0., y: 0., width: 100., height: 100. },
        scale_factor: 1.,
        control_tier: ControlTier::Full,
    }
}
impl ComputerUseBackend for Backend {
    fn capabilities(&self) -> Result<CapabilitySnapshot> {
        Ok(CapabilitySnapshot {
            platform: ComputerUsePlatform::Windows,
            capture: true,
            accessibility: true,
            input: true,
            global_escape: true,
            screen_recording_permission: PermissionStatus::NotRequired,
            accessibility_permission: PermissionStatus::NotRequired,
        })
    }
    fn list_apps(&mut self) -> Result<Vec<Application>> {
        pass(&self.0.hold_apps);
        let digest = if self.0.other_identity.load(Ordering::SeqCst) { "b" } else { "a" };
        let app = |id: &str, name: &str, windows| Application {
            id: id.into(),
            identity: ApplicationIdentity { canonical_id: format!("test-{id}"), digest: digest.repeat(64) },
            display_name: name.into(),
            is_running: true,
            windows,
        };
        Ok(vec![app("editor", "Test Editor", vec![window()]), app("other", "Other App", vec![])])
    }
    fn list_windows(&mut self, _: Option<&str>) -> Result<Vec<Target>> {
        pass(&self.0.hold_windows);
        Ok(vec![window()])
    }
    fn launch_app(&mut self, _: &str) -> Result<()> {
        self.0.effects.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn observe(&mut self, _: &Target) -> Result<BackendObservation> {
        Ok(BackendObservation { captured_at_ms: 100, screenshot: None, accessibility: None })
    }
    fn act(&mut self, _: &Target, _: &ComputerUseAction) -> Result<()> {
        self.0.effects.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn release_inputs(&mut self) {}
    fn try_release_inputs(&mut self) -> Result<()> {
        if self.0.cleanup_pending.load(Ordering::SeqCst) {
            return Err(error(ComputerUseErrorCode::Unavailable, "computer_use_owned_input_cleanup_unconfirmed"));
        }
        Ok(())
    }
}

pub struct Fixture {
    pub runtime: Arc<ComputerUseRuntime>,
    pub script: Arc<Script>,
    pub enabled: Arc<AtomicBool>,
    pub records: Arc<Records>,
    pub folder: tempfile::TempDir,
}
pub fn fixture() -> Fixture {
    fixture_answering_within(None)
}
pub fn fixture_answering_within(limit: Option<Duration>) -> Fixture {
    let folder = tempfile::tempdir().unwrap();
    let rules = folder.path().join("rules.json");
    let script = Arc::new(Script::default());
    let enabled = Arc::new(AtomicBool::new(true));
    let (backend, cleanup, switch) = (script.clone(), script.clone(), enabled.clone());
    let setting = script.clone();
    let records = Arc::new(Records::default());
    let mut host = NativeHost::with_backend(move || {
        Ok(ComputerUseHost::new(Backend(backend), ComputerUseGrantStore::empty(rules)).with_control_port(
            NativeControl::new(uuid::Uuid::new_v4().to_string(), move || {
                if cleanup.cleanup_pending.load(Ordering::SeqCst) {
                    OwnedInputCleanup::Pending
                } else {
                    OwnedInputCleanup::Complete
                }
            }),
        ))
    });
    if let Some(limit) = limit {
        host = host.with_request_timeout(limit);
    }
    let runtime = ComputerUseRuntime::new(
        host,
        Arc::new(move || {
            let on = switch.load(Ordering::SeqCst);
            pass(&setting.hold_setting);
            Ok(on)
        }),
        Arc::new(|| Ok(false)),
        Collaborators { activity: Some(records.clone()), journal: Some(records.clone()) },
    );
    runtime.bind_run_workspace("run", "workspace").unwrap();
    Fixture { runtime, script, enabled, records, folder }
}
pub fn envelope(run: &str, request: ComputerUseRequest) -> RequestEnvelope {
    RequestEnvelope {
        protocol_version: PROTOCOL_VERSION.into(),
        request_id: uuid::Uuid::new_v4().to_string(),
        run_id: run.into(),
        turn_id: "turn".into(),
        request,
    }
}
pub fn begin(run: &str) -> RequestEnvelope {
    envelope(
        run,
        ComputerUseRequest::BeginSession {
            app_id: "editor".into(),
            window_id: "window".into(),
            grant_id: "grant".into(),
            full_access: false,
        },
    )
}
pub fn code(response: &ResponseEnvelope) -> ComputerUseErrorCode {
    match &response.response {
        ComputerUseResponse::Error { error } => error.code,
        other => panic!("expected a refusal, got {other:?}"),
    }
}
pub fn session(response: ResponseEnvelope) -> ComputerUseSession {
    match response.response {
        ComputerUseResponse::SessionStarted { session } => session,
        other => panic!("expected a session, got {other:?}"),
    }
}
pub struct Always;
impl RunApprover for Always {
    fn request(&self, _: ApprovalQuestion, responder: ApprovalResponder) {
        responder.respond(ApprovalDecision::AllowAlways);
    }
}
pub struct Person(pub mpsc::Sender<(ApprovalQuestion, ApprovalResponder)>);
impl RunApprover for Person {
    fn request(&self, question: ApprovalQuestion, responder: ApprovalResponder) {
        self.0.send((question, responder)).unwrap();
    }
}
pub fn person(runtime: &ComputerUseRuntime) -> mpsc::Receiver<(ApprovalQuestion, ApprovalResponder)> {
    let (sender, questions) = mpsc::channel();
    runtime.attach_run_approver("run", Arc::new(Person(sender)));
    questions
}
/// A started session and one risky action on it (Ctrl+Enter sends).
pub fn risky_action(f: &Fixture) -> RequestEnvelope {
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let session = session(f.runtime.request(begin("run")));
    let observe = ComputerUseRequest::Observe {
        session_id: session.id.clone(),
        include_screenshot: true,
        include_accessibility: true,
    };
    let ComputerUseResponse::Observation { observation } = f.runtime.request(envelope("run", observe)).response else {
        panic!("no observation")
    };
    envelope(
        "run",
        ComputerUseRequest::Act {
            session_id: session.id,
            target_id: session.target.id,
            observation_id: observation.id,
            actions: vec![ComputerUseAction::Press { keys: vec!["ctrl+enter".into()] }],
        },
    )
}

