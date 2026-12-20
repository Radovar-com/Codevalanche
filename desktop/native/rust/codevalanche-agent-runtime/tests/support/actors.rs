use codevalanche_agent_process::{HelperRunner, ProbeError, ProbeOutput};
use codevalanche_agent_runtime::{actors::*, ports::*, AgentResult};
use serde_json::{json, Value};
use std::{
    io::Read,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};
pub fn temporary() -> tempfile::TempDir {
    let root =
        std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must be an owned temporary root");
    tempfile::tempdir_in(root).unwrap()
}
pub fn helper() -> PathBuf {
    PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("build and set FN3_AGENT_HELPER"))
}
pub fn fixture() -> PathBuf {
    PathBuf::from(std::env::var_os("FN3_ACTOR_FIXTURE").expect("build and set FN3_ACTOR_FIXTURE"))
}
pub fn environment() -> std::collections::BTreeMap<String, String> {
    let mut env = std::collections::BTreeMap::new();
    #[cfg(windows)]
    env.insert(
        "SystemRoot".into(),
        std::env::var("FN3_SYSTEM_ROOT")
            .expect("FN3_SYSTEM_ROOT must be the explicit Windows system directory"),
    );
    env
}
/// Fixture-only authority: the existing native OwnedProcess creates containment
/// before resume. It does not claim desktop transaction qualification.
pub struct FixtureRunner {
    pub captured: mpsc::SyncSender<()>,
    pub release: Mutex<mpsc::Receiver<bool>>,
}
impl HelperRunner for FixtureRunner {
    fn run(
        &self,
        command: &mut Command,
        _: Duration,
        _: usize,
        cancel: &AtomicBool,
        started: mpsc::SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        let mut child =
            codevalanche_process_supervisor::bounded_exchange::OwnedProcess::spawn(command)?;
        let mut stdout = child.take_stdout().ok_or(ProbeError::Io)?;
        let mut stderr = child.take_stderr().ok_or(ProbeError::Io)?;
        let out = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).map(|_| bytes)
        });
        let err = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            stderr.read_to_end(&mut bytes)
        });
        let _ = self.captured.send(());
        let acknowledged = loop {
            if cancel.load(Ordering::Acquire) {
                break false;
            }
            match self
                .release
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_millis(5))
            {
                Ok(value) => break value,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => break false,
            }
        };
        let _ = started.send(if acknowledged {
            Ok(())
        } else {
            Err(ProbeError::Containment)
        });
        while acknowledged && !cancel.load(Ordering::Acquire) {
            if child.try_wait().map_err(|_| ProbeError::Io)?.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        child.terminate();
        let stdout = out
            .join()
            .map_err(|_| ProbeError::Io)?
            .map_err(|_| ProbeError::Io)?;
        err.join()
            .map_err(|_| ProbeError::Io)?
            .map_err(|_| ProbeError::Io)?;
        if !acknowledged {
            return Err(ProbeError::Containment);
        }
        if cancel.load(Ordering::Acquire) {
            Err(ProbeError::Cancelled)
        } else {
            Ok(ProbeOutput {
                success: true,
                stdout,
            })
        }
    }
}
pub fn runner() -> (
    Arc<FixtureRunner>,
    mpsc::Receiver<()>,
    mpsc::SyncSender<bool>,
) {
    let (tx, captured) = mpsc::sync_channel(1);
    let (release, rx) = mpsc::sync_channel(1);
    (
        Arc::new(FixtureRunner {
            captured: tx,
            release: Mutex::new(rx),
        }),
        captured,
        release,
    )
}
pub struct Authority(pub Arc<AtomicBool>);
impl ActorAuthority for Authority {
    fn before_setup(&self) -> std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        if self.0.load(Ordering::Acquire) {
            Ok(Box::new(()))
        } else {
            Err(std::io::Error::other("revoked"))
        }
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.0.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err(codevalanche_agent_runtime::AgentError::new(
                403, "revoked", "revoked",
            ))
        }
    }
}
pub struct Model {
    pub facts: ModelFacts,
    pub root: PathBuf,
    pub env: std::collections::BTreeMap<String, String>,
}
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial {
            executable: fixture(),
            args: args.to_vec(),
            cwd: self.root.clone(),
            environment: self.env.clone(),
        })
    }
}
#[derive(Default)]
pub struct Sink(
    pub Mutex<Vec<Value>>,
    pub Mutex<Vec<codevalanche_agent_runtime::actors::ActorResult>>,
);
impl ActorEventSink for Sink {
    fn result(&self, result: codevalanche_agent_runtime::actors::ActorResult) -> AgentResult<()> {
        self.1.lock().unwrap().push(result);
        Ok(())
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.0.lock().unwrap().push(event);
        Ok(())
    }
}
pub fn resources(
    root: &std::path::Path,
    runner: Arc<dyn HelperRunner>,
    sink: Arc<Sink>,
) -> ActorResources {
    resources_with_environment(root, runner, sink, environment())
}
pub fn resources_with_environment(
    root: &std::path::Path,
    runner: Arc<dyn HelperRunner>,
    sink: Arc<Sink>,
    env: std::collections::BTreeMap<String, String>,
) -> ActorResources {
    ActorResources {
        accepted_material: None,
        model: Arc::new(Model {
            facts: ModelFacts {
                choice: ModelChoice {
                    connection_id: "fixture-account".into(),
                    driver_id: "fixture-driver".into(),
                    model_id: "fixture-model".into(),
                    harness_id: "fixture-harness".into(),
                },
                account: json!("fixture-account"),
                bound_usage: BoundUsage::Unknown,
                model: json!({}),
                connection: json!({}),
                credential_generation: "fixture-generation".into(),
            },
            root: root.into(),
            env,
        }),
        authority: Arc::new(Authority(Arc::new(AtomicBool::new(true)))),
        runner,
        sink,
    }
}
pub fn wait_until(test: impl Fn() -> bool) {
    let end = std::time::Instant::now() + Duration::from_secs(10);
    while !test() {
        assert!(std::time::Instant::now() < end, "fixture deadline exceeded");
        std::thread::sleep(Duration::from_millis(10));
    }
}
