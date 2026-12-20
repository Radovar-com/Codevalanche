//! n10 I3 (`n10_i3_routines`, version 12): the routine tables are additive.
//! A database at 11 with a project in it gets the two tables and nothing else
//! changes; an older build still opens the file.

use rusqlite::Connection;

use crate::schema;
use crate::{Store, StoreOptions};

#[test]
fn n10_i3_v12_adds_the_routine_tables_and_keeps_everything_else() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("codevalanche.db");
    let mut c = Connection::open(&path).unwrap();
    schema::migrate_through(&mut c, Some(11)).unwrap();
    c.execute_batch(
        "INSERT INTO missions_projects (workspace_id, tenant_id, owner_id, coordinator_conversation_id, lifecycle, settings, created_at_ms, updated_at_ms)
           VALUES ('w1', 't', 'o', 'c', 'active', '{}', 1, 1);",
    )
    .unwrap();
    drop(c);
    let (store, report) = Store::open(&path, StoreOptions { backup_interval: None, ..StoreOptions::default() }).unwrap();
    assert!(report.migration_hold.is_none(), "{report:?}");
    assert_eq!(report.migrations_applied, vec![12]);
    assert_eq!(schema::LATEST_VERSION, 12);
    drop(store);
    let c = Connection::open(&path).unwrap();
    let names: Vec<String> = c
        .prepare("SELECT name FROM sqlite_master WHERE name IN ('missions_routine_proposals','missions_scheduled_runs') ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(names, ["missions_routine_proposals", "missions_scheduled_runs"]);
    let project: String = c.query_row("SELECT workspace_id FROM missions_projects", [], |r| r.get(0)).unwrap();
    assert_eq!(project, "w1", "what was there stays");
    // New tables only: a build from before 12 still opens and writes the file.
    assert!(schema::OLDEST_COMPATIBLE_READER < 12);
}
