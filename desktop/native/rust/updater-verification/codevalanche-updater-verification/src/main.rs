//! codevalanche-updater-verification binary — one JSON job in on stdin, ONE JSON
//! verdict line out on stdout.
//!
//! Exit codes are part of the contract, because a caller that only reads the
//! exit code must still fail closed:
//!   0 — `admit` (and `--taxonomy`, which prints the vocabulary and stops)
//!   1 — `refuse` (typed; see the verdict's `refusalCode` and `detail`)
//!
//! Anything unexpected — an unreadable stdin, an oversized frame, a job that
//! does not parse — is a `refuse` with `refusalCode: "job_malformed"` and every
//! check `not_evaluated`, never a default-and-continue.

#![warn(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]
#![forbid(unsafe_code)]

use std::io::{BufReader, Read, Write};
use std::path::Path;
use std::process::ExitCode;

use codevalanche_updater_verification::{
    handoff_job, handoff_job_with_receipt, reconcile_handoff_job, taxonomy_line, verify_job,
    HandoffAction, HandoffLine, VerdictLine, VerificationJob, MAX_FRAME_BYTES,
};

fn main() -> ExitCode {
    let stdout = std::io::stdout();

    let arguments = match std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string())
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(arguments) => arguments,
        Err(_) => return emit_verdict(&stdout, &VerdictLine::job_malformed(
            "command-line argument is not valid UTF-8".to_string(),
        )),
    };
    if arguments.iter().any(|argument| argument == "--taxonomy")
    {
        #[expect(
            clippy::expect_used,
            reason = "taxonomy contains only static string and enum collections with infallible serde serialization"
        )]
        let line = serde_json::to_string(&taxonomy_line())
            .expect("taxonomy serialization of a static value cannot fail");
        return match emit_line(&stdout, &line) {
            Ok(()) => ExitCode::from(0),
            Err(()) => ExitCode::from(2),
        };
    }

    let handoff_action = arguments
        .windows(2)
        .find(|pair| pair.first().is_some_and(|flag| flag == "--handoff"))
        .and_then(|pair| pair.get(1))
        .and_then(|action| match action.as_str() {
            "open" => Some(HandoffAction::Open),
            "install" => Some(HandoffAction::Install),
            _ => None,
        });
    let allow_recorded_rollback = arguments
        .iter()
        .any(|argument| argument == "--allow-recorded-rollback");
    let argument_value = |name: &str| {
        arguments
            .windows(2)
            .find(|pair| pair.first().is_some_and(|flag| flag == name))
            .and_then(|pair| pair.get(1))
            .map(String::as_str)
    };
    let receipt = argument_value("--receipt").zip(argument_value("--operation-id"));
    let reconcile = arguments
        .iter()
        .any(|argument| argument == "--reconcile-handoff");

    let frame = match read_single_frame() {
        Ok(frame) => frame,
        Err(detail) => return emit_verdict(&stdout, &VerdictLine::job_malformed(detail)),
    };

    let job: VerificationJob = match serde_json::from_str(&frame) {
        Ok(job) => job,
        Err(error) => {
            return emit_verdict(
                &stdout,
                &VerdictLine::job_malformed(format!("job frame did not parse: {error}")),
            )
        }
    };

    match handoff_action {
        Some(action) => {
            let line = match (receipt, reconcile) {
                (Some((receipt_path, operation_id)), true) => reconcile_handoff_job(
                    &job,
                    action,
                    allow_recorded_rollback,
                    Path::new(receipt_path),
                    operation_id,
                ),
                (Some((receipt_path, operation_id)), false) => handoff_job_with_receipt(
                    &job,
                    action,
                    allow_recorded_rollback,
                    Some((Path::new(receipt_path), operation_id)),
                ),
                (None, _) => handoff_job(&job, action, allow_recorded_rollback),
            };
            emit_handoff(&stdout, &line)
        }
        None => emit_verdict(&stdout, &verify_job(&job)),
    }
}

/// Read exactly one NDJSON frame, bounded. A frame that reaches the bound is a
/// typed refusal rather than a truncation — truncated JSON would parse as
/// malformed and hide the real cause.
fn read_single_frame() -> Result<String, String> {
    let mut reader = BufReader::new(std::io::stdin());
    let mut frame = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = reader
            .read(&mut byte)
            .map_err(|error| format!("stdin read failed: {error}"))?;
        if read == 0 {
            break;
        }
        if byte[0] == b'\n' {
            break;
        }
        if frame.len() + 1 > MAX_FRAME_BYTES {
            return Err(format!("job frame exceeded {MAX_FRAME_BYTES} bytes"));
        }
        frame.push(byte[0]);
    }
    if frame.is_empty() {
        return Err("stdin closed before a verification job arrived".to_string());
    }
    String::from_utf8(frame).map_err(|_| "job frame is not UTF-8".to_string())
}

fn emit_line(stdout: &std::io::Stdout, line: &str) -> Result<(), ()> {
    let mut handle = stdout.lock();
    handle.write_all(line.as_bytes()).map_err(|_| ())?;
    handle.write_all(b"\n").map_err(|_| ())?;
    handle.flush().map_err(|_| ())
}

fn emit_verdict(stdout: &std::io::Stdout, verdict: &VerdictLine) -> ExitCode {
    match emit_line(stdout, &verdict.to_json_line()) {
        Ok(()) => ExitCode::from(u8::from(!verdict.is_admit())),
        Err(()) => ExitCode::from(2),
    }
}

fn emit_handoff(stdout: &std::io::Stdout, line: &HandoffLine) -> ExitCode {
    match emit_line(stdout, &line.to_json_line()) {
        Ok(()) => ExitCode::from(u8::from(!line.is_success())),
        Err(()) => ExitCode::from(2),
    }
}
