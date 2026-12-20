use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
#[allow(dead_code)]
#[path = "fn3a-node-support.rs"]
mod node_support;
use std::{collections::BTreeMap, path::PathBuf, time::Duration};

#[test]
fn native_binary_lookup_accepts_extensionless_and_exe_artifacts() {
    let root = tempfile::tempdir().unwrap();
    let (bare, exe) = (root.path().join("fixture"), root.path().join("fixture.exe"));
    std::fs::write(&bare, b"fixture").unwrap();
    assert_eq!(node_support::native_binary(root.path(), "fixture"), bare);
    std::fs::write(&exe, b"fixture").unwrap();
    assert_eq!(
        node_support::native_binary(root.path(), "fixture"),
        if cfg!(windows) {
            exe.clone()
        } else {
            bare.clone()
        }
    );
    std::fs::remove_file(&bare).unwrap();
    assert_eq!(node_support::native_binary(root.path(), "fixture"), exe);
}

#[test]
#[cfg(windows)]
fn supervised_child_receives_stdin_and_reports_stdout_stderr_and_closure() {
    let cwd = tempfile::tempdir().unwrap();
    let mut child = AgentProcess::spawn(Launch {
        helper: PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
        executable: PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
        args: vec!["-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), "$line=[Console]::ReadLine();[Console]::Out.WriteLine('out:'+ $line);[Console]::Error.WriteLine('err:'+ $line)".into()],
        cwd: cwd.path().to_path_buf(), env: std::env::vars().collect::<BTreeMap<_,_>>(),
    }).unwrap();
    child.write(b"native-stdio\n").unwrap();
    child.close_stdin().unwrap();
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    loop {
        match child.recv_timeout(Duration::from_secs(15)).unwrap() {
            ProcessEvent::Stdout(bytes) => stdout.extend(bytes),
            ProcessEvent::Stderr(bytes) => stderr.extend(bytes),
            ProcessEvent::Exit(code) => {
                assert_eq!(code, 0);
                break;
            }
        }
    }
    assert!(String::from_utf8_lossy(&stdout).contains("out:native-stdio"));
    assert!(String::from_utf8_lossy(&stderr).contains("err:native-stdio"));
    child.stop().unwrap();
    assert!(child.closure_confirmed());
}

#[test]
#[cfg(windows)]
fn cancellation_with_full_output_queues_settles_without_join_deadlock() {
    for _ in 0..12 {
        let cwd = tempfile::tempdir().unwrap();
        let mut child = AgentProcess::spawn(Launch {
            helper: PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
            executable: PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
            args: vec!["-NoProfile".into(),"-NonInteractive".into(),"-Command".into(),"$s='x'*16384;for($i=0;$i -lt 2000;$i++){[Console]::Out.Write($s)};Start-Sleep -Seconds 60".into()],
            cwd:cwd.path().into(),env:std::env::vars().collect(),
        }).unwrap();
        std::thread::sleep(Duration::from_millis(150));
        let (send, received) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let result = child.stop();
            let _ = send.send((result, child.closure_confirmed()));
        });
        let (result, closed) = received
            .recv_timeout(Duration::from_secs(3))
            .expect("full-queue cancellation must settle");
        result.unwrap();
        assert!(closed);
    }
}

#[test]
#[cfg(windows)]
fn stop_retains_answer_bytes_already_sent_by_the_contained_child() {
    let cwd = tempfile::tempdir().unwrap();
    let mut child=AgentProcess::spawn(Launch{
      helper:PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
      executable:PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
      args:vec!["-NoProfile".into(),"-NonInteractive".into(),"-Command".into(),"[Console]::Out.WriteLine('ready');Start-Sleep -Milliseconds 300;[Console]::Out.Write('partial-answer');[Console]::Out.Flush();New-Item -ItemType File -Path sent.flag | Out-Null;Start-Sleep -Seconds 60".into()],
      cwd:cwd.path().into(),env:std::env::vars().collect(),
    }).unwrap();
    let ready = child.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(
        matches!(ready,ProcessEvent::Stdout(ref b) if String::from_utf8_lossy(b).contains("ready"))
    );
    // Stop only once the child proves the answer bytes left it; a fixed sleep
    // raced PowerShell's start-up on a loaded machine.
    let sent = cwd.path().join("sent.flag");
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while !sent.exists() {
        assert!(std::time::Instant::now() < deadline, "the child never wrote its answer");
        std::thread::sleep(Duration::from_millis(20));
    }
    let tail = child.stop_and_drain().unwrap();
    // The first chunk normally holds only "ready"; under load it may already carry the answer.
    let first = match ready { ProcessEvent::Stdout(b) => b, _ => Vec::new() };
    let bytes: Vec<u8> = first.into_iter().chain(tail
        .into_iter()
        .flat_map(|e| match e {
            ProcessEvent::Stdout(bytes) => bytes,
            _ => Vec::new(),
        }))
        .collect();
    assert!(String::from_utf8_lossy(&bytes).contains("partial-answer"));
    assert!(child.closure_confirmed());
}
