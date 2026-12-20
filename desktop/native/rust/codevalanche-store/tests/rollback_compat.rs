//! Update risk 2 (audit 8 Nov 2026): after an automatic rollback, the previous
//! version found a database the new version had already migrated and refused
//! it (`SchemaTooNew`), so the rollback landed on an app that could not open
//! the person's data. A build now records the lowest schema a reader needs;
//! an OLDER build with this code opens a newer file whose extra migrations are
//! all additive, and still refuses one that is not.
//!
//! "A newer build" is simulated the only way a test of this build can: by
//! writing exactly what that build writes (a higher `user_version`, its row in
//! `schema_migrations`, its own table, and its `schema_compat` record).

use codevalanche_store::{schema, Store, StoreError, StoreOptions};
use serde_json::json;

fn opts() -> StoreOptions {
    StoreOptions { backup_interval: None, ..StoreOptions::default() }
}

/// What a build one migration ahead leaves on disk.
fn migrate_as_newer_build(path: &std::path::Path, readable_by: u32) {
    let next = schema::LATEST_VERSION + 1;
    let c = rusqlite::Connection::open(path).unwrap();
    c.execute_batch(&format!(
        "BEGIN;
         CREATE TABLE future_feature (id INTEGER PRIMARY KEY, note TEXT);
         INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES ({next}, 'future-feature', 0);
         PRAGMA user_version = {next};
         UPDATE schema_compat SET readable_by = {readable_by}, schema_version = {next};
         COMMIT;"
    ))
    .unwrap();
}

#[test]
fn this_build_records_which_builds_can_read_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    drop(Store::open(&path, opts()).unwrap());
    let c = rusqlite::Connection::open(&path).unwrap();
    let (floor, version): (u32, u32) = c
        .query_row("SELECT readable_by, schema_version FROM schema_compat WHERE id = 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(floor, schema::OLDEST_COMPATIBLE_READER);
    assert_eq!(version, schema::LATEST_VERSION);
    let user_version: u32 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    assert_eq!(user_version, schema::LATEST_VERSION, "the record never moves user_version");
}

#[test]
fn a_rollback_opens_a_file_whose_newer_migrations_are_additive() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    {
        let (store, _) = Store::open(&path, opts()).unwrap();
        store.put_document("settings", "theme", "settings.v1", &json!({"dark": true})).unwrap();
    }
    migrate_as_newer_build(&path, schema::LATEST_VERSION);

    let (store, report) = Store::open(&path, opts()).expect("the previous version opens the newer file");
    assert_eq!(report.schema_version, schema::LATEST_VERSION + 1);
    assert!(report.migrations_applied.is_empty());
    let doc = store.get_document("settings", "theme").unwrap().expect("the data is still there");
    assert_eq!(doc.body, json!({"dark": true}));
    store.put_document("settings", "theme", "settings.v1", &json!({"dark": false})).unwrap();
    drop(store);

    // The older build did not lower what the newer one recorded.
    let c = rusqlite::Connection::open(&path).unwrap();
    let version: u32 = c.query_row("SELECT schema_version FROM schema_compat", [], |r| r.get(0)).unwrap();
    assert_eq!(version, schema::LATEST_VERSION + 1);
    let user_version: u32 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    assert_eq!(user_version, schema::LATEST_VERSION + 1);
}

#[test]
fn a_file_with_a_breaking_newer_migration_is_still_refused_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    drop(Store::open(&path, opts()).unwrap());
    migrate_as_newer_build(&path, schema::LATEST_VERSION + 1);
    let before = std::fs::read(&path).unwrap();
    let err = Store::open(&path, opts()).err().unwrap();
    assert!(matches!(err, StoreError::SchemaTooNew { .. }), "{err}");
    assert_eq!(std::fs::read(&path).unwrap(), before, "a refused file is not touched");
}

#[test]
fn a_stale_record_from_before_the_file_moved_on_proves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    drop(Store::open(&path, opts()).unwrap());
    // A newer file whose record is still the one this build wrote.
    let c = rusqlite::Connection::open(&path).unwrap();
    c.execute_batch(&format!("PRAGMA user_version = {}", schema::LATEST_VERSION + 1)).unwrap();
    drop(c);
    let err = Store::open(&path, opts()).err().unwrap();
    assert!(matches!(err, StoreError::SchemaTooNew { .. }), "{err}");
}

#[test]
fn every_shipped_migration_is_marked_as_one_older_builds_cannot_open() {
    // The five migrations before this rule were never written to be read by
    // older code; only migrations written from now on may opt in (n10 S3's 6
    // and 7 do: new tables only, guarded by n10_a1a_07).
    assert_eq!(schema::OLDEST_COMPATIBLE_READER, 5);
}
