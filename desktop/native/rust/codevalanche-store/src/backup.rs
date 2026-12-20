//! Rotating backups through SQLite's online backup API, and the checks that
//! decide whether a file (main or backup) is a healthy store.
//!
//! A backup is written to `.tmp-*` in the backup folder, converted to rollback
//! journal mode (so it is one self-contained file that opens read-only), fsynced
//! and only then renamed to its final name. A crash at any point leaves either
//! no new backup or a complete one; stray `.tmp-*` files are removed at the next
//! open.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::backup::Backup;
use rusqlite::config::DbConfig;
use rusqlite::{Connection, OpenFlags};

use crate::error::{Result, StoreError};
use crate::fsutil::{durable_rename, now_ms, sync_dir, sync_file};
use crate::schema::{application_id, user_version, APPLICATION_ID, LATEST_VERSION};

const BACKUP_SUFFIX: &str = ".backup.sqlite";
const TMP_PREFIX: &str = ".tmp-";

/// Where the backups of `db_path` live: `<dir>/<file name>-backups/`.
pub fn backup_dir_for(db_path: &Path) -> PathBuf {
    let name = db_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "store".into());
    db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!("{name}-backups"))
}

/// Backups of `db_path`, newest first.
pub fn list_backups(db_path: &Path) -> Vec<PathBuf> {
    checked_backups(db_path).unwrap_or_default()
}

/// Recovery cannot treat a failed enumeration as a first launch.
pub(crate) fn checked_backups(db_path: &Path) -> Result<Vec<PathBuf>> {
    let dir = backup_dir_for(db_path);
    let list_error = |e| StoreError::io("list backups", &dir, e);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(list_error(e)),
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry.map_err(list_error)?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|n| !n.starts_with(TMP_PREFIX) && n.ends_with(BACKUP_SUFFIX))
        {
            found.push(entry.path());
        }
    }
    found.sort_unstable_by(|a, b| b.cmp(a));
    Ok(found)
}

/// Removes half-written backups left by a crash. Only `.tmp-*` files inside
/// our own backup folder are touched.
pub(crate) fn remove_stale_temporaries(db_path: &Path) -> Vec<PathBuf> {
    let dir = backup_dir_for(db_path);
    let mut removed = Vec::new();
    if let Ok(rd) = fs::read_dir(&dir) {
        for p in rd.filter_map(|e| e.ok()).map(|e| e.path()) {
            let is_tmp = p
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(TMP_PREFIX));
            if is_tmp && fs::remove_file(&p).is_ok() {
                removed.push(p);
            }
        }
    }
    removed
}

/// Keep the on-disk name format. Even across process restarts the next name
/// must sort above the newest published copy, including after a clock rollback.
fn next_name(stem: &str, previous: &[PathBuf]) -> Result<String> {
    let mut stamp = now_ms();
    let mut counter = 0;
    for path in previous {
        let Some((date, number)) = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_prefix(stem))
            .and_then(|n| n.strip_prefix('.'))
            .and_then(|n| n.strip_suffix(BACKUP_SUFFIX))
            .and_then(|n| n.split_once('-'))
        else {
            continue;
        };
        if date.len() != 16 || number.len() != 4 {
            continue;
        }
        let (Ok(ms), Ok(sequence)) = (date.parse::<i64>(), number.parse::<u32>()) else {
            continue;
        };
        if ms >= stamp {
            stamp = ms + i64::from(sequence == 9999);
            counter = (sequence + 1) % 10000;
        }
        break;
    }
    let name = format!("{stem}.{stamp:016}-{counter:04}{BACKUP_SUFFIX}");
    if previous
        .first()
        .and_then(|p| p.file_name())
        .is_some_and(|p| p >= std::ffi::OsStr::new(&name))
    {
        return Err(StoreError::InvalidInput(
            "cannot order the next backup safely".into(),
        ));
    }
    Ok(name)
}

/// A single path for rotating backups, pre-migration copies and restores.
pub(crate) fn write_snapshot(conn: &Connection, tmp: &Path) -> Result<()> {
    let mut dst = Connection::open(tmp)?;
    {
        let backup = Backup::new(conn, &mut dst)?;
        backup.run_to_completion(256, Duration::ZERO, None)?;
    }
    // A snapshot must travel as one file, independent of the source WAL.
    let mode: String = dst.query_row("PRAGMA journal_mode = DELETE", [], |r| r.get(0))?;
    if !mode.eq_ignore_ascii_case("delete") {
        return Err(StoreError::InvalidInput(format!(
            "copy journal mode {mode}"
        )));
    }
    dst.close().map_err(|(_, e)| StoreError::Sqlite(e))?;
    sync_file(tmp)
}

/// The writer schedules only one backup at a time for this locked store.
/// Never let a damaged snapshot rotate out a known good one.
pub(crate) fn take_backup(conn: &Connection, db_path: &Path, keep: usize) -> Result<PathBuf> {
    let dir = backup_dir_for(db_path);
    fs::create_dir_all(&dir).map_err(|e| StoreError::io("create backup dir", &dir, e))?;
    let stem = db_path.file_name().unwrap_or_default().to_string_lossy();
    let previous = checked_backups(db_path)?;
    let name = next_name(&stem, &previous)?;
    let final_path = dir.join(&name);
    let tmp = dir.join(format!("{TMP_PREFIX}{name}"));
    // A failed attempt can be retried under the same name.
    let result = write_snapshot(conn, &tmp).and_then(|()| {
        let health = check_file(&tmp, true);
        if !matches!(health, Health::Healthy { .. }) {
            return Err(StoreError::InvalidInput(format!(
                "backup check: {health:?}"
            )));
        }
        durable_rename(&tmp, &final_path)
    });
    if let Err(error) = result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    for old in previous.into_iter().skip(keep.saturating_sub(1)) {
        let _ = fs::remove_file(old);
    }
    sync_dir(&dir)?;
    Ok(final_path)
}

/// Verdict on one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Health {
    /// Empty file or a database with no schema yet: a fresh store.
    Fresh,
    Healthy {
        schema_version: u32,
    },
    Corrupt(String),
    /// The file could not be read right now (locked, disk full, I/O error,
    /// out of memory). Says nothing about its contents: never set aside.
    Unavailable(String),
    /// A healthy SQLite file that belongs to something else.
    Foreign(i32),
    /// Healthy, ours, but newer than this build.
    TooNew(u32),
}

/// Opens `path` and runs `PRAGMA quick_check`. A WAL left by a crash is
/// read by this open, exactly as the writer would read it. The check never
/// changes the main file or the WAL: checkpoint-on-close is disabled, so a file
/// that turns out corrupt is quarantined exactly as it was found.
pub(crate) fn check_file(path: &Path, read_only: bool) -> Health {
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX
    };
    let conn = match Connection::open_with_flags(path, flags) {
        Ok(c) => c,
        Err(e) => return classify_check_error("open", e),
    };
    let _ = conn.busy_timeout(Duration::from_secs(5));
    if let Err(e) = conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true) {
        return classify_check_error("configure check", e);
    }
    let rows: Vec<String> = match conn
        .prepare("PRAGMA quick_check")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
    {
        Ok(rows) => rows,
        Err(e) => return classify_check_error("quick_check", e),
    };
    if rows.len() != 1 || rows[0] != "ok" {
        return Health::Corrupt(format!("quick_check: {}", rows.join("; ")));
    }
    let (app, version) = match (application_id(&conn), user_version(&conn)) {
        (Ok(a), Ok(v)) => (a, v),
        (Err(StoreError::Sqlite(e)), _) | (_, Err(StoreError::Sqlite(e))) => {
            return classify_check_error("header", e)
        }
        (Err(e), _) | (_, Err(e)) => return Health::Corrupt(format!("header: {e}")),
    };
    if app == 0 {
        let tables: i64 = conn
            .query_row("SELECT count(*) FROM sqlite_schema", [], |r| r.get(0))
            .unwrap_or(-1);
        return if version == 0 && tables == 0 {
            Health::Fresh
        } else {
            Health::Foreign(0)
        };
    }
    if app != APPLICATION_ID {
        return Health::Foreign(app);
    }
    if version > LATEST_VERSION && !crate::schema::newer_but_readable(&conn, version) {
        return Health::TooNew(version);
    }
    Health::Healthy {
        schema_version: version,
    }
}

/// Only SQLite's own verdicts on the bytes (`SQLITE_CORRUPT`, `SQLITE_NOTADB`,
/// or a page that ends before the file says it should) mean the file is
/// damaged. Everything else (BUSY/LOCKED, FULL, CANTOPEN, I/O errors such as
/// failing to create the `-shm` on a full disk, NOMEM, PERM, READONLY) means
/// it could not be read right now, and must not trigger a restore that would
/// set a healthy file aside and roll it back to its last backup.
pub(crate) fn classify_check_error(stage: &str, e: rusqlite::Error) -> Health {
    use rusqlite::ffi;
    let damaged = match &e {
        rusqlite::Error::SqliteFailure(err, _) => {
            matches!(
                err.code,
                ffi::ErrorCode::DatabaseCorrupt | ffi::ErrorCode::NotADatabase
            ) || err.extended_code == ffi::SQLITE_IOERR_SHORT_READ
        }
        // Not an engine failure (a type or API mismatch reading the header):
        // treat as damage, as before.
        _ => true,
    };
    if damaged {
        Health::Corrupt(format!("{stage}: {e}"))
    } else {
        Health::Unavailable(format!("{stage}: {e}"))
    }
}
