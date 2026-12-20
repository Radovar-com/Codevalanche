//! Sol #37 S37-01 with the real helper (Linux in the cloud; the sweep itself
//! answers UNKNOWN there): a CLI that never stops writing output, an owner
//! that reads none of it while it asks for the turn's processes. The helper
//! sends the answer ahead of its waiting output, and the owner keeps reading
//! output while it waits, so the answer comes back well within the 950 ms
//! the actors give an End.
#[cfg(unix)]
#[test]
fn n10_s37_01_the_real_helper_answers_while_its_cli_floods_output() {
    use codevalanche_agent_process::{turn_processes, AgentProcess, Launch, ProcessEvent};
    use std::{collections::BTreeMap, path::PathBuf, time::{Duration, Instant}};
    let cwd = tempfile::tempdir().unwrap();
    let mut env = BTreeMap::new();
    env.insert("PATH".to_owned(), std::env::var("PATH").unwrap_or_default());
    let mut process = AgentProcess::spawn_retaining_children(Launch {
        helper: PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
        executable: PathBuf::from("/bin/sh"),
        args: vec!["-c".into(), "while :; do printf '%01000d\\n' 0; done".into()],
        cwd: cwd.path().to_path_buf(),
        env,
    })
    .unwrap();
    // Let the output fill every queue on the way first.
    std::thread::sleep(Duration::from_millis(500));
    for _ in 0..3 {
        let asked = Instant::now();
        let answer = process
            .turn_answer(turn_processes::TurnBegan::at(turn_processes::clock()), Duration::from_millis(950))
            .unwrap();
        assert!(answer.is_some(), "no answer within 950 ms while the CLI floods output (S37-01)");
        assert!(asked.elapsed() < Duration::from_millis(950));
    }
    // The output read while waiting is still there, first.
    assert!(matches!(process.recv_timeout(Duration::from_secs(5)).unwrap(), ProcessEvent::Stdout(_)));
    process.stop().unwrap();
    assert!(process.closure_confirmed());
}

/// S37-05 (RV2 N2): a CLI that never reads its input. The owner has written
/// more than the pipe holds; the helper still reads and answers a turn
/// request (its stdin has its own writer).
#[cfg(unix)]
#[test]
fn n10_s37_05_a_cli_that_never_reads_its_input_does_not_block_the_answer() {
    use codevalanche_agent_process::{turn_processes, AgentProcess, Launch};
    use std::{collections::BTreeMap, path::PathBuf, time::Duration};
    let cwd = tempfile::tempdir().unwrap();
    let mut env = BTreeMap::new();
    env.insert("PATH".to_owned(), std::env::var("PATH").unwrap_or_default());
    let mut process = AgentProcess::spawn_retaining_children(Launch {
        helper: PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
        executable: PathBuf::from("/bin/sh"),
        args: vec!["-c".into(), "sleep 30".into()],
        cwd: cwd.path().to_path_buf(),
        env,
    })
    .unwrap();
    // Far more than a pipe holds (64 KiB), well under what the loopback
    // socket buffers, so this write itself returns.
    process.write(&vec![b'x'; 512 * 1024]).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let answer = process
        .turn_answer(turn_processes::TurnBegan::at(turn_processes::clock()), Duration::from_millis(950))
        .unwrap();
    assert!(answer.is_some(), "the helper stopped reading requests while the CLI ignored its input (S37-05 N2)");
    process.stop().unwrap();
    assert!(process.closure_confirmed());
}
