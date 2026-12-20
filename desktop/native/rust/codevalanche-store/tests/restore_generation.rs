use codevalanche_store::{restore_pre_migration_copy, Store, StoreOptions};
use std::fs;

fn options() -> StoreOptions {
    StoreOptions {
        backup_interval: None,
        keep_backups: 3,
        ..Default::default()
    }
}

fn generation(db: &Store) -> Option<String> {
    let doc = db.get_document("store.recovery", "generation").unwrap()?;
    assert_eq!(doc.kind, "generation.v1");
    let id: String = doc.decode().unwrap();
    assert_eq!(id.len(), 32);
    assert!(id
        .bytes()
        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    Some(id)
}

#[test]
fn automatic_restore_survives_losing_the_first_open_report() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, _) = Store::open(&path, options()).unwrap();
    assert_eq!(generation(&db), None);
    db.backup_now().unwrap();
    drop(db);
    fs::write(&path, b"broken").unwrap();
    let (db, report) = Store::open(&path, options()).unwrap();
    assert!(report.recovery.is_some());
    drop(db); // no consumers got the first OpenReport
    let (db, report) = Store::open(&path, options()).unwrap();
    assert!(report.recovery.is_none());
    let first = generation(&db).expect("missed generation");
    let copy = db.backup_now().unwrap();
    drop(db);
    let (db, _) = Store::open(&path, options()).unwrap();
    assert_eq!(generation(&db).as_ref(), Some(&first));
    drop(db);
    restore_pre_migration_copy(&path, &copy).unwrap();
    let (db, _) = Store::open(&path, options()).unwrap();
    assert_ne!(
        generation(&db).unwrap(),
        first,
        "never inherit the backup's marker"
    );
}

#[test]
fn restoring_the_same_manual_snapshot_twice_has_two_distinct_generations() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, _) = Store::open(&path, options()).unwrap();
    let copy = db.backup_now().unwrap();
    drop(db);
    let before = fs::read(&copy).unwrap();
    let mut previous = None;
    for _ in 0..2 {
        restore_pre_migration_copy(&path, &copy).unwrap();
        let (db, report) = Store::open(&path, options()).unwrap();
        assert!(report.recovery.is_none());
        let next = generation(&db).expect("manual restore must notify durable consumers");
        assert_ne!(previous.as_ref(), Some(&next));
        previous = Some(next);
    }
    assert_eq!(fs::read(&copy).unwrap(), before);
}

#[test]
fn crash_between_quarantine_and_publication_restores_once() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let (db, _) = Store::open(&path, options()).unwrap();
    let copy = db.backup_now().unwrap();
    drop(db);
    fs::rename(&path, dir.path().join("store.db.corrupt-1")).unwrap();
    fs::rename(copy, dir.path().join("store.db.restore-tmp")).unwrap();
    let intent = dir.path().join("store.db.restore-generation-pending");
    fs::write(&intent, []).unwrap();
    let (db, _) = Store::open(&path, options()).unwrap();
    let first = generation(&db).unwrap();
    assert!(!intent.exists());
    drop(db);
    let (db, _) = Store::open(&path, options()).unwrap();
    assert_eq!(generation(&db).unwrap(), first);
}

#[test]
fn invalid_intent_and_abandoned_stage_wal_never_displace_live_data() {
    for name in [
        "store.db.restore-generation-pending",
        "store.db.restore-tmp-wal",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("store.db");
        let (db, _) = Store::open(&path, options()).unwrap();
        let copy = db.backup_now().unwrap();
        drop(db);
        let before = fs::read(&path).unwrap();
        let other = dir.path().join(name);
        fs::write(&other, b"not ours").unwrap();
        assert!(restore_pre_migration_copy(&path, &copy).is_err(), "{name}");
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(fs::read(&other).unwrap(), b"not ours");
    }
}
