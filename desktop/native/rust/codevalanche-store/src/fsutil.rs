//! Small durable-file helpers shared by backup and recovery.

use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::{Result, StoreError};

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Makes a rename or create inside `dir` durable. Windows has no directory
/// handle to flush; there the rename itself is issued write-through instead
/// (see [`durable_rename`]).
pub(crate) fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        File::open(dir)
            .and_then(|d| d.sync_all())
            .map_err(|e| StoreError::io("sync directory", dir, e))?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
}

pub(crate) fn sync_file(path: &Path) -> Result<()> {
    codevalanche_fs_journal::atomic::open_existing_for_write(path)
        .and_then(|f| f.sync_all())
        .map_err(|e| StoreError::io("sync file", path, e))
}

/// Test-only fault injection. A disk that fills up, or a rename that the OS
/// refuses, cannot be produced on demand on a real volume, so the unit tests
/// arm one of these switches; each fires once on the thread that armed it.
#[cfg(test)]
pub(crate) mod faults {
    use std::cell::RefCell;
    use std::io;
    use std::path::Path;

    thread_local! {
        static FAIL_RENAME_FROM: RefCell<Option<&'static str>> = const { RefCell::new(None) };
    }

    pub(crate) fn disk_full() -> io::Error {
        #[cfg(windows)]
        {
            io::Error::from_raw_os_error(112) // ERROR_DISK_FULL
        }
        #[cfg(not(windows))]
        {
            io::Error::from_raw_os_error(28) // ENOSPC
        }
    }

    /// The next rename whose source path ends with `suffix` fails.
    pub(crate) fn fail_next_rename_from(suffix: &'static str) {
        FAIL_RENAME_FROM.with(|f| *f.borrow_mut() = Some(suffix));
    }

    pub(super) fn before_rename(from: &Path) -> io::Result<()> {
        let hit = FAIL_RENAME_FROM.with(|f| {
            let mut armed = f.borrow_mut();
            match *armed {
                Some(suffix) if from.to_string_lossy().ends_with(suffix) => {
                    *armed = None;
                    true
                }
                _ => false,
            }
        });
        if hit {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "injected rename failure",
            ))
        } else {
            Ok(())
        }
    }
}

/// Renames `from` to `to` (replacing `to`) and makes it durable.
pub(crate) fn durable_rename(from: &Path, to: &Path) -> Result<()> {
    #[cfg(test)]
    faults::before_rename(from).map_err(|e| StoreError::io("rename", from, e))?;
    rename_write_through(from, to).map_err(|e| StoreError::io("rename", from, e))?;
    if let Some(parent) = to.parent() {
        sync_dir(parent)?;
    }
    Ok(())
}

/// Windows: MoveFileExW(REPLACE_EXISTING | WRITE_THROUGH) through the canonical door.
#[cfg(windows)]
fn rename_write_through(from: &Path, to: &Path) -> io::Result<()> {
    codevalanche_fs_journal::atomic::replace_entry(from, to)
}

#[cfg(not(windows))]
fn rename_write_through(from: &Path, to: &Path) -> io::Result<()> {
    codevalanche_fs_journal::atomic::move_entry(from, to)
}

/// `<path><suffix>` in the same directory.
pub(crate) fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

pub(crate) fn exists_non_empty(path: &Path) -> bool {
    fs::metadata(path).map(|m| m.len() > 0).unwrap_or(false)
}

/// An OS-level exclusive lock held for the store's lifetime. The OS releases
/// it when the process dies, including on a brutal kill, so a crash never
/// leaves the store locked. The lock file itself is never deleted.
pub(crate) struct ProcessLock {
    _file: File,
}

impl ProcessLock {
    pub(crate) fn acquire(db_path: &Path) -> Result<Self> {
        let lock_path = sibling(db_path, ".lock");
        let file = codevalanche_fs_journal::atomic::open_lock_file(&lock_path)
            .map_err(|e| StoreError::io("open lock", &lock_path, e))?;
        match file.try_lock() {
            Ok(()) => Ok(ProcessLock { _file: file }),
            Err(fs::TryLockError::WouldBlock) => Err(StoreError::AlreadyOpen(db_path.to_owned())),
            Err(fs::TryLockError::Error(e)) => Err(StoreError::io("lock", &lock_path, e)),
        }
    }
}

impl Drop for ProcessLock {
    fn drop(&mut self) {
        // Closing our descriptor alone does not release the lock while a copy
        // of it is still open: a child forked by another thread holds one until
        // it execs (close-on-exec only acts at exec). Unlock explicitly so the
        // next open of the store never sees AlreadyOpen from such a copy.
        let _ = self._file.unlock();
    }
}

#[cfg(test)]
mod process_lock_tests {
    use super::ProcessLock;

    /// Another thread may fork a child that has not exec'd yet; until exec the
    /// child holds a copy of every descriptor, close-on-exec included. A copy
    /// of the lock descriptor must not keep the store locked after the store
    /// itself let go, or the next open fails with AlreadyOpen.
    #[test]
    fn z9_p18_a_copied_lock_descriptor_does_not_keep_the_store_locked() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("missions.db");
        let first = ProcessLock::acquire(&db).unwrap();
        let inherited = first._file.try_clone().unwrap();
        drop(first);
        assert!(
            ProcessLock::acquire(&db).is_ok(),
            "a copied descriptor must not extend the store lock"
        );
        drop(inherited);
    }
}
