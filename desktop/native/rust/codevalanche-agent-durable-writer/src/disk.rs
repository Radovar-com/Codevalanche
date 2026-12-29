use crate::encoding::{hash, uuid};
use codevalanche_fs_atomic::{
    atomic::{write_atomic, AtomicWriteOptions},
    FsLimits,
};
use serde_json::Value;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

#[cfg(all(test, windows))]
#[path = "append_lock_tests.rs"]
mod append_lock_tests;

#[cfg(all(test, windows))]
#[path = "plain_windows_tests.rs"]
mod plain_windows_tests;

pub type Result<T> = std::result::Result<T, String>;

/// Test seam (1.1.85.3 group commit): a slow disk. Every durable sync of the
/// journal (an atomic write counts as Linux's two: the file and its folder)
/// waits this long and is counted, so a benchmark can show events per second
/// under the host disk load measured on Linux (0.4-0.7 s per fsync).
#[cfg(test)]
pub(crate) mod slow_disk {
    use std::sync::atomic::{AtomicU64, Ordering};
    /// Set only by the ignored benchmark, which runs alone.
    pub static DELAY_MICROS: AtomicU64 = AtomicU64::new(0);
    thread_local! {
        /// Syncs made by this thread; tests run in parallel.
        pub static SYNCS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    }
    pub fn sync(count: u64) {
        SYNCS.with(|n| n.set(n.get() + count));
        let delay = DELAY_MICROS.load(Ordering::SeqCst);
        if delay > 0 {
            std::thread::sleep(std::time::Duration::from_micros(delay * count));
        }
    }
}
#[cfg(not(test))]
mod slow_disk {
    #[inline(always)]
    pub fn sync(_: u64) {}
}
pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// A directory needs only the directory and reparse bits. Ask Windows for
/// them again on every visit. Never keep a result across components or calls.
/// All other cases use the normal metadata, link-count and error handling.
#[cfg(windows)]
fn ordinary_directory(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        INVALID_FILE_ATTRIBUTES,
    };

    if !path.is_absolute()
        || !matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    {
        return false;
    }
    let mut name: Vec<u16> = path.as_os_str().encode_wide().collect();
    if name.contains(&0) {
        return false;
    }
    name.push(0);
    // SAFETY: name is a live NUL-terminated UTF-16 buffer for this call.
    let attrs = unsafe { GetFileAttributesW(name.as_ptr()) };
    attrs != INVALID_FILE_ATTRIBUTES
        && attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == FILE_ATTRIBUTE_DIRECTORY
}

pub fn plain(path: &Path) -> Result<()> {
    check_path(path, false)
}

fn check_path(path: &Path, lock: bool) -> Result<()> {
    let mut occupied = false;
    for component in path.ancestors() {
        #[cfg(windows)]
        if component.as_os_str() != path.as_os_str() && ordinary_directory(component) {
            continue;
        }
        #[cfg(all(test, windows))]
        plain_windows_tests::FULL_STATS.with(|n| n.set(n.get() + 1));
        match fs::symlink_metadata(component) {
            Ok(meta) => {
                let owner = lock && component == path && meta.is_file();
                if let Err(error) = require_plain_metadata(component, &meta) {
                    // Windows can lose an existing lock between the stat and
                    // opening its handle for the link count.
                    if owner && lock_leaf_released(path) {
                        return Err("journal_lock_held".into());
                    }
                    return Err(error);
                }
                occupied |= owner;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) if lock && component == path && lock_leaf_vanishing(path, &e) => {
                return Err("journal_lock_held".into());
            }
            Err(e) => return Err(err(e)),
        }
    }
    if occupied { return Err("journal_lock_held".into()); }
    Ok(())
}
/// Windows answers ERROR_ACCESS_DENIED (5) or ERROR_DELETE_PENDING (303) for
/// a lock name its owner has just removed while another handle (a scanner, a
/// peer's token read) still holds it open. The name still answers a stat, but
/// every open of it is refused until that handle closes. Only for the lock
/// leaf itself: look again and call it contention when the name is gone or
/// still refuses opens. `take_lock`'s deadline bounds a denial that never
/// clears (a real ACL refusal); the raw code is traced through the I/O scope.
fn lock_leaf_vanishing(path: &Path, error: &std::io::Error) -> bool {
    pending_code(error) && lock_leaf_released(path)
}
/// The lock leaf has no usable owner name any more: gone, or still being deleted.
fn lock_leaf_released(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Err(e) => e.kind() == std::io::ErrorKind::NotFound || pending_code(&e),
        Ok(meta) => meta.is_file() && leaf_open_refused(path),
    }
}
fn pending_code(error: &std::io::Error) -> bool {
    if !cfg!(windows) {
        return false;
    }
    match error.raw_os_error() {
        Some(5) => codevalanche_fs_atomic::io_scope::operation("lock_leaf_denied_5"),
        Some(303) => codevalanche_fs_atomic::io_scope::operation("lock_leaf_denied_303"),
        _ => return false,
    }
    true
}
#[cfg(windows)]
fn leaf_open_refused(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    // No data access, every share mode, the leaf itself (never a link target).
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    match fs::OpenOptions::new()
        .access_mode(0)
        .share_mode(7)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
    {
        Ok(_) => false,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound || pending_code(&e),
    }
}
#[cfg(not(windows))]
fn leaf_open_refused(_: &Path) -> bool {
    false
}
fn require_plain_metadata(component: &Path, meta: &fs::Metadata) -> Result<()> {
    if meta.file_type().is_symlink() {
        return Err("journal_link_refused".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("journal_reparse_refused".into());
        }
        if meta.is_file()
            && codevalanche_contained_fs::hard_link::link_count(component).map_err(err)? > 1
        {
            return Err("journal_hard_link_refused".into());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = component;
        if meta.is_file() && meta.nlink() > 1 {
            return Err("journal_hard_link_refused".into());
        }
    }
    Ok(())
}
pub fn read(path: &Path) -> Result<Vec<u8>> {
    plain(path)?;
    codevalanche_fs_atomic::io_scope::read(path).map_err(err)
}
pub fn json(path: &Path) -> Result<Value> {
    serde_json::from_slice(&read(path)?).map_err(err)
}
pub fn optional(path: &Path) -> Result<Option<Value>> {
    if path.try_exists().map_err(err)? {
        Ok(Some(json(path)?))
    } else {
        Ok(None)
    }
}
/// Under the append and run lease locks, the checked leaf also proves presence.
pub fn optional_lease(path: &Path) -> Result<Option<Value>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return optional(path),
    };
    if require_plain_metadata(path, &metadata).is_err() {
        // Preserve the optional read result for dangling links and refused paths.
        return optional(path);
    }
    if let Some(parent) = path.parent() {
        plain(parent)?;
    }
    let bytes = codevalanche_fs_atomic::io_scope::read(path).map_err(err)?;
    serde_json::from_slice(&bytes).map(Some).map_err(err)
}
/// A power cut can leave a file's name, or its size, without its bytes. Leases
/// are renamed into place whole, so no running writer ever leaves this.
pub fn left_blank(path: &Path) -> bool {
    read(path).is_ok_and(|bytes| bytes.iter().all(|byte| *byte == 0))
}

#[cfg(test)]
mod lease_read_tests {
    use super::*;

    #[test]
    fn lease_read_preserves_optional_result_for_physical_and_refused_paths() {
        let temp = tempfile::tempdir().unwrap();
        let lease = temp.path().join("lease.json");
        assert_eq!(optional_lease(&lease), Ok(None));

        let value = serde_json::json!({"ownerId": "fixture", "expiresAt": "2026-07-15T10:00:00Z"});
        fs::write(&lease, serde_json::to_vec(&value).unwrap()).unwrap();
        assert_eq!(optional_lease(&lease), Ok(Some(value)));

        fs::write(&lease, b"invalid json").unwrap();
        assert!(optional_lease(&lease).is_err());
        assert_eq!(optional_lease(&lease), optional(&lease));
        assert!(optional_lease(temp.path()).is_err());
        assert_eq!(optional_lease(temp.path()), optional(temp.path()));

        let alias = temp.path().join("hard-link.json");
        fs::hard_link(&lease, &alias).unwrap();
        assert_eq!(optional_lease(&lease), optional(&lease));
        assert_eq!(optional_lease(&alias), Err("journal_hard_link_refused".into()));

        #[cfg(unix)]
        {
            let dangling = temp.path().join("dangling.json");
            std::os::unix::fs::symlink(temp.path().join("missing"), &dangling).unwrap();
            assert_eq!(optional_lease(&dangling), Ok(None));

            let directory = temp.path().join("physical");
            let linked = temp.path().join("linked");
            fs::create_dir(&directory).unwrap();
            fs::write(directory.join("lease.json"), b"{}").unwrap();
            std::os::unix::fs::symlink(&directory, &linked).unwrap();
            assert_eq!(
                optional_lease(&linked.join("lease.json")),
                Err("journal_link_refused".into())
            );
        }
    }
}

pub fn atomic(path: &Path, value: &Value) -> Result<()> {
    plain(path)?;
    let bytes = format!("{}\n", serde_json::to_string_pretty(value).map_err(err)?);
    let mut opts = AtomicWriteOptions::durable();
    opts.create_parents = true;
    write_atomic(path, bytes.as_bytes(), &opts, &FsLimits::DEFAULT).map_err(err)?;
    slow_disk::sync(2);
    Ok(())
}
pub fn exclusive(path: &Path, bytes: &[u8]) -> Result<()> {
    exclusive_with_sync(path, bytes, true, false)
}
fn publish_lock(path: &Path, bytes: &[u8]) -> Result<()> {
    exclusive_with_sync(path, bytes, true, true)
}
fn lock_publish_error(path: &Path, error: std::io::Error) -> String {
    // Keep contention retryable even if the owner releases before take_with
    // can read its token. Only an exclusive acquisition can grant ownership.
    if error.kind() == std::io::ErrorKind::AlreadyExists || lock_leaf_vanishing(path, &error) {
        "journal_lock_held".into()
    } else {
        err(error)
    }
}
fn exclusive_with_sync(path: &Path, bytes: &[u8], sync: bool, lock: bool) -> Result<()> {
    check_path(path, lock)?;
    if let Some(p) = path.parent() {
        if !p.exists() {
            fs::create_dir_all(p).map_err(err)?;
            plain(path)?;
        }
    }
    let created = codevalanche_fs_atomic::atomic::create_new_private_handle(path)
        .map_err(|e| if lock { lock_publish_error(path, e) } else { err(e) })?;
    let mut f = codevalanche_fs_atomic::io_scope::Tracked::new(created, path, 0);
    let write_res = if sync {
        slow_disk::sync(1);
        f.write_all(bytes).and_then(|_| f.sync_all())
    } else {
        f.write_all(bytes).and_then(|_| f.flush())
    };
    if let Err(error) = write_res {
        drop(f);
        // Only this process created the exclusive name. An incomplete token
        // cannot be released by an owner on a future attempt.
        let _ = remove(path);
        return Err(err(error));
    }
    Ok(())
}
/// A Windows ephemeral append/lease lock becomes visible atomically via
/// `move_entry_no_replace` after its complete owner token is written to the
/// private staging handle (no `FlushFileBuffers` barrier on a 15 ms lock file).
#[cfg(windows)]
fn publish_append_lock(path: &Path, bytes: &[u8]) -> Result<()> {
    check_path(path, true)?;
    let stage = path.with_file_name(format!(".lock-publish-{}.tmp", uuid()));
    exclusive_with_sync(&stage, bytes, false, false)?;
    let result = (|| {
        codevalanche_fs_atomic::io_scope::stage(&stage, path);
        codevalanche_fs_atomic::atomic::move_entry_no_replace(&stage, path).map_err(|e| lock_publish_error(path, e))
    })();
    if result.is_err() {
        let _ = remove(&stage);
    }
    result
}
/// How long one commit waits, for both files together, for a reader that refuses writers.
pub const SHARING_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);
/// Opens a journal file for a commit that has written nothing yet. The compaction's version
/// witness, or a scanner, holds it for a moment without admitting writers, and Windows answers
/// ERROR_SHARING_VIOLATION (32): waited out until `deadline`, as the renames are.
pub fn open_append(path: &Path, deadline: std::time::Instant) -> Result<codevalanche_fs_atomic::io_scope::Tracked<fs::File>> {
    plain(path)?;
    let mut pause = std::time::Duration::from_millis(1);
    let file = loop {
        match codevalanche_fs_atomic::atomic::open_append_existing(path) {
            Err(e) if cfg!(windows) && e.raw_os_error() == Some(32) && std::time::Instant::now() < deadline => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(std::time::Duration::from_millis(20));
            }
            opened => break opened.map_err(err)?,
        }
    };
    let offset = if codevalanche_fs_atomic::io_scope::Scope::current().is_some() { file.metadata().map_err(err)?.len() } else { 0 };
    Ok(codevalanche_fs_atomic::io_scope::Tracked::new(file, path, offset))
}
/// Takes the handle: it is closed before the caller stamps the files.
pub fn append(mut f: codevalanche_fs_atomic::io_scope::Tracked<fs::File>, bytes: &[u8]) -> Result<()> {
    f.write_all(bytes).map_err(err)?;
    slow_disk::sync(1);
    f.sync_all().map_err(err)
}
pub fn truncate(path: &Path, size: u64) -> Result<()> {
    plain(path)?;
    let f = codevalanche_fs_atomic::atomic::open_existing_for_write(path).map_err(err)?;
    f.set_len(size).map_err(err)?;
    slow_disk::sync(1);
    f.sync_all().map_err(err)
}
pub fn remove(path: &Path) -> Result<()> {
    plain(path)?;
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(err(e)),
    }
}
pub fn anchor(root: &Path) -> Result<PathBuf> {
    let canonical = fs::canonicalize(root).map_err(err)?;
    let identity = canonical
        .to_str()
        .ok_or("journal_path_not_utf8")?
        .to_string();
    #[cfg(windows)]
    let identity = identity
        .strip_prefix(r"\\?\")
        .unwrap_or(&identity)
        .to_lowercase();
    Ok(root
        .parent()
        .ok_or("journal_root_parent_missing")?
        .join(".creator-agent-log-anchors")
        .join(format!("{}.head.json", hash(identity))))
}
pub struct Lock {
    path: PathBuf,
    token: String,
    verified_release: bool,
    retry_worker_release: bool,
}
impl Lock {
    /// Uses the existing TypeScript lock's exclusive name and token shape. Unknown owners stay busy.
    pub fn take(path: PathBuf) -> Result<Self> {
        Self::take_with(path, publish_lock)
    }

    pub fn take_for_append(path: PathBuf) -> Result<Self> {
        #[cfg(windows)]
        return Self::take_with(path, publish_append_lock);
        #[cfg(not(windows))]
        Self::take(path)
    }

    fn take_with(path: PathBuf, publish: fn(&Path, &[u8]) -> Result<()>) -> Result<Self> {
        let now = chrono::Utc::now().timestamp_millis();
        let generation = match crate::identity::observe(std::process::id()) {
            crate::identity::Process::Live(Some(g)) => g,
            _ => String::new(),
        };
        let token = format!("{}:{now}:{}:{generation}", std::process::id(), uuid());
        let token_bytes = format!("{token}\n");
        if let Err(error) = publish(&path, token_bytes.as_bytes()) {
            let previous = read(&path).map_err(|_| error.clone())?;
            let old = String::from_utf8_lossy(&previous);
            let fields: Vec<_> = old.trim().split(':').collect();
            let dead = fields
                .first()
                .and_then(|s| s.parse::<u32>().ok())
                .filter(|p| *p > 0)
                .is_some_and(|pid| match crate::identity::observe(pid) {
                    crate::identity::Process::Dead => true,
                    crate::identity::Process::Live(Some(observed)) => {
                        fields.get(3).is_some_and(|saved| {
                            saved.len() == 64
                                && saved.bytes().all(|b| b.is_ascii_hexdigit())
                                && *saved != observed
                        })
                    }
                    _ => false,
                });
            let empty_abandoned = old.trim().is_empty()
                && fs::metadata(&path)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| std::time::SystemTime::now().duration_since(t).ok())
                    .is_some_and(|age| age >= std::time::Duration::from_secs(5));
            if !dead && !empty_abandoned {
                return Err("journal_lock_held".into());
            }
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or("journal_lock_path_invalid")?;
            if name.split(".abandoned-").count() > 2 {
                return Err("journal_lock_held".into());
            }
            // Cooperates with TypeScript's abandoned-token claim. Every remover
            // must hold this exact claim while it rechecks and removes the old name.
            let claim_path =
                path.with_file_name(format!("{name}.abandoned-{}", &hash(old.trim())[..16]));
            let _claim = Self::take_with(claim_path, publish)?;
            if read(&path)? != previous {
                return Err("journal_lock_held".into());
            }
            remove(&path)?;
            publish(&path, token_bytes.as_bytes())
                .map_err(|_| "journal_lock_held".to_owned())?;
        }
        Ok(Self { path, token, verified_release: false, retry_worker_release: false })
    }

    pub(crate) fn for_worker(mut self) -> Self {
        self.retry_worker_release = true;
        self
    }

    /// Finish durable maintenance while this token still owns the lock. After
    /// the callback, releasing the verified lock only unlinks its name.
    pub fn finish_with(mut self, finish: impl FnOnce() -> Result<()>) -> Result<()> {
        let bytes = read(&self.path)?;
        if String::from_utf8_lossy(&bytes).trim() != self.token {
            return Err("journal_lock_ownership_changed".into());
        }
        let result = finish();
        self.verified_release=true;
        remove(&self.path)?;
        self.token.clear();
        result
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        if self.token.is_empty() { return; }
        if self.verified_release {
            // The verified name was still owned when the unlink failed.
            let _=remove(&self.path);
            return;
        }
        let mut pauses = [10, 30, 80].into_iter();
        loop {
            if let Ok(bytes) = read(&self.path) {
                if String::from_utf8_lossy(&bytes).trim() != self.token {
                    return;
                }
                if remove(&self.path).is_ok() {
                    return;
                }
            }
            if !self.retry_worker_release {
                return;
            }
            let Some(ms) = pauses.next() else { return };
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }
    }
}
