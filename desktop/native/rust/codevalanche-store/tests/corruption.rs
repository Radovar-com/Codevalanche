//! A corrupt main file is set aside (byte-identical, never deleted) and the
//! newest valid backup is restored. Truncation, a garbled header, a garbled
//! page, a corrupt newest backup, and the no-backup case.

use std::fs;
use std::path::{Path, PathBuf};

use codevalanche_store::{
    list_backups, IntegrityStatus, RecoveryCode, Store, StoreError, StoreOptions,
};
use serde_json::json;

fn opts() -> StoreOptions {
    StoreOptions {
        backup_interval: None,
        keep_backups: 5,
        ..StoreOptions::default()
    }
}

/// A store with 10 events, a backup, then 5 more events not in any backup.
/// Closed cleanly, so everything is in the main file.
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

fn assert_restored(path: &Path, damaged: &[u8]) {
    let (store, report) = Store::open(path, opts()).unwrap();
    assert!(
        matches!(report.integrity, IntegrityStatus::Corrupt { .. }),
        "{:?}",
        report.integrity
    );
    let rec = report.recovery.expect("recovery report");
    assert_eq!(rec.code, RecoveryCode::RestoredFromBackup);
    assert_eq!(
        rec.code.message_key(),
        "store.recovery.restored_from_backup"
    );
    assert_eq!(rec.restored_from.as_ref(), list_backups(path).first());
    let aside = rec
        .quarantined
        .iter()
        .find(|p| !p.to_string_lossy().contains("-wal") && !p.to_string_lossy().contains("-shm"))
        .unwrap();
    assert_eq!(
        fs::read(aside).unwrap(),
        damaged,
        "the corrupt file is kept byte-identical"
    );
    assert_eq!(
        store.read(|v| v.count_events("s")).unwrap(),
        10,
        "state of the newest backup"
    );
    assert!(store.integrity_check().unwrap().is_empty());
    // And the restored store is writable and keeps working.
    store.append_event("s", "k", &json!("after")).unwrap();
    assert_eq!(store.read(|v| v.last_stream_seq("s")).unwrap(), 11);
}

#[test]
fn truncated_file_is_restored_from_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let len = fs::metadata(&path).unwrap().len();
    let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
    f.set_len(len / 2).unwrap();
    drop(f);
    let damaged = fs::read(&path).unwrap();
    assert_restored(&path, &damaged);
}

#[test]
fn garbled_header_is_restored_from_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let mut bytes = fs::read(&path).unwrap();
    for b in bytes.iter_mut().take(100) {
        *b = 0x5A;
    }
    fs::write(&path, &bytes).unwrap();
    assert_restored(&path, &bytes);
}

#[test]
fn garbled_page_is_restored_from_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let mut bytes = fs::read(&path).unwrap();
    let page = u16::from_be_bytes([bytes[16], bytes[17]]) as usize;
    let page = if page == 1 { 65536 } else { page };
    assert!(bytes.len() >= page * 4, "need a few pages");
    // Page 3 onward holds b-tree pages; wipe one with garbage.
    for b in &mut bytes[page * 2..page * 3] {
        *b = 0xFF;
    }
    fs::write(&path, &bytes).unwrap();
    assert_restored(&path, &bytes);
}

#[test]
fn corrupt_newest_backup_falls_back_to_an_older_one() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    let (store, _) = Store::open(&path, opts()).unwrap();
    store.append_event("s", "k", &json!(1)).unwrap();
    let older = store.backup_now().unwrap();
    store.append_event("s", "k", &json!(2)).unwrap();
    let newer = store.backup_now().unwrap();
    drop(store);
    fs::write(&newer, b"not a database at all").unwrap();
    fs::write(&path, b"also garbage, longer than nothing").unwrap();

    let (store, report) = Store::open(&path, opts()).unwrap();
    let rec = report.recovery.unwrap();
    assert_eq!(rec.restored_from, Some(older));
    assert_eq!(rec.rejected_backups.len(), 1);
    assert_eq!(rec.rejected_backups[0].0, newer);
    assert_eq!(store.read(|v| v.count_events("s")).unwrap(), 1);
}

#[test]
fn no_usable_backup_refuses_and_moves_nothing_by_default() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    fs::write(&path, b"garbage garbage garbage garbage").unwrap();
    let err = Store::open(&path, opts()).err().unwrap();
    assert!(matches!(err, StoreError::Unrecoverable { .. }), "{err}");
    assert_eq!(err.code(), "store.error.unrecoverable");
    assert_eq!(fs::read(&path).unwrap(), b"garbage garbage garbage garbage");

    let (store, report) = Store::open(
        &path,
        StoreOptions {
            start_fresh_when_unrecoverable: true,
            ..opts()
        },
    )
    .unwrap();
    let rec = report.recovery.unwrap();
    assert_eq!(rec.code, RecoveryCode::StartedFresh);
    assert!(report.created);
    assert_eq!(
        fs::read(&rec.quarantined[0]).unwrap(),
        b"garbage garbage garbage garbage"
    );
    store.append_event("s", "k", &json!(1)).unwrap();
}

#[test]
fn corrupt_wal_is_set_aside_with_the_main_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    let mut bytes = fs::read(&path).unwrap();
    bytes.truncate(bytes.len() / 3);
    fs::write(&path, &bytes).unwrap();
    fs::write(dir.path().join("s.sqlite-wal"), vec![0xAB; 4096]).unwrap();
    let (_store, report) = Store::open(&path, opts()).unwrap();
    let rec = report.recovery.unwrap();
    let wal = rec
        .quarantined
        .iter()
        .find(|p| p.to_string_lossy().contains("-wal.corrupt-"))
        .unwrap_or_else(|| panic!("{:?}", rec.quarantined));
    assert_eq!(
        fs::read(wal).unwrap(),
        vec![0xAB; 4096],
        "the WAL is kept byte-identical too"
    );
    let main = rec
        .quarantined
        .iter()
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("s.sqlite.corrupt-")
        })
        .unwrap();
    assert_eq!(fs::read(main).unwrap(), bytes);
}

/// 1.1.70 Astra #2: a main file cut to 0 bytes with backups beside it is
/// restored from the newest backup, never opened as a new empty store.
#[test]
fn n10_r9_02_an_empty_file_with_backups_is_restored_not_recreated() {
    let dir = tempfile::tempdir().unwrap();
    let path = seeded(dir.path());
    fs::OpenOptions::new().write(true).open(&path).unwrap().set_len(0).unwrap();
    assert_restored(&path, b"");
    // Without any backup, an empty file is still a new store.
    let fresh = dir.path().join("new.sqlite");
    fs::write(&fresh, b"").unwrap();
    let (_store, report) = Store::open(&fresh, opts()).unwrap();
    assert!(matches!(report.integrity, IntegrityStatus::New), "{:?}", report.integrity);
}
