use super::*;

#[test]
fn interrupted_prepared_marker_never_publishes_truncated_json() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join(STAGING_DIR)).unwrap();
    let prepared = json!({"state": "prepared", "maxFiles": 2, "present": [false, false], "anchorPresent": false});
    INTERRUPT_MARKER_WRITE.with(|flag| flag.set(true));
    let result = write_rotation_marker(root.path(), &prepared);
    INTERRUPT_MARKER_WRITE.with(|flag| flag.set(false));
    assert_eq!(result, Err("update_audit_unwritable"));
    assert_eq!(read_rotation_marker(root.path()), Ok(None));
    assert_eq!(recover_rotation_transaction(root.path()), Ok(()));
    // A fresh writer must be able to publish and recover after the interruption.
    assert_eq!(write_rotation_marker(root.path(), &prepared), Ok(()));
    assert_eq!(read_rotation_marker(root.path()), Ok(Some(prepared)));
    assert_eq!(recover_rotation_transaction(root.path()), Ok(()));
}

#[test]
fn interrupted_committed_marker_preserves_prepared_recovery() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join(STAGING_DIR)).unwrap();
    let prepared = json!({"state": "prepared", "maxFiles": 2, "present": [true, false], "anchorPresent": false});
    write_rotation_marker(root.path(), &prepared).unwrap();
    fs::write(rotation_backup_path(root.path(), 0), b"original audit").unwrap();
    fs::write(audit_generation_path(root.path(), 1), b"copied audit").unwrap();
    INTERRUPT_MARKER_WRITE.with(|flag| flag.set(true));
    let result = replace_rotation_marker(root.path(), &json!({"state": "committed", "maxFiles": 2}));
    INTERRUPT_MARKER_WRITE.with(|flag| flag.set(false));
    assert_eq!(result, Err("update_audit_unwritable"));
    assert_eq!(read_rotation_marker(root.path()), Ok(Some(prepared)));
    assert_eq!(recover_rotation_transaction(root.path()), Ok(()));
    assert_eq!(fs::read(audit_generation_path(root.path(), 0)).unwrap(), b"original audit");
    assert!(!audit_generation_path(root.path(), 1).exists());
    assert_eq!(read_rotation_marker(root.path()), Ok(None));
}

#[test]
fn rotation_marker_crash_probe() {
    let Some(root) = std::env::var_os("CREATOR_MARKER_CRASH_ROOT") else { return };
    CRASH_MARKER_WRITE.with(|flag| flag.set(true));
    let root = Path::new(&root);
    if std::env::var_os("CREATOR_MARKER_COMMIT").is_some() {
        let _ = replace_rotation_marker(root, &json!({"state": "committed", "maxFiles": 2}));
    } else {
        let _ = write_rotation_marker(root, &json!({"state": "prepared", "maxFiles": 2, "present": [false, false], "anchorPresent": false}));
    }
    panic!("crash injection was not reached");
}

#[test]
fn process_interruption_during_either_marker_write_leaves_recovery_usable() {
    for committing in [false, true] {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join(STAGING_DIR)).unwrap();
        if committing {
            write_rotation_marker(root.path(), &json!({"state": "prepared", "maxFiles": 2, "present": [true, false], "anchorPresent": false})).unwrap();
            fs::write(rotation_backup_path(root.path(), 0), b"original audit").unwrap();
            fs::write(audit_generation_path(root.path(), 1), b"copied audit").unwrap();
        }
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child.args(["--exact", "commands::authorities::update_receipts::marker_publication_tests::rotation_marker_crash_probe"])
            .env("CREATOR_MARKER_CRASH_ROOT", root.path());
        if committing { child.env("CREATOR_MARKER_COMMIT", "1"); }
        let output = child.output().unwrap();
        assert_eq!(output.status.code(), Some(77), "{output:?}");
        assert!(fs::read_dir(root.path().join(STAGING_DIR)).unwrap().any(|entry| entry.unwrap().path().extension().is_some_and(|ext| ext == "tmp")));
        assert!(read_rotation_marker(root.path()).is_ok());
        assert_eq!(recover_rotation_transaction(root.path()), Ok(()));
        if committing {
            assert_eq!(fs::read(audit_generation_path(root.path(), 0)).unwrap(), b"original audit");
            assert!(!audit_generation_path(root.path(), 1).exists());
        }
        let prepared = json!({"state": "prepared", "maxFiles": 2, "present": [committing, false], "anchorPresent": false});
        assert_eq!(write_rotation_marker(root.path(), &prepared), Ok(()));
        assert_eq!(recover_rotation_transaction(root.path()), Ok(()));
    }
}

#[cfg(windows)]
#[test]
fn committed_marker_can_publish_while_prepared_is_locked_and_cleanup_retries() {
    use std::os::windows::fs::OpenOptionsExt as _;
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join(STAGING_DIR)).unwrap();
    write_rotation_marker(root.path(), &json!({"state": "prepared", "maxFiles": 2, "present": [false, false], "anchorPresent": false})).unwrap();
    let locked = OpenOptions::new().read(true).share_mode(0).open(rotation_marker_path(root.path())).unwrap();
    let committed = json!({"state": "committed", "maxFiles": 2});
    assert_eq!(replace_rotation_marker(root.path(), &committed), Ok(()));
    assert_eq!(read_rotation_marker(root.path()), Ok(Some(committed)));
    assert_eq!(recover_rotation_transaction(root.path()), Err("update_audit_unwritable"));
    drop(locked);
    assert_eq!(recover_rotation_transaction(root.path()), Ok(()));
    assert_eq!(read_rotation_marker(root.path()), Ok(None));
}
