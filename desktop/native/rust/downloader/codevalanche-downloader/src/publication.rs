//! Atomic publication without overwriting an artifact another writer published.
//!
//! std::fs::rename replaces an existing file on the supported platforms. The
//! native no-replace operations perform the destination check and rename as one
//! filesystem operation, with no extra hard-link name left for a later transfer
//! to mutate. Unsupported kernels/filesystems return an error without falling
//! back to a replacing rename or a non-atomic copy.

use std::io;
use std::path::Path;


/// Open the final component itself, so a path substitution cannot make the
/// handle checks below inspect the target of a symlink or Windows reparse point.
pub(super) fn configure_staging_open(options: &mut std::fs::OpenOptions) {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        const O_NOFOLLOW: i32 = 0x0002_0000;
        options.custom_flags(O_NOFOLLOW);
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        const O_NOFOLLOW: i32 = 0x0000_0100;
        options.custom_flags(O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let _ = options;
}

#[cfg(unix)]
pub(super) fn ensure_single_link(file: &std::fs::File) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    if file.metadata()?.nlink() == 1 {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "staging file has multiple or no links",
        ))
    }
}

#[cfg(windows)]
pub(super) fn ensure_single_link(file: &std::fs::File) -> io::Result<()> {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    // Win32 BY_HANDLE_FILE_INFORMATION: FILETIME is two DWORDs; all fields
    // have DWORD alignment, including the link count returned by this call.
    #[repr(C)]
    #[derive(Default)]
    struct FileInformation {
        attributes: u32,
        creation_time: [u32; 2],
        last_access_time: [u32; 2],
        last_write_time: [u32; 2],
        volume_serial: u32,
        size_high: u32,
        size_low: u32,
        number_of_links: u32,
        index_high: u32,
        index_low: u32,
    }
    const _: () = {
        assert!(std::mem::size_of::<FileInformation>() == 52);
        assert!(std::mem::align_of::<FileInformation>() == 4);
        assert!(std::mem::offset_of!(FileInformation, number_of_links) == 40);
    };
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(handle: *mut c_void, info: *mut FileInformation) -> i32;
    }
    let mut info = FileInformation::default();
    // SAFETY: file owns a valid live handle throughout the synchronous call.
    // info is writable and uses the C layout of BY_HANDLE_FILE_INFORMATION;
    // the API retains neither pointer nor handle and does not close the handle.
    let result = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.number_of_links == 1 {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "staging file has multiple or no links",
        ))
    }
}

#[cfg(not(any(unix, windows)))]
pub(super) fn ensure_single_link(_file: &std::fs::File) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "staging link count is unavailable",
    ))
}

/// One atomic no-replace rename on every platform, write-through on Windows: the canonical
/// door in `codevalanche_fs_journal::atomic` (execution 36).
pub(super) fn rename_no_replace(source: &Path, destination: &Path) -> io::Result<()> {
    codevalanche_fs_journal::atomic::move_entry_no_replace(source, destination)
}
