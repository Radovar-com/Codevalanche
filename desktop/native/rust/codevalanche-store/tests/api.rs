//! The public API: documents, events, transactions, locking, schema guards,
//! backups.

use std::time::Duration;

use codevalanche_store::{
    list_backups, schema, Expect, IntegrityStatus, Store, StoreError, StoreOptions,
};
use serde_json::json;

fn opts() -> StoreOptions {
    StoreOptions {
        backup_interval: None,
        ..StoreOptions::default()
    }
}

#[test]
fn fresh_store_is_migrated_wal_and_full_sync() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("app.sqlite");
    let (store, report) = Store::open(&path, opts()).unwrap();
    assert!(report.created);
    assert_eq!(report.integrity, IntegrityStatus::New);
    assert_eq!(report.schema_version_before, 0);
    assert_eq!(report.schema_version, schema::LATEST_VERSION);
    assert_eq!(
        report.migrations_applied,
        schema::migration_versions()
    );
    let (mode, sync, app): (String, i64, i32) = store
        .write(|w| {
            let c = w.connection();
            Ok((
                c.query_row("PRAGMA journal_mode", [], |r| r.get(0))?,
                c.query_row("PRAGMA synchronous", [], |r| r.get(0))?,
                c.query_row("PRAGMA application_id", [], |r| r.get(0))?,
            ))
        })
        .unwrap();
    assert_eq!(mode, "wal");
    assert_eq!(sync, 2, "synchronous must be FULL");
    assert_eq!(app, schema::APPLICATION_ID);
    drop(store);

    let (_store, again) = Store::open(&path, opts()).unwrap();
    assert!(!again.created);
    assert_eq!(again.integrity, IntegrityStatus::Ok);
    assert!(again.migrations_applied.is_empty());
}

#[test]
fn documents_round_trip_with_revisions() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(dir.path().join("s.sqlite"), opts()).unwrap();
    assert_eq!(
        store
            .put_document("settings", "ui", "settings.v1", &json!({"theme": "dark"}))
            .unwrap(),
        1
    );
    assert_eq!(
        store
            .put_document("settings", "ui", "settings.v1", &json!({"theme": "light"}))
            .unwrap(),
        2
    );
    let doc = store.get_document("settings", "ui").unwrap().unwrap();
    assert_eq!(doc.revision, 2);
    assert_eq!(doc.body, json!({"theme": "light"}));
    #[derive(serde::Deserialize)]
    struct Ui {
        theme: String,
    }
    assert_eq!(doc.decode::<Ui>().unwrap().theme, "light");

    let err = store
        .write(|w| {
            w.put_document(
                "settings",
                "ui",
                "settings.v1",
                &json!({}),
                Expect::Revision(1),
            )
        })
        .unwrap_err();
    assert!(
        matches!(err, StoreError::Conflict { found: Some(2), .. }),
        "{err}"
    );
    assert_eq!(err.code(), "store.error.conflict");
    let err = store
        .write(|w| w.put_document("settings", "ui", "settings.v1", &json!({}), Expect::Absent))
        .unwrap_err();
    assert!(matches!(err, StoreError::Conflict { .. }));
    store
        .write(|w| {
            w.put_document(
                "settings",
                "ui",
                "settings.v1",
                &json!({"theme": "x"}),
                Expect::Revision(2),
            )
        })
        .unwrap();

    store.put_document("settings", "a", "k", &json!(1)).unwrap();
    let keys: Vec<String> = store
        .read(|v| v.list_documents("settings"))
        .unwrap()
        .into_iter()
        .map(|d| d.key)
        .collect();
    assert_eq!(keys, ["a", "ui"]);
    assert!(store.write(|w| w.delete_document("settings", "a")).unwrap());
    assert!(store.get_document("settings", "a").unwrap().is_none());
}

#[test]
fn events_are_dense_per_stream_and_append_only() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(dir.path().join("s.sqlite"), opts()).unwrap();
    for i in 0..5 {
        let e = store
            .append_event("run-a", "delta", &json!({"i": i}))
            .unwrap();
        assert_eq!(e.stream_seq, i + 1);
    }
    let b = store.append_event("run-b", "start", &json!({})).unwrap();
    assert_eq!(b.stream_seq, 1);
    assert_eq!(b.seq, 6);

    let page = store.read(|v| v.events("run-a", 2, 2)).unwrap();
    assert_eq!(
        page.iter().map(|e| e.stream_seq).collect::<Vec<_>>(),
        [3, 4]
    );
    assert_eq!(page[0].body, json!({"i": 2}));
    let all = store.read(|v| v.events_after(0, 100)).unwrap();
    assert_eq!(all.len(), 6);
    assert!(all.windows(2).all(|w| w[0].seq < w[1].seq));
    assert_eq!(store.read(|v| v.last_stream_seq("run-a")).unwrap(), 5);

    for sql in ["UPDATE events SET kind = 'x'", "DELETE FROM events"] {
        let err = store
            .write(move |w| Ok(w.connection().execute(sql, [])?))
            .unwrap_err();
        assert!(err.to_string().contains("append-only"), "{err}");
    }
    assert_eq!(store.read(|v| v.count_events("run-a")).unwrap(), 5);
}

#[test]
fn failed_or_panicking_write_rolls_back_everything() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(dir.path().join("s.sqlite"), opts()).unwrap();
    let err = store
        .write(|w| {
            w.append_event("s", "k", &json!(1))?;
            w.put_document("d", "k", "t", &json!(1), Expect::Any)?;
            Err::<(), _>(StoreError::InvalidInput("stop".into()))
        })
        .unwrap_err();
    assert!(matches!(err, StoreError::InvalidInput(_)));
    let err = store
        .write(|w| -> codevalanche_store::Result<()> {
            w.append_event("s", "k", &json!(1))?;
            panic!("boom");
        })
        .unwrap_err();
    assert!(matches!(err, StoreError::WriterPanicked));
    assert_eq!(store.read(|v| v.count_events("s")).unwrap(), 0);
    assert!(store.get_document("d", "k").unwrap().is_none());
    // The writer survived the panic.
    store.append_event("s", "k", &json!(2)).unwrap();
    assert_eq!(store.read(|v| v.count_events("s")).unwrap(), 1);
}

#[test]
fn invalid_json_is_refused_by_the_schema() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(dir.path().join("s.sqlite"), opts()).unwrap();
    assert!(store
        .write(|w| w.put_document_json("d", "k", "t", "{not json", Expect::Any))
        .is_err());
    assert!(store.write(|w| w.append_event_json("s", "k", "")).is_err());
}

#[test]
fn second_opener_is_refused_until_the_first_closes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    let (store, _) = Store::open(&path, opts()).unwrap();
    let err = Store::open(&path, opts())
        .err()
        .expect("second open must fail");
    assert!(matches!(err, StoreError::AlreadyOpen(_)));
    let clone = store.clone();
    drop(store);
    assert!(
        Store::open(&path, opts()).is_err(),
        "a clone still holds the store"
    );
    drop(clone);
    Store::open(&path, opts()).unwrap();
}

#[test]
fn readers_see_committed_snapshots_from_many_threads() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(dir.path().join("s.sqlite"), opts()).unwrap();
    let writers: Vec<_> = (0..4)
        .map(|t| {
            let s = store.clone();
            std::thread::spawn(move || {
                for i in 0..50 {
                    s.write(move |w| {
                        w.append_event("shared", "k", &json!({"t": t, "i": i}))?;
                        w.put_document("last", &format!("t{t}"), "n", &json!(i), Expect::Any)
                    })
                    .unwrap();
                }
            })
        })
        .collect();
    let readers: Vec<_> = (0..4)
        .map(|_| {
            let s = store.clone();
            std::thread::spawn(move || {
                for _ in 0..50 {
                    let n = s.read(|v| v.count_events("shared")).unwrap();
                    let seqs: Vec<u64> = s
                        .read(|v| v.events("shared", 0, 10_000))
                        .unwrap()
                        .iter()
                        .map(|e| e.stream_seq)
                        .collect();
                    assert!(seqs.len() as u64 >= n);
                    assert!(
                        seqs.iter().enumerate().all(|(i, s)| *s == i as u64 + 1),
                        "dense"
                    );
                }
            })
        })
        .collect();
    for h in writers.into_iter().chain(readers) {
        h.join().unwrap();
    }
    assert_eq!(store.read(|v| v.count_events("shared")).unwrap(), 200);
}

#[test]
fn newer_schema_and_foreign_databases_are_refused_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    drop(Store::open(&path, opts()).unwrap());
    {
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch(&format!(
            "PRAGMA user_version = {}",
            schema::LATEST_VERSION + 1
        ))
        .unwrap();
    }
    let err = Store::open(&path, opts()).err().unwrap();
    assert!(matches!(err, StoreError::SchemaTooNew { .. }), "{err}");

    let foreign = dir.path().join("other.sqlite");
    {
        let c = rusqlite::Connection::open(&foreign).unwrap();
        c.execute_batch("PRAGMA application_id = 7; CREATE TABLE t(x);")
            .unwrap();
    }
    let before = std::fs::read(&foreign).unwrap();
    let err = Store::open(&foreign, opts()).err().unwrap();
    assert!(
        matches!(
            err,
            StoreError::NotOurDatabase {
                application_id: 7,
                ..
            }
        ),
        "{err}"
    );
    assert_eq!(std::fs::read(&foreign).unwrap(), before);
}

#[test]
fn backups_rotate_and_are_standalone_healthy_files() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    let (store, _) = Store::open(
        &path,
        StoreOptions {
            backup_interval: None,
            keep_backups: 3,
            ..StoreOptions::default()
        },
    )
    .unwrap();
    let mut taken = Vec::new();
    for i in 0..5 {
        store.append_event("s", "k", &json!(i)).unwrap();
        taken.push(store.backup_now().unwrap());
    }
    let kept = list_backups(&path);
    assert_eq!(kept.len(), 3);
    assert_eq!(kept[0], taken[4], "newest first");
    // A backup opens read-only on its own (no -wal/-shm needed) and holds the data.
    let c =
        rusqlite::Connection::open_with_flags(&kept[0], rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    let n: i64 = c
        .query_row("SELECT count(*) FROM events", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 5);
    let mode: String = c
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode, "delete");
    assert_eq!(store.health().last_backup.as_ref(), Some(&taken[4]));
}

#[test]
fn automatic_backup_runs_after_writes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    let (store, report) = Store::open(
        &path,
        StoreOptions {
            backup_interval: Some(Duration::from_millis(50)),
            ..StoreOptions::default()
        },
    )
    .unwrap();
    assert!(report.backup_taken.is_some(), "first open takes a backup");
    let first = list_backups(&path)[0].clone();
    store.append_event("s", "k", &json!(1)).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while list_backups(&path)[0] == first {
        assert!(std::time::Instant::now() < deadline, "no automatic backup");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Audit 3 Dec 2026, Z6: periodic backups run beside the writer, on their own
/// read connection. Writes keep being confirmed while they run, every backup
/// is a whole, readable store, and closing waits for a copy in flight.
#[test]
fn automatic_backups_run_beside_the_writer_and_stay_whole() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    let (store, _) = Store::open(
        &path,
        StoreOptions {
            backup_interval: Some(Duration::from_millis(10)),
            keep_backups: 3,
            ..StoreOptions::default()
        },
    )
    .unwrap();
    let pad = "x".repeat(4096);
    for i in 0..400 {
        store.put_document("d", &format!("k{i}"), "t", &json!({"i": i, "pad": pad})).unwrap();
    }
    // A copy already in flight may hold a snapshot from before the last writes
    // (one copy runs at a time): the SECOND new backup started after them.
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let mut writes = 0;
    for _ in 0..2 {
        let newest = list_backups(&path)[0].clone();
        while list_backups(&path)[0] == newest {
            assert!(std::time::Instant::now() < deadline, "no automatic backup");
            store.put_document("small", &format!("w{writes}"), "t", &json!(writes)).unwrap();
            writes += 1;
        }
    }
    assert!(store.health().last_backup_error.is_none(), "{:?}", store.health().last_backup_error);
    drop(store);
    for backup in list_backups(&path) {
        let copy = rusqlite::Connection::open_with_flags(&backup, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let check: String = copy.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
        assert_eq!(check, "ok", "{backup:?}");
        let found: i64 = copy
            .query_row("SELECT count(*) FROM documents WHERE domain = 'd' AND key = 'k399'", [], |r| r.get(0))
            .unwrap();
        if backup == list_backups(&path)[0] {
            assert_eq!(found, 1, "the newest backup {backup:?} holds the committed data");
        }
    }
}

#[test]
fn integrity_check_is_clean_on_a_used_store() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(dir.path().join("s.sqlite"), opts()).unwrap();
    for i in 0..100 {
        store
            .put_document("d", &format!("k{i}"), "t", &json!({"i": i}))
            .unwrap();
    }
    assert!(store.integrity_check().unwrap().is_empty());
}

/// Astra's review (3 Dec 2026): an explicit backup and the periodic copy in the same moment
/// each end as their own whole backup; neither removes or renames the other's file.
#[test]
fn an_explicit_backup_beside_the_periodic_copy_keeps_both_whole() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    let (store, _) = Store::open(
        &path,
        StoreOptions { backup_interval: Some(Duration::from_millis(10)), keep_backups: 50, ..StoreOptions::default() },
    )
    .unwrap();
    for i in 0..40 {
        store.put_document("d", &format!("k{i}"), "t", &json!({"i": i})).unwrap();
        store.backup_now().unwrap();
    }
    assert!(store.health().last_backup_error.is_none(), "{:?}", store.health().last_backup_error);
    drop(store);
    let backups = list_backups(&path);
    assert!(backups.len() >= 40, "every explicit backup is kept: {}", backups.len());
    for backup in backups {
        let copy = rusqlite::Connection::open_with_flags(&backup, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let check: String = copy.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
        assert_eq!(check, "ok", "{backup:?}");
    }
}
