//! n10 A1a: the copy taken before the first migration of the mandate.
//!
//! The production backup points start at the last schema version shipped before
//! the mandate (5), and no mandate migration exists yet in this crate. These
//! tests therefore move the backup point down to 4 (test-only switch) and open
//! a database left at version 4: migration 5 is then "the first migration
//! after the point", exactly the situation a database at 5 meets when S1/S3
//! append theirs. Everything else (the copy, its check, the hold, the restore)
//! is the production path.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::pre_migration::{self, faults, MigrationHoldCode};
use crate::schema::{self, Migration};
use crate::{restore_pre_migration_copy, Store, StoreOptions};

const POINT: u32 = 4;

fn opts() -> StoreOptions {
    StoreOptions {
        backup_interval: None,
        ..StoreOptions::default()
    }
}

/// A database exactly as a build that stopped at version `POINT` left it,
/// with a document, events and a text-usage row in it.
fn database_at_point(dir: &Path) -> PathBuf {
    let path = dir.join("codevalanche.db");
    let mut c = Connection::open(&path).unwrap();
    c.query_row("PRAGMA journal_mode = WAL", [], |r| r.get::<_, String>(0))
        .unwrap();
    schema::migrate_through(&mut c, Some(POINT)).unwrap();
    c.execute_batch(
        r#"
INSERT INTO documents (domain, key, kind, body, revision, updated_at_ms)
  VALUES ('account', 'session', 'session.v1', '{"signed_in":true}', 1, 1);
INSERT INTO events (stream, stream_seq, kind, body, recorded_at_ms)
  VALUES ('s', 1, 'k', '{"i":1}', 1), ('s', 2, 'k', '{"i":2}', 2);
INSERT INTO missions_projects (workspace_id, tenant_id, owner_id, coordinator_conversation_id,
  lifecycle, settings, created_at_ms, updated_at_ms)
  VALUES ('w1', 't', 'o', 'c', 'active', '{}', 1, 1);
INSERT INTO missions_agents (agent_id, workspace_id, conversation_id, title, instructions, state,
  created_at_ms, updated_at_ms)
  VALUES ('a1', 'w1', 'c1', 'A', 'do', 'idle', 5, 5), ('a2', 'w1', 'c2', 'B', 'do', 'idle', 3, 3);
INSERT INTO text_usage (recorded_at_ms, provider, model_id, outcome, latency_ms)
  VALUES (1, 'p', 'm', 'success', 10);
INSERT INTO import_files (source_path, content_hash, format, class, items, skipped_lines, imported_at_ms)
  VALUES ('old/a.jsonl', 'h', 'jsonl', 'events', 1, 0, 1);
INSERT INTO import_event_origins (origin, seq) VALUES ('old/a.jsonl:1', 1);
INSERT INTO missions_inbox (workspace_id, recipient, kind, body, created_at_ms)
  VALUES ('w1', 'a1', 'message', 'hi', 1);
INSERT INTO missions_posts (post_id, workspace_id, agent_id, kind, message_id, created_at_ms)
  VALUES ('p1', 'w1', 'a1', 'result', 'm1', 1);
INSERT INTO missions_usage (run_id, workspace_id, conversation_id, total_tokens, recorded_at_ms)
  VALUES ('r1', 'w1', 'c1', 10, 1);
"#,
    )
    .unwrap();
    drop(c);
    path
}

/// Per table: SHA-256 over every row (columns in declared order, rows sorted).
fn checksums(path: &Path) -> BTreeMap<String, String> {
    let c = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    table_checksums(&c, None)
}

fn table_checksums(
    c: &Connection,
    only_columns: Option<&BTreeMap<String, Vec<String>>>,
) -> BTreeMap<String, String> {
    let tables: Vec<String> = c
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    let mut out = BTreeMap::new();
    for t in tables {
        let cols = match only_columns {
            Some(map) => match map.get(&t) {
                Some(cols) => cols.clone(),
                None => continue,
            },
            None => columns(c, &t).into_iter().map(|c| c.0).collect(),
        };
        let select = cols
            .iter()
            .map(|c| format!("\"{c}\""))
            .collect::<Vec<_>>()
            .join(", ");
        let mut st = c.prepare(&format!("SELECT {select} FROM \"{t}\"")).unwrap();
        let n = cols.len();
        let mut rows: Vec<String> = st
            .query_map([], |r| {
                let mut parts = Vec::with_capacity(n);
                for i in 0..n {
                    parts.push(format!("{:?}", r.get_ref(i)?));
                }
                Ok(parts.join("\u{1f}"))
            })
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        rows.sort();
        let mut h = Sha256::new();
        for row in &rows {
            h.update(row.as_bytes());
            h.update([0x1e]);
        }
        out.insert(t, format!("{}:{:x}", rows.len(), h.finalize()));
    }
    out
}

/// `(name, type, notnull, default, pk)` of every column, in declared order.
fn columns(c: &Connection, table: &str) -> Vec<(String, String, i64, Option<String>, i64)> {
    c.prepare(&format!("PRAGMA table_info(\"{table}\")"))
        .unwrap()
        .query_map([], |r| {
            Ok((r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn user_version(path: &Path) -> u32 {
    let c = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    c.query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap()
}

fn copies(path: &Path) -> Vec<PathBuf> {
    pre_migration::list_pre_migration_copies(path)
}

#[test]
fn n10_a1a_01_backup_made_before_first_migration() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    assert!(copies(&path).is_empty());

    let observed = std::cell::RefCell::new(None);
    let (store, report) = Store::open_with_pre_migration_observer(&path, opts(), |database, copy| {
        assert_eq!(database, path);
        assert_eq!(user_version(database), POINT, "observer runs before migrate");
        assert_eq!(user_version(&copy.path), POINT, "verified copy is on disk");
        *observed.borrow_mut() = Some(copy.path.clone());
    }).unwrap();
    assert_eq!(report.schema_version_before, POINT);
    assert!(report.migration_hold.is_none(), "{report:?}");
    assert!(report.migrations_applied.contains(&5), "{report:?}");
    let taken = report
        .pre_migration_backup
        .clone()
        .expect("a copy was taken");

    let found = copies(&path);
    assert_eq!(found, vec![taken.path.clone()]);
    // The copy sits next to the database and its name carries the version
    // before the migration and the date.
    assert_eq!(taken.path.parent(), path.parent());
    let name = taken
        .path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert!(
        name.starts_with("codevalanche.db.pre-migration-v4-20"),
        "{name}"
    );
    assert_eq!(taken.schema_version, POINT);
    // Taken before the version moved: the copy is still at 4 and has not run 5.
    assert_eq!(user_version(&taken.path), POINT);
    let c = Connection::open_with_flags(&taken.path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let ran5: i64 = c
        .query_row(
            "SELECT count(*) FROM schema_migrations WHERE version = 5",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(ran5, 0);
    assert_eq!(report.schema_version, schema::LATEST_VERSION);
    assert_eq!(observed.into_inner().unwrap(), taken.path);
    drop(c);
    drop(store);
    let _reopened = Store::open_with_pre_migration_observer(&path, opts(), |_, _| {
        panic!("reopening a migrated database must not invent another copy");
    }).unwrap();
}

#[test]
fn n10_a1a_02_backup_matches_and_passes_integrity() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let before = checksums(&path);

    let (_store, report) = Store::open(&path, opts()).unwrap();
    let taken = report.pre_migration_backup.expect("a copy was taken");
    assert_eq!(checksums(&taken.path), before, "every table, row for row");
    let c = Connection::open_with_flags(&taken.path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let rows: Vec<String> = c
        .prepare("PRAGMA integrity_check")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(rows, vec!["ok".to_owned()]);
    // One self-contained file: no WAL needed to read it.
    let mode: String = c
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode.to_ascii_lowercase(), "delete");
}

/// What 03 and 04 both expect: version unchanged, a stable message code,
/// the rest of the store (the signed-in session among it) still readable and
/// writable, and no copy left behind.
fn assert_held(path: &Path, expected: MigrationHoldCode, before: &BTreeMap<String, String>) {
    let (store, report) = Store::open(path, opts()).expect("the store still opens");
    let hold = report
        .migration_hold
        .clone()
        .expect("the migration is held");
    assert_eq!(hold.code, expected);
    assert_eq!(hold.code.message_key(), expected.message_key());
    assert!(hold.code.message_key().starts_with("store.migration_held."));
    // Every migration above the point waits (S3 adds 6 after 5).
    let above: Vec<u32> = schema::migration_versions().into_iter().filter(|&v| v > POINT).collect();
    assert_eq!(hold.held_versions, above);
    assert!(report.migrations_applied.is_empty(), "{report:?}");
    assert_eq!(report.schema_version, POINT, "version unchanged");
    assert!(report.pre_migration_backup.is_none());
    assert!(copies(path).is_empty());

    let session = store
        .get_document("account", "session")
        .unwrap()
        .expect("session kept");
    assert_eq!(session.body, json!({"signed_in": true}));
    store
        .put_document("settings", "theme", "settings.v1", &json!({"dark": true}))
        .expect("the rest of the store keeps working");
    drop(store);
    assert_eq!(user_version(path), POINT);
    let mut after = checksums(path);
    after.remove("documents");
    let mut before = before.clone();
    before.remove("documents");
    assert_eq!(after, before, "nothing else changed");
}

#[test]
fn n10_a1a_03_failed_backup_blocks_migration() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let before = checksums(&path);
    faults::fail_next_copy();
    assert_held(&path, MigrationHoldCode::BackupFailed, &before);
}

#[test]
fn n10_a1a_04_low_disk_blocks_migration() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let before = checksums(&path);
    let size = fs::metadata(&path).unwrap().len()
        + fs::metadata(crate::fsutil::sibling(&path, "-wal"))
            .map(|m| m.len())
            .unwrap_or(0);
    // One byte under the K12.2 threshold: 2 x size + 1 GB.
    let _free = faults::fake_free_bytes(2 * size + (1 << 30) - 1);
    assert_held(&path, MigrationHoldCode::LowDisk, &before);

    // Exactly at the threshold the copy is made.
    drop(_free);
    let _free = faults::fake_free_bytes(2 * size + (1 << 30) + 4096);
    let (_s, report) = Store::open(&path, opts()).unwrap();
    assert!(report.migration_hold.is_none(), "{report:?}");
    assert!(report.pre_migration_backup.is_some());
}

#[test]
fn n10_a1a_05_restore_returns_identical_data() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let before = checksums(&path);
    let taken = {
        let (store, report) = Store::open(&path, opts()).unwrap();
        store
            .append_event("s", "k", &json!({"after": "migration"}))
            .unwrap();
        report.pre_migration_backup.expect("a copy was taken").path
    };
    // Spoil the migrated database on purpose.
    let mut bytes = fs::read(&path).unwrap();
    let len = bytes.len();
    for b in &mut bytes[len / 2..] {
        *b = 0xFF;
    }
    fs::write(&path, &bytes).unwrap();
    let spoiled = fs::read(&path).unwrap();

    // With the app running (the store open) a restore is refused.
    {
        let (live, _) = Store::open(dir.path().join("other.db"), opts()).unwrap();
        let err = restore_pre_migration_copy(live.path(), &taken).unwrap_err();
        assert_eq!(err.code(), "store.error.already_open");
    }

    let restored = restore_pre_migration_copy(&path, &taken).unwrap();
    assert_eq!(
        checksums(&path),
        before,
        "identical to before the migration"
    );
    assert_eq!(user_version(&path), POINT);
    // The replaced database is kept under another name, byte for byte.
    let kept = restored
        .replaced
        .iter()
        .find(|p| p.to_string_lossy().contains("codevalanche.db.replaced-"))
        .expect("the replaced main file is kept");
    assert!(kept.to_string_lossy().contains(".replaced-"), "{kept:?}");
    assert_eq!(fs::read(kept).unwrap(), spoiled);
    // The copy itself is still there.
    assert!(taken.exists());
}

#[test]
fn n10_a1a_06_second_start_makes_no_second_backup() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let (s, first) = Store::open(&path, opts()).unwrap();
    assert!(first.pre_migration_backup.is_some());
    drop(s);
    for _ in 0..2 {
        let (s, again) = Store::open(&path, opts()).unwrap();
        assert!(again.pre_migration_backup.is_none(), "{again:?}");
        assert!(again.migration_hold.is_none());
        drop(s);
    }
    assert_eq!(copies(&path).len(), 1);

    // A brand-new database has nothing to copy.
    let fresh = dir.path().join("fresh.db");
    let (_f, report) = Store::open(&fresh, opts()).unwrap();
    assert!(report.pre_migration_backup.is_none());
    assert!(copies(&fresh).is_empty());
}

/// `(type, name, table) -> sql` of every table, index and trigger.
fn schema_objects(c: &Connection) -> BTreeMap<(String, String, String), Option<String>> {
    c.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
        .unwrap()
        .query_map([], |r| Ok(((r.get(0)?, r.get(1)?, r.get(2)?), r.get(3)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

/// Old tables, old columns and old rows of `path` before and after running
/// `migrations`: returns what changed (empty = the migrations only add).
fn what_changed(path: &Path, migrations: &[Migration]) -> Vec<String> {
    let mut c = Connection::open(path).unwrap();
    let tables: Vec<String> = c
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    let shape: BTreeMap<String, Vec<_>> =
        tables.iter().map(|t| (t.clone(), columns(&c, t))).collect();
    let names: BTreeMap<String, Vec<String>> = shape
        .iter()
        .map(|(t, cols)| (t.clone(), cols.iter().map(|c| c.0.clone()).collect()))
        .collect();
    // The bookkeeping rows a migration adds are not data.
    let mut data_tables = names.clone();
    data_tables.remove("schema_migrations");
    data_tables.remove("schema_compat");
    let rows = table_checksums(&c, Some(&data_tables));

    let objects = schema_objects(&c);
    let mut changed = Vec::new();
    if let Err(e) = schema::apply_migrations(&mut c, migrations) {
        changed.push(format!("migration failed: {e}"));
        return changed;
    }
    for (t, cols) in &shape {
        let exists: i64 = c
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = ?1",
                [t],
                |r| r.get(0),
            )
            .unwrap();
        if exists == 0 {
            changed.push(format!("table {t} gone"));
            continue;
        }
        let now = columns(&c, t);
        if now.len() < cols.len() || &now[..cols.len()] != cols.as_slice() {
            changed.push(format!("table {t}: columns {cols:?} -> {now:?}"));
        }
    }
    // Every old table, index and trigger is still there.
    let now = schema_objects(&c);
    for (key, sql) in &objects {
        match now.get(key) {
            None => changed.push(format!("{key:?} gone")),
            // A table may gain columns (checked above); its indexes and
            // triggers must stay exactly as they were.
            Some(after) if key.0 != "table" && after != sql => changed.push(format!("{key:?} changed")),
            _ => {}
        }
    }
    // New objects on old tables that an older build would trip over: a
    // unique index (its inserts may now fail) or a trigger (it runs on the
    // older build's writes too).
    for ((kind, name, table), sql) in &now {
        if objects.contains_key(&(kind.clone(), name.clone(), table.clone())) || !shape.contains_key(table) {
            continue;
        }
        let unique = kind == "index" && sql.as_deref().is_some_and(|s| s.to_ascii_uppercase().contains("UNIQUE"));
        if kind == "trigger" || unique {
            changed.push(format!("new {kind} {name} on old table {table}"));
        }
    }
    if changed.is_empty() {
        let after = table_checksums(&c, Some(&data_tables));
        for (t, sum) in &rows {
            if after.get(t) != Some(sum) {
                changed.push(format!("table {t}: rows changed"));
            }
        }
    }
    changed
}

#[test]
fn n10_a1a_07_stage1_migrations_only_add() {
    let dir = tempfile::tempdir().unwrap();
    let populated = |name: &str| {
        let sub = dir.path().join(name);
        fs::create_dir_all(&sub).unwrap();
        let path = database_at_point(&sub);
        // Bring it to the last version before the mandate, as Maintainer's is
        // (not further: the store's open would already run stage 1).
        let mut c = Connection::open(&path).unwrap();
        schema::migrate_through(&mut c, Some(schema::PRE_MIGRATION_BACKUP_POINTS[0])).unwrap();
        assert_eq!(user_version(&path), schema::PRE_MIGRATION_BACKUP_POINTS[0]);
        // Every data table has rows, so a rewrite or a delete anywhere shows.
        let tables: Vec<String> = c
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for t in tables {
            let n: i64 = c.query_row(&format!("SELECT count(*) FROM \"{t}\""), [], |r| r.get(0)).unwrap();
            assert!(n > 0, "table {t} has no row in the test database");
        }
        drop(c);
        path
    };

    // The checker itself: it sees a drop, a rename and a rewrite, and lets
    // a new table and a new nullable column through.
    static DESTRUCTIVE: &[(&str, &str)] = &[
        ("drop", "DROP TABLE text_usage;"),
        (
            "rename",
            "ALTER TABLE missions_agents RENAME COLUMN title TO name;",
        ),
        ("rewrite", "UPDATE documents SET body = '{}';"),
        (
            "drop-column",
            "ALTER TABLE text_usage DROP COLUMN request_id;",
        ),
        ("drop-trigger", "DROP TRIGGER events_append_only_delete;"),
        ("drop-index", "DROP INDEX missions_agents_fifo;"),
        ("new-unique-index", "CREATE UNIQUE INDEX n10_bad ON documents (kind);"),
        ("new-trigger", "CREATE TRIGGER n10_bad BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, 'no'); END;"),
        ("delete", "DELETE FROM missions_inbox;"),
    ];
    for (i, (label, sql)) in DESTRUCTIVE.iter().enumerate() {
        let m = [Migration {
            version: 900 + i as u32,
            name: *label,
            sql: *sql,
            older_builds_can_open: true,
            steps: &[],
        }];
        let changed = what_changed(&populated(label), &m);
        assert!(!changed.is_empty(), "the checker must catch {label}");
    }
    let additive = [Migration {
        version: 950,
        name: "additive",
        sql: "CREATE TABLE n10_new (id INTEGER PRIMARY KEY); ALTER TABLE events ADD COLUMN n10_note TEXT; \
              CREATE INDEX n10_new_index ON documents (kind); CREATE UNIQUE INDEX n10_new_unique ON n10_new (id);",
        older_builds_can_open: true,
        steps: &[],
    }];
    assert_eq!(
        what_changed(&populated("additive"), &additive),
        Vec::<String>::new()
    );

    // The real stage-1 migrations: everything after the first backup point
    // and up to the next one (A1 adds the next point before it moves data).
    let stage1 = schema::stage_one_migrations();
    for m in stage1 {
        assert!(
            m.older_builds_can_open,
            "stage-1 migration {} must be additive, so the public build still opens the file",
            m.version
        );
    }
    assert_eq!(
        what_changed(&populated("stage1"), stage1),
        Vec::<String>::new()
    );
}

// ---------------------------------------------------------------- RV3 fixes

#[test]
fn n10_a1a_08_copy_failing_integrity_blocks_migration() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let before = checksums(&path);
    faults::fail_next_integrity();
    assert_held(&path, MigrationHoldCode::BackupIntegrityFailed, &before);
}

#[test]
fn n10_a1a_09_unknown_free_space_blocks_migration() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let before = checksums(&path);
    faults::fail_next_free_space();
    assert_held(&path, MigrationHoldCode::FreeSpaceUnknown, &before);
}

#[test]
fn n10_a1a_10_copy_survives_rotation_and_restarts() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let rotating = StoreOptions {
        backup_interval: Some(std::time::Duration::ZERO),
        keep_backups: 1,
        ..StoreOptions::default()
    };
    let copy = {
        let (store, report) = Store::open(&path, rotating.clone()).unwrap();
        for i in 0..6 {
            store.append_event("s", "k", &json!({"rotation": i})).unwrap();
            store.backup_now().unwrap();
        }
        report.pre_migration_backup.unwrap().path
    };
    let bytes = fs::read(&copy).unwrap();
    for _ in 0..3 {
        let (store, _) = Store::open(&path, rotating.clone()).unwrap();
        store.backup_now().unwrap();
    }
    assert_eq!(crate::list_backups(&path).len(), 1, "the rotation did run");
    assert_eq!(copies(&path), vec![copy.clone()]);
    assert_eq!(fs::read(&copy).unwrap(), bytes, "unchanged");
}

#[test]
fn n10_a1a_11_failed_restore_keeps_the_live_database_whole() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let copy = {
        let (_s, report) = Store::open(&path, opts()).unwrap();
        report.pre_migration_backup.unwrap().path
    };
    // A third event that lives only in the WAL (the app was killed).
    {
        let c = Connection::open(&path).unwrap();
        c.set_db_config(rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
            .unwrap();
        c.execute(
            "INSERT INTO events (stream, stream_seq, kind, body, recorded_at_ms) VALUES ('s', 3, 'k', '{}', 3)",
            [],
        )
        .unwrap();
        drop(c);
    }
    assert!(
        fs::metadata(crate::fsutil::sibling(&path, "-wal")).unwrap().len() > 0,
        "the event is only in the WAL"
    );
    // The main file cannot be moved (antivirus, another process).
    crate::fsutil::faults::fail_next_rename_from("codevalanche.db");
    assert!(restore_pre_migration_copy(&path, &copy).is_err());
    let (store, report) = Store::open(&path, opts()).unwrap();
    assert!(report.recovery.is_none());
    assert_eq!(store.read(|v| v.count_events("s")).unwrap(), 3, "nothing lost");
    store.append_event("s", "k", &json!({"i": 4})).unwrap();
    drop(store);

    // A restore that succeeds keeps aside a file complete on its own.
    let done = restore_pre_migration_copy(&path, &copy).unwrap();
    let kept = done
        .replaced
        .iter()
        .find(|p| p.to_string_lossy().contains("codevalanche.db.replaced-"))
        .unwrap();
    let c = Connection::open_with_flags(kept, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let n: i64 = c.query_row("SELECT count(*) FROM events", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 4, "the kept file reads without its WAL");
}

#[test]
fn n10_a1a_restore_includes_commits_in_the_selected_copys_wal() {
    let dir = tempfile::tempdir().unwrap();
    let live = dir.path().join("live.sqlite");
    let copy = dir.path().join("selected.sqlite");
    let (store, _) = Store::open(&live, opts()).unwrap();
    store.put_document("settings", "theme", "settings.v1", &json!({"name": "live"})).unwrap();
    drop(store);
    drop(Store::open(&copy, opts()).unwrap());
    let connection = Connection::open(&copy).unwrap();
    connection.execute_batch("CREATE TABLE fixture_marker (body TEXT); INSERT INTO fixture_marker VALUES ('main-only');").unwrap();
    connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())).unwrap();
    connection.set_db_config(rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true).unwrap();
    connection.execute_batch("UPDATE fixture_marker SET body = 'committed-in-wal'").unwrap();
    drop(connection);

    let read_marker = |path: &Path| -> String {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        conn.query_row("SELECT body FROM fixture_marker", [], |row| row.get(0)).unwrap()
    };
    let raw_copy = dir.path().join("without-wal.sqlite");
    fs::copy(&copy, &raw_copy).unwrap();
    assert_eq!(read_marker(&raw_copy), "main-only");
    assert_eq!(read_marker(&copy), "committed-in-wal");
    let wal = crate::fsutil::sibling(&copy, "-wal");
    let source_before = (fs::read(&copy).unwrap(), fs::read(&wal).unwrap());
    let staged = crate::fsutil::sibling(&live, crate::store::RESTORE_TMP);
    fs::write(&staged, b"interrupted staging").unwrap();

    let report = restore_pre_migration_copy(&live, &copy).unwrap();
    assert_eq!(read_marker(&live), "committed-in-wal");
    assert_eq!((fs::read(&copy).unwrap(), fs::read(&wal).unwrap()), source_before);
    assert!(!staged.exists());
    let kept = report.replaced.iter().find(|p| p.file_name().unwrap().to_string_lossy().starts_with("live.sqlite.replaced-")).unwrap();
    let conn = Connection::open_with_flags(kept, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let previous: String = conn.query_row("SELECT body FROM documents WHERE domain = 'settings' AND key = 'theme'", [], |row| row.get(0)).unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&previous).unwrap(), json!({"name": "live"}));
}

#[test]
fn n10_a1a_12_real_point_copies_before_the_mandates_first_migration() {
    // No switch: the production point (5). A database at 4 runs migration 5
    // (not the mandate's) and the mandate's (S3: 6); the copy, taken
    // before anything moves, is the file as it was. Before S3 this build had nothing above 5
    // and took no copy; that case is the second half below.
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    // n10 A1 added registry point 6 (MIGRARI.md), stage 6 point 7; 5 stays first.
    assert_eq!(schema::PRE_MIGRATION_BACKUP_POINTS, &[5, 6, 7]);
    let (s, report) = Store::open(&path, opts()).unwrap();
    assert!(report.migration_hold.is_none(), "{report:?}");
    let copy = report.pre_migration_backup.clone().expect("a copy at 5");
    assert_eq!(report.migrations_applied, schema::migration_versions().into_iter().filter(|&v| v >= 5).collect::<Vec<_>>());
    drop(s);
    let c = Connection::open_with_flags(&copy.path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let v: u32 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    assert_eq!(v, POINT, "the copy is the file as it was before this open migrated anything");
    drop(c);
    // At the newest version nothing is due, and a second open copies nothing.
    let c = Connection::open(&path).unwrap();
    assert_eq!(pre_migration::due_point(&c, true).unwrap(), None);
    drop(c);
    let (_s, again) = Store::open(&path, opts()).unwrap();
    assert!(again.pre_migration_backup.is_none() && again.migrations_applied.is_empty(), "{again:?}");
}

#[test]
fn n10_a1a_13_restore_never_creates_a_database() {
    let _point = faults::override_points(&[POINT]);
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let copy = {
        let (_s, report) = Store::open(&path, opts()).unwrap();
        report.pre_migration_backup.unwrap().path
    };
    let missing = dir.path().join("elsewhere.db");
    assert_eq!(
        restore_pre_migration_copy(&missing, &copy).unwrap_err().code(),
        "store.error.invalid_input"
    );
    assert!(!missing.exists());
    assert!(!crate::fsutil::sibling(&missing, ".lock").exists());

    // A previous restore already moved the live file. Refusing another
    // restore must leave the prepared database for the next open to publish.
    let staged = crate::fsutil::sibling(&missing, crate::store::RESTORE_TMP);
    fs::copy(&copy, &staged).unwrap();
    let staged_before = fs::read(&staged).unwrap();
    assert_eq!(restore_pre_migration_copy(&missing, &copy).unwrap_err().code(), "store.error.invalid_input");
    assert_eq!(fs::read(&staged).unwrap(), staged_before);
    assert!(!crate::fsutil::sibling(&missing, ".lock").exists());
    let (reopened, report) = Store::open(&missing, opts()).unwrap();
    assert_eq!(report.recovery.unwrap().code, crate::RecoveryCode::RestoredFromBackup);
    assert_eq!(reopened.read(|v| v.count_events("s")).unwrap(), 2);
    assert!(!staged.exists());
}

/// RV3 F1: Maintainer's real case, with no switch. The public build left the
/// database at 5; this build brings 6. (a) A failed copy holds it at 5
/// with exactly 6 waiting, the session still readable and nothing
/// changed. (b) The next open copies it first (`-v5-`, the file as it was)
/// and then applies exactly 6.
#[test]
fn n10_a1a_14_database_left_at_five_by_the_public_build() {
    let dir = tempfile::tempdir().unwrap();
    let path = database_at_point(dir.path());
    let mut c = Connection::open(&path).unwrap();
    schema::migrate_through(&mut c, Some(5)).unwrap();
    drop(c);
    assert_eq!(user_version(&path), 5);
    let before = checksums(&path);

    // (a) The copy fails: held at 5.
    faults::fail_next_copy();
    let (store, report) = Store::open(&path, opts()).expect("the store still opens");
    let hold = report.migration_hold.clone().expect("the migration is held");
    assert_eq!(hold.code, MigrationHoldCode::BackupFailed);
    assert_eq!(hold.held_versions, vec![6, 7, 8, 10, 11, 12], "written by hand: a new migration must show here");
    assert_eq!(report.schema_version, 5);
    assert!(report.migrations_applied.is_empty(), "{report:?}");
    assert!(report.pre_migration_backup.is_none());
    let session = store.get_document("account", "session").unwrap().expect("session kept");
    assert_eq!(session.body, json!({"signed_in": true}));
    drop(store);
    assert_eq!(user_version(&path), 5);
    assert_eq!(checksums(&path), before, "nothing changed");
    assert!(copies(&path).is_empty());

    // (b) The next open copies first, then applies exactly 6, 7 (n10 A1) and
    // 10 (C-I1, stage 6): one copy at 5 covers all (registry: entry 5 -> 10 uses point 5).
    let (store, report) = Store::open(&path, opts()).unwrap();
    assert!(report.migration_hold.is_none(), "{report:?}");
    assert_eq!(report.migrations_applied, vec![6, 7, 8, 10, 11, 12]);
    let copy = report.pre_migration_backup.clone().expect("a copy before 6");
    let name = copy.path.file_name().unwrap().to_string_lossy().into_owned();
    assert!(name.contains("-v5-"), "{name}");
    assert_eq!(user_version(&copy.path), 5, "the copy is the file at 5");
    assert_eq!(checksums(&copy.path), before, "the copy has every row as it was");
    let session = store.get_document("account", "session").unwrap().expect("session kept");
    assert_eq!(session.body, json!({"signed_in": true}));
    drop(store);
    assert_eq!(user_version(&path), schema::LATEST_VERSION);
}
