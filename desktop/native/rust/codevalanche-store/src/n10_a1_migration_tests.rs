//! n10 A1 acceptance tests 18-21 (Sol, C2-1), moved from pending with their
//! exact names. They run the real migrator and the real `Store::open`; only
//! synthetic databases in temporary folders. Adaptations are listed in
//! `transfer/n10-A1/RAPORT.md`.
use crate::{schema, Store, StoreError, StoreOptions};
use rusqlite::{params, types::ValueRef, Connection};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
};

#[derive(Debug, Clone, PartialEq)]
struct Snapshot {
    columns: BTreeMap<String, Vec<String>>,
    rows: BTreeMap<String, Vec<Value>>,
}
fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
fn snapshot(conn: &Connection, old: Option<&BTreeMap<String, Vec<String>>>) -> Snapshot {
    let columns = if let Some(old) = old {
        old.clone()
    } else {
        let mut tables=conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").unwrap();
        let names = tables
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        names
            .into_iter()
            .map(|name| {
                let mut query = conn
                    .prepare(&format!("PRAGMA table_info({})", quote(&name)))
                    .unwrap();
                let cols = query
                    .query_map([], |r| r.get::<_, String>(1))
                    .unwrap()
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .unwrap();
                (name, cols)
            })
            .collect()
    };
    let rows = columns
        .iter()
        .map(|(table, names)| {
            let fields = names.iter().map(|n| quote(n)).collect::<Vec<_>>().join(",");
            let mut query = conn
                .prepare(&format!(
                    "SELECT {fields} FROM {} ORDER BY {fields}",
                    quote(table)
                ))
                .unwrap();
            let values = query
                .query_map([], |row| {
                    let values = (0..names.len())
                        .map(|i| match row.get_ref(i).unwrap() {
                            ValueRef::Null => Value::Null,
                            ValueRef::Integer(n) => json!(n),
                            ValueRef::Real(n) => json!(n),
                            ValueRef::Text(bytes) => {
                                let text = String::from_utf8(bytes.to_vec()).unwrap();
                                if matches!(
                                    names[i].as_str(),
                                    "settings" | "body" | "autonomy" | "data_policy"
                                ) {
                                    serde_json::from_str(&text).unwrap_or(json!(text))
                                } else {
                                    json!(text)
                                }
                            }
                            ValueRef::Blob(bytes) => json!(bytes),
                        })
                        .collect::<Vec<_>>();
                    Ok(json!(values))
                })
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            (table.clone(), values)
        })
        .collect();
    Snapshot { columns, rows }
}
fn options() -> StoreOptions {
    StoreOptions {
        backup_interval: None,
        ..StoreOptions::default()
    }
}
fn legacy_at(starting_version: u32) -> (PathBuf, Snapshot, Value) {
    let root = tempfile::Builder::new()
        .prefix("n10-a1-migration-")
        .tempdir()
        .unwrap()
        .keep();
    let path = root.join("fixture.db");
    let mut conn = Connection::open(&path).unwrap();
    // Actual A1a API, absent in 873; the full real migration list is capped at6.
    schema::migrate_through(&mut conn, Some(starting_version)).unwrap();
    let settings = json!({"goal":"Synthetic legacy goal","unrelatedFutureValue":{"preserve":true},
        "agentChecks":{"a1":{"outcome":"passed","note":"legacy passed note","tests":7,"round":2,"atMs":100},
                       "a2":{"outcome":"failed","note":"legacy failed note","tests":3,"round":4,"atMs":101}},
        "agentMerges":{"a1":{"state":"merged","branch":"worker","target":"main","before":"before-sha","commit":"after-sha","files":["one.txt"],"atMs":102},
                       "a2":{"state":"held","reason":"files","files":["two.txt"],"atMs":103}},
        "agentSteps":{"a1":[{"text":"first","done":true},{"text":"second","done":false}],"a2":[{"text":"third","done":false}]}});
    conn.execute("INSERT INTO documents(domain,key,kind,body,revision,updated_at_ms) VALUES('auth-fixture','identity','fixture.v1',?1,1,42)",
        [json!({"connected":true,"identity":"synthetic-non-secret"}).to_string()]).unwrap();
    conn.execute("INSERT INTO missions_projects(workspace_id,tenant_id,owner_id,coordinator_conversation_id,lifecycle,settings,created_at_ms,updated_at_ms) VALUES('ws','tenant','owner','coord','active',?1,42,43)",[settings.to_string()]).unwrap();
    // `creation_order` (v5, unique per project) as the real store writes it.
    for (order, (agent, run, state)) in [
        ("a1", Some("legacy-run-1"), "idle"),
        ("a2", Some("legacy-run-2"), "failed"),
        ("a3", None, "queued"),
    ]
    .into_iter()
    .enumerate()
    {
        conn.execute("INSERT INTO missions_agents(agent_id,workspace_id,conversation_id,title,instructions,state,run_id,last_answer,created_at_ms,updated_at_ms,creation_order) VALUES(?1,'ws',?2,?3,'task',?4,?5,'legacy answer',42,43,?6)",
            params![agent,format!("conv-{agent}"),format!("Title {agent}"),state,run,order as i64 + 1]).unwrap();
    }
    let before = snapshot(&conn, None);
    drop(conn);
    (path, before, settings)
}
fn legacy() -> (PathBuf, Snapshot, Value) {
    legacy_at(6)
}
fn all(store: &Store) -> Snapshot {
    store.read(|r| Ok(snapshot(r.connection(), None))).unwrap()
}
fn version(conn: &Connection) -> u32 {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap()
}
fn check_backfill(conn: &Connection, settings: &Value) {
    let mut turns = conn
        .prepare("SELECT agent_id,turn_no,origin,run_id FROM missions_turns ORDER BY agent_id")
        .unwrap();
    let rows = turns
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)? as u64,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            ("a1".into(), 1, "unknown".into(), "legacy-run-1".into()),
            ("a2".into(), 1, "unknown".into(), "legacy-run-2".into())
        ]
    );
    let mut checks = conn
        .prepare("SELECT agent_id,outcome,legacy_json FROM missions_checks ORDER BY agent_id")
        .unwrap();
    let checks = checks
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(checks.len(), 2);
    for (agent, outcome, raw) in checks {
        assert_eq!(
            outcome,
            if agent == "a1" {
                "passed" // n10-NATIV B1-A1-revert: nothing becomes "old" at the update
            } else {
                "failed"
            }
        );
        assert_eq!(
            serde_json::from_str::<Value>(&raw).unwrap(),
            settings["agentChecks"][&agent]
        );
    }
    // legacy_json is a proposed A1 schema field from A1-pas1, not an existing column.
    let mut deliveries = conn
        .prepare("SELECT agent_id,legacy_json FROM missions_deliveries ORDER BY agent_id")
        .unwrap();
    let deliveries = deliveries
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(deliveries.len(), 2);
    for (agent, raw) in deliveries {
        assert_eq!(
            serde_json::from_str::<Value>(&raw).unwrap(),
            settings["agentMerges"][&agent]
        );
    }
    let mut steps = conn
        .prepare(
            "SELECT agent_id,position,text,done FROM missions_steps ORDER BY agent_id,position",
        )
        .unwrap();
    let steps = steps
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)? as usize,
                r.get::<_, String>(2)?,
                r.get::<_, bool>(3)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(steps.len(), 3);
    for (agent, index, text, done) in steps {
        let old = &settings["agentSteps"][&agent][index];
        assert_eq!(text, old["text"].as_str().unwrap());
        assert_eq!(done, old["done"].as_bool().unwrap());
    }
}

// API: A1a schema::migrate_through(&mut Connection,Option<u32>)->Result<Vec<u32>>;
// real Store::open includes v7 n10_a1 migration. Proposed SQL columns in
// check_backfill must be approved/adapted to the A1 schema, retaining all values.
// Required API signature: schema::migrate_through(conn:&mut Connection,limit:Option<u32>)->crate::Result<Vec<u32>>
#[test]
fn n10_a1_18_migration_preserves_everything() {
    for starting_version in [5, 6] {
        let (path, before, settings) = legacy_at(starting_version);
        let (store, report) = Store::open(&path, options()).unwrap();
        assert!(report.migration_hold.is_none());
        store
            .read(|r| {
                let c = r.connection();
                assert_eq!(version(c), schema::LATEST_VERSION, "the newest version after a full open");
                // Ignore only migration bookkeeping; all original application columns/values remain.
                let mut columns = before.columns.clone();
                columns.remove("schema_migrations");
                columns.remove("schema_compat");
                let old = snapshot(c, Some(&columns));
                let mut expected = before.clone();
                expected.columns = columns;
                expected.rows.remove("schema_migrations");
                expected.rows.remove("schema_compat");
                assert_eq!(old, expected);
                let (reader, recorded): (u32, u32) = c
                    .query_row(
                        "SELECT readable_by,schema_version FROM schema_compat WHERE id=1",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(recorded, schema::LATEST_VERSION);
                assert!(
                    reader <= starting_version,
                    "A1 is additive for the preceding reader"
                );
                check_backfill(c, &settings);
                Ok(())
            })
            .unwrap();
    }
}

// API: same actual v7 migration and backfill; reopen must not import again.
// Required API signature: schema::migrate_through(conn:&mut Connection,limit:Option<u32>)->crate::Result<Vec<u32>>
#[test]
fn n10_a1_19_migration_is_idempotent() {
    for starting_version in [5, 6] {
        let (path, _, settings) = legacy_at(starting_version);
        let (store, _) = Store::open(&path, options()).unwrap();
        let once = all(&store);
        store
            .read(|r| {
                assert_eq!(version(r.connection()), schema::LATEST_VERSION, "the newest version after a full open");
                check_backfill(r.connection(), &settings);
                Ok(())
            })
            .unwrap();
        drop(store);
        let (store, report) = Store::open(&path, options()).unwrap();
        assert!(report.migrations_applied.is_empty());
        assert_eq!(all(&store), once);
        store
            .read(|r| {
                check_backfill(r.connection(), &settings);
                Ok(())
            })
            .unwrap();
    }
}

// NEW test seam in the REAL migrator, not a fixture migration:
// schema::a1_migration_step_count()->usize;
// schema::migrate_through_with_a1_observer(&mut Connection,Option<u32>,
// observer:&mut dyn FnMut(usize)->crate::Result<()>)->crate::Result<Vec<u32>>.
// Observer runs INSIDE the v7 transaction after each actual A1 step.
// Required API signature: schema::migrate_through(conn:&mut Connection,limit:Option<u32>)->crate::Result<Vec<u32>>
#[test]
fn n10_a1_20_interrupted_migration_keeps_old_data() {
    let steps = schema::a1_migration_step_count();
    assert!(steps > 0);
    for fail_after in 1..=steps {
        let (path, before, _) = legacy();
        let mut conn = Connection::open(&path).unwrap();
        let old_schema:String=conn.query_row(
            "SELECT group_concat(sql,';') FROM (SELECT sql FROM sqlite_master ORDER BY type,name)",[],|r|r.get(0)).unwrap();
        let mut reached = 0;
        let result = schema::migrate_through_with_a1_observer(&mut conn, Some(7), &mut |step| {
            reached = step;
            if step == fail_after {
                Err(StoreError::InvalidInput(format!(
                    "n10 injected after A1 step {step}"
                )))
            } else {
                Ok(())
            }
        });
        assert!(result.is_err());
        assert_eq!(reached, fail_after, "must fail at the requested real step");
        drop(conn);
        let conn = Connection::open(&path).unwrap();
        assert_eq!(version(&conn), 6);
        assert_eq!(snapshot(&conn, None), before);
        let after_schema:String=conn.query_row("SELECT group_concat(sql,';') FROM (SELECT sql FROM sqlite_master ORDER BY type,name)",[],|r|r.get(0)).unwrap();
        assert_eq!(after_schema, old_schema);
        drop(conn);
        let (store, _) = Store::open(&path, options()).unwrap();
        assert_eq!(store.read(|r| Ok(version(r.connection()))).unwrap(), schema::LATEST_VERSION, "the newest version after a full open");
    }
}

// NEW test seam in the REAL Store open path:
// Store::open_with_a1_observer(path:&Path,options:StoreOptions,
// observer:&mut dyn FnMut(usize)->crate::Result<()>)->crate::Result<(Store,OpenReport)>.
// step0 is BEFORE any A1 v7 DDL/backfill, after the A1a backup guard.
// Existing A1a API: list_pre_migration_copies(&Path)->Vec<PathBuf>;
// restore_pre_migration_copy(db_path:&Path,copy:&Path)->Result<RestoreReport>.
// Required API signature: schema::migrate_through(conn:&mut Connection,limit:Option<u32>)->crate::Result<Vec<u32>>
#[test]
fn n10_a1_21_backup_exists_before_data_moving_migration() {
    // Integrator round2: backup the version present at entry to this build.
    // Direct5->7 needs point5; an existing6->7 needs point6.
    for starting_version in [5, 6] {
        let (path, before, settings) = legacy_at(starting_version);
        let mut observed = false;
        let mut required_copy = None;
        if starting_version == 6 {
            let old_copy =
                path.with_file_name("fixture.db.pre-migration-v5-20261114T000000Z.sqlite");
            let mut old = Connection::open(&old_copy).unwrap();
            schema::migrate_through(&mut old, Some(5)).unwrap();
            drop(old);
        }
        let (store, report) = Store::open_with_a1_observer(&path, options(), &mut |step| {
            if step == 0 {
                let copies = crate::list_pre_migration_copies(&path);
                let copy = copies
                    .iter()
                    .find(|p| Connection::open(p).is_ok_and(|c| version(&c) == starting_version))
                    .expect("a coherent copy of the actual entry version must already exist");
                let conn = Connection::open(copy).unwrap();
                assert_eq!(
                    conn.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                        .unwrap(),
                    "ok"
                );
                assert_eq!(snapshot(&conn, None), before);
                observed = true;
                required_copy = Some(copy.clone());
            }
            Ok(())
        })
        .unwrap();
        assert!(observed);
        assert!(report.pre_migration_backup.is_some());
        let required_copy =
            required_copy.expect("the entry-version copy must be observed before A1");
        assert!(required_copy.is_file());
        store
            .read(|r| {
                check_backfill(r.connection(), &settings);
                Ok(())
            })
            .unwrap();
        drop(store);
        // A restore only ever replaces a database (A1a-13: it never creates
        // one), so the new destination starts as a copy of the migrated file;
        // the original stays as it is.
        let restored = path.with_file_name("restored-new-destination.db");
        assert!(!restored.exists());
        {
            let migrated = Connection::open(&path).unwrap();
            migrated
                .execute("VACUUM INTO ?1", [restored.to_str().unwrap()])
                .unwrap();
        }
        assert_eq!(version(&Connection::open(&restored).unwrap()), schema::LATEST_VERSION, "the newest version after a full open");
        crate::restore_pre_migration_copy(&restored, &required_copy).unwrap();
        let conn = Connection::open(&restored).unwrap();
        assert_eq!(version(&conn), starting_version);
        assert_eq!(snapshot(&conn, None), before);
    }
}

/// B-1 addition (risk named in the A1 card: real data in unexpected shapes).
/// Settings JSON written by older builds or by hand: entries that are not
/// objects, an outcome this build does not know, steps given as bare text,
/// keys that are not objects at all. The migration still runs, copies what
/// it can read, invents nothing, and leaves `settings` byte for byte.
#[test]
fn n10_a1_m_odd_legacy_shapes_never_block_the_migration() {
    let root = tempfile::Builder::new()
        .prefix("n10-a1-odd-")
        .tempdir()
        .unwrap()
        .keep();
    let path = root.join("fixture.db");
    let mut conn = Connection::open(&path).unwrap();
    schema::migrate_through(&mut conn, Some(6)).unwrap();
    let odd = json!({
        "agentChecks": {"a1": {"outcome": "maybe", "note": 5}, "a2": "passed", "a3": null},
        "agentMerges": {"a1": {"files": []}, "a2": [1, 2]},
        "agentSteps": {"a1": ["bare text", {"done": true}, 7], "a2": {"text": "not a list"}}
    });
    let not_objects = json!({"agentChecks": [1], "agentMerges": "x", "agentSteps": null});
    for (ws, settings) in [("ws-odd", &odd), ("ws-flat", &not_objects)] {
        conn.execute("INSERT INTO missions_projects(workspace_id,tenant_id,owner_id,coordinator_conversation_id,lifecycle,settings,created_at_ms,updated_at_ms) VALUES(?1,'t','o','c','active',?2,1,2)",
            params![ws, settings.to_string()]).unwrap();
    }
    conn.execute("INSERT INTO missions_agents(agent_id,workspace_id,conversation_id,title,instructions,state,run_id,created_at_ms,updated_at_ms,creation_order) VALUES('a1','ws-odd','c1','T','i','working','',1,2,1)", []).unwrap();
    let raw_before: Vec<String> = conn
        .prepare("SELECT settings FROM missions_projects ORDER BY workspace_id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    drop(conn);

    let (store, report) = Store::open(&path, options()).unwrap();
    assert!(report.migration_hold.is_none());
    store
        .read(|r| {
            let c = r.connection();
            assert_eq!(version(c), schema::LATEST_VERSION, "the newest version after a full open");
            let raw_after: Vec<String> = c
                .prepare("SELECT settings FROM missions_projects ORDER BY workspace_id")
                .unwrap()
                .query_map([], |r| r.get(0))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert_eq!(raw_after, raw_before, "settings stay byte for byte");
            // An empty run id is no run: no turn is invented for it.
            let turns: i64 = c.query_row("SELECT count(*) FROM missions_turns", [], |r| r.get(0)).unwrap();
            assert_eq!(turns, 0);
            // Only the object entry is a check; an unknown outcome never passes.
            let checks: Vec<(String, String, String)> = c
                .prepare("SELECT agent_id, outcome, legacy_json FROM missions_checks")
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert_eq!(checks.len(), 1);
            assert_eq!((checks[0].0.as_str(), checks[0].1.as_str()), ("a1", "unable"));
            assert_eq!(serde_json::from_str::<Value>(&checks[0].2).unwrap(), odd["agentChecks"]["a1"]);
            // A merge without a state is kept whole, its state unknown.
            let merges: Vec<(String, String)> = c
                .prepare("SELECT agent_id, state FROM missions_deliveries")
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert_eq!(merges, vec![("a1".to_string(), "unknown".to_string())]);
            // Steps: bare text and objects keep their place; a number is skipped.
            let steps: Vec<(i64, String, bool)> = c
                .prepare("SELECT position, text, done FROM missions_steps WHERE agent_id='a1' ORDER BY position")
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert_eq!(steps, vec![(0, "bare text".into(), false), (1, String::new(), true)]);
            Ok(())
        })
        .unwrap();
}
