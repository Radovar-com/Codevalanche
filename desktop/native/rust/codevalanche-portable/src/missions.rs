//! Logical records only. Never copy a database, WAL, freelist, migration,
//! SQL text, approvals, live tool calls or pending external actions from an archive.
use crate::{archive::Writer, check, paths, profile, Result};
use codevalanche_store::{schema, Store, StoreOptions};
use rusqlite::{params_from_iter, types::Value as Sql, Connection, OpenFlags};
use serde_json::{json, Value};
use std::{fs, path::Path};

const DB: &str = "codevalanche-store/codevalanche.db";
pub const ENTRY: &str = "missions.v1.json";
const TABLES: &[&str] = &[
    "missions_projects",
    "missions_agents",
    "missions_inbox",
    "missions_posts",
    "missions_usage",
    "missions_owner_questions",
    "missions_routine_proposals",
    "missions_dependencies",
    "missions_budgets",
    "missions_turns",
    "missions_checks",
    "missions_deliveries",
    "missions_steps",
    "missions_owner_cards",
];

fn columns(db: &Connection, table: &str) -> Result<Vec<String>> {
    let stmt = db.prepare(&format!("SELECT * FROM {table} LIMIT 0"))?;
    Ok(stmt.column_names().into_iter().map(String::from).collect())
}

pub fn lock(root: &Path) -> Result<Option<fs::File>> {
    let file = root.join(format!("{DB}.lock"));
    if !paths::exists(file.parent().ok_or("store")?)? || !paths::exists(&file)? {
        return Ok(None);
    }
    paths::regular(&file)?;
    let held = fs::File::open(file)?;
    held.try_lock_shared()?;
    Ok(Some(held))
}

pub fn export(root: &Path, writer: &mut Writer) -> Result<()> {
    let path = root.join(DB);
    if !paths::exists(path.parent().ok_or("db")?)? || !paths::exists(&path)? {
        return Ok(());
    }
    paths::regular(&path)?;
    for suffix in ["-wal", "-shm", "-journal"] {
        let sidecar = root.join(format!("{DB}{suffix}"));
        if paths::exists(&sidecar)? {
            paths::regular(&sidecar)?;
        }
    }
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    let tx = db.transaction()?;
    check(
        tx.query_row("PRAGMA application_id", [], |r| r.get::<_, i32>(0))?
            == schema::APPLICATION_ID,
    )?;
    check(
        tx.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))? == schema::LATEST_VERSION,
    )?;
    check(tx.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))? == "ok")?;
    let mut doc = json!({"version":schema::LATEST_VERSION,"tables":{}});
    for &table in TABLES {
        let keys = columns(&tx, table)?;
        let mut stmt = tx.prepare(&format!("SELECT * FROM {table}"))?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let mut values = Vec::with_capacity(keys.len());
            for (i, key) in keys.iter().enumerate() {
                let v = match row.get::<_, Sql>(i)? {
                    Sql::Null => Value::Null,
                    Sql::Text(text) => Value::String(text),
                    Sql::Integer(n) => json!(n),
                    Sql::Real(n) if n.is_finite() => json!(n),
                    _ => return Err("unsupported_column".into()),
                };
                values.push(portable(table, key, v)?);
            }
            out.push(values);
        }
        doc["tables"][table] = json!({"columns":keys,"rows":out});
    }
    tx.commit()?;
    writer.add(ENTRY, &serde_json::to_vec(&doc)?)
}

// Apply both ways. A checksum is not an authorization to resume work.
fn portable(table: &str, key: &str, v: Value) -> Result<Value> {
    match (table, key) {
        ("missions_projects", "lifecycle") if v == "active" => return Ok(json!("stopped")),
        ("missions_projects", "coordinator_run_id")
        | ("missions_agents", "run_id" | "worktree_path") => return Ok(Value::Null),
        ("missions_agents", "state") if v == "starting" || v == "working" => {
            return Ok(json!("idle"))
        }
        ("missions_turns", "end") if v.is_null() => return Ok(json!("interrupted")),
        _ => (),
    }
    if let Some(text) = v.as_str() {
        if text.trim_start().starts_with(['{', '[']) {
            if let Ok(mut parsed) = serde_json::from_str::<Value>(text) {
                let before = parsed.clone();
                profile::clean(&mut parsed);
                if before != parsed {
                    return Ok(Value::String(serde_json::to_string(&parsed)?));
                }
            }
        }
        check(!profile::sensitive(text))?;
    }
    Ok(v)
}

fn cell(value: Value) -> Result<Sql> {
    Ok(match value {
        Value::Null => Sql::Null,
        Value::String(s) => Sql::Text(s),
        Value::Number(n) => match n.as_i64() {
            Some(i) => Sql::Integer(i),
            None => Sql::Real(n.as_f64().ok_or("real")?),
        },
        _ => return Err("cell".into()),
    })
}

/// An imported profile is a copy of earlier work, like a database restored from
/// its backup, so it carries the same mark. Missions reads it at the first open
/// and holds every queued agent and unread message until the owner asks again.
/// In the transaction of the rows: they never exist without the mark.
fn hold(tx: &Connection) -> Result<()> {
    tx.execute(
        "INSERT INTO documents(domain,key,kind,body,revision,updated_at_ms)
         VALUES('store.recovery','generation','generation.v1',json_quote(lower(hex(randomblob(16)))),1,
                CAST(unixepoch('subsec')*1000 AS INTEGER))",
        [],
    )?;
    Ok(())
}

pub fn restore(root: &Path, bytes: &[u8]) -> Result<()> {
    let doc: Value = serde_json::from_slice(bytes)?;
    check(
        doc["version"] == schema::LATEST_VERSION
            && doc["tables"]
                .as_object()
                .is_some_and(|o| o.len() == TABLES.len()),
    )?;
    let path = root.join(DB);
    crate::step("database");
    let (store, report) = Store::open(
        &path,
        StoreOptions {
            backup_interval: None,
            ..Default::default()
        },
    )?;
    check(report.migration_hold.is_none())?;
    // Only the product creates the schema. Identifiers come from this build;
    // all data from the archive is passed through bound parameters.
    drop(store);
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
    let tx = db.transaction()?;
    crate::step("empty-database");
    for &table in TABLES {
        let data = &doc["tables"][table];
        let keys = columns(&tx, table)?;
        check(data["columns"] == json!(keys))?;
        let marks = vec!["?"; keys.len()].join(",");
        let mut stmt = tx.prepare(&format!("INSERT INTO {table} VALUES ({marks})"))?;
        for row in data["rows"].as_array().ok_or("rows")? {
            let cells = row.as_array().ok_or("row")?;
            check(keys.len() == cells.len())?;
            let values = keys
                .iter()
                .zip(cells)
                .map(|(key, v)| cell(portable(table, key, v.clone())?))
                .collect::<Result<Vec<_>>>()?;
            stmt.execute(params_from_iter(values))?;
        }
    }
    crate::step("rows");
    hold(&tx)?;
    crate::step("mark");
    tx.commit()?;
    crate::step("committed");
    check(db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? == "ok")?;
    Ok(())
}
