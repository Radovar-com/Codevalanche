use codevalanche_workspace_web_core::{CommandSpec, NativeProcessService, ProcessService};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
fn program() -> PathBuf {
    let p = std::env::var_os("FN6_PROCESS_FIXTURE").map_or_else(
        || {
            let root = std::env::var_os("CARGO_TARGET_DIR")
                .expect("FN6_PROCESS_FIXTURE or CARGO_TARGET_DIR is required for FN6 native tests");
            PathBuf::from(root)
                .join("debug")
                .join("examples")
                .join(format!(
                    "fn6-process-fixture{}",
                    std::env::consts::EXE_SUFFIX
                ))
        },
        PathBuf::from,
    );
    assert!(
        p.is_file(),
        "build fn6-process-fixture before native process tests"
    );
    p
}
fn fixture() -> tempfile::TempDir {
    let root = std::env::var_os("FN6_TEST_ROOT")
        .expect("FN6_TEST_ROOT must name an isolated worktree temporary directory");
    tempfile::tempdir_in(root).unwrap()
}
#[test]
fn native_runner_preserves_arguments_explicit_environment_stdin_and_stderr() {
    let root = fixture();
    let mut spec = CommandSpec::new(program(), root.path());
    spec.args = vec!["echo".into(), "spaces and $ metacharacters".into()];
    spec.env.insert("FN6_VALUE".into(), "explicit".into());
    spec.input = b"input".to_vec();
    let output = NativeProcessService
        .run(&spec, &AtomicBool::new(false))
        .unwrap();
    assert_eq!(output.exit_code, Some(0));
    assert_eq!(output.stdout, "spaces and $ metacharacters|explicit|input");
    assert_eq!(output.stderr, "diagnostic");
}
#[test]
fn native_runner_bounds_combined_output_and_cancellation() {
    let root = fixture();
    let mut spec = CommandSpec::new(program(), root.path());
    spec.args = vec!["flood".into()];
    spec.max_output = 4096;
    let error = NativeProcessService
        .run(&spec, &AtomicBool::new(false))
        .unwrap_err();
    assert_eq!(error.code, "process_output_limit");
    let cancelled = AtomicBool::new(true);
    spec.args = vec!["sleep".into()];
    let started = Instant::now();
    assert_eq!(
        NativeProcessService
            .run(&spec, &cancelled)
            .unwrap_err()
            .code,
        "process_cancelled"
    );
    assert!(started.elapsed() < Duration::from_secs(2));
    cancelled.store(false, Ordering::Release);
    spec.timeout_ms = 200;
    assert_eq!(
        NativeProcessService
            .run(&spec, &cancelled)
            .unwrap_err()
            .code,
        "process_timed_out"
    );
}
#[test]
fn a_transfer_ends_on_silence_and_not_on_how_long_it_works() {
    let root = fixture();
    let mut spec = CommandSpec::new(program(), root.path());
    spec.args = vec!["work".into()];
    spec.timeout_ms = 900;
    let run = |spec: &CommandSpec| NativeProcessService.run(spec, &AtomicBool::new(false));
    assert_eq!(run(&spec).unwrap_err().code, "process_timed_out");
    spec.ends_on_silence = true;
    assert_eq!(run(&spec).unwrap().exit_code, Some(0));
    spec.args = vec!["sleep".into()];
    assert_eq!(run(&spec).unwrap_err().code, "process_timed_out");
}
#[test]
fn native_logged_process_stops_only_its_owned_lifetime() {
    let root = fixture();
    let mut spec = CommandSpec::new(program(), root.path());
    spec.args = vec!["sleep".into()];
    let log = root.path().join("preview.log");
    let mut process = NativeProcessService.spawn(&spec, &log).unwrap();
    assert!(process.id() > 0);
    assert_eq!(process.try_wait().unwrap(), None);
    process.stop().unwrap();
    process.stop().unwrap();
    assert!(process.try_wait().unwrap().is_some());
}
#[test]
fn native_logged_process_bounds_its_retained_output() {
    let root = fixture();
    let mut spec = CommandSpec::new(program(), root.path());
    spec.args = vec!["flood".into()];
    spec.max_output = 64 * 1024;
    let log = root.path().join("bounded.log");
    let mut process = NativeProcessService.spawn(&spec, &log).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while process.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    process.stop().unwrap();
    let bytes = std::fs::read(log).unwrap();
    assert!(
        bytes.len() <= spec.max_output,
        "retained {} bytes for cap {}",
        bytes.len(),
        spec.max_output
    );
    assert!(String::from_utf8_lossy(&bytes).contains("earlier preview output trimmed"));
}
