//! What makes a file or folder on disk the same one as before, per system.
use super::{normalize_comparable, PathIdentity, ResetError};
use std::{fs, io, path::Path};

#[cfg(windows)]
pub(super) fn is_reparse_or_symlink(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_type().is_symlink()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub(super) fn is_reparse_or_symlink(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

#[cfg(windows)]
pub(super) fn platform_identity(
    path: &Path,
    _metadata: &fs::Metadata,
) -> Result<(String, String, String), ResetError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    let wide = path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    // SAFETY: `wide` ends with a zero and outlives the call; the other pointers are null, which this call allows.
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(ResetError::new(
            "path_identity_unavailable",
            io::Error::last_os_error().to_string(),
        ));
    }
    // SAFETY: the structure holds only integers, for which all zeroes is a value.
    let mut info = unsafe { std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>() };
    // SAFETY: `handle` was checked above and `info` is writable for the whole call.
    let result = unsafe { GetFileInformationByHandle(handle, &mut info) };
    // SAFETY: this function opened `handle` and does not use it again.
    unsafe { CloseHandle(handle) };
    if result == 0 {
        return Err(ResetError::new(
            "path_identity_unavailable",
            io::Error::last_os_error().to_string(),
        ));
    }
    const WINDOWS_TO_UNIX_EPOCH_100NS: u64 = 116_444_736_000_000_000;
    let creation_time = (u64::from(info.ftCreationTime.dwHighDateTime) << 32)
        | u64::from(info.ftCreationTime.dwLowDateTime);
    let birthtime_ms = creation_time.saturating_sub(WINDOWS_TO_UNIX_EPOCH_100NS) / 10_000;
    let file_index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((
        info.dwVolumeSerialNumber.to_string(),
        file_index.to_string(),
        birthtime_ms.to_string(),
    ))
}

#[cfg(unix)]
pub(super) fn platform_identity(
    _path: &Path,
    metadata: &fs::Metadata,
) -> Result<(String, String, String), ResetError> {
    use std::os::unix::fs::MetadataExt;
    // ctime changes with directory entries and permissions; it is not identity.
    // Refuse filesystems without creation time rather than weakening replacement detection.
    let birthtime_ms = metadata
        .created()
        .and_then(|created| {
            created
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(io::Error::other)
        })
        .map_err(|error| ResetError::new("path_identity_unavailable", error.to_string()))?
        .as_millis();
    Ok((
        metadata.dev().to_string(),
        metadata.ino().to_string(),
        birthtime_ms.to_string(),
    ))
}

pub fn capture_path_identity(path: impl AsRef<Path>) -> Result<PathIdentity, ResetError> {
    let path = path.as_ref();
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| ResetError::new("path_identity_unavailable", error.to_string()))?;
    if !metadata.is_dir() || is_reparse_or_symlink(&metadata) {
        return Err(ResetError::new(
            "symlink_or_reparse_target",
            "path is not a physical directory",
        ));
    }
    let real_path = fs::canonicalize(path)
        .map_err(|error| ResetError::new("path_identity_unavailable", error.to_string()))?;
    if normalize_comparable(path) != normalize_comparable(&real_path) {
        return Err(ResetError::new(
            "symlink_or_reparse_target",
            "path traverses a symlink or reparse point",
        ));
    }
    let (device, inode, birthtime_ms) = platform_identity(path, &metadata)?;
    Ok(PathIdentity {
        schema_version: 1,
        real_path,
        device,
        inode,
        birthtime_ms,
    })
}

pub(super) fn identities_equal(left: &PathIdentity, right: &PathIdentity) -> bool {
    left.schema_version == 1
        && right.schema_version == 1
        && normalize_comparable(&left.real_path) == normalize_comparable(&right.real_path)
        && left.device == right.device
        && left.inode == right.inode
        && left.birthtime_ms == right.birthtime_ms
}
