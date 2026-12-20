mod support;
use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_host::*;
use codevalanche_computer_use_protocol::*;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;
use support::*;

struct LabelBackend {
    inner: Backend,
    label: String,
}
impl ComputerUseBackend for LabelBackend {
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
    fn observe(&mut self, target: &Target) -> Result<BackendObservation> {
        let mut observation = self.inner.observe(target)?;
        observation.accessibility.as_mut().unwrap().tree = format!(
            "control=50000 name=\"{}\" enabled=true box=0,0,100,100 [index=1]",
            self.label
        );
        Ok(observation)
    }
    fn act(&mut self, target: &Target, action: &ComputerUseAction) -> Result<()> {
        self.inner.act(target, action)
    }
    fn release_inputs(&mut self) {}
}

#[test]
fn unicode_adjacent_pay_labels_wait_for_approval_before_any_native_effect() {
    let mut missing = Vec::new();
    for label in ["Pay付款", "付款Pay"] {
        let effects = Arc::new(AtomicUsize::new(0));
        let counter = effects.clone();
        let text = label.to_owned();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../tests/.tmp")
            .join(format!("computer-use-unicode-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let host = NativeHost::with_backend(move || {
            Ok(ComputerUseHost::new(
                LabelBackend {
                    inner: Backend { effects: counter },
                    label: text,
                },
                ComputerUseGrantStore::empty(root.join("rules.json")),
            )
            .with_control_port(NativeControl::new(uuid::Uuid::new_v4().to_string(), || {
                OwnedInputCleanup::Complete
            })))
        });
        let runtime = ComputerUseRuntime::new(
            host,
            Arc::new(|| Ok(true)),
            Arc::new(|| Ok(false)),
            Collaborators::default(),
        );
        runtime.bind_run_workspace("run", "workspace").unwrap();
        runtime.attach_run_approver("run", Arc::new(Allow));
        let session = started_session(&runtime.request(begin()));
        let observed = runtime.request(envelope(
            "run",
            ComputerUseRequest::Observe {
                session_id: session.id.clone(),
                include_screenshot: true,
                include_accessibility: true,
            },
        ));
        let ComputerUseResponse::Observation { observation } = observed.response else {
            panic!("observation")
        };
        let (asker, questions) = deferred_approver();
        runtime.attach_run_approver("run", asker);
        let worker = runtime.clone();
        let request = std::thread::spawn(move || {
            worker.request(envelope(
                "run",
                ComputerUseRequest::Act {
                    session_id: session.id,
                    target_id: session.target.id,
                    observation_id: observation.id,
                    actions: vec![ComputerUseAction::Invoke { element_index: 1 }],
                },
            ))
        });
        match questions.recv_timeout(Duration::from_secs(1)) {
            Ok((question, answer)) => {
                let risk = question.risky_action.unwrap();
                assert_eq!(risk.category, "pay");
                assert_eq!(risk.target.as_deref(), Some(label));
                assert_eq!(
                    effects.load(Ordering::SeqCst),
                    0,
                    "{label} had an effect before approval"
                );
                answer.respond(ApprovalDecision::Deny);
                assert_error(
                    &request.join().unwrap(),
                    ComputerUseErrorCode::ActionConfirmationRequired,
                );
                assert_eq!(effects.load(Ordering::SeqCst), 0);
            }
            Err(_) => {
                let response = request.join().unwrap();
                missing.push(format!(
                    "{label}: effects={}, response={:?}",
                    effects.load(Ordering::SeqCst),
                    response.response
                ));
            }
        }
    }
    assert!(
        missing.is_empty(),
        "The original JavaScript asks for these payment actions: {}",
        missing.join("; ")
    );
}
