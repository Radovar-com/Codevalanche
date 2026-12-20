#![cfg(unix)]
use astra122_contained_process::{confirm, resume, Backend};
use astra122_contained_process::contained_process::{create_contained_suspended_piped, ContainmentError, ContainedPipedChild};
use base64::Engine;
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

fn gated(root: &Path, script: &str) -> ContainedPipedChild {
    create_contained_suspended_piped(Path::new("/bin/sh"), &["-c".into(), script.into()], root, &BTreeMap::new()).unwrap()
}
fn output(mut file: std::fs::File) -> std::sync::mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || { let mut bytes = Vec::new(); file.read_to_end(&mut bytes).unwrap(); tx.send(bytes).unwrap(); });
    rx
}

// Removing the pre-exec gate makes the marker appear before native admission.
#[test]
fn target_cannot_execute_before_resume_and_receives_real_pipes_cwd_env_and_literal_arguments() {
    let root = tempfile::tempdir().unwrap();
    let literal = "snow 雪 ' \" $(touch injected)\nsecond line";
    let script = "printf '%s' \"$1\" > marker; IFS= read -r line; printf '%s:%s' \"$EXPLICIT\" \"$line\"; printf 'stderr-value' >&2; exit 29";
    let mut piped = create_contained_suspended_piped(Path::new("/bin/sh"),
        &["-c".into(), script.into(), "fixture".into(), literal.into()], root.path(),
        &BTreeMap::from([("EXPLICIT".into(), "unicode ☃".into())])).unwrap();
    assert!(!root.path().join("marker").exists());
    assert_eq!(piped.child.exit_code(), None);
    let stdout = output(piped.stdout);
    let stderr = output(piped.stderr);
    resume(&mut piped.child).unwrap();
    assert!(resume(&mut piped.child).is_err(), "a gate can only be released once");
    piped.stdin.write_all(b"owned-input\n").unwrap();
    drop(piped.stdin);
    assert_eq!(stdout.recv_timeout(Duration::from_secs(5)).unwrap(), "unicode ☃:owned-input".as_bytes());
    assert_eq!(stderr.recv_timeout(Duration::from_secs(5)).unwrap(), b"stderr-value");
    assert_eq!(std::fs::read_to_string(root.path().join("marker")).unwrap(), literal);
    assert!(!root.path().join("injected").exists());
    let deadline = Instant::now() + Duration::from_secs(5);
    while piped.child.exit_code().is_none() {
        assert!(Instant::now() < deadline, "target did not exit after pipe EOF");
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(piped.child.exit_code(), Some(29));
    confirm(&mut piped.child, Duration::from_secs(1)).unwrap();
}

// A dropped/cancelled gate must never run a target as part of teardown.
#[test]
fn cancellation_and_drop_while_gated_never_execute_the_target() {
    let root = tempfile::tempdir().unwrap();
    let cancelled = gated(root.path(), "touch executed");
    let pid = cancelled.child.pid;
    drop(cancelled);
    let mut status = 0;
    assert_eq!(unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) }, -1);
    assert!(!root.path().join("executed").exists());
    let mut cancelled = gated(root.path(), "touch executed");
    confirm(&mut cancelled.child, Duration::from_secs(1)).unwrap();
    assert!(resume(&mut cancelled.child).is_err());
    assert!(!root.path().join("executed").exists());
}

// EOF on the CLOEXEC error pipe acknowledges exec; a failed exec must be Err.
#[test]
fn failed_exec_and_failed_setup_never_report_a_successful_resume() {
    let root = tempfile::tempdir().unwrap();
    let mut missing = create_contained_suspended_piped(Path::new("/missing/astra122-target"), &[], root.path(), &BTreeMap::new()).unwrap();
    assert!(matches!(resume(&mut missing.child), Err(ContainmentError::Resume(code)) if code == libc::ENOENT as u32));
    confirm(&mut missing.child, Duration::from_secs(1)).unwrap();
    assert!(create_contained_suspended_piped(Path::new("/bin/sh"), &[], &root.path().join("missing-cwd"), &BTreeMap::new()).is_err());
    for (args, env) in [
        (vec!["bad\0arg".into()], BTreeMap::new()),
        (vec![], BTreeMap::from([("BAD".into(), "value\0suffix".into())])),
    ] {
        assert!(create_contained_suspended_piped(Path::new("/bin/sh"), &args, root.path(), &env).is_err());
    }
}

// A second blocked child must not inherit the first child's exec-ack writer.
#[test]
fn separate_gated_creations_do_not_hold_each_others_exec_acknowledgments_open() {
    let root = tempfile::tempdir().unwrap();
    let mut first = gated(root.path(), "printf first");
    let mut second = gated(root.path(), "printf second");
    let stdout = output(first.stdout);
    resume(&mut first.child).unwrap();
    assert_eq!(stdout.recv_timeout(Duration::from_secs(5)).unwrap(), b"first");
    confirm(&mut first.child, Duration::from_secs(1)).unwrap();
    confirm(&mut second.child, Duration::from_secs(1)).unwrap();
}

#[test]
fn gated_path_search_uses_the_explicit_environment() {
    let root = tempfile::tempdir().unwrap();
    let mut piped = create_contained_suspended_piped(Path::new("sh"), &["-c".into(), "printf path-found".into()], root.path(),
        &BTreeMap::from([("PATH".into(), "/bin".into())])).unwrap();
    let stdout = output(piped.stdout);
    resume(&mut piped.child).unwrap();
    assert_eq!(stdout.recv_timeout(Duration::from_secs(5)).unwrap(), b"path-found");
    confirm(&mut piped.child, Duration::from_secs(1)).unwrap();
}

// BackendOwnedProcess must use the same admission gate and settle actual I/O.
#[test]
fn real_backend_owned_process_can_cancel_before_resume_and_complete_piped_io() {
    let root = tempfile::tempdir().unwrap();
    let cancelled = Backend::new(gated(root.path(), "touch cancelled-target"));
    cancelled.cancel();
    assert_eq!(cancelled.resume().unwrap_err(), "backend_process_cancelled");
    cancelled.stop().unwrap();
    assert!(cancelled.settled());
    assert!(!root.path().join("cancelled-target").exists());
    let backend = Backend::new(gated(root.path(), "IFS= read -r line; printf '%s' \"$line\"; printf err >&2; exit 17"));
    backend.resume().unwrap();
    backend.write(b"backend-input\n".to_vec()).unwrap();
    backend.close_input();
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    for sequence in 0.. {
        assert!(Instant::now() < deadline, "backend output did not settle");
        let response = backend.poll(sequence);
        assert_eq!(response["ok"], true);
        for chunk in response["chunks"].as_array().unwrap() {
            if let Some(encoded) = chunk["data"].as_str() {
                let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
                if chunk["stream"] == "stdout" { stdout.extend(bytes); } else { stderr.extend(bytes); }
            }
        }
        if backend.settled() {
            assert_eq!(response["exitCode"], 17);
            assert_eq!(response["contained"], true);
            assert_eq!(response["outputComplete"], true);
            break;
        }
    }
    assert_eq!(stdout, b"backend-input");
    assert_eq!(stderr, b"err");
}
