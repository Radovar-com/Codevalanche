//! The filesystem primitives of the configured-connection stores, with the
//! checks Node's stores make: no link, a real directory (its realpath is its
//! own path), one hard link, and the same file before and after a read.
use super::ojson::{self, J};
use codevalanche_fs_atomic::process_start;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

/// What `lstatSync(path, { bigint: true })` told the stores.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stat {
    pub dev: u64,
    pub ino: u64,
    pub nlink: u64,
    pub size: u64,
    pub mtime_ms: i128,
    pub file: bool,
    pub dir: bool,
    pub link: bool,
}

#[cfg(unix)]
fn stat_of(metadata: &fs::Metadata) -> Stat {
    use std::os::unix::fs::MetadataExt;
    Stat {
        dev: metadata.dev(),
        ino: metadata.ino(),
        nlink: metadata.nlink(),
        size: metadata.len(),
        mtime_ms: i128::from(metadata.mtime()) * 1000 + i128::from(metadata.mtime_nsec()) / 1_000_000,
        file: metadata.is_file(),
        dir: metadata.is_dir(),
        link: metadata.file_type().is_symlink(),
    }
}

#[cfg(windows)]
fn handle_info(file: &File) -> std::io::Result<windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
    let mut information = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: The File owns a live handle; the call fills one sized record.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), information.as_mut_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: The call above succeeded and initialised the record.
    let information = unsafe { information.assume_init() };
    Ok(information)
}

/// A tree walk only needs the kind and link count. Read them from one
/// no-follow handle, without an extra path lookup for size and timestamps.
#[cfg(windows)]
pub(crate) fn single_entry_is_directory(path: &Path) -> std::io::Result<bool> {
    use windows_sys::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT};
    let info = handle_info(&open_for_stat(path)?)?;
    let dir = info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || (!dir && info.nNumberOfLinks != 1) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(dir)
}

#[cfg(unix)]
pub(crate) fn single_entry_is_directory(path: &Path) -> std::io::Result<bool> {
    let stat = lstat(path)?;
    if stat.link || (stat.file && stat.nlink != 1) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(stat.dir)
}

#[cfg(windows)]
fn stat_of_handle(file: &File, metadata: &fs::Metadata) -> std::io::Result<Stat> {
    let information = handle_info(file)?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i128);
    Ok(Stat {
        dev: u64::from(information.dwVolumeSerialNumber),
        ino: (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow),
        nlink: u64::from(information.nNumberOfLinks),
        size: metadata.len(),
        mtime_ms: modified,
        file: metadata.is_file(),
        dir: metadata.is_dir(),
        link: metadata.file_type().is_symlink() || information.dwFileAttributes & 0x400 != 0,
    })
}

#[cfg(windows)]
fn open_for_stat(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
        .custom_flags(0x0200_0000 | 0x0020_0000)
        .open(path)
}

pub fn lstat(path: &Path) -> std::io::Result<Stat> {
    #[cfg(unix)]
    {
        fs::symlink_metadata(path).map(|m| stat_of(&m))
    }
    #[cfg(windows)]
    {
        let metadata = fs::symlink_metadata(path)?;
        let file = open_for_stat(path)?;
        stat_of_handle(&file, &metadata)
    }
}

/// Obtain type, reparse bit and link count from one no-follow handle.
/// Used when the original path can already refer to a different file.
#[cfg(windows)]
pub(crate) fn entry_handle_stat(path: &Path) -> std::io::Result<Stat> {
    fstat(&open_for_stat(path)?)
}

pub fn fstat(file: &File) -> std::io::Result<Stat> {
    let metadata = file.metadata()?;
    #[cfg(unix)]
    {
        Ok(stat_of(&metadata))
    }
    #[cfg(windows)]
    {
        stat_of_handle(file, &metadata)
    }
}

/// `path.resolve` of an absolute path: no `.`, no `..`, no doubled separators.
pub fn resolve(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if out.parent().is_some() {
                    out.pop();
                }
            }
            Component::Normal(name) => out.push(name),
        }
    }
    out
}

/// `path.join(base, name)`: the normalised path.
pub fn join(base: &Path, name: &str) -> PathBuf {
    resolve(&base.join(name))
}

fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
    } else {
        left == right
    }
}

pub(crate) fn realpath(path: &Path) -> std::io::Result<PathBuf> {
    let real = fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        let text = real.to_string_lossy().into_owned();
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return Ok(PathBuf::from(rest));
            }
        }
    }
    Ok(real)
}

/// A directory that is not a link and whose realpath is its own path.
pub fn real_directory(directory: &Path) -> bool {
    let Ok(stat) = lstat(directory) else { return false };
    stat.dir && !stat.link && realpath(directory).is_ok_and(|real| same_path(&real, &resolve(directory)))
}

/// `lstat` found nothing at all (`ENOENT`); any other failure is an error.
pub fn exists(path: &Path) -> Result<bool, ()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(()),
    }
}

pub fn open_nofollow(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    options.open(path)
}

/// The JSON of a single-link regular file no larger than `max` bytes, read from
/// the descriptor it was opened as and unchanged since it was first looked at.
pub fn read_json_file(path: &Path, max: u64) -> Result<J, ()> {
    let before = lstat(path).map_err(|_| ())?;
    if !before.file || before.link || before.nlink != 1 || before.size > max {
        return Err(());
    }
    let mut file = open_nofollow(path).map_err(|_| ())?;
    let opened = fstat(&file).map_err(|_| ())?;
    if opened.dev != before.dev || opened.ino != before.ino || opened.nlink != 1 {
        return Err(());
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|_| ())?;
    let value = ojson::parse_wtf(&String::from_utf8_lossy(&bytes)).ok_or(())?;
    let after = lstat(path).map_err(|_| ())?;
    if after.dev != opened.dev || after.ino != opened.ino || after.nlink != 1 {
        return Err(());
    }
    Ok(value)
}

/// `openSync(path, "wx", 0o600)`.
pub fn create_exclusive(path: &Path) -> std::io::Result<File> {
    codevalanche_fs_atomic::atomic::create_new_private_handle(path)
}

/// `writeExclusive`: the bytes, flushed, in a file nobody else created.
pub fn write_exclusive(path: &Path, bytes: &[u8]) -> Result<(), ()> {
    let mut file = create_exclusive(path).map_err(|_| ())?;
    file.write_all(bytes).map_err(|_| ())?;
    file.sync_all().map_err(|_| ())
}

/// `ensureCodevalancheDesktopPrivateDirectory`.
pub fn ensure_private_directory(directory: &Path) -> Result<PathBuf, ()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(directory).map_err(|_| ())?;
    let before = lstat(directory).map_err(|_| ())?;
    if !before.dir || before.link {
        return Err(());
    }
    let canonical = realpath(directory).map_err(|_| ())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&canonical, fs::Permissions::from_mode(0o700)).map_err(|_| ())?;
    }
    #[cfg(windows)]
    codevalanche_claude_permission_bridge::harden_private_directory(&canonical).map_err(|_| ())?;
    let after = lstat(directory).map_err(|_| ())?;
    if !after.dir || after.link || after.dev != before.dev || after.ino != before.ino {
        return Err(());
    }
    Ok(canonical)
}

pub fn now_ms() -> i128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i128)
}

/// `process.kill(pid, 0)` found a process, or failed for a reason other than
/// "no such process".
pub fn pid_alive(pid: f64) -> bool {
    if pid == f64::from(std::process::id()) {
        return true;
    }
    if pid > f64::from(i32::MAX) {
        return true;
    }
    #[cfg(unix)]
    {
        // SAFETY: Signal 0 only checks that the process exists.
        let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
        result == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER},
            System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        };
        // SAFETY: Plain handle calls; the handle is closed before returning.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
            if handle.is_null() {
                return GetLastError() != ERROR_INVALID_PARAMETER;
            }
            let mut code = 0u32;
            let known = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            known == 0 || code == 259
        }
    }
}

/// Whether the holder that this token names may still run.
///
/// `pid:time:uuid:fingerprint`, the token of the app's other locks. The number alone does not tell:
/// after a crash the system gives it to another program, and that one kept the lock for good.
fn holder_may_run(token: &str, pid: f64) -> bool {
    if !pid_alive(pid) {
        return false;
    }
    // A number that no process can have proves nothing.
    let Ok(pid) = u32::try_from(pid as u64) else { return true };
    let mut fields = token.split(':').skip(1);
    let written = fields.next().and_then(|time| time.parse::<i64>().ok());
    let saved = fields.nth(1).filter(|saved| saved.len() == 64 && saved.bytes().all(|b| b.is_ascii_hexdigit()));
    if saved.is_none() && written.is_none_or(|time| now_ms() - i128::from(time) < UNNAMED_HOLDER_DONE_MS) {
        // An older version's token, or one that says nothing: a running process keeps it.
        return true;
    }
    process_start::may_have_written(pid, saved, written.unwrap_or(i64::MAX))
}

/// These locks are held for a moment. An older version's token does not say which process wrote it,
/// only when: the clock is asked about it once a live holder is long done, so that a clock that has
/// just been moved takes nobody's lock.
const UNNAMED_HOLDER_DONE_MS: i128 = 600_000;

/// An ownerless lock (written before owners were recorded) older than this has no live holder.
const OWNERLESS_LOCK_ABANDONED_MS: i128 = 30_000;
const ABANDONED_CLAIM: &str = ".abandoned-";

/// `removeAbandonedLock`: only the exact file judged abandoned.
///
/// Reading a token and deleting by name are two steps: another contender could take the lock over
/// in between, and this one would then remove a live lock. So the remover first wins an ordinary
/// lock named after the abandoned token, as the app's other locks do (`codevalancheFileLock.ts`).
fn remove_abandoned_lock(path: &Path) -> bool {
    let attempt = || -> Option<bool> {
        let seen = lstat(path).ok()?;
        if !seen.file || seen.nlink != 1 {
            return Some(false);
        }
        let bytes = fs::read(path).ok()?;
        // Its holder runs, whatever its number says here (another container has its own numbers).
        if cfg!(unix) && codevalanche_fs_atomic::lock::is_held(&File::open(path).ok()?) {
            return Some(false);
        }
        let text = String::from_utf8_lossy(&bytes);
        let token = crate::trim_ecma(&text);
        let pid = crate::wire::number(token.split(':').next().unwrap_or(""));
        if pid.is_finite() && pid.fract() == 0.0 && pid > 0.0 {
            if holder_may_run(token, pid) {
                return Some(false);
            }
        } else if now_ms() - seen.mtime_ms <= OWNERLESS_LOCK_ABANDONED_MS {
            return Some(false);
        }
        let name = path.file_name()?.to_str()?;
        // A claim on an abandoned claim is allowed; deeper nesting stays busy.
        if name.split(ABANDONED_CLAIM).count() > 2 {
            return Some(false);
        }
        let judged = format!("{:x}", Sha256::digest(token.as_bytes()));
        let claim_path = path.with_file_name(format!("{name}{ABANDONED_CLAIM}{}", &judged[..16]));
        let claim = open_owned_lock(&claim_path).ok()?;
        let claimed = fstat(&claim).ok()?;
        // Looked at again now that no other remover can act: a lock taken meanwhile stays, one that
        // its holder has not written yet included.
        let same = lstat(path).is_ok_and(|now| now == seen) && fs::read(path).is_ok_and(|now| now == bytes);
        let removed = same && fs::remove_file(path).is_ok();
        drop(claim);
        remove_if_owned(&claim_path, &claimed);
        Some(removed)
    };
    attempt().unwrap_or(false)
}

/// `openOwnedLock`: an exclusive create of a lock that names its holder. Only
/// an abandoned one is taken over, and only once.
pub fn open_owned_lock(path: &Path) -> Result<File, &'static str> {
    open_lock_with_token(path).map(|(file, _)| file)
}

fn open_lock_with_token(path: &Path) -> Result<(File, String), &'static str> {
    let own = process_start::own_fingerprint().unwrap_or_default();
    let token = format!("{}:{}:{}:{own}\n", std::process::id(), now_ms(), uuid::Uuid::new_v4());
    for attempt in 0.. {
        match create_exclusive(path) {
            Ok(mut file) => {
                codevalanche_fs_atomic::lock::say_held(&file);
                let _ = file.write_all(token.as_bytes());
                return Ok((file, token));
            }
            Err(error) => {
                if attempt > 0 || error.kind() != std::io::ErrorKind::AlreadyExists || !remove_abandoned_lock(path) {
                    return Err("managed_configuration_pending");
                }
            }
        }
    }
    Err("managed_configuration_pending")
}

/// A completed source fence may retry its own failed unlink. A matching
/// process alone, even this process, never proves release.
#[cfg(feature = "local-ai")]
pub(super) struct SourceProof {
    owned: Stat,
    token: String,
}

#[cfg(feature = "local-ai")]
pub(super) fn open_source_lock(path: &Path) -> Result<(File, SourceProof), &'static str> {
    let (file, token) = open_lock_with_token(path)?;
    let owned = fstat(&file).map_err(|_| "managed_configuration_unavailable")?;
    Ok((file, SourceProof { owned, token }))
}

#[cfg(feature = "local-ai")]
impl SourceProof {
    /// An absent or different file ends this proof. A subsequent acquisition
    /// still has to win the ordinary exclusive create.
    pub(super) fn remove(&self, path: &Path) -> std::io::Result<()> {
        let same = |s: Stat| s.file && !s.link && s.nlink == 1
            && s.dev == self.owned.dev && s.ino == self.owned.ino;
        let before = match lstat(path) {
            Ok(stat) => stat,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        if !same(before) || before.size != self.token.len() as u64 {
            return Ok(());
        }
        let mut bytes = vec![0; self.token.len()];
        let mut file = open_nofollow(path)?;
        if !same(fstat(&file)?) {
            return Ok(());
        }
        file.read_exact(&mut bytes)?;
        if bytes.as_slice() == self.token.as_bytes() && lstat(path)? == before {
            fs::remove_file(path)?;
        }
        Ok(())
    }
}

/// Drop the lock file only if it is still the one this holder created.
pub fn remove_if_owned(path: &Path, owned: &Stat) {
    if let Ok(current) = lstat(path) {
        if current.dev == owned.dev && current.ino == owned.ino && current.nlink == 1 {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(test)]
#[path = "owned_lock_tests.rs"]
mod owned_lock_tests;
