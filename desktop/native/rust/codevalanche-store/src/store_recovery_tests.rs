//! Recovery must never leave the store with no main file. A restore that
//! cannot finish (disk full, a rename the OS refuses, a crash between two
//! renames) has to leave either the original file or the restored one in
//! place, so the next open recovers again instead of silently starting an
//! empty database. And a file that merely cannot be read right now (locked,
//! disk full, I/O error) is not corrupt: it is never set aside.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::json;

use crate::fsutil::faults;
use crate::{RecoveryCode, Store, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        backup_interval: None,
        keep_backups: 5,
        ..StoreOptions::default()
    }
}

/// 10 events in a backup, 5 more after it, closed cleanly.
fn seeded(dir: &Path) -> PathBuf {
    let path = dir.join("s.sqlite");
    let (store, _) = Store::open(&path, opts()).unwrap();
    for i in 0..10 {
        store
            .append_event("s", "k", &json!({"i": i, "pad": "x".repeat(2000)}))
            .unwrap();
    }
    store.backup_now().unwrap();
    for i in 10..15 {
        store.append_event("s", "k", &json!({"i": i})).unwrap();
    }
    drop(store);
    path
}

/// Wipes one b-tree page so `quick_check` fails.
fn garble_a_page(path: &Path) -> Vec<u8> {
    let mut bytes = fs::read(path).unwrap();
    let page = u16::from_be_bytes([bytes[16], bytes[17]]) as usize;
    let page = if page == 1 { 65536 } else { page };
    assert!(bytes.len() >= page * 4, "need a few pages");
    for b in &mut bytes[page * 2..page * 3] {
        *b = 0xFF;
    }
    fs::write(path, &bytes).unwrap();
    bytes
}

fn quarantined_siblings(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.to_string_lossy().contains(".corrupt-"))
        .collect()
}

fn assert_restored_on_next_open(path: &Path) {
    let (store, report) = Store::open(path, opts()).unwrap();
    assert!(
        !report.created,
        "data existed: the next open must not start an empty store ({report:?})"
    );
    let rec = report.recovery.expect("the interrupted restore is completed");
    assert_eq!(rec.code, RecoveryCode::RestoredFromBackup);
    assert_eq!(
        store.read(|v| v.count_events("s")).unwrap(),
        10,
        "the backup's events are back"
    );
    assert!(store.integrity_check().unwrap().is_empty());
}

#[test]
fn a_restore_that_runs_out_of_disk_moves_nothing_and_the_next_open_recovers() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let damaged = garble_a_page(&path);

    crate::pre_migration::faults::fail_next_copy();
    let err = Store::open(&path, opts())
        .err()
        .expect("the restore cannot complete on a full disk");
    assert_eq!(err.code(), "store.error.io", "{err}");
    assert_eq!(
        fs::read(&path).ok().as_deref(),
        Some(damaged.as_slice()),
        "nothing was moved: the main file is still in place, byte-identical"
    );
    assert!(
        quarantined_siblings(dir.path()).is_empty(),
        "nothing was set aside"
    );

    // Space freed: the next open restores from the backup, not from nothing.
    assert_restored_on_next_open(&path);
}

#[test]
fn a_restore_interrupted_after_the_set_aside_is_completed_at_the_next_open() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    garble_a_page(&path);

    // The corrupt file has been set aside and the backup copy is complete, but
    // publishing it under the main name fails (or the power goes) right then.
    faults::fail_next_rename_from(".restore-tmp");
    assert!(Store::open(&path, opts()).is_err());

    assert_restored_on_next_open(&path);
}

#[test]
fn a_set_aside_that_fails_part_way_never_strands_the_wal_without_its_database() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let damaged = garble_a_page(&path);
    let wal = dir.path().join("s.sqlite-wal");
    fs::write(&wal, vec![0xAB; 4096]).unwrap();

    faults::fail_next_rename_from("-wal");
    assert!(Store::open(&path, opts()).is_err());
    assert_eq!(
        fs::read(&path).ok().as_deref(),
        Some(damaged.as_slice()),
        "the main file stays with its WAL"
    );
    assert_eq!(fs::read(&wal).unwrap(), vec![0xAB; 4096]);

    let (store, report) = Store::open(&path, opts()).unwrap();
    let rec = report.recovery.expect("recovered at the next open");
    assert_eq!(rec.code, RecoveryCode::RestoredFromBackup);
    assert!(
        rec.quarantined
            .iter()
            .any(|p| p.to_string_lossy().contains("-wal.corrupt-")),
        "{:?}",
        rec.quarantined
    );
    assert_eq!(store.read(|v| v.count_events("s")).unwrap(), 10);
}

#[test]
fn a_healthy_store_that_is_only_locked_is_not_treated_as_corrupt() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());

    // Something else holds the file exclusively (a stuck older process, a
    // backup tool): every read is refused with SQLITE_BUSY.
    let holder = Connection::open(&path).unwrap();
    holder
        .execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;")
        .unwrap();

    let err = Store::open(
        &path,
        StoreOptions {
            busy_timeout: std::time::Duration::from_millis(200),
            ..opts()
        },
    )
    .err()
    .expect("a locked store cannot be opened");
    assert_eq!(
        err.code(),
        "store.error.unavailable",
        "locked is not corrupt: {err}"
    );
    assert!(
        quarantined_siblings(dir.path()).is_empty(),
        "a healthy, merely locked file is never set aside"
    );
    drop(holder);

    let (store, report) = Store::open(&path, opts()).unwrap();
    assert!(report.recovery.is_none(), "{report:?}");
    assert_eq!(
        store.read(|v| v.count_events("s")).unwrap(),
        15,
        "nothing was rolled back to the backup"
    );
}

#[test]
fn only_corruption_codes_mark_a_file_corrupt() {
    use crate::backup::{classify_check_error, Health};
    use rusqlite::ffi;

    let failure = |code: i32| rusqlite::Error::SqliteFailure(ffi::Error::new(code), None);
    for transient in [
        ffi::SQLITE_FULL,
        ffi::SQLITE_BUSY,
        ffi::SQLITE_LOCKED,
        ffi::SQLITE_CANTOPEN,
        ffi::SQLITE_IOERR,
        ffi::SQLITE_IOERR_SHMOPEN,
        ffi::SQLITE_IOERR_SHMSIZE,
        ffi::SQLITE_NOMEM,
        ffi::SQLITE_PERM,
        ffi::SQLITE_READONLY,
    ] {
        let verdict = classify_check_error("quick_check", failure(transient));
        assert!(
            matches!(verdict, Health::Unavailable(_)),
            "code {transient}: {verdict:?}"
        );
    }
    for corrupt in [
        ffi::SQLITE_CORRUPT,
        ffi::SQLITE_NOTADB,
        ffi::SQLITE_IOERR_SHORT_READ,
    ] {
        let verdict = classify_check_error("quick_check", failure(corrupt));
        assert!(
            matches!(verdict, Health::Corrupt(_)),
            "code {corrupt}: {verdict:?}"
        );
    }
}

#[test]
fn missing_main_restores_and_saves_orphaned_companions() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    fs::rename(&path, dir.path().join("detached")).unwrap();
    for suffix in ["-wal", "-shm", "-journal"] {
        fs::write(crate::fsutil::sibling(&path, suffix), suffix.as_bytes()).unwrap();
    }
    let (store, report) = Store::open(&path, opts()).unwrap();
    assert_eq!(store.read(|v| v.count_events("s")).unwrap(), 10);
    assert!(!report.created);
    let aside = report.recovery.unwrap().quarantined;
    assert_eq!(aside.len(), 3);
    for suffix in ["-wal", "-shm", "-journal"] {
        assert!(aside.iter().any(|p| fs::read(p).unwrap() == suffix.as_bytes()));
    }
    store.append_event("s", "k", &json!("after")).unwrap();
    drop(store);
    assert_eq!(Store::open(&path, opts()).unwrap().0.read(|v| v.count_events("s")).unwrap(), 11);
}

#[test]
fn absent_main_without_a_usable_copy_never_erases_evidence() {
    for evidence in ["-wal", "-journal", ".restore-tmp", "broken-backup"] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.sqlite");
        let file = if evidence == "broken-backup" {
            seeded(dir.path());
            fs::rename(&path, dir.path().join("detached")).unwrap();
            crate::list_backups(&path).pop().unwrap()
        } else {
            crate::fsutil::sibling(&path, evidence)
        };
        fs::write(&file, b"broken but keep this").unwrap();
        let error = Store::open(&path, opts()).err().expect(evidence);
        assert!(matches!(error, crate::StoreError::Unrecoverable { .. }), "{error}");
        assert!(!path.exists());
        assert_eq!(fs::read(&file).unwrap(), b"broken but keep this");
    }
}

#[test]
fn schema_less_sqlite_shell_does_not_hide_existing_backups() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    fs::rename(&path, dir.path().join("detached")).unwrap();
    Connection::open(&path).unwrap().execute_batch("VACUUM").unwrap();
    assert!(path.metadata().unwrap().len() > 0);
    assert_restored_on_next_open(&path);
}

#[test]
fn an_unreadable_backup_directory_cannot_look_like_a_first_launch() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    fs::write(crate::backup_dir_for(&path), b"not a directory").unwrap();
    assert!(Store::open(&path, opts()).is_err());
    assert!(!path.exists());
}

#[test]
fn a_newer_incompatible_backup_never_silently_rolls_back_to_an_older_one() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let (db, _) = Store::open(&path, opts()).unwrap();
    let newer = db.backup_now().unwrap();
    drop(db);
    Connection::open(&newer).unwrap().pragma_update(None, "user_version", 99001).unwrap();
    let damaged = garble_a_page(&path);
    let error = Store::open(&path, opts()).err().expect("cannot downgrade");
    assert!(matches!(error, crate::StoreError::SchemaTooNew { .. }));
    assert_eq!(fs::read(&path).unwrap(), damaged);
}

#[test]
fn a_locked_newest_backup_cannot_be_skipped_as_if_corrupt() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let (db, _) = Store::open(&path, opts()).unwrap();
    let newest = db.backup_now().unwrap();
    drop(db);
    let damaged = garble_a_page(&path);
    let holder = Connection::open(&newest).unwrap();
    holder.execute_batch("BEGIN EXCLUSIVE").unwrap();
    let error = Store::open(&path, opts()).err().expect("must retry later");
    assert!(matches!(error, crate::StoreError::Unavailable { .. }));
    assert_eq!(fs::read(&path).unwrap(), damaged);
    drop(holder);
    let (store, report) = Store::open(&path, opts()).unwrap();
    assert_eq!(report.recovery.unwrap().restored_from, Some(newest));
    assert_eq!(store.read(|v| v.count_events("s")).unwrap(), 15);
}

#[test]
fn failed_main_rename_puts_already_moved_companions_back() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let damaged = garble_a_page(&path);
    let wal = crate::fsutil::sibling(&path, "-wal");
    fs::write(&wal, vec![0xAB; 4096]).unwrap();
    faults::fail_next_rename_from("s.sqlite");
    assert!(Store::open(&path, opts()).is_err());
    assert_eq!(fs::read(&path).unwrap(), damaged);
    assert_eq!(fs::read(&wal).unwrap(), vec![0xAB; 4096]);
    assert!(quarantined_siblings(dir.path()).is_empty());
    assert_restored_on_next_open(&path);
}

#[test]
fn incompatible_interrupted_restore_is_preserved_instead_of_starting_over() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let staged = crate::fsutil::sibling(&path, ".restore-tmp");
    fs::rename(&path, &staged).unwrap();
    Connection::open(&staged).unwrap().pragma_update(None, "user_version", 99001).unwrap();
    let before = fs::read(&staged).unwrap();
    let error = Store::open(&path, opts()).err().expect("staged file belongs to a newer version");
    assert!(matches!(error, crate::StoreError::SchemaTooNew { .. }));
    assert!(!path.exists());
    assert_eq!(fs::read(staged).unwrap(), before);
}
