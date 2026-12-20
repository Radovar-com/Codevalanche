//! The copy taken before a migration crosses a backup point (n10 A1a, K12.2).
//!
//! Before the first migration numbered above a point in
//! [`crate::schema::PRE_MIGRATION_BACKUP_POINTS`] runs on an existing
//! database, the whole file is copied next to it as
//! `<file>.pre-migration-v<version>-<UTC date and time>.sqlite`, through
//! SQLite's online backup API (a consistent snapshot), and the copy must pass
//! `PRAGMA integrity_check`. If the copy cannot be made, fails its check, or
//! the disk has less free space than 2 × the database + 1 GB, the migrations
//! past the point are HELD: the store still opens at its current version (no
//! log-out, the rest of the app works) and [`MigrationHold`] says why, with a
//! stable message key for the Projects screen.
//!
//! These copies are separate from the rotating backups (`<file>-backups/`,
//! which are pruned) and are never deleted by the app. Restoring one is a
//! person's decision, with the app closed: [`restore_pre_migration_copy`]
//! (driven by `unelte\restaureaza-baza.ps1`) keeps the replaced database under
//! another name. The app never restores over newer data on its own.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;

use crate::error::{Result, StoreError};
use crate::fsutil::{
    durable_rename, now_ms, sibling, sync_dir, ProcessLock,
};
use crate::schema::{
    application_id, backup_points, pending_versions, recorded, user_version, APPLICATION_ID,
};

const COPY_MARK: &str = ".pre-migration-v";
const COPY_SUFFIX: &str = ".sqlite";
const ONE_GB: u64 = 1 << 30;

/// The copy taken at this open.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PreMigrationBackup {
    pub path: PathBuf,
    /// The database's schema version when it was copied (the copy's version).
    pub schema_version: u32,
    /// The backup point that asked for it.
    pub point: u32,
}

/// Why migrations were held at this open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MigrationHoldCode {
    /// Writing the copy failed (I/O error, disk filled up while copying).
    BackupFailed,
    /// The copy was written but `PRAGMA integrity_check` did not say `ok`.
    BackupIntegrityFailed,
    /// Free space is under 2 × the database + 1 GB (K12.2).
    LowDisk,
    /// Free space could not be read, so the threshold cannot be checked.
    FreeSpaceUnknown,
}

impl MigrationHoldCode {
    /// Stable, translatable key. The text is looked up from it, never shown raw.
    pub fn message_key(self) -> &'static str {
        match self {
            MigrationHoldCode::BackupFailed => "store.migration_held.backup_failed",
            MigrationHoldCode::BackupIntegrityFailed => {
                "store.migration_held.backup_integrity_failed"
            }
            MigrationHoldCode::LowDisk => "store.migration_held.low_disk",
            MigrationHoldCode::FreeSpaceUnknown => "store.migration_held.free_space_unknown",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MigrationHold {
    pub code: MigrationHoldCode,
    /// Technical detail, for diagnostics only.
    pub detail: String,
    /// The version the database stays at.
    pub schema_version: u32,
    /// The migrations not run because of the hold, ascending.
    pub held_versions: Vec<u32>,
    pub free_bytes: Option<u64>,
    pub needed_bytes: Option<u64>,
}

/// After a successful restore.
#[derive(Debug, Clone, Serialize)]
pub struct RestoreReport {
    pub restored_from: PathBuf,
    /// Where the replaced database (and its `-wal`/`-shm`) now are. Never deleted.
    pub replaced: Vec<PathBuf>,
}

/// The backup point that requires a copy before migrating `conn`, if any:
/// an existing database (`user_version` ≥ 1) that has run no migration above
/// the point while this build has one pending above it. The lowest such point
/// wins; one copy taken before all pending migrations covers the later ones.
pub(crate) fn due_point(conn: &Connection, existed: bool) -> Result<Option<u32>> {
    if !existed || user_version(conn)? == 0 {
        return Ok(None);
    }
    let ran = recorded(conn)?;
    let pending = pending_versions(conn)?;
    Ok(backup_points()
        .into_iter()
        .find(|&p| !ran.iter().any(|&v| v > p) && pending.iter().any(|&v| v > p)))
}

/// Takes and checks the copy. On any failure, returns the hold (with
/// `held_versions` left for the caller to fill).
pub(crate) fn take(
    conn: &Connection,
    db_path: &Path,
    point: u32,
) -> std::result::Result<PreMigrationBackup, MigrationHold> {
    let version = user_version(conn).unwrap_or(0);
    let hold = |code, detail: String, free: Option<u64>, needed: Option<u64>| MigrationHold {
        code,
        detail,
        schema_version: version,
        held_versions: Vec::new(),
        free_bytes: free,
        needed_bytes: needed,
    };
    let size = file_len(db_path) + file_len(&sibling(db_path, "-wal"));
    let needed = size.saturating_mul(2).saturating_add(ONE_GB);
    let dir = db_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let free = match free_bytes(dir) {
        Ok(free) => free,
        Err(e) => {
            return Err(hold(
                MigrationHoldCode::FreeSpaceUnknown,
                e.to_string(),
                None,
                Some(needed),
            ))
        }
    };
    if free < needed {
        return Err(hold(
            MigrationHoldCode::LowDisk,
            format!("free {free} < needed {needed}"),
            Some(free),
            Some(needed),
        ));
    }

    remove_stale_copy_temporaries(db_path);
    let final_path = next_copy_path(db_path, version);
    let tmp = sibling(&final_path, ".tmp");
    if let Err(e) = write_copy(conn, &tmp) {
        // A partial file is not a copy: it only takes space.
        let _ = fs::remove_file(&tmp);
        return Err(hold(
            MigrationHoldCode::BackupFailed,
            e.to_string(),
            Some(free),
            Some(needed),
        ));
    }
    match integrity(&tmp) {
        Ok(rows) if rows == ["ok"] => {}
        Ok(rows) => {
            // Kept, renamed, as evidence: a bad copy of a healthy-looking file.
            let _ = durable_rename(&tmp, &sibling(&final_path, ".integrity-failed"));
            return Err(hold(
                MigrationHoldCode::BackupIntegrityFailed,
                rows.join("; "),
                Some(free),
                Some(needed),
            ));
        }
        Err(e) => {
            let _ = durable_rename(&tmp, &sibling(&final_path, ".integrity-failed"));
            return Err(hold(
                MigrationHoldCode::BackupIntegrityFailed,
                e.to_string(),
                Some(free),
                Some(needed),
            ));
        }
    }
    if let Err(e) = durable_rename(&tmp, &final_path) {
        let _ = fs::remove_file(&tmp);
        return Err(hold(
            MigrationHoldCode::BackupFailed,
            e.to_string(),
            Some(free),
            Some(needed),
        ));
    }
    Ok(PreMigrationBackup {
        path: final_path,
        schema_version: version,
        point,
    })
}

fn write_copy(conn: &Connection, tmp: &Path) -> Result<()> {
    #[cfg(test)]
    if faults::take_copy_failure() {
        return Err(StoreError::io(
            "pre-migration copy",
            tmp,
            crate::fsutil::faults::disk_full(),
        ));
    }
    crate::backup::write_snapshot(conn, tmp)
}

/// Full `PRAGMA integrity_check` rows of `path`, opened read-only.
fn integrity(path: &Path) -> Result<Vec<String>> {
    let c = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    integrity_on(&c)
}

fn integrity_on(connection: &Connection) -> Result<Vec<String>> {
    #[cfg(test)]
    if faults::take_integrity_failure() {
        return Ok(vec!["*** injected: page 2 is never used".to_owned()]);
    }
    let rows = connection
        .prepare("PRAGMA integrity_check")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

fn file_len(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn next_copy_path(db_path: &Path, version: u32) -> PathBuf {
    let base = format!("{COPY_MARK}{version}-{}", utc_stamp(now_ms()));
    let mut n = 0u32;
    loop {
        let tag = if n == 0 {
            format!("{base}{COPY_SUFFIX}")
        } else {
            format!("{base}-{n}{COPY_SUFFIX}")
        };
        let p = sibling(db_path, &tag);
        if !p.exists() && !sibling(&p, ".tmp").exists() {
            return p;
        }
        n += 1;
    }
}

/// Half-written copies (`<copy>.tmp`) left by a crash: not copies, only
/// space. Removed before a new copy is made; nothing else is touched.
fn remove_stale_copy_temporaries(db_path: &Path) {
    let Some(name) = db_path.file_name().map(|n| n.to_string_lossy().into_owned()) else { return };
    let prefix = format!("{name}{COPY_MARK}");
    let dir = db_path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    if let Ok(rd) = fs::read_dir(dir) {
        for p in rd.filter_map(|e| e.ok()).map(|e| e.path()) {
            let stale = p
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(&prefix) && n.ends_with(&format!("{COPY_SUFFIX}.tmp")));
            if stale {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

/// Pre-migration copies of `db_path`, oldest first.
pub fn list_pre_migration_copies(db_path: &Path) -> Vec<PathBuf> {
    let Some(name) = db_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
    else {
        return Vec::new();
    };
    let prefix = format!("{name}{COPY_MARK}");
    let dir = db_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut found: Vec<PathBuf> = fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with(&prefix) && n.ends_with(COPY_SUFFIX))
                })
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

/// Replaces the database at `db_path` with `copy`. Only with the app closed:
/// it takes the same OS lock the app holds, so a running app makes it fail
/// with `store.error.already_open` and nothing moves. The copy must pass
/// `PRAGMA integrity_check` and be ours. SQLite snapshots the checked source,
/// including committed WAL rows. The result is checked and fsynced
/// first; then the current file and its `-wal`/`-shm` are renamed to
/// `<name>.replaced-<ms>` (never deleted); then the staged copy is published.
/// A crash in between leaves the staged copy, which the next open publishes
/// (the store's interrupted-restore path).
pub fn restore_pre_migration_copy(db_path: &Path, copy: &Path) -> Result<RestoreReport> {
    // A restore replaces a database; it never creates one where there is none.
    check_restore_target(db_path)?;
    let _lock = ProcessLock::acquire(db_path)?;
    // A previous restore could have moved the live file before we got the
    // lock. Its staged copy is still needed to finish that restore.
    check_restore_target(db_path)?;
    let staged = sibling(db_path, crate::store::RESTORE_TMP);
    crate::recovery::check_publication(db_path, &staged)?;
    stage_checked_restore(copy, &staged)?;
    // The database being replaced may be healthy and hold commits only in
    // its WAL (the app was killed): fold them into the main file first, so
    // the file kept aside is complete on its own and nothing depends on the
    // WAL travelling with it. A damaged file may refuse; then the companions
    // are moved with it, as before.
    checkpoint_into_main_file(db_path);
    let replaced = crate::recovery::set_aside(db_path, "replaced")?;
    crate::recovery::publish(&staged, db_path)?;
    if let Some(dir) = db_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        sync_dir(dir)?;
    }
    Ok(RestoreReport {
        restored_from: copy.to_owned(),
        replaced,
    })
}

fn check_restore_target(db_path: &Path) -> Result<()> {
    if !crate::fsutil::exists_non_empty(db_path) {
        return Err(StoreError::InvalidInput(format!("no database at {}", db_path.display())));
    }
    Ok(())
}

pub(crate) fn stage_checked_restore(copy: &Path, staged: &Path) -> Result<()> {
    let read_only = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut source = Connection::open_with_flags(copy, read_only)?;
    let snapshot = source.transaction()?;
    check_restore_snapshot(&snapshot, copy)?;

    // With the live file present, an existing stage can only be left over from
    // an incomplete restore. Start with an empty destination for SQLite.
    if staged.exists()
        && fs::canonicalize(copy).map_err(|e| StoreError::io("resolve copy", copy, e))?
            == fs::canonicalize(staged).map_err(|e| StoreError::io("resolve stage", staged, e))?
    {
        return Err(StoreError::InvalidInput("copy path matches the restore stage".into()));
    }
    match fs::remove_file(staged) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(StoreError::io("remove stage", staged, e)),
    }
    let result = write_copy(&snapshot, staged).and_then(|()| {
        let prepared = Connection::open_with_flags(staged, read_only)?;
        check_restore_snapshot(&prepared, staged)
    });
    if result.is_err() {
        let _ = fs::remove_file(staged);
    }
    result
}

fn check_restore_snapshot(connection: &Connection, path: &Path) -> Result<()> {
    let rows = integrity_on(connection)?;
    if rows != ["ok"] {
        return Err(StoreError::InvalidInput(format!("copy fails integrity_check: {}", rows.join("; "))));
    }
    let app = application_id(connection)?;
    if app != APPLICATION_ID {
        return Err(StoreError::NotOurDatabase { path: path.to_owned(), application_id: app });
    }
    Ok(())
}

/// `PRAGMA wal_checkpoint(TRUNCATE)` on `db_path`, best effort.
/// Only on a file that passes `quick_check`: a damaged one is kept aside
/// exactly as it was found.
fn checkpoint_into_main_file(db_path: &Path) {
    if !matches!(crate::backup::check_file(db_path, true), crate::backup::Health::Healthy { .. }) {
        return;
    }
    if let Ok(c) = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX) {
        let _ = c.busy_timeout(Duration::from_secs(5));
        let _ = c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    }
}

/// `YYYYMMDDTHHMMSSZ` for a Unix time in milliseconds (UTC).
fn utc_stamp(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

fn free_bytes(dir: &Path) -> io::Result<u64> {
    #[cfg(test)]
    {
        if faults::take_free_space_failure() {
            return Err(io::Error::other("injected: free space cannot be read"));
        }
        if let Some(fake) = faults::free_override() {
            return Ok(fake);
        }
    }
    platform_free_bytes(dir)
}

#[cfg(windows)]
fn platform_free_bytes(dir: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
    let mut available = 0u64;
    // SAFETY: NUL-terminated path and a valid output pointer for the call.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(available)
}

#[cfg(unix)]
fn platform_free_bytes(dir: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(dir.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path has a NUL byte"))?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: libc fills a properly allocated statvfs and reads a C string.
    if unsafe { libc::statvfs(c.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: statvfs returned 0, so the struct is initialised.
    let stats = unsafe { stats.assume_init() };
    if stats.f_frsize == 0 {
        return Err(io::Error::other("filesystem reported a zero block size"));
    }
    Ok((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

#[cfg(not(any(unix, windows)))]
fn platform_free_bytes(_dir: &Path) -> io::Result<u64> {
    Err(io::Error::other(
        "free space not available on this platform",
    ))
}

/// Test-only switches, per thread (the open runs on the caller's thread).
#[cfg(test)]
pub(crate) mod faults {
    use std::cell::{Cell, RefCell};

    thread_local! {
        static POINTS: RefCell<Option<Vec<u32>>> = const { RefCell::new(None) };
        static FREE: Cell<Option<u64>> = const { Cell::new(None) };
        static FAIL_COPY: Cell<bool> = const { Cell::new(false) };
        static FAIL_INTEGRITY: Cell<bool> = const { Cell::new(false) };
        static FAIL_FREE: Cell<bool> = const { Cell::new(false) };
    }

    /// Restores the previous value when dropped.
    pub(crate) struct Reset(Box<dyn Fn()>);
    impl Drop for Reset {
        fn drop(&mut self) {
            (self.0)()
        }
    }

    pub(crate) fn override_points(points: &[u32]) -> Reset {
        POINTS.with(|p| *p.borrow_mut() = Some(points.to_vec()));
        Reset(Box::new(|| POINTS.with(|p| *p.borrow_mut() = None)))
    }

    pub(crate) fn points_override() -> Option<Vec<u32>> {
        POINTS.with(|p| p.borrow().clone())
    }

    pub(crate) fn fake_free_bytes(bytes: u64) -> Reset {
        FREE.with(|f| f.set(Some(bytes)));
        Reset(Box::new(|| FREE.with(|f| f.set(None))))
    }

    pub(crate) fn free_override() -> Option<u64> {
        FREE.with(|f| f.get())
    }

    /// The next pre-migration copy fails as if the disk filled up.
    pub(crate) fn fail_next_copy() {
        FAIL_COPY.with(|f| f.set(true));
    }

    pub(crate) fn take_copy_failure() -> bool {
        FAIL_COPY.with(|f| f.replace(false))
    }

    /// The next `integrity_check` of a copy reports damage.
    pub(crate) fn fail_next_integrity() {
        FAIL_INTEGRITY.with(|f| f.set(true));
    }

    pub(crate) fn take_integrity_failure() -> bool {
        FAIL_INTEGRITY.with(|f| f.replace(false))
    }

    /// The next free-space read fails.
    pub(crate) fn fail_next_free_space() {
        FAIL_FREE.with(|f| f.set(true));
    }

    pub(crate) fn take_free_space_failure() -> bool {
        FAIL_FREE.with(|f| f.replace(false))
    }
}

#[cfg(test)]
mod stamp_tests {
    #[test]
    fn utc_stamp_is_the_calendar_date() {
        assert_eq!(super::utc_stamp(0), "19700101T000000Z");
        // 2026-11-14 14:05:09 UTC
        assert_eq!(super::utc_stamp(1_794_665_109_000), "20261114T140509Z");
        // 2024-02-29 23:59:59 UTC
        assert_eq!(super::utc_stamp(1_709_251_199_000), "20240229T235959Z");
    }
}
