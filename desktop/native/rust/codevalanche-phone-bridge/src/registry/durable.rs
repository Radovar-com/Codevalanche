//! Durable atomic publication of a whole file. Port of the record path of
//! `desktop/bridge/durable-file-io.mjs` (`writeFileAtomicDurable`,
//! `renameWithTransientRetry`, `isTransientFsLockError`, `readFileForUpdate`).
//!
//! A reader sees the old bytes or the new bytes, never a part: the bytes go to
//! an exclusively created temp beside the target (`<name>.tmp.<pid>.<uuid>`,
//! owner-only on Unix), are flushed, and only then renamed over the target.
//! Windows sharing contention on the rename is retried inside a bounded budget;
//! any other failure keeps its original error and removes only the temp this
//! call created.
//!
//! On Windows the production path is the one the packaged Node bridge already
//! takes (`getPackagedFilePublisher` → `codevalanche-fs-journal`
//! `AtomicWrite::publish_application_record`), so the registry file is born
//! the same way it was before the port.
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use super::hooks::OsEntropy;
use super::text::random_uuid;

/// The async Node writer's default retry budget.
pub const DEFAULT_RENAME_BUDGET: Duration = Duration::from_millis(1000);

/// `isTransientFsLockError`: only Windows sharing/permission contention
/// (EPERM/EBUSY/EACCES in Node: access denied, sharing and lock violations).
pub fn is_transient_fs_lock_error(error: &io::Error) -> bool {
    cfg!(windows)
        && (error.kind() == io::ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(5 | 32 | 33)))
}

/// `isMissingFsError`: ENOENT or ENOTDIR.
pub fn is_missing_fs_error(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound || error.kind() == io::ErrorKind::NotADirectory || error.raw_os_error() == Some(20)
}

pub type RenameFn<'a> = &'a dyn Fn(&Path, &Path) -> io::Result<()>;

/// Rename, retrying only transient contention until `budget` runs out, with
/// the Node backoff (10 ms doubling to 160 ms). The original error survives.
pub fn rename_with_transient_retry(source: &Path, destination: &Path, budget: Duration, rename: RenameFn<'_>) -> io::Result<()> {
    let deadline = Instant::now() + budget;
    let mut backoff = Duration::from_millis(10);
    loop {
        match rename(source, destination) {
            Ok(()) => return Ok(()),
            Err(error) => {
                let now = Instant::now();
                if !is_transient_fs_lock_error(&error) || now >= deadline {
                    return Err(error);
                }
                std::thread::sleep(backoff.min(deadline - now));
                backoff = (backoff * 2).min(Duration::from_millis(160));
            }
        }
    }
}

/// Options for the portable writer (the injectable seams Node's tests use).
pub struct DurableWriteOptions<'a> {
    pub budget: Duration,
    pub rename: Option<RenameFn<'a>>,
}

impl Default for DurableWriteOptions<'_> {
    fn default() -> Self {
        Self { budget: DEFAULT_RENAME_BUDGET, rename: None }
    }
}

fn temp_path_for(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".tmp.{}.{}", std::process::id(), random_uuid(&OsEntropy)));
    PathBuf::from(name)
}

#[cfg(unix)]
fn sync_directory(path: &Path) {
    // Best effort: the publication already happened.
    if let Some(parent) = path.parent() {
        if let Ok(directory) = fs::File::open(parent) {
            let _ = directory.sync_all();
        }
    }
}

#[cfg(not(unix))]
fn sync_directory(_path: &Path) {}

/// The portable temp + flush + rename publication (Node's JS path).
pub fn write_file_atomic_durable_with(path: &Path, bytes: &[u8], options: &DurableWriteOptions<'_>) -> io::Result<()> {
    if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    let temp = temp_path_for(path);
    let mut open = OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let mut file = open.open(&temp)?;
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    let published = written.and_then(|()| {
        let default_rename = |from: &Path, to: &Path| fs::rename(from, to);
        rename_with_transient_retry(&temp, path, options.budget, options.rename.unwrap_or(&default_rename))
    });
    if let Err(error) = published {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    sync_directory(path);
    Ok(())
}

/// Publish `bytes` as the whole of `path`, durably. Production entry point.
pub fn write_file_atomic_durable(path: &Path, bytes: &[u8]) -> io::Result<()> {
    #[cfg(windows)]
    {
        if path.is_absolute() {
            return publish_application_record(path, bytes);
        }
    }
    write_file_atomic_durable_with(path, bytes, &DurableWriteOptions::default())
}

#[cfg(windows)]
fn publish_application_record(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use codevalanche_fs_journal::{atomic::AtomicWrite, FsErrorCode};
    // `path.resolve(filePath) !== filePath` refuses the native path in Node; a
    // path with `..` or `.` components takes the portable writer instead.
    if path.components().any(|component| matches!(component, std::path::Component::ParentDir | std::path::Component::CurDir)) {
        return write_file_atomic_durable_with(path, bytes, &DurableWriteOptions::default());
    }
    AtomicWrite::publish_application_record(path, bytes, DEFAULT_RENAME_BUDGET, false, &random_uuid(&OsEntropy)).map_err(|error| {
        let kind = match error.code {
            FsErrorCode::NotFound => io::ErrorKind::NotFound,
            FsErrorCode::AlreadyExists => io::ErrorKind::AlreadyExists,
            FsErrorCode::PermissionDenied | FsErrorCode::LockBusy => io::ErrorKind::PermissionDenied,
            FsErrorCode::InvalidPath | FsErrorCode::PathEscape => io::ErrorKind::InvalidInput,
            _ => io::ErrorKind::Other,
        };
        io::Error::new(kind, error.to_string())
    })
}

/// `readFileForUpdate`: genuine absence is `Ok(None)`; any other failure is
/// uncertainty and stays an error, never an empty document.
pub fn read_file_for_update(path: &Path) -> io::Result<Option<String>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if is_missing_fs_error(&error) => Ok(None),
        Err(error) => Err(error),
    }
}
