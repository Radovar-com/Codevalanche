//! Physical file checks shared by the runtime pack and CLI owners.
use std::{fs, path::Path};
#[cfg(not(windows))]
use std::time::UNIX_EPOCH;

mod vendor_launch;
#[path = "../../codevalanche-ai-connections/src/accounts/process.rs"]
mod process;
pub use process::{command_in, NativeExecutable};

pub fn plain_path(path: &Path) -> bool {
    path.is_absolute()
        && path.ancestors().all(|p| match fs::symlink_metadata(p) {
            Ok(m) => {
                if codevalanche_platform::paths::is_reparse(&m) {
                    return false;
                }
                !m.file_type().is_symlink()
            }
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        })
}

pub fn fingerprint(path: &Path) -> Option<String> {
    if !plain_path(path) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let m = file.metadata().ok()?;
    if !m.is_file() || m.len() == 0 {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        let mut basic = std::mem::MaybeUninit::<FILE_BASIC_INFO>::uninit();
        // SAFETY: both records are correctly sized outputs and the file owns its handle.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0
            // SAFETY: file owns the live handle and basic is aligned and sized for FileBasicInfo.
            || unsafe {
                GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileBasicInfo,
                    basic.as_mut_ptr().cast(),
                    std::mem::size_of::<FILE_BASIC_INFO>() as u32,
                )
            } == 0
        {
            return None;
        }
        // SAFETY: successful calls initialized both output records.
        let info = unsafe { info.assume_init() };
        // SAFETY: A skipped or failed FileBasicInfo read returns above, so basic is initialized.
        let basic = unsafe { basic.assume_init() };
        if info.nNumberOfLinks != 1 {
            return None;
        }
        let ns = |ticks: i64| (i128::from(ticks) - 116444736000000000i128) * 100;
        return Some(format!(
            "{}:{}:{}:{}:{}:{}",
            info.dwVolumeSerialNumber,
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            m.len(),
            ns(m.creation_time() as i64),
            ns(m.last_write_time() as i64),
            ns(basic.ChangeTime)
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let birth = m
            .created()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos();
        Some(format!(
            "{}:{}:{}:{}:{}:{}",
            m.dev(),
            m.ino(),
            m.len(),
            birth,
            i128::from(m.mtime()) * 1_000_000_000 + i128::from(m.mtime_nsec()),
            i128::from(m.ctime()) * 1_000_000_000 + i128::from(m.ctime_nsec())
        ))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = UNIX_EPOCH;
        None
    }
}

/// Read lease that keeps a verified CLI image bound to the launch.
///
/// Windows: the engine's share-mode handle, which denies replacement and mutation
/// until the native child owns the image. Elsewhere there is no share-mode
/// equivalent and the engine refuses its Windows-qualified lease outright, which
/// made every native Claude CLI on macOS and Linux (including the official
/// `~/.local/bin/claude` and `/usr/local/bin/claude` locations) report "not
/// installed". There the lease is a plain read handle on the same regular file: it
/// pins the opened inode for the lease lifetime without claiming replacement denial
/// (the original Node launcher spawned the resolved path with no lease at all). The
/// bundled Codex runtime stays win32-x64 only (`resolve_trusted_codex`).
pub(crate) fn executable_lease(path: &Path) -> std::io::Result<fs::File> {
    #[cfg(windows)]
    {
        codevalanche_engine_control::artifact_lease::open_immutable_read(path)
    }
    #[cfg(not(windows))]
    {
        let file = fs::File::open(path)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "native CLI lease requires a regular file",
            ));
        }
        Ok(file)
    }
}
