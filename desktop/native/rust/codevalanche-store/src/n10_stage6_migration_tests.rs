//! n10 stage 6 (I1 `n10_i1`, I2 `n10_i2`): the new tables are additive. A
//! database at 7 gets a copy first, then the two tables; nothing that was
//! there changes, and a second open does nothing.

use rusqlite::Connection;

use crate::schema;
use crate::{Store, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions { backup_interval: None, ..StoreOptions::default() }
}

fn tables(c: &Connection) -> Vec<String> {
    let mut s = c.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").unwrap();
    s.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
}

#[test]
fn n10_stage6_tables_are_added_after_a_copy_and_change_nothing_else() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("codevalanche.db");
    let mut c = Connection::open(&path).unwrap();
    schema::migrate_through(&mut c, Some(7)).unwrap();
    c.execute_batch(
        "INSERT INTO missions_projects (workspace_id, tenant_id, owner_id, coordinator_conversation_id, lifecycle, settings, created_at_ms, updated_at_ms)
           VALUES ('w1', 't', 'o', 'c', 'active', '{}', 1, 1);",
    )
    .unwrap();
    let before = tables(&c);
    drop(c);
    let (store, report) = Store::open(&path, opts()).unwrap();
    assert!(report.migration_hold.is_none(), "{report:?}");
    // C-3 (R8): stage 4's 8 lands before 10, then D1's 11 and I3's 12 (MIGRARI-REZERVARI: 7, 8, 10, 11, 12; 9 unused).
    assert_eq!(report.migrations_applied, vec![8, 10, 11, 12]);
    assert!(report.pre_migration_backup.is_some(), "a copy at 7 before the new tables");
    drop(store);
    let c = Connection::open(&path).unwrap();
    let after = tables(&c);
    let added: Vec<&String> = after.iter().filter(|t| !before.contains(t)).collect();
    assert_eq!(added, vec!["missions_budgets", "missions_dependencies", "missions_owner_questions", "missions_routine_proposals", "missions_scheduled_runs"]);
    let project: String = c.query_row("SELECT settings FROM missions_projects WHERE workspace_id = 'w1'", [], |r| r.get(0)).unwrap();
    assert_eq!(project, "{}");
    // A build at 7 can still open it (additive), and a second open does nothing.
    assert!(schema::migration_versions().contains(&10));
    drop(c);
    let (_store, again) = Store::open(&path, opts()).unwrap();
    assert!(again.migrations_applied.is_empty() && again.pre_migration_backup.is_none(), "{again:?}");
}
