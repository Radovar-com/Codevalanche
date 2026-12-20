#![cfg(windows)]
use codevalanche_cli_discovery::{ProbeFailure, ProbeInvocation, Runtime, StdRuntime};
use std::{
    collections::BTreeMap,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[test]
fn fixture_child() {
    match std::env::var("A11_PIPE_FIXTURE_ROLE").as_deref() {
        Ok("descendant") => {
            std::thread::sleep(Duration::from_millis(2000));
            if let Ok(marker) = std::env::var("A11_PIPE_FIXTURE_SENTINEL") {
                std::fs::write(marker, b"survived ownership").unwrap();
            }
        }
        Ok("witness") => std::thread::sleep(Duration::from_millis(5000)),
        Ok("parent") => {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args(["--exact", "fixture_child", "--nocapture"])
                .env("A11_PIPE_FIXTURE_ROLE", "descendant")
                .stdin(Stdio::null())
                .stdout(Stdio::inherit())
                .stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x0800_0000);
            }
            let child = command.spawn().expect("synthetic descendant");
            println!("owned-fixture-descendant={}", child.id());
            // The direct shim exits while its own descendant keeps the pipe open.
        }
        _ => {}
    }
}

#[test]
fn real_cli_probe_deadline_includes_descendant_stdout_and_leaves_an_unrelated_witness_alive() {
    let executable = std::env::current_exe().unwrap();
    let mut witness_command = Command::new(&executable);
    witness_command
        .args(["--exact", "fixture_child", "--nocapture"])
        .env("A11_PIPE_FIXTURE_ROLE", "witness")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        witness_command.creation_flags(0x0800_0000);
    }
    let mut witness = witness_command.spawn().expect("unrelated witness");
    let marker = std::env::temp_dir().join(format!(
        "a11-probe-owned-descendant-{}.txt",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&marker);
    let start = Instant::now();
    let result = StdRuntime.run(ProbeInvocation {
        executable: executable.to_string_lossy().into_owned(),
        args: vec![
            "--exact".into(),
            "fixture_child".into(),
            "--nocapture".into(),
        ],
        timeout_ms: 250,
        env: BTreeMap::from([
            ("A11_PIPE_FIXTURE_ROLE".into(), "parent".into()),
            (
                "A11_PIPE_FIXTURE_SENTINEL".into(),
                marker.to_string_lossy().into_owned(),
            ),
        ]),
    });
    let elapsed = start.elapsed();
    std::thread::sleep(Duration::from_millis(2100));
    let survived = marker.exists();
    let _ = std::fs::remove_file(&marker);
    let witness_alive = witness.try_wait().unwrap().is_none();
    let _ = witness.kill();
    let _ = witness.wait();
    eprintln!(
        "deadline_ms=250 elapsed_ms={} result={:?} unrelated_witness_alive={}",
        elapsed.as_millis(),
        result.failure,
        witness_alive
    );
    assert!(witness_alive, "another owner's process was affected");
    assert!(
        !survived,
        "a descendant survived its probe owner and wrote after settlement"
    );
    assert!(
        elapsed < Duration::from_millis(1200),
        "reader settlement exceeded the operation deadline: {elapsed:?}"
    );
    assert_eq!(result.failure, Some(ProbeFailure::TimedOut));
}

#[test]
fn healthy_empty_nonzero_and_bounded_output_remain_distinct() {
    // The project already requires Node. Its exact executable can be supplied by
    // the test lane; no user profile, shell startup file or NODE_OPTIONS is read.
    let node = std::env::var("CODEVALANCHE_TEST_NODE").unwrap_or_else(|_| "node.exe".into());
    let invocation = |script: &str| ProbeInvocation {
        executable: node.clone(),
        args: vec!["-e".into(), script.into()],
        timeout_ms: 2000,
        env: ["PATH", "SystemRoot", "WINDIR"]
            .into_iter()
            .filter_map(|key| std::env::var(key).ok().map(|value| (key.to_owned(), value)))
            .collect(),
    };
    let empty = StdRuntime.run(invocation("process.exit(0)"));
    assert!(empty.ok, "healthy empty probe: {empty:?}");
    assert_eq!(empty.stdout, "");
    assert_eq!(empty.failure, None);
    let failed = StdRuntime.run(invocation("process.exit(7)"));
    assert!(!failed.ok);
    assert_eq!(failed.failure, Some(ProbeFailure::ExitNonzero));
    let large = StdRuntime.run(invocation("process.stdout.write('x'.repeat(70000))"));
    assert_eq!(large.failure, Some(ProbeFailure::OutputLimit));
}
#[test]
fn cancellation_owns_the_same_child_and_finishes_without_a_reader_thread() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    let cancellation = Arc::new(AtomicBool::new(false));
    let signal = cancellation.clone();
    let canceller = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        signal.store(true, Ordering::Release)
    });
    let start = Instant::now();
    let result = codevalanche_cli_discovery::run_probe_with_cancellation(
        ProbeInvocation {
            executable: std::env::current_exe()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            args: vec![
                "--exact".into(),
                "fixture_child".into(),
                "--nocapture".into(),
            ],
            timeout_ms: 4000,
            env: BTreeMap::from([("A11_PIPE_FIXTURE_ROLE".into(), "witness".into())]),
        },
        &cancellation,
    );
    canceller.join().unwrap();
    assert_eq!(result.failure, Some(ProbeFailure::Cancelled));
    assert!(start.elapsed() < Duration::from_millis(1200));
}
