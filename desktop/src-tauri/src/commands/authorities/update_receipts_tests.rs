use super::*;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Barrier,
};
use tempfile::tempdir;

#[path = "update_receipts_tests/rollback_and_legacy.rs"]
mod rollback_and_legacy;

fn fixture_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("src")
        .join("commands")
        .join("authorities")
        .join("fixtures")
        .join("update-receipts")
}

fn append(root: &Path, event: &str, to_version: &str, occurred_at: &str) -> AuditEntry {
    append_audit_entry(
        root,
        AuditAppend {
            event,
            from_version: "0.1.39",
            to_version,
            rollout_stage: "general",
            reason: "",
            installer_path: "",
            occurred_at,
            updater_verification: Value::Null,
            handoff_identity: Value::Null,
            process_id: None,
        },
    )
    .expect("append")
}

fn audit_fixture_frames() -> Vec<Vec<u8>> {
    fs::read(
        fixture_root()
            .join("chain")
            .join(STAGING_DIR)
            .join(AUDIT_NAME),
    )
    .expect("read audit fixture")
    .split_inclusive(|byte| *byte == b'\n')
    .map(<[u8]>::to_vec)
    .collect()
}

fn seed_rollback_fixture(root: &Path) {
    let source = fixture_root().join("rollback").join(STAGING_DIR);
    let destination = root.join(STAGING_DIR);
    let version_directory = destination.join("0.1.38");
    fs::create_dir_all(&version_directory).expect("create rollback fixture directory");
    fs::copy(source.join(ROLLBACK_NAME), destination.join(ROLLBACK_NAME))
        .expect("copy rollback receipt");
    fs::copy(
        source.join("0.1.38").join("Codevalanche-Setup-0.1.38.exe"),
        version_directory.join("Codevalanche-Setup-0.1.38.exe"),
    )
    .expect("copy rollback artifact");
}

fn failure_test_append() -> AuditAppend<'static> {
    AuditAppend {
        event: "installer_spawned",
        from_version: "0.1.39",
        to_version: "0.2.0",
        rollout_stage: "general",
        reason: "injected failure",
        installer_path: "C:\\staging\\Codevalanche-Setup-0.2.0.exe",
        occurred_at: "2026-08-30T12:00:00.000Z",
        updater_verification: Value::Null,
        handoff_identity: Value::Null,
        process_id: Some(4242),
    }
}

fn append_with_id(root: &Path, id: u64) -> AuditEntry {
    append_audit_entry_with_bounds(
        root,
        AuditAppend {
            event: "rotation_probe",
            from_version: "0.1.39",
            to_version: "0.2.0",
            rollout_stage: "general",
            reason: "",
            installer_path: "",
            occurred_at: "2026-08-30T12:00:00.000Z",
            updater_verification: json!({ "id": id }),
            handoff_identity: Value::Null,
            process_id: None,
        },
        600,
        5,
    )
    .expect("append with rotation")
}

fn drop_first_complete_frame(path: &Path) {
    let bytes = fs::read(path).expect("read generation");
    let first_end = bytes
        .iter()
        .position(|byte| *byte == b'\n')
        .expect("first complete frame")
        + 1;
    assert!(
        first_end < bytes.len(),
        "generation needs at least two frames"
    );
    fs::write(path, &bytes[first_end..]).expect("drop retained prefix");
}

fn append_ids_with_three_frames_per_generation(root: &Path, count: u64) {
    append_with_id(root, 1);
    let frame_bytes = fs::metadata(audit_path(root)).expect("active").len();
    let max_bytes = frame_bytes * 3 + 64;
    for id in 2..=count {
        append_audit_entry_with_bounds(
            root,
            AuditAppend {
                event: "rotation_probe",
                from_version: "0.1.39",
                to_version: "0.2.0",
                rollout_stage: "general",
                reason: "",
                installer_path: "",
                occurred_at: "2026-08-30T12:00:00.000Z",
                updater_verification: json!({ "id": id }),
                handoff_identity: Value::Null,
                process_id: None,
            },
            max_bytes,
            5,
        )
        .expect("append grouped frame");
    }
}

#[cfg(windows)]
fn create_directory_link(target: &Path, link: &Path) -> io::Result<()> {
    let output = std::process::Command::new("cmd")
        .arg("/c")
        .arg("mklink")
        .arg("/J")
        .arg(link)
        .arg(target)
        .output()?;
    if output.status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "mklink /J failed: {}",
            String::from_utf8_lossy(&output.stderr)
        )))
    }
}

#[cfg(unix)]
fn create_directory_link(target: &Path, link: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

/// PARITY, at the byte level: the canonical form the hash is taken over
/// must equal what `JSON.stringify` produces for the same entry. Everything
/// else in this module rests on that one string being identical.
#[test]
fn the_canonical_form_matches_json_stringify_byte_for_byte() {
    let entry = AuditEntry {
        hash: String::new(),
        sequence: 1,
        previous_hash: None,
        occurred_at: "2026-08-30T10:01:00.000Z".into(),
        event: "install_started".into(),
        from_version: "0.1.39".into(),
        to_version: "0.2.0".into(),
        rollout_stage: "general".into(),
        reason: String::new(),
        installer_path: String::new(),
        updater_verification: Value::Null,
        handoff_identity: Value::Null,
        process_id: Value::Null,
    };
    // Captured from the production appender; see the fixture generator.
    let expected = concat!(
        r#"{"schema":"codevalanche-desktop-update-audit-v1","sequence":1,"previousHash":null,"#,
        r#""occurredAt":"2026-08-30T10:01:00.000Z","event":"install_started","#,
        r#""fromVersion":"0.1.39","toVersion":"0.2.0","rolloutStage":"general","#,
        r#""reason":"","installerPath":"","updaterVerification":null,"#,
        r#""handoffIdentity":null,"processId":null}"#
    );
    assert_eq!(entry.to_canonical_json(), expected);
    assert_eq!(
        hash_entry(&entry),
        "b69b4a42443a8dbcaefd7ed45677bf89d05526899823e26f330db72b381065c7"
    );
}

/// PARITY: the chain the production `.cjs` wrote must verify here, hash for
/// hash — otherwise the two shells cannot read each other's evidence.
#[test]
fn the_chain_the_cjs_wrote_verifies_here() {
    let root = fixture_root().join("chain");
    let entries = verify_chain(&root).expect("the .cjs chain did not verify");
    assert_eq!(entries.len(), 3, "fixture chain length changed");
    assert_eq!(entries[0].sequence, 1);
    assert!(entries[0].previous_hash.is_none());
    // Each entry links to the one before it by ITS hash, recomputed here.
    for window in entries.windows(2) {
        assert_eq!(
            window[1].previous_hash.as_deref(),
            Some(window[0].hash.as_str())
        );
    }
    assert_eq!(entries[2].event, "install_completed");
}

/// PARITY: appending in Rust must produce a line the `.cjs` reader accepts,
/// which means the same hash over the same canonical bytes.
#[test]
fn a_rust_append_continues_the_cjs_chain_with_the_same_hashes() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    fs::create_dir_all(root.join(STAGING_DIR)).expect("staging");
    fs::copy(
        fixture_root()
            .join("chain")
            .join(STAGING_DIR)
            .join(AUDIT_NAME),
        audit_path(root),
    )
    .expect("seed the .cjs chain");

    let appended = append(
        root,
        "rollback_started",
        "0.1.38",
        "2026-08-30T12:00:00.000Z",
    );
    assert_eq!(appended.sequence, 4);
    // Re-verified from disk: the new line is part of a chain that still
    // validates end to end.
    let entries = verify_chain(root).expect("chain after a Rust append");
    assert_eq!(entries.len(), 4);
    assert_eq!(entries[3].event, "rollback_started");
    assert_eq!(
        entries[3].previous_hash.as_deref(),
        Some(entries[2].hash.as_str())
    );
}

#[test]
fn every_unterminated_final_frame_prefix_is_removed_before_the_next_append() {
    let frames = audit_fixture_frames();
    assert!(frames.len() >= 2, "fixture needs two complete frames");
    let committed = &frames[0];
    let interrupted = &frames[1];

    // Every strict prefix models one possible process-kill byte boundary.
    // None is a committed frame because none includes the final newline.
    for cut in 0..interrupted.len() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        fs::create_dir_all(root.join(STAGING_DIR)).expect("staging");
        let mut bytes = committed.clone();
        bytes.extend_from_slice(&interrupted[..cut]);
        fs::write(audit_path(root), bytes).expect("seed interrupted append");

        let recovered = append(
            root,
            "rollback_started",
            "0.1.38",
            "2026-08-30T12:00:00.000Z",
        );
        assert_eq!(recovered.sequence, 2, "cut {cut}");
        let entries = verify_chain(root).unwrap_or_else(|error| {
            panic!("cut {cut} did not recover to a valid chain: {error}")
        });
        assert_eq!(entries.len(), 2, "cut {cut}");
        assert_eq!(entries[0].event, "install_started", "cut {cut}");
        assert_eq!(entries[1].event, "rollback_started", "cut {cut}");
        assert!(
            fs::read(audit_path(root))
                .expect("read recovered chain")
                .ends_with(b"\n"),
            "cut {cut} left an unterminated frame"
        );
    }
}

#[test]
fn an_unterminated_tail_is_recovered_but_completed_interior_corruption_is_not() {
    let frames = audit_fixture_frames();
    assert!(frames.len() >= 3, "fixture needs three complete frames");
    let mut corrupt_completed = frames[1].clone();
    let event = b"installer_spawned";
    let replacement = b"installer_spoofed";
    let offset = corrupt_completed
        .windows(event.len())
        .position(|window| window == event)
        .expect("fixture event");
    corrupt_completed[offset..offset + event.len()].copy_from_slice(replacement);
    assert!(corrupt_completed.ends_with(b"\n"));

    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    fs::create_dir_all(root.join(STAGING_DIR)).expect("staging");
    let mut poisoned = frames[0].clone();
    poisoned.extend_from_slice(&corrupt_completed);
    let completed_length = poisoned.len();
    poisoned.extend_from_slice(&frames[2][..37]);
    fs::write(audit_path(root), poisoned).expect("seed corruption and interrupted tail");

    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
    // Update risk 3 (audit 8 Nov 2026): the completed corruption is not
    // repaired, and no longer blocks the append either: the broken history is
    // set aside whole (only the unterminated tail was removed) and a new chain
    // starts with an explicit reset entry.
    let appended = append_audit_entry(
        root,
        AuditAppend {
            event: "rollback_started",
            from_version: "0.1.39",
            to_version: "0.1.38",
            rollout_stage: "general",
            reason: "",
            installer_path: "",
            occurred_at: "2026-08-30T12:00:00.000Z",
            updater_verification: Value::Null,
            handoff_identity: Value::Null,
            process_id: None,
        },
    )
    .expect("append on a new chain");
    assert_eq!(appended.sequence, 2);
    let chain = verify_chain(root).expect("new chain");
    let quarantine = chain[0]
        .reason
        .strip_prefix("update_audit_chain_invalid:quarantined:")
        .expect("reset entry");
    assert_eq!(
        fs::metadata(root.join(STAGING_DIR).join(quarantine).join(AUDIT_NAME))
            .expect("quarantined audit metadata")
            .len(),
        completed_length as u64,
        "only the unterminated final tail may be removed"
    );
}

#[test]
fn a_completed_corrupt_final_frame_is_never_treated_as_a_recoverable_tail() {
    let frames = audit_fixture_frames();
    let mut bytes = frames[0].clone();
    bytes.extend_from_slice(b"{not-json}\n");
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    fs::create_dir_all(root.join(STAGING_DIR)).expect("staging");
    fs::write(audit_path(root), &bytes).expect("seed completed corruption");

    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
    assert_eq!(fs::read(audit_path(root)).expect("read"), bytes);
}

#[test]
fn concurrent_appends_are_one_serial_chain() {
    const APPENDS: usize = 32;
    let directory = tempdir().expect("tempdir");
    let root = Arc::new(directory.path().to_path_buf());
    let start = Arc::new(Barrier::new(APPENDS));
    let mut threads = Vec::new();
    for index in 0..APPENDS {
        let root = Arc::clone(&root);
        let start = Arc::clone(&start);
        threads.push(std::thread::spawn(move || {
            start.wait();
            append_audit_entry(
                &root,
                AuditAppend {
                    event: "concurrent_append",
                    from_version: "0.1.39",
                    to_version: "0.2.0",
                    rollout_stage: "general",
                    reason: "",
                    installer_path: "",
                    occurred_at: "2026-08-30T12:00:00.000Z",
                    updater_verification: json!({ "worker": index }),
                    handoff_identity: Value::Null,
                    process_id: None,
                },
            )
        }));
    }
    for thread in threads {
        thread
            .join()
            .expect("append thread")
            .expect("append result");
    }

    let entries = verify_chain(&root).expect("serialized chain");
    assert_eq!(entries.len(), APPENDS);
    for (index, entry) in entries.iter().enumerate() {
        assert_eq!(entry.sequence, index as u64 + 1);
    }
}

#[test]
fn rotated_generations_verify_as_one_oldest_to_active_chain() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    for id in 1..=8 {
        append_with_id(root, id);
    }

    let entries = verify_chain(root).expect("rotated chain");
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.sequence)
            .collect::<Vec<_>>(),
        vec![4, 5, 6, 7, 8]
    );
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.updater_verification["id"].as_u64().expect("id"))
            .collect::<Vec<_>>(),
        vec![4, 5, 6, 7, 8]
    );

    for (suffix, expected_id) in [(".4", 4), (".3", 5), (".2", 6), (".1", 7), ("", 8)] {
        let path = PathBuf::from(format!("{}{suffix}", audit_path(root).display()));
        let text = fs::read_to_string(path).expect("generation");
        assert!(
            text.contains(&format!(r#""id":{expected_id}"#)),
            "generation {suffix} did not contain id {expected_id}: {text}"
        );
    }
    assert!(
        !PathBuf::from(format!("{}.5", audit_path(root).display())).exists(),
        "audit family must stop after five total files"
    );
}

#[test]
fn deleting_a_retained_prefix_before_pruning_is_rejected() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append_ids_with_three_frames_per_generation(root, 6);
    let oldest = audit_generation_path(root, 1);
    drop_first_complete_frame(&oldest);
    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
}

#[test]
fn deleting_a_retained_prefix_after_pruning_is_rejected() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append_ids_with_three_frames_per_generation(root, 20);
    let oldest = audit_generation_path(root, 4);
    drop_first_complete_frame(&oldest);
    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
}

#[test]
fn every_rotation_mutation_failure_restores_the_exact_previous_chain() {
    let mut observed_success = false;
    for fail_after in 0..32 {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        for id in 1..=5 {
            append_with_id(root, id);
        }
        let before = verify_chain(root).expect("before");
        let result = append_audit_entry_with_bounds_and_rotation_failure(
            root,
            AuditAppend {
                event: "rotation_probe",
                from_version: "0.1.39",
                to_version: "0.2.0",
                rollout_stage: "general",
                reason: "",
                installer_path: "",
                occurred_at: "2026-08-30T12:00:00.000Z",
                updater_verification: json!({ "id": 6 }),
                handoff_identity: Value::Null,
                process_id: None,
            },
            600,
            5,
            fail_after,
        );
        if result.is_ok() {
            observed_success = true;
            break;
        }
        assert_eq!(
            verify_chain(root).expect("rolled back"),
            before,
            "cut {fail_after}"
        );
    }
    assert!(
        observed_success,
        "failure sweep never reached a completed rotation"
    );
}

#[test]
fn prepared_rotation_is_rolled_back_on_the_next_verification() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    for id in 1..=5 {
        append_with_id(root, id);
    }
    let before = verify_chain(root).expect("before");
    assert_eq!(
        append_audit_entry_with_bounds_and_interrupted_rotation(
            root,
            AuditAppend {
                event: "rotation_probe",
                from_version: "0.1.39",
                to_version: "0.2.0",
                rollout_stage: "general",
                reason: "",
                installer_path: "",
                occurred_at: "2026-08-30T12:00:00.000Z",
                updater_verification: json!({ "id": 6 }),
                handoff_identity: Value::Null,
                process_id: None,
            },
            600,
            5,
            6,
        ),
        Err("update_audit_unwritable")
    );
    assert!(
        rotation_marker_path(root).exists(),
        "prepared marker missing"
    );
    assert_eq!(verify_chain(root).expect("startup recovery"), before);
    assert!(!rotation_marker_path(root).exists(), "marker not finalized");
}

#[test]
fn an_unexpected_sixth_generation_is_rejected() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append_with_id(root, 1);
    fs::copy(audit_path(root), audit_generation_path(root, 5)).expect("sixth generation");
    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
}

#[test]
fn an_oversized_legacy_active_file_fails_closed_without_truncation() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    fs::create_dir_all(root.join(STAGING_DIR)).expect("staging");
    let file = File::create(audit_path(root)).expect("active");
    file.set_len(AUDIT_MAX_BYTES + 1).expect("sparse oversize");
    drop(file);
    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
    assert_eq!(
        fs::metadata(audit_path(root)).expect("metadata").len(),
        AUDIT_MAX_BYTES + 1
    );
}

#[test]
fn an_impossible_single_frame_is_rejected_before_write() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    assert_eq!(
        append_audit_entry_with_bounds(root, failure_test_append(), 64, 5),
        Err("update_audit_unwritable")
    );
    assert!(!audit_path(root).exists());
}

#[test]
fn sequence_overflow_is_rejected_without_mutation() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    fs::create_dir_all(root.join(STAGING_DIR)).expect("staging");
    let mut entry = AuditEntry {
        hash: String::new(),
        sequence: u64::MAX,
        previous_hash: Some("0".repeat(64)),
        occurred_at: "2026-08-30T12:00:00.000Z".into(),
        event: "overflow_probe".into(),
        from_version: "0.1.39".into(),
        to_version: "0.2.0".into(),
        rollout_stage: "general".into(),
        reason: String::new(),
        installer_path: String::new(),
        updater_verification: Value::Null,
        handoff_identity: Value::Null,
        process_id: Value::Null,
    };
    entry.hash = hash_entry(&entry);
    let canonical = entry.to_canonical_json();
    let line = format!(
        "{},\"hash\":\"{}\"}}\n",
        &canonical[..canonical.len() - 1],
        entry.hash
    );
    fs::write(audit_path(root), &line).expect("active");
    write_audit_anchor(root, &entry).expect("anchor");

    assert_eq!(
        append_audit_entry(root, failure_test_append()),
        Err("update_audit_chain_invalid")
    );
    assert_eq!(
        fs::read_to_string(audit_path(root)).expect("unchanged"),
        line
    );
}

#[test]
fn a_hard_linked_audit_file_is_refused_without_mutating_its_alias() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append(root, "install_started", "0.2.0", "2026-08-30T10:00:00.000Z");
    let alias = root.join("audit-alias.jsonl");
    fs::hard_link(audit_path(root), &alias).expect("audit hard link");
    let before = fs::read(&alias).expect("alias before");

    assert_eq!(
        append_audit_entry(root, failure_test_append()),
        Err("update_audit_unwritable")
    );
    assert_eq!(fs::read(&alias).expect("alias after"), before);
}

#[test]
fn a_hard_linked_cross_process_lock_is_refused_before_audit_mutation() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append(root, "install_started", "0.2.0", "2026-08-30T10:00:00.000Z");
    let before = fs::read(audit_path(root)).expect("audit before");
    let lock = root.join(STAGING_DIR).join("update-audit.lock");
    fs::write(&lock, []).expect("seed lock");
    fs::hard_link(&lock, root.join("audit-lock-alias")).expect("lock hard link");

    assert_eq!(
        append_audit_entry(root, failure_test_append()),
        Err("update_audit_unwritable")
    );
    assert_eq!(fs::read(audit_path(root)).expect("audit after"), before);
}

#[test]
fn a_linked_updates_directory_cannot_redirect_the_audit_authority() {
    let directory = tempdir().expect("tempdir");
    let redirected = tempdir().expect("redirect target");
    create_directory_link(redirected.path(), &directory.path().join(STAGING_DIR))
        .expect("linked updates directory");

    assert_eq!(
        append_audit_entry(directory.path(), failure_test_append()),
        Err("update_audit_unwritable")
    );
    assert!(!redirected.path().join(AUDIT_NAME).exists());
    assert!(!redirected.path().join("update-audit.lock").exists());
}

/// One writer of `cross_process_appends_are_one_serial_chain`, run in a copy
/// of that test started with `CODEVALANCHE_AUDIT_WORKER_ROOT` set.
fn cross_process_append_worker() {
    let root =
        PathBuf::from(std::env::var_os("CODEVALANCHE_AUDIT_WORKER_ROOT").expect("worker root"));
    let worker = std::env::var("CODEVALANCHE_AUDIT_WORKER_INDEX").expect("worker index");
    let start = root.join("audit-workers-start");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !start.exists() {
        assert!(std::time::Instant::now() < deadline, "worker start timeout");
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    for sequence in 0..12 {
        append_audit_entry(
            &root,
            AuditAppend {
                event: "cross_process_append",
                from_version: "0.1.39",
                to_version: "0.2.0",
                rollout_stage: "general",
                reason: "",
                installer_path: "",
                occurred_at: "2026-08-30T12:00:00.000Z",
                updater_verification: json!({ "worker": worker, "sequence": sequence }),
                handoff_identity: Value::Null,
                process_id: None,
            },
        )
        .expect("worker append");
    }
}

#[test]
fn cross_process_appends_are_one_serial_chain() {
    if std::env::var_os("CODEVALANCHE_AUDIT_WORKER_ROOT").is_some() {
        return cross_process_append_worker();
    }
    const WORKERS: usize = 8;
    const APPENDS_PER_WORKER: usize = 12;
    let directory = tempdir().expect("tempdir");
    let root = directory.path().to_path_buf();
    let executable = std::env::current_exe().expect("current test executable");
    let mut children = Vec::new();
    for worker in 0..WORKERS {
        children.push(
            std::process::Command::new(&executable)
                .args([
                    "--exact",
                    "commands::authorities::update_receipts::tests::cross_process_appends_are_one_serial_chain",
                    "--nocapture",
                ])
                .env("CODEVALANCHE_AUDIT_WORKER_ROOT", &root)
                .env("CODEVALANCHE_AUDIT_WORKER_INDEX", worker.to_string())
                .spawn()
                .expect("spawn audit worker"),
        );
    }
    fs::write(root.join("audit-workers-start"), []).expect("release workers");
    for mut child in children {
        assert!(
            child.wait().expect("wait worker").success(),
            "audit worker failed"
        );
    }

    let entries = verify_chain(&root).expect("cross-process chain");
    assert_eq!(entries.len(), WORKERS * APPENDS_PER_WORKER);
    for (index, entry) in entries.iter().enumerate() {
        assert_eq!(entry.sequence, index as u64 + 1);
    }
}

#[test]
fn an_eacces_style_write_failure_preserves_the_previous_chain_exactly() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append(root, "install_started", "0.2.0", "2026-08-30T10:00:00.000Z");
    let before = fs::read(audit_path(root)).expect("read prior chain");

    assert_eq!(
        append_audit_entry_with_io(
            root,
            failure_test_append(),
            |_, _| {
                Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "injected EACCES",
                ))
            },
            |_| panic!("a failed write must not be synced as a successful frame"),
        ),
        Err("update_audit_unwritable")
    );
    assert_eq!(
        fs::read(audit_path(root)).expect("read after failure"),
        before
    );
    assert_eq!(
        verify_chain(root).expect("prior chain remains valid").len(),
        1
    );
}

#[test]
fn every_enospc_style_partial_write_is_rolled_back_to_the_previous_length() {
    let probe = tempdir().expect("probe tempdir");
    append(
        probe.path(),
        "install_started",
        "0.2.0",
        "2026-08-30T10:00:00.000Z",
    );
    let probe_before = fs::metadata(audit_path(probe.path()))
        .expect("probe prior length")
        .len();
    append_audit_entry(probe.path(), failure_test_append()).expect("probe append");
    let frame_length = (fs::metadata(audit_path(probe.path()))
        .expect("probe final length")
        .len()
        - probe_before) as usize;

    for cut in 0..frame_length {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        append(root, "install_started", "0.2.0", "2026-08-30T10:00:00.000Z");
        let before = fs::read(audit_path(root)).expect("read prior chain");
        assert_eq!(
            append_audit_entry_with_io(
                root,
                failure_test_append(),
                |file, bytes| {
                    file.write_all(&bytes[..cut])?;
                    Err(io::Error::other("injected ENOSPC"))
                },
                |_| panic!("a partial frame must not be synced as successful"),
            ),
            Err("update_audit_unwritable"),
            "cut {cut}"
        );
        assert_eq!(
            fs::read(audit_path(root)).expect("read after failure"),
            before,
            "cut {cut} was not rolled back"
        );
        assert_eq!(
            verify_chain(root).expect("prior chain remains valid").len(),
            1,
            "cut {cut}"
        );
    }
}

#[test]
fn a_successful_frame_is_synced_before_append_reports_success() {
    let directory = tempdir().expect("tempdir");
    let synced = AtomicBool::new(false);
    append_audit_entry_with_io(
        directory.path(),
        failure_test_append(),
        |file, bytes| file.write_all(bytes),
        |file| {
            file.sync_all()?;
            synced.store(true, Ordering::SeqCst);
            Ok(())
        },
    )
    .expect("append");
    assert!(synced.load(Ordering::SeqCst));
    assert_eq!(verify_chain(directory.path()).expect("chain").len(), 1);
}

#[test]
fn a_sync_failure_rolls_the_complete_but_uncommitted_frame_back() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append(root, "install_started", "0.2.0", "2026-08-30T10:00:00.000Z");
    let before = fs::read(audit_path(root)).expect("read prior chain");
    let sync_attempted = AtomicBool::new(false);

    assert_eq!(
        append_audit_entry_with_io(
            root,
            failure_test_append(),
            |file, bytes| file.write_all(bytes),
            |_| {
                sync_attempted.store(true, Ordering::SeqCst);
                Err(io::Error::other("injected sync failure"))
            },
        ),
        Err("update_audit_unwritable")
    );
    assert!(sync_attempted.load(Ordering::SeqCst));
    assert_eq!(
        fs::read(audit_path(root)).expect("read after failure"),
        before
    );
    assert_eq!(
        verify_chain(root).expect("prior chain remains valid").len(),
        1
    );
}

#[test]
fn a_tampered_entry_refuses_the_whole_read_rather_than_appending_onto_it() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append(root, "install_started", "0.2.0", "2026-08-30T10:00:00.000Z");
    append(
        root,
        "install_completed",
        "0.2.0",
        "2026-08-30T10:01:00.000Z",
    );
    assert_eq!(verify_chain(root).expect("chain").len(), 2);

    // Rewrite history: change a field without recomputing the hash.
    let path = audit_path(root);
    let text = fs::read_to_string(&path).expect("read");
    fs::write(
        &path,
        text.replace("\"toVersion\":\"0.2.0\"", "\"toVersion\":\"9.9.9\""),
    )
    .expect("tamper");
    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
    // An append onto a broken chain is never silently started anew: the
    // broken history is set aside whole and the new chain says so first
    // (update risk 3, audit 8 Nov 2026; before, every later install was
    // refused until someone repaired the file by hand).
    let tampered = fs::read(&path).expect("tampered bytes");
    let appended = append_audit_entry(
        root,
        AuditAppend {
            event: "install_started",
            from_version: "0.1.39",
            to_version: "0.2.0",
            rollout_stage: "general",
            reason: "",
            installer_path: "",
            occurred_at: "2026-08-30T10:02:00.000Z",
            updater_verification: Value::Null,
            handoff_identity: Value::Null,
            process_id: None,
        },
    )
    .expect("the append goes through on a new chain");
    assert_eq!(appended.sequence, 2);
    let chain = verify_chain(root).expect("the new chain verifies");
    assert_eq!(chain.len(), 2);
    assert_eq!(chain[0].event, AUDIT_CHAIN_RESET_EVENT);
    assert_eq!(chain[0].sequence, 1);
    assert_eq!(chain[1].event, "install_started");
    let quarantine = chain[0]
        .reason
        .strip_prefix("update_audit_chain_invalid:quarantined:")
        .expect("the reset names the quarantine");
    let kept = root.join(STAGING_DIR).join(quarantine).join(AUDIT_NAME);
    assert_eq!(fs::read(kept).expect("the broken history is kept"), tampered);
}

#[test]
fn a_line_damaged_by_a_power_cut_no_longer_blocks_every_later_install() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append(root, "installer_spawned", "1.1.36", "2026-11-08T10:00:00.000Z");
    // NTFS after a power cut: a completed frame of NUL bytes.
    let path = audit_path(root);
    let mut bytes = fs::read(&path).expect("read");
    bytes.extend_from_slice(&[0; 40]);
    bytes.push(b'\n');
    fs::write(&path, bytes).expect("damage");
    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
    let next = append(root, "installer_spawned", "1.1.37", "2026-11-09T10:00:00.000Z");
    assert_eq!(next.sequence, 2);
    let chain = verify_chain(root).expect("verifies again");
    assert_eq!(chain[0].event, AUDIT_CHAIN_RESET_EVENT);
    assert_eq!(chain.len(), 2);
}

#[test]
fn only_the_newest_quarantines_are_kept() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    for round in 0..5 {
        append(root, "installer_spawned", "1.1.36", "2026-11-08T10:00:00.000Z");
        let path = audit_path(root);
        fs::write(&path, "not json\n").expect("damage");
        append(root, "installer_spawned", &format!("1.1.{round}"), "2026-11-08T10:00:00.000Z");
    }
    let quarantines = fs::read_dir(root.join(STAGING_DIR))
        .expect("staging")
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("update-audit-quarantine-"))
        .count();
    assert_eq!(quarantines, 3);
}

#[test]
fn bytes_that_are_not_text_are_set_aside_like_any_broken_frame() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    append(root, "installer_spawned", "1.1.36", "2026-11-08T10:00:00.000Z");
    fs::write(audit_path(root), [0xff, 0xfe, b'\n']).expect("damage");
    assert_eq!(verify_chain(root), Err("update_audit_chain_invalid"));
    let next = append(root, "installer_spawned", "1.1.37", "2026-11-09T10:00:00.000Z");
    assert_eq!(next.sequence, 2);
}
