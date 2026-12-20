//! n10 E1/E2 migration v8 (`missions_stage4_events_questions`, registry
//! MIGRARI-REZERVARI.md): a store at 7 opens at 8, keeps every inbox row (the
//! old ones with no event type), and gains the owner questions table.

use crate::{schema, Store, StoreOptions};
use rusqlite::{params, Connection};

fn options() -> StoreOptions {
    StoreOptions { backup_interval: None, ..StoreOptions::default() }
}

#[test]
fn n10_e1_migration_v8_keeps_old_inbox_rows_and_adds_questions() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("v7.db");
    let mut conn = Connection::open(&path).unwrap();
    schema::migrate_through(&mut conn, Some(7)).unwrap();
    conn.execute(
        "INSERT INTO missions_inbox (workspace_id, recipient, kind, body, created_at_ms) VALUES ('ws', 'coordinator', 'agent_1', 'an old event', 42)",
        [],
    )
    .unwrap();
    drop(conn);

    let (store, report) = Store::open(&path, options()).unwrap();
    // 8 (C-3), then 10 (stage 6), 11 (D1) and 12 (I3), in order (MIGRARI-REZERVARI).
    assert_eq!(report.migrations_applied, vec![8, 10, 11, 12]);
    store
        .read(|r| {
            let c = r.connection();
            let version: u32 = c.query_row("PRAGMA user_version", [], |row| row.get(0))?;
            assert_eq!(version, schema::LATEST_VERSION);
            let (body, kind): (String, Option<String>) =
                c.query_row("SELECT body, event_kind FROM missions_inbox WHERE workspace_id = 'ws'", [], |row| Ok((row.get(0)?, row.get(1)?)))?;
            assert_eq!(body, "an old event");
            assert_eq!(kind, None, "an old row keeps no type (read as before)");
            Ok(())
        })
        .unwrap();
    store
        .write(|w| {
            let c = w.connection();
            // A question opens once and ends exactly once.
            let id = "a".repeat(64);
            c.execute(
                "INSERT INTO missions_owner_questions (request_id, workspace_id, run_id, question, options, recommended, state, created_at_ms) \
                 VALUES (?1, 'ws', 'run', 'Which?', '[{\"label\":\"A\",\"consequence\":\"a\"}]', 0, 'open', 1)",
                params![id],
            )?;
            assert!(c.execute("UPDATE missions_owner_questions SET state = 'answered' WHERE request_id = ?1", params![id]).is_err(), "answered needs a choice and an end");
            assert!(c.execute("INSERT INTO missions_owner_questions (request_id, workspace_id, run_id, question, options, recommended, state, created_at_ms) VALUES ('short', 'ws', 'r', 'q', '[]', 0, 'open', 1)", []).is_err());
            c.execute("UPDATE missions_owner_questions SET state = 'answered', chosen = 0, ended_at_ms = 2 WHERE request_id = ?1", params![id])?;
            Ok(())
        })
        .unwrap();
}

/// MIGRARI-REZERVARI (integrator, 15 Nov): a store a build with stage 6 but
/// without stage 4 already brought to 10 still gets 8 when it lands; its
/// version stays 10 and nothing of stage 6 is touched.
#[test]
fn n10_e1_migration_v8_lands_on_a_store_already_at_10() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("v10-without-8.db");
    let mut conn = Connection::open(&path).unwrap();
    schema::migrate(&mut conn).unwrap();
    // As a build without migration 8 left it: 7, then 10.
    conn.execute_batch(
        "DROP TABLE missions_owner_questions;
         ALTER TABLE missions_inbox DROP COLUMN event_kind;
         DELETE FROM schema_migrations WHERE version = 8;
         INSERT INTO missions_dependencies (workspace_id, agent_id, depends_on, position, created_at_ms) VALUES ('ws', 'a', 'b', 0, 1);",
    )
    .unwrap();
    let version: u32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
    assert_eq!(version, schema::LATEST_VERSION, "control: the store is at its newest version without 8");
    drop(conn);

    let (store, report) = Store::open(&path, options()).unwrap();
    assert_eq!(report.migrations_applied, vec![8], "8 runs although user_version is past it");
    store
        .read(|r| {
            let c = r.connection();
            let version: u32 = c.query_row("PRAGMA user_version", [], |row| row.get(0))?;
            assert_eq!(version, schema::LATEST_VERSION, "the version never goes down");
            let questions: i64 = c.query_row("SELECT COUNT(*) FROM missions_owner_questions", [], |row| row.get(0))?;
            assert_eq!(questions, 0);
            let kinds: i64 = c.query_row("SELECT COUNT(event_kind) FROM missions_inbox", [], |row| row.get(0))?;
            assert_eq!(kinds, 0);
            let kept: i64 = c.query_row("SELECT COUNT(*) FROM missions_dependencies", [], |row| row.get(0))?;
            assert_eq!(kept, 1, "stage 6's rows stay");
            Ok(())
        })
        .unwrap();
}
