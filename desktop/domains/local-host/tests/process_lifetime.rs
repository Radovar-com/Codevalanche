#![cfg(windows)]
use codevalanche_process_supervisor::bounded_probe::{ProbeError, run};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

// The fixture is this test executable. No installed executable, personal home,
// project, or machine configuration is modified.
#[test]
fn native_process_fixture() {
    match std::env::var("LOCAL_HOST_FIXTURE_MODE").as_deref() {
        Ok("flood") => {
            use std::io::Write;
            std::io::stdout()
                .write_all(&vec![b'x'; 4 * 1024 * 1024 + 4096])
                .unwrap();
        }
        Ok("tree") => {
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "native_process_fixture", "--nocapture"])
                .env("LOCAL_HOST_FIXTURE_MODE", "descendant")
                .spawn()
                .unwrap();
            let _ = child.wait();
        }
        Ok("descendant") => {
            std::thread::sleep(Duration::from_millis(900));
            std::fs::write(
                std::env::var_os("LOCAL_HOST_FIXTURE_MARKER").unwrap(),
                b"orphan",
            )
            .unwrap();
        }
        _ => {}
    }
}

#[test]
fn bounded_native_runner_rejects_output_overflow_without_hanging() {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "native_process_fixture", "--nocapture"])
        .env("LOCAL_HOST_FIXTURE_MODE", "flood");
    let start = Instant::now();
    assert!(matches!(
        run(
            &mut command,
            Duration::from_secs(5),
            8192,
            &AtomicBool::new(false)
        ),
        Err(ProbeError::OutputLimit)
    ));
    assert!(start.elapsed() < Duration::from_secs(5));
}

#[test]
fn deadline_kills_owned_native_descendants_and_closes_inherited_pipes() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(format!("tree-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let marker = root.join("orphan-marker");
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "native_process_fixture", "--nocapture"])
        .env("LOCAL_HOST_FIXTURE_MODE", "tree")
        .env("LOCAL_HOST_FIXTURE_MARKER", &marker);
    let start = Instant::now();
    assert!(matches!(
        run(
            &mut command,
            Duration::from_millis(200),
            4 * 1024 * 1024,
            &AtomicBool::new(false)
        ),
        Err(ProbeError::TimedOut)
    ));
    assert!(start.elapsed() < Duration::from_secs(2));
    std::thread::sleep(Duration::from_millis(1100));
    assert!(!marker.exists(), "descendant outlived its owning job");
    std::fs::remove_dir_all(root).unwrap();
}
