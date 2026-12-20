#![allow(dead_code)]
use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_host::*;
use codevalanche_computer_use_protocol::*;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc,
};

pub struct Fixture {
    pub runtime: Arc<ComputerUseRuntime>,
    pub enabled: Arc<AtomicBool>,
    pub killed: Arc<AtomicBool>,
    pub effects: Arc<AtomicUsize>,
}
pub fn fixture(enabled: bool) -> Fixture {
    let enabled = Arc::new(AtomicBool::new(enabled));
    let killed = Arc::new(AtomicBool::new(false));
    let effects = Arc::new(AtomicUsize::new(0));
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/.tmp")
        .join(format!("computer-use-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let e = effects.clone();
    let host = NativeHost::with_backend(move || {
        let port = NativeControl::new(uuid::Uuid::new_v4().to_string(), || {
            OwnedInputCleanup::Complete
        });
        Ok(ComputerUseHost::new(
            Backend { effects: e },
            ComputerUseGrantStore::empty(root.join("rules.json")),
        )
        .with_control_port(port))
    });
    let local = enabled.clone();
    let remote = killed.clone();
    let runtime = ComputerUseRuntime::new(
        host,
        Arc::new(move || Ok(local.load(Ordering::SeqCst))),
        Arc::new(move || Ok(remote.load(Ordering::SeqCst))),
        Collaborators::default(),
    );
    runtime.bind_run_workspace("run", "workspace").unwrap();
    Fixture {
        runtime,
        enabled,
        killed,
        effects,
    }
}
pub fn app() -> Application {
    Application {
        id: "editor".into(),
        identity: ApplicationIdentity {
            canonical_id: "test-editor".into(),
            digest: "a".repeat(64),
        },
        display_name: "Test Editor".into(),
        is_running: true,
        windows: vec![target()],
    }
}
pub fn target() -> Target {
    Target {
        id: "window".into(),
        app_id: "editor".into(),
        title: Some("Test document".into()),
        bounds: Rect {
            x: 0.,
            y: 0.,
            width: 100.,
            height: 100.,
        },
        scale_factor: 1.,
        control_tier: ControlTier::Full,
    }
}
pub struct Backend {
    pub effects: Arc<AtomicUsize>,
}
impl ComputerUseBackend for Backend {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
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
    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        Ok(vec![app()])
    }
    fn list_windows(&mut self, _: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(vec![target()])
    }
    fn launch_app(&mut self, _: &str) -> Result<(), ComputerUseError> {
        Ok(())
    }
    fn observe(&mut self, _: &Target) -> Result<BackendObservation, ComputerUseError> {
        Ok(BackendObservation {
            captured_at_ms: 100,
            screenshot: Some(Screenshot {
                id: "shot".into(),
                mime_type: "image/png".into(),
                data_base64: "cGl4ZWxz".into(),
                width: 100,
                height: 100,
                origin_x: 0.,
                origin_y: 0.,
                scale_factor: 1.,
            }),
            accessibility: Some(AccessibilityState {
                tree: "control=50000 name=\"Send\" enabled=true box=0,0,10,10 [index=1]".into(),
                focused_element: None,
                selected_text: Some("private".into()),
            }),
        })
    }
    fn act(&mut self, _: &Target, _: &ComputerUseAction) -> Result<(), ComputerUseError> {
        self.effects.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn release_inputs(&mut self) {}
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
pub fn begin() -> RequestEnvelope {
    envelope(
        "run",
        ComputerUseRequest::BeginSession {
            app_id: "editor".into(),
            window_id: "window".into(),
            grant_id: "grant".into(),
            full_access: false,
        },
    )
}
pub fn assert_error(r: &ResponseEnvelope, code: ComputerUseErrorCode) {
    let ComputerUseResponse::Error { error } = &r.response else {
        panic!("expected {code:?}, got {:?}", r.response)
    };
    assert_eq!(error.code, code, "{}", error.message);
}
pub fn started_session(r: &ResponseEnvelope) -> ComputerUseSession {
    let ComputerUseResponse::SessionStarted { session } = &r.response else {
        panic!("session: {:?}", r.response)
    };
    session.clone()
}
pub struct Allow;
impl RunApprover for Allow {
    fn request(&self, _: ApprovalQuestion, responder: ApprovalResponder) {
        responder.respond(ApprovalDecision::AllowAlways);
    }
}
struct Deferred(mpsc::Sender<(ApprovalQuestion, ApprovalResponder)>);
impl RunApprover for Deferred {
    fn request(&self, q: ApprovalQuestion, r: ApprovalResponder) {
        self.0.send((q, r)).unwrap();
    }
}
pub fn deferred_approver() -> (
    Arc<dyn RunApprover>,
    mpsc::Receiver<(ApprovalQuestion, ApprovalResponder)>,
) {
    let (s, r) = mpsc::channel();
    (Arc::new(Deferred(s)), r)
}
