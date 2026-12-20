//! Deletion bound to the object a containment check proved (Astra 3 Dec 2026, Z7).
//!
//! `std::fs::remove_file(path)` resolves the name again inside the kernel, so a
//! parent swapped for a junction between the check and the call deletes a file
//! OUTSIDE the granted root. Here the file is opened first (without following a
//! final reparse point), the name is re-verified, the handle is proved to be the
//! object behind the re-verified name, and the delete is issued on that handle.
//! After the open no name lookup decides what is deleted.

use std::fs::File;
use std::path::Path;

/// Opens `path` for deletion only. The final component is never followed.
#[cfg(windows)]
pub fn open_for_delete(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    std::fs::OpenOptions::new()
        .access_mode(DELETE | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(windows))]
pub fn open_for_delete(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc_o_nofollow())
        .open(path)
}

#[cfg(not(windows))]
fn libc_o_nofollow() -> i32 {
    // O_NOFOLLOW: 0o400000 on Linux, 0x100 on the BSDs/macOS.
    if cfg!(target_os = "linux") {
        0o400000
    } else {
        0x100
    }
}

/// Opens `path` only to read which object it names. The final component is never followed.
#[cfg(windows)]
pub fn open_for_identity(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    };
    std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(windows))]
pub fn open_for_identity(path: &Path) -> std::io::Result<File> {
    open_for_delete(path)
}

/// Which object an open handle is: volume and file index on Windows, device
/// and inode elsewhere.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn identity(file: &File) -> std::io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    // SAFETY: plain-old-data out parameter, valid handle borrowed from `file`.
    let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: `file` stays open for the call, and `information` is a live,
    // writable out parameter of exactly the type the API fills.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &raw mut information) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((
        u64::from(information.dwVolumeSerialNumber),
        (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow),
    ))
}

#[cfg(not(windows))]
pub fn identity(file: &File) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok((metadata.dev(), metadata.ino()))
}

/// Deletes the object `file` is open on. The name it was reached by plays no part.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn delete_by_handle(file: &File, _verified_path: &Path) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    const ERROR_INVALID_PARAMETER: u32 = 87;
    const ERROR_NOT_SUPPORTED: u32 = 50;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, FileDispositionInfoEx, SetFileInformationByHandle,
        FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
        FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX,
    };
    let handle = file.as_raw_handle() as _;
    // Same order as std's own remove_file: POSIX semantics (the name disappears
    // now, even with other handles open) and the read-only bit ignored, then the
    // classic disposition on file systems that do not know the extended form.
    let extended = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE
            | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
            | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
    };
    // SAFETY: valid handle; the buffer is the documented struct and its exact size.
    let ok = unsafe {
        SetFileInformationByHandle(
            handle,
            FileDispositionInfoEx,
            (&raw const extended).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    };
    if ok != 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    let code = error.raw_os_error().unwrap_or_default() as u32;
    if code != ERROR_INVALID_PARAMETER && code != ERROR_NOT_SUPPORTED {
        return Err(error);
    }
    let classic = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: as above.
    let ok = unsafe {
        SetFileInformationByHandle(
            handle,
            FileDispositionInfo,
            (&raw const classic).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Unix has no unlink-by-descriptor; the identity proof above is the guard and
/// the delete goes through the re-verified name.
#[cfg(not(windows))]
pub fn delete_by_handle(_file: &File, verified_path: &Path) -> std::io::Result<()> {
    std::fs::remove_file(verified_path)
}
