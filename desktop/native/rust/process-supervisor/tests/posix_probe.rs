#![cfg(unix)]

use codevalanche_process_supervisor::bounded_probe::{run, ProbeError};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

#[test]
fn probe_preserves_arguments_and_waits_for_the_output_pipe() {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", "printf '%s' \"$1\"", "fixture", "space ; $(not-a-command)"]);
    let output = run(&mut command, Duration::from_secs(2), 1024, &AtomicBool::new(false))
        .expect("POSIX probe should execute without a shell wrapper");
    assert!(output.success);
    assert_eq!(output.stdout, b"space ; $(not-a-command)");
}

#[test]
fn an_inherited_output_pipe_cannot_hold_a_probe_past_its_deadline() {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", "sleep 30 & exit 0"]);
    let started = Instant::now();
    assert_eq!(run(&mut command, Duration::from_millis(150), 1024, &AtomicBool::new(false)).unwrap_err(), ProbeError::TimedOut);
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[test]
fn excess_output_is_refused_instead_of_truncated() {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", "printf 12345"]);
    assert_eq!(run(&mut command, Duration::from_secs(2), 4, &AtomicBool::new(false)).unwrap_err(), ProbeError::OutputLimit);
}

#[test]
fn cancellation_is_checked_before_spawn() {
    let mut command = Command::new("/no/such/executable");
    assert_eq!(run(&mut command, Duration::from_secs(2), 1024, &AtomicBool::new(true)).unwrap_err(), ProbeError::Cancelled);
}
