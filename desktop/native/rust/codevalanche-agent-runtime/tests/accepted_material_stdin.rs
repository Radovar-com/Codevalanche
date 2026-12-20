#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[test]
fn logical_stdin_above_frame_limit_preserves_bytes_and_serializes_concurrent_messages() {
    let tmp = support::temporary();
    let log = tmp.path().join("stdin.txt");
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_LOG".into(), log.to_str().unwrap().into());
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let process = AgentProcess::spawn_with_helper_runner(
        Launch {
            helper: support::helper(),
            executable: PathBuf::from(
                std::env::var_os("FN3_GEMINI_FIXTURE").expect("FN3_GEMINI_FIXTURE required"),
            ),
            args: vec!["--fixture-mode".into(), "success".into()],
            cwd: tmp.path().into(),
            env,
        },
        runner,
        Box::new(|| Ok(Box::new(()))),
    )
    .unwrap();
    let process = Arc::new(Mutex::new(process));
    let first = format!(
        "{}€{}\n",
        "A".repeat(8 * 1024 * 1024 - 1),
        "A".repeat(1024 * 1024)
    );
    let second = format!("{}\n", "B".repeat(3 * 1024 * 1024));
    let threads = [first.clone(), second.clone()]
        .into_iter()
        .map(|bytes| {
            let process = process.clone();
            std::thread::spawn(move || process.lock().unwrap().write(bytes.as_bytes()))
        })
        .collect::<Vec<_>>();
    let outcomes = threads
        .into_iter()
        .map(|t| t.join().unwrap())
        .collect::<Vec<_>>();
    let mut process = process.lock().unwrap();
    if outcomes.iter().any(Result::is_err) {
        let _ = process.stop_and_drain();
        assert!(
            outcomes.iter().all(Result::is_ok),
            "logical write was rejected: {:?}",
            outcomes
        );
    }
    process.close_stdin().unwrap();
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut exited = false;
    while Instant::now() < deadline {
        if let Ok(ProcessEvent::Exit(_)) = process.recv_timeout(Duration::from_millis(10)) {
            exited = true;
            break;
        }
    }
    process.stop_and_drain().unwrap();
    assert!(exited);
    let bytes = std::fs::read(&log).unwrap();
    assert!(
        bytes == format!("{first}{second}").as_bytes()
            || bytes == format!("{second}{first}").as_bytes()
    );
    assert!(process.closure_confirmed());
}
