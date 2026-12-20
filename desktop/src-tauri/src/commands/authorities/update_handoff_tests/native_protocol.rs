//! Update handoff tests: the native job frame, strict output parsing and receipt reconciliation.

use super::*;

fn fixed_job() -> VerificationJob {
    let trusted = trusted_pins();
    let staged = StagedInstaller {
        package_path: PathBuf::from(
            r"C:\Users\alice\AppData\Roaming\Codevalanche Desktop\updates\0.2.0\safe.exe",
        ),
        version: "0.2.0".to_owned(),
        file_name: "safe.exe".to_owned(),
        size_bytes: 123,
        sha512: format!("{}==", "A".repeat(86)),
        artifact_url: "https://example.invalid/releases/v0.2.0/safe.exe".to_owned(),
        rollout_stage: "general".to_owned(),
        signer_pins: Some((
            trusted.subject_sha256.clone(),
            trusted.thumbprint_sha256.clone(),
        )),
    };
    build_verification_job(&staged, "0.1.39", &trusted).expect("fixed job")
}

#[test]
fn operation_id_matches_legacy_json_stringify_insertion_order() {
    assert_eq!(
        legacy_operation_id(&fixed_job(), HandoffAction::Install, false),
        "601fc8f80a6953d8b53b101321dcc9ec3011e3883b53e55332e113722b9eedd4"
    );
}

#[test]
fn the_native_protocol_has_one_bounded_frame_and_the_exact_receipt_argv() {
    let job = fixed_job();
    let operation_id = legacy_operation_id(&job, HandoffAction::Install, true);
    let receipt = handoff_receipt_path(Path::new(r"C:\staging\0.1.39\safe.exe"), &operation_id)
        .expect("receipt path");
    let frame = serialize_job_frame(&job).expect("frame");
    assert!(frame.ends_with(b"\n"));
    assert_eq!(frame.iter().filter(|byte| **byte == b'\n').count(), 1);
    assert!(frame.len() <= MAX_HANDOFF_FRAME_BYTES + 1);
    assert_eq!(
        handoff_arguments(HandoffAction::Install, true, &receipt, &operation_id, true,),
        vec![
            "--handoff".to_owned(),
            "install".to_owned(),
            "--allow-recorded-rollback".to_owned(),
            "--receipt".to_owned(),
            receipt.to_string_lossy().into_owned(),
            "--operation-id".to_owned(),
            operation_id,
            "--reconcile-handoff".to_owned(),
        ]
    );
}

pub(super) fn admitted_handoff_line(action: &str, size: u64, process_id: u64) -> String {
    format!(
        "{}\n",
        json!({
            "verification": {
                "verdict": "admit",
                "checks": {
                    "size": "pass", "sha512": "pass", "manifest_binding": "pass",
                    "version_anti_rollback": "pass", "authenticode": "pass",
                },
                "signer": { "subject": "CN=Codevalanche Release", "thumbprint": "A".repeat(40) },
            },
            "handoff": {
                "status": "spawned", "action": action,
                "identity": {
                    "volumeSerialNumber": "0123456789ABCDEF", "fileId": "FEDCBA9876543210",
                    "sizeBytes": size, "linkCount": 1, "attributes": 32,
                },
                "processId": process_id,
            },
        })
    )
}

#[test]
fn strict_handoff_parsing_projects_the_exact_verified_identity() {
    let output = ProcessOutput {
        exit_code: Some(0),
        stdout: admitted_handoff_line("open", 123, 4242).into_bytes(),
    };
    let NativeHandoffOutcome::Spawned(spawned) = parse_handoff_output(
        &output,
        HandoffAction::Open,
        123,
        false,
        Path::new(
            r"C:\Program Files\Codevalanche\resources\native\codevalanche-updater-verification.exe",
        ),
    )
    .expect("parse") else {
        panic!("not spawned")
    };
    assert_eq!(spawned.process_id, 4242);
    assert_eq!(spawned.identity["linkCount"], json!(1));
    assert_eq!(spawned.identity["sizeBytes"], json!(123));
    assert_eq!(spawned.updater_verification["state"], json!("admitted"));
    assert_eq!(
        spawned.updater_verification["signerPolicyMode"],
        json!("pinned-sha256")
    );
    assert_eq!(
        spawned.updater_verification["checks"]["authenticode"],
        json!("pass")
    );
}

#[test]
fn rollback_success_retains_the_version_not_newer_refusal_and_no_other_failure() {
    let line = format!(
        "{}\n",
        json!({
            "verification": {
                "verdict": "refuse",
                "checks": {
                    "size": "pass", "sha512": "pass", "manifest_binding": "pass",
                    "version_anti_rollback": "fail", "authenticode": "pass",
                },
                "refusalCode": "version_not_newer",
                "detail": "target 0.1.39 is not newer than current 0.2.0",
                "signer": { "subject": "CN=Codevalanche Release", "thumbprint": "A".repeat(40) },
            },
            "handoff": {
                "status": "spawned", "action": "install",
                "identity": {
                    "volumeSerialNumber": "0123456789ABCDEF", "fileId": "FEDCBA9876543210",
                    "sizeBytes": 123, "linkCount": 1, "attributes": 32,
                },
                "processId": 4242,
            },
        })
    );
    let NativeHandoffOutcome::Spawned(spawned) = parse_handoff_output(
        &ProcessOutput {
            exit_code: Some(0),
            stdout: line.into_bytes(),
        },
        HandoffAction::Install,
        123,
        true,
        Path::new(r"C:\native\codevalanche-updater-verification.exe"),
    )
    .expect("rollback parse") else {
        panic!("not spawned")
    };
    assert_eq!(spawned.updater_verification["state"], json!("refused"));
    assert_eq!(
        spawned.updater_verification["refusalCode"],
        json!("version_not_newer")
    );
    assert_eq!(spawned.updater_verification["exitCode"], json!(1));
}

#[test]
fn stdout_exit_verdict_action_identity_size_and_pid_must_all_agree() {
    let verifier = Path::new(r"C:\native\codevalanche-updater-verification.exe");
    let valid = admitted_handoff_line("open", 123, 4242);
    let mut hostile = Vec::new();
    hostile.push(ProcessOutput {
        exit_code: Some(1),
        stdout: valid.clone().into_bytes(),
    });
    hostile.push(ProcessOutput {
        exit_code: Some(0),
        stdout: format!("{valid}{{}}\n").into_bytes(),
    });
    hostile.push(ProcessOutput {
        exit_code: Some(0),
        stdout: admitted_handoff_line("install", 123, 4242).into_bytes(),
    });
    hostile.push(ProcessOutput {
        exit_code: Some(0),
        stdout: admitted_handoff_line("open", 124, 4242).into_bytes(),
    });
    hostile.push(ProcessOutput {
        exit_code: Some(0),
        stdout: admitted_handoff_line("open", 123, 0).into_bytes(),
    });
    let unsigned = valid.replace(
        "\"authenticode\":\"pass\"",
        "\"authenticode\":\"skipped_unsigned_policy\"",
    );
    hostile.push(ProcessOutput {
        exit_code: Some(0),
        stdout: unsigned.into_bytes(),
    });

    for output in hostile {
        assert!(
            parse_handoff_output(&output, HandoffAction::Open, 123, false, verifier).is_err(),
            "accepted hostile output: {}",
            String::from_utf8_lossy(&output.stdout)
        );
    }
}

pub(in super::super) fn staged_with_trusted_pins(
    root: &Path,
    version: &str,
    name: &str,
) -> StagedInstaller {
    let trusted = trusted_pins();
    let mut record = download_record(version, name, BYTES);
    record["signerPins"] = json!({
        "subjectSha256": trusted.subject_sha256,
        "thumbprintSha256": trusted.thumbprint_sha256,
    });
    stage_with_record(root, version, name, BYTES, record);
    resolve_staged_installer(root, version).expect("trusted staged installer")
}

fn pending_handoff_line() -> Vec<u8> {
    format!(
        "{}\n",
        json!({
            "verification": {
                "verdict": "admit",
                "checks": {
                    "size": "pass", "sha512": "pass", "manifest_binding": "pass",
                    "version_anti_rollback": "pass", "authenticode": "pass",
                },
                "signer": { "subject": "CN=Codevalanche Release", "thumbprint": "A".repeat(40) },
            },
            "handoff": { "status": "pending", "action": "open", "error": "handoff_pending" },
        })
    )
    .into_bytes()
}

fn refused_handoff_line(error: &str) -> Vec<u8> {
    format!(
        "{}\n",
        json!({
            "verification": {
                "verdict": "admit",
                "checks": {
                    "size": "pass", "sha512": "pass", "manifest_binding": "pass",
                    "version_anti_rollback": "pass", "authenticode": "pass",
                },
                "signer": { "subject": "CN=Codevalanche Release", "thumbprint": "A".repeat(40) },
            },
            "handoff": { "status": "refused", "action": "open", "error": error },
        })
    )
    .into_bytes()
}

#[test]
fn first_spawn_then_receipt_reconciliation_never_attempts_a_duplicate_spawn() {
    let directory = tempdir().expect("tempdir");
    let staged = staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let trusted = trusted_pins();
    let calls = std::sync::Mutex::new(Vec::<HandoffInvocation>::new());
    let runner = |invocation: &HandoffInvocation| {
        let mut calls = calls.lock().expect("calls");
        calls.push(invocation.clone());
        if calls.len() == 1 {
            fs::write(&invocation.receipt_path, "{}\n").expect("crash receipt");
            ProcessOutput {
                exit_code: None,
                stdout: Vec::new(),
            }
        } else {
            ProcessOutput {
                exit_code: Some(0),
                stdout: admitted_handoff_line("open", BYTES.len() as u64, 4242).into_bytes(),
            }
        }
    };

    let outcome = execute_native_handoff(
        &staged,
        Path::new(r"C:\native\codevalanche-updater-verification.exe"),
        "0.1.39",
        &trusted,
        HandoffAction::Open,
        false,
        &runner,
    )
    .expect("reconciled outcome");
    assert!(matches!(outcome, NativeHandoffOutcome::Spawned(_)));
    let calls = calls.lock().expect("calls");
    assert_eq!(calls.len(), 2);
    assert!(!calls[0].reconcile);
    assert!(calls[1].reconcile);
    assert!(!calls[0]
        .arguments
        .contains(&"--reconcile-handoff".to_owned()));
    assert!(calls[1]
        .arguments
        .contains(&"--reconcile-handoff".to_owned()));
    assert_eq!(calls[0].operation_id, calls[1].operation_id);
}

#[test]
fn a_prepared_receipt_is_reconciled_once_and_remains_pending_without_spawn() {
    let directory = tempdir().expect("tempdir");
    let staged = staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let trusted = trusted_pins();
    let job = build_verification_job(&staged, "0.1.39", &trusted).expect("job");
    let operation_id = legacy_operation_id(&job, HandoffAction::Open, false);
    let receipt = handoff_receipt_path(&staged.package_path, &operation_id).expect("receipt");
    fs::write(&receipt, "{}\n").expect("prepared receipt");
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let runner = |invocation: &HandoffInvocation| {
        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        assert!(invocation.reconcile);
        ProcessOutput {
            exit_code: Some(1),
            stdout: pending_handoff_line(),
        }
    };

    assert_eq!(
        execute_native_handoff(
            &staged,
            Path::new(r"C:\native\codevalanche-updater-verification.exe"),
            "0.1.39",
            &trusted,
            HandoffAction::Open,
            false,
            &runner,
        ),
        Ok(NativeHandoffOutcome::Pending)
    );
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn a_hard_linked_receipt_is_refused_before_any_native_invocation() {
    let directory = tempdir().expect("tempdir");
    let staged = staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let trusted = trusted_pins();
    let job = build_verification_job(&staged, "0.1.39", &trusted).expect("job");
    let operation_id = legacy_operation_id(&job, HandoffAction::Open, false);
    let receipt = handoff_receipt_path(&staged.package_path, &operation_id).expect("receipt");
    fs::write(&receipt, "{}\n").expect("receipt");
    fs::hard_link(&receipt, receipt.with_extension("hardlink")).expect("receipt hardlink");
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let runner = |_invocation: &HandoffInvocation| {
        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        ProcessOutput {
            exit_code: None,
            stdout: Vec::new(),
        }
    };
    assert_eq!(
        execute_native_handoff(
            &staged,
            Path::new(r"C:\native\codevalanche-updater-verification.exe"),
            "0.1.39",
            &trusted,
            HandoffAction::Open,
            false,
            &runner,
        ),
        Err("update_handoff_receipt_path_invalid")
    );
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[test]
fn a_readable_native_identity_mismatch_is_terminal_and_never_retried_as_spawn() {
    let directory = tempdir().expect("tempdir");
    let staged = staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let runner = |_invocation: &HandoffInvocation| {
        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        ProcessOutput {
            exit_code: Some(1),
            stdout: refused_handoff_line("handoff_receipt_identity_mismatch"),
        }
    };
    assert_eq!(
        execute_native_handoff(
            &staged,
            Path::new(r"C:\native\codevalanche-updater-verification.exe"),
            "0.1.39",
            &trusted_pins(),
            HandoffAction::Open,
            false,
            &runner,
        ),
        Ok(NativeHandoffOutcome::Refused(
            "handoff_receipt_identity_mismatch".to_owned()
        ))
    );
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
}
