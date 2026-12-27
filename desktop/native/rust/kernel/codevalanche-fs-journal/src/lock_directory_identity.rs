//! How a directory lock recognises the very folder it created, and moves a folder aside (split out
//! of `lock.rs`, by move only).
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::{FsError, FsErrorCode, FsResult};

pub(super) use system::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct DirectoryIdentity {
    primary: u64,
    secondary: u64,
}

#[cfg(windows)]
mod system {
    use super::DirectoryIdentity;
    use std::{fs::File, io, path::Path};

    /// The volume and the file number, which only an open handle tells. The creation time does not
    /// tell two folders apart: Windows gives a name made again within seconds the time of the old one.
    pub(in crate::lock) fn identity_of(folder: &File) -> io::Result<DirectoryIdentity> {
        use cap_fs_ext::MetadataExt as _;
        let metadata = cap_std::fs::Metadata::from_file(folder)?;
        Ok(DirectoryIdentity { primary: metadata.dev(), secondary: metadata.ino() })
    }

    /// The identity of what is at `path` now, a link itself and not what it leads to.
    pub(in crate::lock) fn identity_at(path: &Path) -> io::Result<DirectoryIdentity> {
        identity_of(&look_at(path)?)
    }

    /// Opens only to look: whoever renames or removes the folder meanwhile is not held up.
    fn look_at(path: &Path) -> io::Result<File> {
        use std::os::windows::fs::OpenOptionsExt as _;
        const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
        const SHARE_READ_WRITE_DELETE: u32 = 0x0000_0007;
        const BACKUP_SEMANTICS_AND_OPEN_REPARSE_POINT: u32 = 0x0220_0000;
        std::fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(SHARE_READ_WRITE_DELETE)
            .custom_flags(BACKUP_SEMANTICS_AND_OPEN_REPARSE_POINT)
            .open(path)
    }

    /// A folder followed through its own rename. A FAT disk gives a folder another number with a
    /// longer name, so the folder itself is kept open and asked again after the rename. Dropped
    /// before the folder is removed: the name of a removed folder stays while it is open.
    pub(in crate::lock) struct Followed {
        pub(in crate::lock) identity: DirectoryIdentity,
        folder: File,
    }

    impl Followed {
        pub(in crate::lock) fn at(path: &Path) -> io::Result<Self> {
            let folder = look_at(path)?;
            Ok(Self { identity: identity_of(&folder)?, folder })
        }
        /// Whether what is at `path`, beside the name it had, is this folder. A rename stays on its
        /// volume, so the number tells it.
        pub(in crate::lock) fn is_at(&self, path: &Path) -> io::Result<bool> {
            Ok(identity_of(&self.folder)?.secondary == identity_at(path)?.secondary)
        }
    }
}

#[cfg(not(windows))]
mod system {
    use super::DirectoryIdentity;
    use std::{fs::{File, Metadata}, io, path::Path};

    #[cfg(unix)]
    pub(in crate::lock) fn directory_identity(metadata: &Metadata) -> DirectoryIdentity {
        use std::os::unix::fs::MetadataExt as _;
        DirectoryIdentity { primary: metadata.dev(), secondary: metadata.ino() }
    }

    #[cfg(not(unix))]
    pub(in crate::lock) fn directory_identity(metadata: &Metadata) -> DirectoryIdentity {
        DirectoryIdentity {
            primary: metadata.len(),
            secondary: metadata
                .created()
                .ok()
                .and_then(crate::meta::system_time_to_millis)
                .and_then(|value| u64::try_from(value).ok())
                .unwrap_or(0),
        }
    }

    pub(in crate::lock) fn identity_of(folder: &File) -> io::Result<DirectoryIdentity> {
        Ok(directory_identity(&folder.metadata()?))
    }

    /// The identity of what is at `path` now, a link itself and not what it leads to.
    pub(in crate::lock) fn identity_at(path: &Path) -> io::Result<DirectoryIdentity> {
        std::fs::symlink_metadata(path).map(|metadata| directory_identity(&metadata))
    }

    /// A folder followed through its own rename, which keeps its number here.
    pub(in crate::lock) struct Followed {
        pub(in crate::lock) identity: DirectoryIdentity,
    }

    impl Followed {
        pub(in crate::lock) fn at(path: &Path) -> io::Result<Self> {
            Ok(Self { identity: identity_at(path)? })
        }
        pub(in crate::lock) fn is_at(&self, path: &Path) -> io::Result<bool> {
            Ok(self.identity == identity_at(path)?)
        }
    }
}

static DIRECTORY_SIDELINE_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// A name of this process' own beside the lock, to move it to.
pub(super) fn directory_sideline(path: &Path, action: &str) -> PathBuf {
    let sequence = DIRECTORY_SIDELINE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{action}-{}-{sequence}", std::process::id()));
    path.with_file_name(name)
}

/// Puts back a folder that turned out to be someone else's, unless the name is taken again.
pub(super) fn restore_directory(aside: &Path, path: &Path) {
    if !path.exists() {
        let _ = crate::atomic::move_entry(aside, path);
    }
}

/// Refuses a permanent share-lease namespace, which is never a stale lock. `false`: the folder that
/// was `judged` is no longer at `lock_path`; Windows denies every look into one that is being removed.
pub(super) fn judges_no_permanent_namespace(lock_path: &Path, judged: DirectoryIdentity) -> FsResult<bool> {
    let refused = |detail| FsError::new(FsErrorCode::LockBroken, detail).with_path(lock_path);
    match std::fs::symlink_metadata(lock_path.join(super::PERMANENT_SHARE_LEASE_PROTOCOL_FILE)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(true),
        Ok(_) => Err(refused("permanent share-lease namespace is not a stale directory lock")),
        Err(_) if identity_at(lock_path).ok() != Some(judged) => Ok(false),
        Err(error) => Err(refused("permanent share-lease namespace marker could not be inspected").with_os(&error)),
    }
}
