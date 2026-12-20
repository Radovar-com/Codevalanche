//! codevalanche-downloader binary — one NDJSON request in on stdin, progress and
//! exactly one terminal frame out on stdout.
//!
//! Exit codes are part of the contract, because a caller that only reads the
//! exit code must still fail closed:
//!   0 — `published`
//!   1 — `refused` (typed, recoverable; see the frame's `code` and `staging`)
//!   2 — `fatal`   (typed, terminal; nothing was touched)
//!
//! Anything unexpected — an unreadable stdin, an oversized frame, or a frame
//! outside the closed download/inspect/clear vocabulary — is a fatal, never a
//! default-and-continue.

#![forbid(unsafe_code)]

use std::io::{BufReader, Read, Write};
use std::process::ExitCode;

use codevalanche_download_protocol::{
    DownloadClientMessage, DownloaderMessage, FatalCode, Sha512InspectionState, MAX_FRAME_BYTES,
};
use codevalanche_downloader::{
    clear_sha512_staging, inspect_sha512_staging, run_download, sweep_update_staging, DownloadJob,
    DownloadOutcome, Sha512Inspection, Sha512StagingJob, UpdateStagingSweepJob,
};

fn main() -> ExitCode {
    let stdout = std::io::stdout();

    let frame = match read_single_frame() {
        Ok(frame) => frame,
        Err((code, detail)) => return emit_fatal(&stdout, code, detail),
    };

    let message: DownloadClientMessage = match serde_json::from_str(&frame) {
        Ok(message) => message,
        Err(error) => {
            return emit_fatal(
                &stdout,
                FatalCode::RequestMalformed,
                format!("request frame did not parse against protocol v3: {error}"),
            )
        }
    };
    match message {
        DownloadClientMessage::Download(request) => {
            let job = match DownloadJob::from_request(&request) {
                Ok(job) => job,
                Err(fatal) => return emit_fatal(&stdout, fatal.code, fatal.detail),
            };
            run_and_emit_download(&stdout, &job)
        }
        DownloadClientMessage::DownloadSha512(request) => {
            let job = match DownloadJob::from_sha512_request(&request) {
                Ok(job) => job,
                Err(fatal) => return emit_fatal(&stdout, fatal.code, fatal.detail),
            };
            run_and_emit_download(&stdout, &job)
        }
        DownloadClientMessage::InspectSha512(request) => {
            let job = match Sha512StagingJob::from_request(&request) {
                Ok(job) => job,
                Err(fatal) => return emit_fatal(&stdout, fatal.code, fatal.detail),
            };
            match inspect_sha512_staging(&job) {
                Ok(inspection) => {
                    let (state, bytes) = match inspection {
                        Sha512Inspection::Absent => (Sha512InspectionState::Absent, 0),
                        Sha512Inspection::Partial { bytes } => {
                            (Sha512InspectionState::Partial, bytes)
                        }
                        Sha512Inspection::Published { bytes } => {
                            (Sha512InspectionState::Published, bytes)
                        }
                    };
                    emit(&stdout, &DownloaderMessage::Inspected { state, bytes });
                    ExitCode::from(0)
                }
                Err(outcome) => emit_download_outcome(&stdout, outcome),
            }
        }
        DownloadClientMessage::ClearSha512(request) => {
            let job = match Sha512StagingJob::from_request(&request) {
                Ok(job) => job,
                Err(fatal) => return emit_fatal(&stdout, fatal.code, fatal.detail),
            };
            match clear_sha512_staging(&job) {
                Ok(staging) => {
                    emit(&stdout, &DownloaderMessage::Cleared { staging });
                    ExitCode::from(0)
                }
                Err(outcome) => emit_download_outcome(&stdout, outcome),
            }
        }
        DownloadClientMessage::SweepUpdateStaging(request) => {
            let job = match UpdateStagingSweepJob::from_request(&request) {
                Ok(job) => job,
                Err(fatal) => return emit_fatal(&stdout, fatal.code, fatal.detail),
            };
            match sweep_update_staging(&job) {
                Ok(sweep) => {
                    emit(
                        &stdout,
                        &DownloaderMessage::Swept {
                            removed_versions: sweep.removed_versions,
                            reclaimed_bytes: sweep.reclaimed_bytes,
                            skipped_entries: sweep.skipped_entries,
                        },
                    );
                    ExitCode::from(0)
                }
                Err(outcome) => emit_download_outcome(&stdout, outcome),
            }
        }
    }
}

fn run_and_emit_download(stdout: &std::io::Stdout, job: &DownloadJob) -> ExitCode {
    let mut last_reported: u64 = 0;
    let mut progress = |completed: u64, total: u64| {
        if completed == 0
            || completed == total
            || completed.saturating_sub(last_reported) >= 1024 * 1024
        {
            last_reported = completed;
            emit(stdout, &DownloaderMessage::Progress { completed, total });
        }
    };
    emit_download_outcome(stdout, run_download(job, &mut progress))
}

fn emit_download_outcome(stdout: &std::io::Stdout, outcome: DownloadOutcome) -> ExitCode {
    match outcome {
        DownloadOutcome::Published {
            path,
            digest,
            bytes,
            resumed,
        } => {
            emit(
                stdout,
                &DownloaderMessage::Published {
                    path: path.to_string_lossy().to_string(),
                    sha256: digest.to_hex(),
                    bytes,
                    resumed,
                },
            );
            ExitCode::from(0)
        }
        DownloadOutcome::Refused {
            code,
            detail,
            staging,
        } => {
            emit(
                stdout,
                &DownloaderMessage::Refused {
                    code,
                    detail,
                    staging,
                },
            );
            ExitCode::from(1)
        }
    }
}

/// Read exactly one NDJSON frame, bounded. A frame that reaches the bound is a
/// typed fatal rather than a truncation — a truncated JSON object would parse
/// as malformed and hide the real cause.
fn read_single_frame() -> Result<String, (FatalCode, String)> {
    let mut reader = BufReader::new(std::io::stdin());
    let mut frame = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = reader.read(&mut byte).map_err(|error| {
            (
                FatalCode::RequestMalformed,
                format!("stdin read failed: {error}"),
            )
        })?;
        if read == 0 {
            break;
        }
        if byte[0] == b'\n' {
            break;
        }
        if frame.len() + 1 > MAX_FRAME_BYTES {
            return Err((
                FatalCode::FrameTooLarge,
                format!("request frame exceeded {MAX_FRAME_BYTES} bytes"),
            ));
        }
        frame.push(byte[0]);
    }
    if frame.is_empty() {
        return Err((
            FatalCode::HandshakeRequired,
            "stdin closed before a download request arrived".to_string(),
        ));
    }
    String::from_utf8(frame).map_err(|_| {
        (
            FatalCode::RequestMalformed,
            "request frame is not UTF-8".to_string(),
        )
    })
}

fn emit(stdout: &std::io::Stdout, message: &DownloaderMessage) {
    let line = match serde_json::to_string(message) {
        Ok(line) => line,
        // Serialization of our own types cannot fail in practice; if it ever
        // did, staying silent would be worse than a diagnosable last gasp.
        Err(error) => {
            format!(r#"{{"type":"fatal","code":"request_malformed","detail":"{error}"}}"#)
        }
    };
    let mut handle = stdout.lock();
    let _ = handle.write_all(line.as_bytes());
    let _ = handle.write_all(b"\n");
    let _ = handle.flush();
}

fn emit_fatal(stdout: &std::io::Stdout, code: FatalCode, detail: impl Into<String>) -> ExitCode {
    emit(
        stdout,
        &DownloaderMessage::Fatal {
            code,
            detail: detail.into(),
        },
    );
    ExitCode::from(2)
}
