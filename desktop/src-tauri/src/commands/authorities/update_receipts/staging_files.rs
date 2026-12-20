//! Opening the staging directory, its single-link files and the cross-process audit lock without following links.

use super::*;

fn is_directory_without_reparse(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.file_type().is_dir() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            == 0
    }
    #[cfg(not(windows))]
    {
        true
    }
}

pub(super) fn is_regular_single_link_handle(file: &File) -> bool {
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.file_type().is_file() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle as _;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
        };
        let mut information = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        // SAFETY: `file` owns a live handle and `information` is writable for
        // the duration of this call.
        let read = unsafe {
            GetFileInformationByHandle(
                file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
                information.as_mut_ptr(),
            )
        };
        if read == 0 {
            return false;
        }
        // SAFETY: a successful API call initialized the complete structure.
        let information = unsafe { information.assume_init() };
        information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && information.nNumberOfLinks == 1
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        metadata.nlink() == 1
    }
    #[cfg(not(any(windows, unix)))]
    {
        true
    }
}

pub(super) fn ensure_plain_staging_directory(
    user_data_path: &Path,
) -> Result<PathBuf, &'static str> {
    let staging = user_data_path.join(STAGING_DIR);
    match fs::symlink_metadata(&staging) {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(&staging).map_err(|_| "update_audit_unwritable")?;
        }
        Err(_) => return Err("update_audit_unwritable"),
    }
    is_directory_without_reparse(&staging)
        .then_some(staging)
        .ok_or("update_audit_unwritable")
}

pub(super) fn open_single_link_file(
    path: &Path,
    create: bool,
    exclusive: bool,
) -> io::Result<File> {
    // Built per platform then opened once, so no arm needs an early return and
    // the flags stay visible side by side.
    #[cfg(windows)]
    let options = {
        use std::os::windows::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create(create)
            .truncate(false)
            .share_mode(if exclusive { 0 } else { FILE_SHARE_READ })
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        options
    };
    #[cfg(unix)]
    let options = {
        use std::os::unix::fs::OpenOptionsExt as _;
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create(create)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW);
        let _ = exclusive;
        options
    };
    #[cfg(not(any(windows, unix)))]
    let options = {
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create(create)
            .truncate(false);
        let _ = exclusive;
        options
    };
    options.open(path)
}

pub(super) struct CrossProcessAuditLock {
    _file: File,
}

pub(super) fn acquire_cross_process_audit_lock(
    user_data_path: &Path,
) -> Result<CrossProcessAuditLock, &'static str> {
    let staging = ensure_plain_staging_directory(user_data_path)?;
    let path = staging.join(AUDIT_LOCK_NAME);
    #[cfg(windows)]
    let file = {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            match open_single_link_file(&path, true, true) {
                Ok(file) => break file,
                Err(error)
                    if matches!(error.raw_os_error(), Some(32 | 33))
                        && std::time::Instant::now() < deadline =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                Err(_) => return Err("update_audit_unwritable"),
            }
        }
    };
    #[cfg(unix)]
    let file = {
        use std::os::unix::io::AsRawFd as _;
        let file =
            open_single_link_file(&path, true, true).map_err(|_| "update_audit_unwritable")?;
        loop {
            // SAFETY: `file` owns this descriptor and keeps it live through the
            // complete audit transaction.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } == 0 {
                break;
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err("update_audit_unwritable");
            }
        }
        file
    };
    #[cfg(not(any(windows, unix)))]
    let file = open_single_link_file(&path, true, true).map_err(|_| "update_audit_unwritable")?;
    if !is_regular_single_link_handle(&file) {
        return Err("update_audit_unwritable");
    }
    Ok(CrossProcessAuditLock { _file: file })
}
