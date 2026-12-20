//! Locking verified files by identity so they cannot be swapped between check and use.

use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct FileIdentity {
    pub(super) first: u64,
    pub(super) second: u64,
    pub(super) size: u64,
    pub(super) link_count: u64,
    pub(super) attributes: u32,
}

impl FileIdentity {
    /// A FILE is its exact bytes: volume, index, size, link count and
    /// attributes must all hold (the lock also rehashes the content).
    ///
    /// A DIRECTORY is only WHICH directory: same volume, same file index, still
    /// a directory and still not a reparse point. Its reported size is the size
    /// of its entry index, which moves whenever an entry is added or removed.
    /// Measured 2026-09-23: a fixture directory went from size 0 to 4096 when
    /// two entries were added, so comparing that size would refuse a directory
    /// whose contents legitimately change.
    pub(super) fn same_object(&self, other: &FileIdentity, is_directory: bool) -> bool {
        const KIND_ATTRIBUTES: u32 = 0x0000_0010 | 0x0000_0400; // DIRECTORY | REPARSE_POINT
        if is_directory {
            self.first == other.first
                && self.second == other.second
                && self.attributes & KIND_ATTRIBUTES == other.attributes & KIND_ATTRIBUTES
        } else {
            self == other
        }
    }
}

#[derive(Debug)]
pub(super) struct LockedFile {
    path: PathBuf,
    file: fs::File,
    pub(super) identity: FileIdentity,
    pub(super) sha256: Option<String>,
    is_directory: bool,
}

#[derive(Debug)]
pub(super) struct VerifiedFileLocks {
    pub(super) files: Vec<LockedFile>,
}

impl VerifiedFileLocks {
    pub(super) fn revalidate(&self) -> Result<(), String> {
        for locked in &self.files {
            let handle_identity = file_identity(&locked.file)
                .map_err(|_| "cli_update_file_identity_changed".to_string())?;
            let path_file = open_identity_lock(&locked.path, locked.is_directory)
                .map_err(|_| "cli_update_file_identity_changed".to_string())?;
            let path_identity = file_identity(&path_file)
                .map_err(|_| "cli_update_file_identity_changed".to_string())?;
            if !locked
                .identity
                .same_object(&handle_identity, locked.is_directory)
                || !locked
                    .identity
                    .same_object(&path_identity, locked.is_directory)
            {
                return Err("cli_update_file_identity_changed".to_string());
            }
            if let Some(expected_sha256) = &locked.sha256 {
                let mut reader = locked
                    .file
                    .try_clone()
                    .map_err(|_| "cli_update_file_identity_changed".to_string())?;
                reader
                    .seek(SeekFrom::Start(0))
                    .map_err(|_| "cli_update_file_identity_changed".to_string())?;
                if sha256_reader(&mut reader)? != *expected_sha256 {
                    return Err("cli_update_file_identity_changed".to_string());
                }
            }
        }
        Ok(())
    }
}

pub(super) fn lock_verified_files(paths: &[PathBuf]) -> Result<VerifiedFileLocks, String> {
    ensure_identity_handle_budget(paths.len())?;
    let mut files = Vec::with_capacity(paths.len());
    let mut seen = BTreeSet::new();
    for path in paths {
        let key = if cfg!(windows) {
            normalize_windows_path(path)
        } else {
            path.to_string_lossy().into_owned()
        };
        if !seen.insert(key) {
            continue;
        }
        let entry = fs::symlink_metadata(path)
            .map_err(|_| "cli_update_file_identity_unavailable".to_string())?;
        if (!entry.is_file() && !entry.is_dir()) || entry.file_type().is_symlink() {
            return Err("cli_update_file_identity_untrusted".to_string());
        }
        let is_directory = entry.is_dir();
        let file = open_identity_lock(path, is_directory)?;
        let identity = file_identity(&file)?;
        if cfg!(windows)
            && (identity.attributes & 0x0000_0400 != 0
                || (!is_directory && identity.link_count != 1))
        {
            return Err("cli_update_file_identity_untrusted".to_string());
        }
        let sha256 = if is_directory {
            None
        } else {
            let mut reader = file
                .try_clone()
                .map_err(|_| "cli_update_file_identity_unavailable".to_string())?;
            reader
                .seek(SeekFrom::Start(0))
                .map_err(|_| "cli_update_file_identity_unavailable".to_string())?;
            Some(sha256_reader(&mut reader)?)
        };
        files.push(LockedFile {
            path: path.clone(),
            file,
            identity,
            sha256,
            is_directory,
        });
    }
    let locks = VerifiedFileLocks { files };
    locks.revalidate()?;
    Ok(locks)
}

pub(super) fn ensure_identity_handle_budget(count: usize) -> Result<(), String> {
    if count > MAX_WINDOWS_IDENTITY_HANDLES {
        Err("cli_update_identity_handle_cap_exceeded".to_string())
    } else {
        Ok(())
    }
}

/// A FILE lock shares read only: nobody may rewrite, rename or delete the
/// bytes that were verified.
///
/// A DIRECTORY lock pins the directory itself, not its entries. It withholds
/// DELETE sharing, which is what stops the directory from being renamed,
/// replaced or removed between validation and exit. It shares WRITE, because
/// on a directory handle withholding write sharing blocks exactly one thing:
/// any rename or hard link whose TARGET is that directory. It never stopped a
/// file from being created or deleted inside it, so it protected no content,
/// and it made an updater that renames entries inside the directory fail with
/// EBUSY.
#[cfg(windows)]
pub(super) fn open_identity_lock(path: &Path, is_directory: bool) -> Result<fs::File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    let mut options = fs::OpenOptions::new();
    options.read(true).share_mode(if is_directory {
        FILE_SHARE_READ | FILE_SHARE_WRITE
    } else {
        FILE_SHARE_READ
    });
    options.custom_flags(
        FILE_FLAG_OPEN_REPARSE_POINT
            | if is_directory {
                FILE_FLAG_BACKUP_SEMANTICS
            } else {
                0
            },
    );
    options
        .open(path)
        .map_err(|_| "cli_update_file_identity_unavailable".to_string())
}

#[cfg(not(windows))]
pub(super) fn open_identity_lock(path: &Path, _is_directory: bool) -> Result<fs::File, String> {
    fs::File::open(path).map_err(|_| "cli_update_file_identity_unavailable".to_string())
}

#[cfg(windows)]
pub(super) fn file_identity(file: &fs::File) -> Result<FileIdentity, String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::FALSE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandle(
            file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            &mut information,
        )
    };
    if ok == FALSE {
        return Err("cli_update_file_identity_unavailable".to_string());
    }
    Ok(FileIdentity {
        first: u64::from(information.dwVolumeSerialNumber),
        second: (u64::from(information.nFileIndexHigh) << 32)
            | u64::from(information.nFileIndexLow),
        size: (u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow),
        link_count: u64::from(information.nNumberOfLinks),
        attributes: information.dwFileAttributes,
    })
}

#[cfg(unix)]
pub(super) fn file_identity(file: &fs::File) -> Result<FileIdentity, String> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file
        .metadata()
        .map_err(|_| "cli_update_file_identity_unavailable".to_string())?;
    Ok(FileIdentity {
        first: metadata.dev(),
        second: metadata.ino(),
        size: metadata.size(),
        link_count: metadata.nlink(),
        attributes: 0,
    })
}

/// SHA-256 of everything `reader` yields, streamed.
pub(super) fn sha256_reader(reader: &mut impl Read) -> Result<String, String> {
    let mut hasher = codevalanche_sha256::Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|_| "cli_update_file_identity_unavailable".to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(codevalanche_sha256::to_hex(&hasher.finalize()))
}
