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
    /// Starts the helper below the turn guardian, as the app does on Linux.
    pub guarded: bool,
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
        #[cfg(target_os = "linux")]
        let mut guardian = self.guarded.then(|| below_guardian(command));
        #[cfg(target_os = "linux")]
        let command = guardian.as_mut().map_or(command, |guardian| &mut guardian.command);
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
            std::thread::park_timeout(Duration::from_millis(5));
        }
        #[cfg(target_os = "linux")]
        if let Some(guardian) = guardian {
            // The end of this pipe tells the guardian to end what it holds.
            drop(guardian.owner);
            for _ in 0..1000 {
                if child.try_wait().map_err(|_| ProbeError::Io)?.is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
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
type Started = (Arc<FixtureRunner>, mpsc::Receiver<()>, mpsc::SyncSender<bool>);
pub fn runner() -> Started {
    started(false)
}
/// A runner whose helper is below the turn guardian (Linux); elsewhere the
/// same as [`runner`].
#[allow(dead_code, reason = "only the tests that count processes need it")]
pub fn guarded_runner() -> Started {
    started(true)
}
fn started(guarded: bool) -> Started {
    let (tx, captured) = mpsc::sync_channel(1);
    let (release, rx) = mpsc::sync_channel(1);
    (
        Arc::new(FixtureRunner {
            captured: tx,
            release: Mutex::new(rx),
            guarded,
        }),
        captured,
        release,
    )
}
/// The guardian's command, and the pipe that keeps what it started alive.
#[cfg(target_os = "linux")]
struct BelowGuardian {
    command: Command,
    owner: std::io::PipeWriter,
    _launch: tempfile::TempDir,
}
/// The same helper command, started by the real turn guardian: on Linux only
/// a helper below it can count what its CLI left running.
#[cfg(target_os = "linux")]
fn below_guardian(command: &Command) -> BelowGuardian {
    use std::os::{fd::AsRawFd, unix::process::CommandExt};
    let launch = temporary();
    let file = launch.path().join("launch.json");
    let cwd = command
        .get_current_dir()
        .map_or_else(|| std::env::current_dir().unwrap(), PathBuf::from);
    let args: Vec<_> = command.get_args().map(|arg| arg.to_str().unwrap()).collect();
    std::fs::write(
        &file,
        json!({
            "format": "codevalanche.agent-turn-guardian-launch/v1",
            "workspaceRoot": cwd, "cwd": cwd, "ownerPid": std::process::id(),
            "executable": command.get_program().to_str().unwrap(), "args": args,
            "attemptId": "00000000-0000-4000-8000-000000000001",
            "processIdentity": "00000000-0000-4000-8000-000000000002",
        })
        .to_string(),
    )
    .unwrap();
    let mut guarded = Command::new(helper().with_file_name("codevalanche-process-supervisor"));
    guarded.arg("--agent-turn-guardian").arg(&file).current_dir(&cwd);
    for (name, value) in command.get_envs() {
        match value {
            Some(value) => guarded.env(name, value),
            None => guarded.env_remove(name),
        };
    }
    let (read, owner) = std::io::pipe().unwrap();
    // SAFETY: every call here is async-signal-safe; the closure owns the read end.
    unsafe {
        guarded.pre_exec(move || {
            // OwnedProcess made it the leader of a group, and a leader cannot
            // open the session the guardian needs: step out, then open it.
            if libc::setpgid(0, libc::getpgid(libc::getppid())) < 0 || libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            // The guardian reads it as descriptor 3. When it already is 3,
            // dup2 changes nothing, so close-on-exec is cleared on its own.
            if libc::dup2(read.as_raw_fd(), 3) < 0 || libc::fcntl(3, libc::F_SETFD, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    BelowGuardian { command: guarded, owner, _launch: launch }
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
/// The same model held on the app's own local engine.
pub struct LocalModel(pub Arc<dyn ModelReservation>);
impl ModelReservation for LocalModel {
    fn facts(&self) -> &ModelFacts {
        self.0.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.0.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.0.launch_material(args)
    }
    fn holds_local_engine(&self) -> bool {
        true
    }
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
    assert!(within(Duration::from_secs(10), test), "fixture deadline exceeded");
}
/// Whether it came to be before `limit`.
pub fn within(limit: Duration, test: impl Fn() -> bool) -> bool {
    let end = std::time::Instant::now() + limit;
    while !test() {
        if std::time::Instant::now() >= end { return false; }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}
