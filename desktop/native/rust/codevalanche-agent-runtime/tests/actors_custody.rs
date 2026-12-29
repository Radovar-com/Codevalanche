use codevalanche_agent_process::{AgentProcess, HelperRunner, Launch, ProbeError, ProbeOutput};
use std::{
    collections::BTreeMap,
    process::Command,
    sync::{atomic::AtomicBool, mpsc::SyncSender, Arc},
    time::Duration,
};
#[path = "support/actors.rs"]
mod support;
struct Refusing;
impl HelperRunner for Refusing {
    fn run(
        &self,
        _: &mut Command,
        _: Duration,
        _: usize,
        _: &AtomicBool,
        started: SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        let _ = started.send(Err(ProbeError::Containment));
        Err(ProbeError::Containment)
    }
}
#[test]
fn captured_helper_cannot_spawn_target_before_ack_and_revocation_gate() {
    let temp = support::temporary();
    let marker = temp.path().join("target");
    let (runner, captured, release) = support::runner();
    let gate_marker = marker.clone();
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_MARKER".into(), marker.to_str().unwrap().into());
    let launch = Launch {
        helper: support::helper(),
        executable: support::fixture(),
        args: vec!["claude".into()],
        cwd: temp.path().into(),
        env,
    };
    let gate_entered = Arc::new(AtomicBool::new(false));
    let observed_gate = gate_entered.clone();
    let spawned = std::thread::spawn(move || {
        AgentProcess::spawn_with_helper_runner(
            launch,
            runner,
            Box::new(move || {
                observed_gate.store(true, std::sync::atomic::Ordering::Release);
                assert!(!gate_marker.exists());
                Err(std::io::Error::other("revoked"))
            }),
        )
    });
    captured.recv_timeout(Duration::from_secs(5)).unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert!(!marker.exists());
    release.send(true).unwrap();
    assert!(spawned.join().unwrap().is_err());
    assert!(gate_entered.load(std::sync::atomic::Ordering::Acquire));
    assert!(!marker.exists());
}
struct MissingAck;
impl HelperRunner for MissingAck {
    fn run(
        &self,
        _: &mut Command,
        _: Duration,
        _: usize,
        _: &AtomicBool,
        started: SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        drop(started);
        Err(ProbeError::Cancelled)
    }
}
#[test]
fn missing_captured_ack_never_enters_setup() {
    let temp = support::temporary();
    let marker = temp.path().join("setup");
    let observed = marker.clone();
    let launch = Launch {
        helper: support::helper(),
        executable: support::fixture(),
        args: vec!["claude".into()],
        cwd: temp.path().into(),
        env: support::environment(),
    };
    assert!(AgentProcess::spawn_with_helper_runner(
        launch,
        Arc::new(MissingAck),
        Box::new(move || {
            std::fs::write(observed, b"bad")?;
            Ok(Box::new(()))
        })
    )
    .is_err());
    assert!(!marker.exists());
}
#[test]
fn captured_helper_with_refused_release_never_starts_target() {
    let temp = support::temporary();
    let marker = temp.path().join("target");
    let (runner, _, release) = support::runner();
    release.send(false).unwrap();
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_MARKER".into(), marker.to_str().unwrap().into());
    let launch = Launch {
        helper: support::helper(),
        executable: support::fixture(),
        args: vec!["claude".into()],
        cwd: temp.path().into(),
        env,
    };
    assert!(
        AgentProcess::spawn_with_helper_runner(launch, runner, Box::new(|| Ok(Box::new(()))))
            .is_err()
    );
    assert!(!marker.exists());
}
#[test]
fn full_transport_queue_stop_drains_and_closes_real_containment() {
    let temp = support::temporary();
    let (runner, captured, release) = support::runner();
    release.send(true).unwrap();
    let launch = Launch {
        helper: support::helper(),
        executable: support::fixture(),
        args: vec!["claude".into()],
        cwd: temp.path().into(),
        env: support::environment(),
    };
    let mut child =
        AgentProcess::spawn_with_helper_runner(launch, runner, Box::new(|| Ok(Box::new(()))))
            .unwrap();
    captured.recv_timeout(Duration::from_secs(5)).unwrap();
    child.write(b"{\"type\":\"user\"}\n").unwrap();
    std::thread::sleep(Duration::from_millis(200));
    let tail = child.stop_and_drain().unwrap();
    assert!(child.closure_confirmed());
    // The pipe may hand over the same lines in few or many pieces.
    let lines: usize = tail
        .iter()
        .map(|event| match event {
            codevalanche_agent_process::ProcessEvent::Stdout(bytes) => {
                bytes.iter().filter(|byte| **byte == b'\n').count()
            }
            _ => 0,
        })
        .sum();
    assert_eq!(lines, 102);
}
#[test]
fn refused_capture_cannot_release_setup_or_start_target() {
    let root =
        std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned temporary root");
    let temp = tempfile::tempdir_in(root).unwrap();
    let marker = temp.path().join("target-marker");
    let gate_marker = marker.clone();
    let launch = Launch {
        helper: temp.path().join("missing-helper"),
        executable: temp.path().join("missing-target"),
        args: vec![],
        cwd: temp.path().to_owned(),
        env: BTreeMap::new(),
    };
    let result = AgentProcess::spawn_with_helper_runner(
        launch,
        Arc::new(Refusing),
        Box::new(move || {
            std::fs::write(gate_marker, b"bad")?;
            Ok(Box::new(()))
        }),
    );
    assert!(result.is_err());
    assert!(!marker.exists());
}
