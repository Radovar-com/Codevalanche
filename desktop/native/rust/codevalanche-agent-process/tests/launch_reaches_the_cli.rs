//! What a CLI started by the app sees: the environment it was given and no
//! other, its arguments as separate words, and its prompt on standard input.
#![cfg(unix)]
use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    time::{Duration, Instant},
};

#[test]
fn the_cli_sees_only_its_own_environment_and_reads_the_prompt_from_stdin() {
    // Cargo gives this process values the CLI was never handed.
    assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());
    let cwd = tempfile::tempdir().unwrap();
    let argument = "one \"word\" & $HOME";
    let mut process = AgentProcess::spawn(Launch {
        helper: PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
        executable: PathBuf::from("/bin/sh"),
        args: ["-c", "/usr/bin/env; echo \"arg=$1\"; cat", "sh", argument].map(String::from).to_vec(),
        cwd: cwd.path().to_path_buf(),
        env: BTreeMap::from([("CV_GIVEN".to_owned(), "yes".to_owned())]),
    })
    .unwrap();
    let prompt = "line one\nwith quotes \"and\" & a prompt";
    process.write(prompt.as_bytes()).unwrap();
    process.close_stdin().unwrap();
    let (mut out, deadline) = (Vec::new(), Instant::now() + Duration::from_secs(20));
    loop {
        assert!(Instant::now() < deadline, "the CLI never ended");
        match process.recv_timeout(Duration::from_millis(50)) {
            Ok(ProcessEvent::Stdout(bytes)) => out.extend(bytes),
            Ok(ProcessEvent::Exit(code)) => break assert_eq!(code, 0),
            _ => (),
        }
    }
    let out = String::from_utf8(out).unwrap();
    assert!(out.contains("CV_GIVEN=yes\n"), "{out}");
    assert!(!out.contains("CARGO"), "the app's own environment reached the CLI: {out}");
    assert!(out.contains(&format!("arg={argument}\n")), "{out}");
    assert!(out.ends_with(prompt), "{out}");
}
