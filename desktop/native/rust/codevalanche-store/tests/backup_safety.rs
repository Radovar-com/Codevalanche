use codevalanche_store::{backup_dir_for, list_backups, Store, StoreOptions};
use rusqlite::{config::DbConfig, Connection};
use serde_json::json;
use std::fs;

fn one_copy() -> StoreOptions {
    StoreOptions {
        backup_interval: None,
        keep_backups: 1,
        ..Default::default()
    }
}

#[test]
fn an_invalid_snapshot_cannot_evict_the_last_working_copy() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, _) = Store::open(&path, one_copy()).unwrap();
    db.append_event("w", "saved", &json!(1)).unwrap();
    let good = db.backup_now().unwrap();
    db.write(|w| {
        w.connection().pragma_update(None, "application_id", 77)?;
        Ok(())
    })
    .unwrap();
    assert!(
        db.backup_now().is_err(),
        "snapshot no longer opens as this store"
    );
    assert_eq!(list_backups(&path), vec![good]);
    assert!(db.health().last_backup_error.is_some());
}

#[test]
fn a_clock_rollback_never_evicts_the_snapshot_just_taken() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, _) = Store::open(&path, one_copy()).unwrap();
    db.append_event("w", "first", &json!(1)).unwrap();
    let old = db.backup_now().unwrap();
    let future = backup_dir_for(&path).join("store.db.0009900000000000-0001.backup.sqlite");
    fs::rename(old, future).unwrap();
    drop(db);
    let (db, _) = Store::open(&path, one_copy()).unwrap();
    db.append_event("w", "second", &json!(2)).unwrap();
    let new = db.backup_now().unwrap();
    assert_eq!(list_backups(&path), vec![new]);
    drop(db);
    fs::write(&path, b"not a database").unwrap();
    let (restored, _) = Store::open(&path, one_copy()).unwrap();
    assert_eq!(restored.read(|r| r.count_events("w")).unwrap(), 2);
}

#[test]
fn restore_includes_commits_in_the_checked_copys_wal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, _) = Store::open(&path, one_copy()).unwrap();
    db.append_event("w", "first", &json!(1)).unwrap();
    let copy = db.backup_now().unwrap();
    drop(db);
    let conn = Connection::open(&copy).unwrap();
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
        .unwrap();
    conn.execute_batch("CREATE TABLE marker(t); INSERT INTO marker VALUES ('only-in-wal')")
        .unwrap();
    drop(conn);
    fs::write(&path, b"not a database").unwrap();
    let (restored, _) = Store::open(&path, one_copy()).unwrap();
    let marker: String = restored
        .read(|view| {
            Ok(view
                .connection()
                .query_row("SELECT t FROM marker", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(marker, "only-in-wal");
}

#[test]
fn first_short_session_keeps_committed_data_without_an_explicit_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, report) = Store::open(&path, StoreOptions::default()).unwrap();
    let empty = report.backup_taken.unwrap();
    db.append_event("w", "first", &json!(1)).unwrap();
    db.append_event("w", "second", &json!(2)).unwrap();
    drop(db);
    assert_ne!(list_backups(&path)[0], empty);
    fs::rename(&path, dir.path().join("disconnected")).unwrap();
    let (restored, _) = Store::open(&path, StoreOptions::default()).unwrap();
    assert_eq!(restored.read(|r| r.count_events("w")).unwrap(), 2);
}

#[test]
fn first_real_changes_get_a_background_copy_at_default_settings() {
    use std::time::{Duration, Instant};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, report) = Store::open(&path, StoreOptions::default()).unwrap();
    let empty = report.backup_taken.unwrap();
    drop(db);
    let (db, _) = Store::open(&path, StoreOptions::default()).unwrap();
    db.append_event("w", "first", &json!(1)).unwrap();
    let start = Instant::now();
    loop {
        if list_backups(&path)[0] != empty {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(8),
            "only the empty startup copy is available"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    eprintln!("first snapshot after {:?}", start.elapsed());
    let copy = Connection::open_with_flags(
        &list_backups(&path)[0],
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    assert_eq!(
        copy.query_row("SELECT count(*) FROM events", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn rolled_back_or_read_only_work_does_not_rotate_out_history() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, report) = Store::open(&path, StoreOptions::default()).unwrap();
    db.write(|_| Ok(())).unwrap();
    let failed = db.write(|w| {
        w.append_event("w", "rolled back", &json!(1))?;
        Err::<(), _>(codevalanche_store::StoreError::InvalidInput("abort".into()))
    });
    assert!(failed.is_err());
    drop(db);
    assert_eq!(list_backups(&path), vec![report.backup_taken.unwrap()]);
}

#[test]
fn disabled_automatic_backups_remain_disabled_on_close() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, _) = Store::open(&path, one_copy()).unwrap();
    db.append_event("w", "only", &json!(1)).unwrap();
    drop(db);
    assert!(list_backups(&path).is_empty());
}
