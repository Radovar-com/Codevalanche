//! Update handoff tests: open and install ordering, audits, quiescence, exits and bounded native I/O.

use super::*;

pub(super) fn successful_runner() -> HandoffRunner {
    std::sync::Arc::new(|invocation: &HandoffInvocation| {
        let job: Value = serde_json::from_slice(&invocation.stdin_frame).expect("runner job");
        let action = invocation.arguments[1].as_str();
        ProcessOutput {
            exit_code: Some(0),
            stdout: admitted_handoff_line(
                action,
                job["expectedSizeBytes"].as_u64().expect("size"),
                4242,
            )
            .into_bytes(),
        }
    })
}

pub(in super::super) fn lifecycle_config(
    root: &Path,
    runner: HandoffRunner,
    audit: AuditSink,
    quiesce: LifecycleQuiesce,
    exit: LifecycleExit,
) -> UpdateHandoffConfig {
    let native = root.join("native");
    fs::create_dir_all(&native).expect("native");
    let verifier_bytes = b"MZ packaged verifier fixture\n";
    write_verifier(&native, verifier_bytes, Some(manifest_for(verifier_bytes)));
    UpdateHandoffConfig {
        user_data_path: root.to_path_buf(),
        packaged_native_dir: Some(native),
        current_version: "0.1.39".to_owned(),
        trusted_signer_pins: Some(trusted_pins()),
        verifier_sha256: Some(sha256_hex(verifier_bytes)),
        runner,
        audit,
        quiesce,
        exit,
        clock: std::sync::Arc::new(|| "2026-09-01T10:00:00.000Z".to_owned()),
    }
}

#[test]
fn open_audits_authorization_and_handoff_without_quiescing_or_exiting() {
    let directory = tempdir().expect("tempdir");
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let audit_events = std::sync::Arc::clone(&events);
    let audit: AuditSink = std::sync::Arc::new(move |_root, entry| {
        audit_events
            .lock()
            .expect("events")
            .push(format!("audit:{}", entry.event));
        Ok(())
    });
    let quiet_events = std::sync::Arc::clone(&events);
    let quiesce: LifecycleQuiesce = std::sync::Arc::new(move || {
        quiet_events
            .lock()
            .expect("events")
            .push("quiesce".to_owned());
        Ok(())
    });
    let exit_events = std::sync::Arc::clone(&events);
    let exit: LifecycleExit = std::sync::Arc::new(move || {
        exit_events.lock().expect("events").push("exit".to_owned());
    });
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        successful_runner(),
        audit,
        quiesce,
        exit,
    ));

    let response = authority.open("0.2.0");
    assert_eq!(response["ok"], json!(true));
    assert_eq!(response["version"], json!("0.2.0"));
    assert_eq!(response["processId"], json!(4242));
    assert!(response.get("audited").is_none());
    assert!(response["updaterVerification"].is_object());
    assert!(response["handoffIdentity"].is_object());
    assert_eq!(
        *events.lock().expect("events"),
        [
            "audit:installer_launch_authorized",
            "audit:installer_launch_handed_off",
        ]
    );
}

#[test]
fn open_audits_refusal_and_native_failure_and_keeps_post_spawn_failure_successful() {
    let refused_root = tempdir().expect("refused root");
    let refused_events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let audit_events = std::sync::Arc::clone(&refused_events);
    let refused = UpdateHandoffAuthority::new(lifecycle_config(
        refused_root.path(),
        successful_runner(),
        std::sync::Arc::new(move |_, entry| {
            audit_events
                .lock()
                .expect("events")
                .push(entry.event.clone());
            Ok(())
        }),
        std::sync::Arc::new(|| panic!("open quiesced")),
        std::sync::Arc::new(|| panic!("open exited")),
    ));
    assert_eq!(refused.open("0.2.0")["ok"], json!(false));
    assert_eq!(
        *refused_events.lock().expect("events"),
        ["installer_launch_refused"]
    );

    let failed_root = tempdir().expect("failed root");
    staged_with_trusted_pins(failed_root.path(), "0.2.0", INSTALLER_NAME);
    let failed_events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let audit_events = std::sync::Arc::clone(&failed_events);
    let failed = UpdateHandoffAuthority::new(lifecycle_config(
        failed_root.path(),
        std::sync::Arc::new(|_| ProcessOutput {
            exit_code: None,
            stdout: Vec::new(),
        }),
        std::sync::Arc::new(move |_, entry| {
            audit_events
                .lock()
                .expect("events")
                .push(entry.event.clone());
            Ok(())
        }),
        std::sync::Arc::new(|| panic!("open quiesced")),
        std::sync::Arc::new(|| panic!("open exited")),
    ));
    assert_eq!(failed.open("0.2.0")["ok"], json!(false));
    assert_eq!(
        *failed_events.lock().expect("events"),
        ["installer_launch_authorized", "installer_launch_failed"]
    );

    let unaudited_root = tempdir().expect("unaudited root");
    staged_with_trusted_pins(unaudited_root.path(), "0.2.0", INSTALLER_NAME);
    let appends = std::sync::atomic::AtomicUsize::new(0);
    let unaudited = UpdateHandoffAuthority::new(lifecycle_config(
        unaudited_root.path(),
        successful_runner(),
        std::sync::Arc::new(move |_, _| {
            if appends.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                Ok(())
            } else {
                Err("update_audit_unwritable")
            }
        }),
        std::sync::Arc::new(|| panic!("open quiesced")),
        std::sync::Arc::new(|| panic!("open exited")),
    ));
    let response = unaudited.open("0.2.0");
    assert_eq!(response["ok"], json!(true));
    assert_eq!(response["audited"], json!(false));
}

#[test]
fn install_orders_pre_audit_quiescence_spawn_post_audit_and_exit() {
    let directory = tempdir().expect("tempdir");
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let audit_events = std::sync::Arc::clone(&events);
    let audit: AuditSink = std::sync::Arc::new(move |_root, entry| {
        audit_events
            .lock()
            .expect("events")
            .push(format!("audit:{}", entry.event));
        Ok(())
    });
    let runner_events = std::sync::Arc::clone(&events);
    let runner: HandoffRunner = std::sync::Arc::new(move |invocation| {
        runner_events
            .lock()
            .expect("events")
            .push("spawn".to_owned());
        successful_runner()(invocation)
    });
    let quiet_events = std::sync::Arc::clone(&events);
    let quiesce: LifecycleQuiesce = std::sync::Arc::new(move || {
        quiet_events
            .lock()
            .expect("events")
            .push("quiesce".to_owned());
        Ok(())
    });
    let exit_events = std::sync::Arc::clone(&events);
    let exit: LifecycleExit = std::sync::Arc::new(move || {
        exit_events.lock().expect("events").push("exit".to_owned());
    });
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        runner,
        audit,
        quiesce,
        exit,
    ));

    let response = authority.install("0.2.0", false);
    assert_eq!(response["ok"], json!(true));
    assert_eq!(response["audited"], json!(true));
    assert_eq!(
        *events.lock().expect("events"),
        [
            "audit:install_restart_authorized",
            "quiesce",
            "spawn",
            "audit:installer_spawned",
            "exit",
        ]
    );
}

#[test]
fn pre_spawn_audit_failure_blocks_quiescence_spawn_and_exit() {
    let directory = tempdir().expect("tempdir");
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let touches = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let runner_touches = std::sync::Arc::clone(&touches);
    let runner: HandoffRunner = std::sync::Arc::new(move |_invocation| {
        runner_touches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        ProcessOutput {
            exit_code: None,
            stdout: Vec::new(),
        }
    });
    let quiet_touches = std::sync::Arc::clone(&touches);
    let quiesce: LifecycleQuiesce = std::sync::Arc::new(move || {
        quiet_touches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    });
    let exit_touches = std::sync::Arc::clone(&touches);
    let exit: LifecycleExit = std::sync::Arc::new(move || {
        exit_touches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        runner,
        std::sync::Arc::new(|_, _| Err("update_audit_unwritable")),
        quiesce,
        exit,
    ));

    let response = authority.install("0.2.0", false);
    assert_eq!(
        response,
        json!({ "ok": false, "error": "staged_installer_audit_write_failed" })
    );
    assert_eq!(touches.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[test]
fn post_spawn_audit_failure_still_returns_handoff_and_exits_unaudited() {
    let directory = tempdir().expect("tempdir");
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let appends = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let audit_appends = std::sync::Arc::clone(&appends);
    let audit: AuditSink = std::sync::Arc::new(move |_root, _entry| {
        let call = audit_appends.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if call == 0 {
            Ok(())
        } else {
            Err("update_audit_unwritable")
        }
    });
    let exits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let exit_count = std::sync::Arc::clone(&exits);
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        successful_runner(),
        audit,
        std::sync::Arc::new(|| Ok(())),
        std::sync::Arc::new(move || {
            exit_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }),
    ));

    let response = authority.install("0.2.0", false);
    assert_eq!(response["ok"], json!(true));
    assert_eq!(response["audited"], json!(false));
    assert_eq!(response["processId"], json!(4242));
    assert_eq!(exits.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn every_native_failure_after_quiescence_forces_controlled_recovery_exit() {
    let native_lines = [
        None,
        Some(("pending", "handoff_pending")),
        Some(("refused", "elevation_cancelled")),
        Some(("refused", "handoff_process_creation_failed")),
    ];
    for native in native_lines {
        let directory = tempdir().expect("tempdir");
        staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
        let exits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let exit_count = std::sync::Arc::clone(&exits);
        let runner: HandoffRunner = std::sync::Arc::new(move |invocation| {
            let Some((status, error)) = native else {
                return ProcessOutput {
                    exit_code: None,
                    stdout: Vec::new(),
                };
            };
            if status == "pending" {
                fs::write(&invocation.receipt_path, "{}\n").expect("pending receipt");
            }
            let line = json!({
                "verification": {
                    "verdict": "admit",
                    "checks": {
                        "size": "pass", "sha512": "pass", "manifest_binding": "pass",
                        "version_anti_rollback": "pass", "authenticode": "pass",
                    },
                    "signer": { "subject": "CN=Codevalanche Release", "thumbprint": "A".repeat(40) },
                },
                "handoff": { "status": status, "action": "install", "error": error },
            });
            ProcessOutput {
                exit_code: Some(1),
                stdout: format!("{line}\n").into_bytes(),
            }
        });
        let authority = UpdateHandoffAuthority::new(lifecycle_config(
            directory.path(),
            runner,
            std::sync::Arc::new(|_, _| Ok(())),
            std::sync::Arc::new(|| Ok(())),
            std::sync::Arc::new(move || {
                exit_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }),
        ));

        let outcome = authority.install_with_disposition("0.2.0", false);
        assert_eq!(
            outcome.disposition,
            InstallDisposition::ExitRequested,
            "native={native:?}"
        );
        let response = outcome.response;
        assert_eq!(response["ok"], json!(false), "native={native:?}");
        assert_eq!(
            exits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "native={native:?} left the quiesced shell alive"
        );
    }
}

#[test]
fn quiescence_refusal_before_shutdown_never_spawns_or_forces_exit() {
    let directory = tempdir().expect("tempdir");
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let touches = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let runner_touches = std::sync::Arc::clone(&touches);
    let exit_touches = std::sync::Arc::clone(&touches);
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        std::sync::Arc::new(move |_| {
            runner_touches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            ProcessOutput {
                exit_code: None,
                stdout: Vec::new(),
            }
        }),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| Err("update_quiescence_unavailable".to_owned().into())),
        std::sync::Arc::new(move || {
            exit_touches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }),
    ));
    assert_eq!(authority.install("0.2.0", false)["ok"], json!(false));
    assert_eq!(touches.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[test]
fn a_successful_upgrade_records_the_exact_current_staged_rollback_baseline() {
    let directory = tempdir().expect("tempdir");
    let current_name = "Codevalanche-Setup-0.1.39.exe";
    staged_with_trusted_pins(directory.path(), "0.1.39", current_name);
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        successful_runner(),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| Ok(())),
        std::sync::Arc::new(|| {}),
    ));

    assert_eq!(authority.install("0.2.0", false)["ok"], json!(true));
    let record: Value = serde_json::from_slice(
        &fs::read(directory.path().join(STAGING_DIR).join(ROLLBACK_NAME)).expect("rollback record"),
    )
    .expect("rollback json");
    assert_eq!(record["schema"], json!(ROLLBACK_SCHEMA));
    assert_eq!(record["previousVersion"], json!("0.1.39"));
    assert_eq!(record["toVersion"], json!("0.2.0"));
    assert_eq!(record["fileName"], json!(current_name));
    assert_eq!(record["sha512"], json!(base64_sha512(BYTES)));
    assert_eq!(record["sizeBytes"], json!(BYTES.len()));
    assert_eq!(record["recordedAt"], json!("2026-09-01T10:00:00.000Z"));
}

#[test]
fn terminal_flush_refusal_after_shutdown_aborts_install_without_thawing_the_runtime() {
    let directory = tempdir().unwrap();
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let exits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let requested = exits.clone();
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(), std::sync::Arc::new(|_| panic!("installer ran without terminal flush")),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| Err(QuiesceFailure::AfterShutdown("pty_transcript_flush_unconfirmed".into()))),
        std::sync::Arc::new(move || { requested.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }),
    ));
    let outcome = authority.install_with_disposition("0.2.0", false);
    assert_eq!(outcome.response["ok"], false);
    assert_eq!(outcome.disposition, InstallDisposition::ExitRequested);
    assert_eq!(exits.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn an_update_overlapping_quit_leaves_the_terminal_to_its_shutdown_owner() {
    let directory = tempdir().unwrap();
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        std::sync::Arc::new(|_| panic!("installer ran during Quit")),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| Err(QuiesceFailure::ShutdownInProgress)),
        std::sync::Arc::new(|| panic!("update interrupted the running Quit")),
    ));
    let outcome = authority.install_with_disposition("0.2.0", false);
    assert_eq!(outcome.response["ok"], false);
    assert_eq!(outcome.response["error"], "update_shutdown_already_in_progress");
    assert_eq!(outcome.disposition, InstallDisposition::Unknown);
}

#[test]
fn startup_records_one_install_outcome_and_repeated_startup_is_idempotent() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let audit = update_audit_sink();
    audit(
        root,
        &AuditRecord {
            event: "installer_spawned".to_owned(),
            from_version: "0.1.39".to_owned(),
            to_version: "0.2.0".to_owned(),
            rollout_stage: "general".to_owned(),
            reason: "silent_invocation:/S --force-run".to_owned(),
            installer_path: r"C:\staging\0.2.0\safe.exe".to_owned(),
            updater_verification: json!({ "state": "admitted" }),
            handoff_identity: json!({ "linkCount": 1 }),
            process_id: Some(4242),
            occurred_at: "2026-09-01T09:59:00.000Z".to_owned(),
        },
    )
    .expect("spawn audit");
    let clock: HandoffClock = std::sync::Arc::new(|| "2026-09-01T10:00:00.000Z".to_owned());

    assert_eq!(
        reconcile_install_outcome(root, "0.2.0", &audit, &clock),
        json!({ "recorded": true, "succeeded": true })
    );
    assert_eq!(
        reconcile_install_outcome(root, "0.2.0", &audit, &clock),
        json!({ "recorded": false, "reason": "outcome_already_recorded" })
    );
    let chain = update_receipts::verify_chain(root).expect("chain");
    assert_eq!(chain.len(), 2);
    assert_eq!(chain[1].event, "install_outcome");
    assert_eq!(chain[1].reason, "install_succeeded:running_0.2.0");
}

#[cfg(windows)]
#[test]
fn native_process_io_is_bounded_and_timeout_has_no_exit_code() {
    let powershell = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"))
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let completed = run_process_bounded(
        &powershell,
        &[
            "-NoProfile".to_owned(),
            "-NonInteractive".to_owned(),
            "-Command".to_owned(),
            "$input | Out-Null; [Console]::Out.Write(\"one-line`n\")".to_owned(),
        ],
        b"one-frame\n",
        std::time::Duration::from_secs(10),
    );
    assert_eq!(completed.exit_code, Some(0));
    assert_eq!(completed.stdout, b"one-line\n");

    let started = std::time::Instant::now();
    let timed_out = run_process_bounded(
        &powershell,
        &[
            "-NoProfile".to_owned(),
            "-NonInteractive".to_owned(),
            "-Command".to_owned(),
            "Start-Sleep -Seconds 5".to_owned(),
        ],
        b"one-frame\n",
        std::time::Duration::from_millis(100),
    );
    assert_eq!(timed_out.exit_code, None);
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
}

#[cfg(windows)]
fn r10_child_count_for_tag(powershell: &Path, tag: &str) -> Result<usize, String> {
    let query = format!(
        "$ErrorActionPreference='Stop'; $found=@(Get-CimInstance Win32_Process -Filter 'ParentProcessId = {}' | Where-Object {{ $_.ProcessId -ne $PID -and $_.CommandLine -like '*{}*' }}); [Console]::Out.Write($found.Count)",
        std::process::id(), tag,
    );
    let result = std::process::Command::new(powershell)
        .args(["-NoProfile", "-NonInteractive", "-Command", &query])
        .output()
        .map_err(|error| error.to_string())?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).into_owned());
    }
    String::from_utf8(result.stdout)
        .map_err(|error| error.to_string())?
        .trim()
        .parse()
        .map_err(|error: std::num::ParseIntError| error.to_string())
}

#[cfg(windows)]
#[test]
fn r10_deadline_covers_stdin_stdout_and_wait_without_leaving_a_child() {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};

    let powershell = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"))
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let root = tempfile::tempdir().expect("test directory");
    // Prove the fallback can see a live child before using it to prove
    // absence. A timeout can kill PowerShell before its first script line.
    let control_tag = format!("r10_probe_{}", uuid::Uuid::new_v4().simple());
    let control_script = format!("Start-Sleep -Seconds 20; # {control_tag}");
    let mut control = std::process::Command::new(&powershell)
        .args(["-NoProfile", "-NonInteractive", "-Command", &control_script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("liveness control child");
    let observed_control = r10_child_count_for_tag(&powershell, &control_tag);
    let _ = control.kill();
    let _ = control.wait();
    assert_eq!(observed_control.expect("query live child"), 1);
    assert_eq!(
        r10_child_count_for_tag(&powershell, &control_tag).expect("query reaped child"),
        0
    );
    for (name, body, frame, timeout) in [
        (
            "startup",
            "Start-Sleep -Seconds 5",
            b"small frame\n".to_vec(),
            std::time::Duration::from_millis(1),
        ),
        (
            "stdin",
            "Start-Sleep -Seconds 5",
            vec![b'x'; MAX_HANDOFF_FRAME_BYTES],
            std::time::Duration::from_secs(1),
        ),
        (
            "stdout_closed",
            "[Console]::Out.Close(); Start-Sleep -Seconds 5",
            b"small frame\n".to_vec(),
            std::time::Duration::from_secs(1),
        ),
        (
            "pipes_open",
            "Start-Sleep -Seconds 5",
            b"small frame\n".to_vec(),
            std::time::Duration::from_secs(1),
        ),
    ] {
        let marker = root.path().join(format!("{name}.pid"));
        let marker_literal = serde_json::to_string(&marker.to_string_lossy()).expect("marker path");
        let tag = format!("r10_{}_{}", name, uuid::Uuid::new_v4().simple());
        let script =
            format!("Set-Content -LiteralPath {marker_literal} -Value $PID; {body}; # {tag}");
        let started = std::time::Instant::now();
        let output = run_process_bounded(
            &powershell,
            &[
                "-NoProfile".to_owned(),
                "-NonInteractive".to_owned(),
                "-Command".to_owned(),
                script,
            ],
            &frame,
            timeout,
        );
        assert_eq!(output.exit_code, None, "{name} must time out");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "{name} exceeded its deadline"
        );
        match std::fs::read_to_string(&marker) {
            Ok(reported) => {
                let pid: u32 = reported.trim().parse().expect("numeric pid");
                // SAFETY: OpenProcess receives a by-value PID and no pointers;
                // null failure is checked before the returned handle is used.
                let handle = unsafe { OpenProcess(0x0010_0000, 0, pid) }; // SYNCHRONIZE
                if !handle.is_null() {
                    // SAFETY: handle is the live SYNCHRONIZE handle just acquired.
                    assert_eq!(
                        unsafe { WaitForSingleObject(handle, 0) },
                        WAIT_OBJECT_0,
                        "{name} left a child alive"
                    );
                    // SAFETY: this scope owns the handle and closes it exactly once.
                    unsafe { CloseHandle(handle) };
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => panic!("{name} pid marker unreadable: {error}"),
        }
        assert_eq!(
            r10_child_count_for_tag(&powershell, &tag).expect("query timed-out child"),
            0,
            "{name} left a child alive before it could write its pid"
        );
    }
}

/// SAFE LIVE WINDOWS PROOF: opens a copied, embedded Microsoft-signed
/// `MpSigStub.exe` with no arguments (it exits without installing anything)
/// through the real updater satellite. It never uses a product installer,
/// feed, signing key, publication surface, quiescence callback, or Tauri exit.
#[cfg(windows)]
#[test]
#[ignore = "set CODEVALANCHE_REAL_UPDATER_SATELLITE and run explicitly"]
fn real_signed_windows_satellite_crosses_the_shell_handoff_once() {
    let satellite = PathBuf::from(
        std::env::var_os("CODEVALANCHE_REAL_UPDATER_SATELLITE")
            .expect("CODEVALANCHE_REAL_UPDATER_SATELLITE"),
    );
    assert!(
        satellite.is_file(),
        "satellite missing: {}",
        satellite.display()
    );
    let system_root = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
    let signed_source = system_root.join("System32").join("MpSigStub.exe");
    let quoted = signed_source.to_string_lossy().replace('\'', "''");
    let module = system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("Modules")
        .join("Microsoft.PowerShell.Security")
        .join("Microsoft.PowerShell.Security.psd1")
        .to_string_lossy()
        .replace('\'', "''");
    let identity_output = std::process::Command::new(
        system_root
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe"),
    )
    .args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        &format!(
            "Import-Module -Name '{module}' -Force; $s=Get-AuthenticodeSignature -LiteralPath '{quoted}'; if($s.Status -ne 'Valid'){{exit 2}}; @{{subject=$s.SignerCertificate.Subject;thumbprint=$s.SignerCertificate.Thumbprint.ToUpperInvariant()}} | ConvertTo-Json -Compress"
        ),
    ])
    .output()
    .expect("Authenticode identity");
    assert!(
        identity_output.status.success(),
        "system executable is not signed-valid: status={:?} stdout={} stderr={}",
        identity_output.status.code(),
        String::from_utf8_lossy(&identity_output.stdout),
        String::from_utf8_lossy(&identity_output.stderr),
    );
    let identity: Value = serde_json::from_slice(&identity_output.stdout).expect("identity JSON");
    let subject = identity["subject"].as_str().expect("subject").trim();
    let thumbprint = identity["thumbprint"].as_str().expect("thumbprint").trim();
    let hash = |value: &str| {
        let mut hasher = Sha256::new();
        hasher.update(value.as_bytes());
        format!("{:x}", hasher.finalize())
    };
    let trusted = TrustedSignerPins::new(hash(subject), hash(thumbprint)).expect("trusted pins");

    let directory = tempdir().expect("tempdir");
    let native = directory.path().join("native");
    fs::create_dir_all(&native).expect("native");
    let satellite_bytes = fs::read(&satellite).expect("satellite bytes");
    write_verifier(
        &native,
        &satellite_bytes,
        Some(manifest_for(&satellite_bytes)),
    );
    let package_bytes = fs::read(&signed_source).expect("signed package bytes");
    let mut record = download_record("9.9.9", "safe.exe", &package_bytes);
    record["signerPins"] = json!({
        "subjectSha256": trusted.subject_sha256,
        "thumbprintSha256": trusted.thumbprint_sha256,
    });
    stage_with_record(
        directory.path(),
        "9.9.9",
        "safe.exe",
        &package_bytes,
        record,
    );
    let native_runner = production_handoff_runner(
        std::time::Duration::from_secs(30),
        Some(sha256_hex(&satellite_bytes)),
    );
    let runner: HandoffRunner = std::sync::Arc::new(move |invocation| {
        let output = native_runner(invocation);
        eprintln!(
            "live satellite exit={:?} stdout={}",
            output.exit_code,
            String::from_utf8_lossy(&output.stdout)
        );
        output
    });
    let authority = UpdateHandoffAuthority::new(UpdateHandoffConfig {
        user_data_path: directory.path().to_path_buf(),
        packaged_native_dir: Some(native),
        current_version: "0.1.39".to_owned(),
        trusted_signer_pins: Some(trusted),
        verifier_sha256: Some(sha256_hex(&satellite_bytes)),
        runner,
        audit: std::sync::Arc::new(|_, _| Ok(())),
        quiesce: std::sync::Arc::new(|| panic!("open must not quiesce")),
        exit: std::sync::Arc::new(|| panic!("open must not exit")),
        clock: std::sync::Arc::new(|| "2026-09-01T10:00:00.000Z".to_owned()),
    });

    let response = authority.open("9.9.9");
    assert_eq!(response["ok"], json!(true), "{response}");
    assert_eq!(
        response["updaterVerification"]["signerPolicyMode"],
        json!("pinned-sha256")
    );
    assert_eq!(
        response["updaterVerification"]["checks"]["authenticode"],
        json!("pass")
    );
    assert_eq!(response["handoffIdentity"]["linkCount"], json!(1));
    assert!(response["processId"].as_u64().is_some_and(|pid| pid > 0));
    let receipts = fs::read_dir(directory.path().join(STAGING_DIR).join("9.9.9"))
        .expect("version dir")
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".codevalanche-handoff-")
        })
        .count();
    assert_eq!(receipts, 1);
    std::thread::sleep(std::time::Duration::from_millis(500));
}
