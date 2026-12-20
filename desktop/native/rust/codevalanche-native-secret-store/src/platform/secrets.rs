//! OS selection for the shared native custody backend. Windows remains DPAPI.
use codevalanche_account_credential_authority::platform_secrets::NativeSecretCustody;
use std::path::Path;

/// A persistent POSIX lock inode serializes a store transaction across threads
/// and app processes. Never unlink the lock on release: replacing its inode
/// would let a third writer bypass a waiter holding the previous inode.
pub struct StoreWriteGuard {
    #[cfg(unix)]
    _file: std::fs::File,
}

pub fn lock_store_write(directory: &Path) -> std::io::Result<StoreWriteGuard> {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

        let path = directory.join(".secrets-write.lock");
        let file = codevalanche_fs_journal::atomic::open_with_options(&path, |options| {
            options
                .read(true)
                .write(true)
                .create(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
        })?;
        let verify = |metadata: &std::fs::Metadata| {
            metadata.is_file()
                && metadata.nlink() == 1
                // SAFETY: getuid has no preconditions and cannot fail.
                && metadata.uid() == unsafe { libc::getuid() }
        };
        if !verify(&file.metadata()?) {
            return Err(std::io::Error::other("secret_store_lock_invalid"));
        }
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        loop {
            // SAFETY: file owns this open regular-file descriptor throughout
            // the blocking advisory flock. Closing it releases the lock.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } == 0 {
                break;
            }
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
        // A lock acquired on a removed/replaced inode cannot serialize writers
        // opening the current path. Verify identity after acquiring, and fail
        // closed for links, ownership or permission changes.
        let observed = file.metadata()?;
        let named = std::fs::symlink_metadata(&path)?;
        if !verify(&observed)
            || !verify(&named)
            || observed.mode() & 0o777 != 0o600
            || observed.dev() != named.dev()
            || observed.ino() != named.ino()
        {
            return Err(std::io::Error::other("secret_store_lock_invalid"));
        }
        Ok(StoreWriteGuard { _file: file })
    }
    #[cfg(not(unix))]
    {
        let _ = directory;
        Ok(StoreWriteGuard {})
    }
}

pub fn open_native(profile: &Path, create: bool) -> Option<Result<NativeSecretCustody, String>> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        Some(NativeSecretCustody::open(profile, create))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (profile, create);
        None
    }
}
