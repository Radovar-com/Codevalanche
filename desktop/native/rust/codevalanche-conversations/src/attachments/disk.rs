//! Contained metadata I/O and the existing proper-lockfile directory protocol.
use crate::{Error, Result};
use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub fn path(root: &Path, relative: &str, write: bool) -> Result<PathBuf> {
    codevalanche_projects::fs::assert_physical_directory(root)?;
    let grant = FsGrant::new(
        root.canonicalize()?,
        if write {
            GrantMode::ReadWrite
        } else {
            GrantMode::ReadOnly
        },
    )
    .map_err(|e| Error::new(400, "path_invalid", e.to_string()))?;
    ContainedFs::open(grant)
        .resolve(relative, if write { Access::Write } else { Access::Read })
        .map_err(|e| Error::new(400, "path_invalid", e.to_string()))
}
pub fn write(root: &Path, relative: &str, bytes: &[u8]) -> Result<()> {
    let target = path(root, relative, true)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let target = path(root, relative, true)?;
    codevalanche_projects::fs::write_atomic(&target, bytes)
}
pub fn write_json(root: &Path, relative: &str, value: &Value) -> Result<()> {
    let mut bytes = codevalanche_projects::fs::json_stringify(value, true).into_bytes();
    bytes.push(b'\n');
    write(root, relative, &bytes)
}
pub fn read_json(root: &Path, relative: &str) -> Result<Option<Value>> {
    let target = path(root, relative, false)?;
    match fs::read(target) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
pub fn with_ledger_lock<T>(
    root: &Path,
    relative: &str,
    work: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let target = path(root, &format!("{relative}.lock"), true)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
        codevalanche_projects::fs::assert_physical_directory(parent)?;
    }
    let start = Instant::now();
    let guard = loop {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(i64::MAX as u128) as i64;
        match codevalanche_fs_journal::lock::try_acquire_directory(&target, now, 30_000)
            .map_err(|e| Error::new(409, "workspace_ledger_lock_failed", e.to_string()))?
        {
            Some(guard) => break guard,
            None if start.elapsed() < Duration::from_secs(30) => {
                std::thread::sleep(Duration::from_millis(20))
            }
            None => {
                return Err(Error::new(
                    409,
                    "workspace_ledger_lock_timeout",
                    "Workspace ledger is locked.",
                ))
            }
        }
    };
    let result = work();
    drop(guard);
    result
}
