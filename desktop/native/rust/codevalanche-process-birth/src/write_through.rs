//! Ș1 (28 nov): the rename the unsafe-free write door (`fs-journal`
//! `atomic.rs`) needs on Windows. `std::fs::rename` is `MoveFileExW` with
//! REPLACE_EXISTING only, so the new name may still sit in the cache when the
//! call returns; the crates that carried their own replace asked for
//! WRITE_THROUGH as well. Same call, same flags, one place.
use std::path::Path;

#[cfg(windows)]
pub fn replace_write_through(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    let wide = |path: &Path| path.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (from, to) = (wide(from), wide(to));
    // SAFETY: Both UTF-16 buffers are NUL-terminated and remain live throughout the call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn replace_write_through(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::rename(from, to)
}

/// Execution 36: moves `from` to `to` only if `to` does not exist, atomically (`AlreadyExists`,
/// raw error 80/183 on Windows, otherwise). Write-through on Windows; `renameat2(RENAME_NOREPLACE)`
/// on Linux, `renamex_np(RENAME_EXCL)` on macOS.
#[cfg(windows)]
pub fn move_no_replace_write_through(from: &Path, to: &Path) -> std::io::Result<()> {
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    let (from, to) = (native_path(from)?, native_path(to)?);
    // SAFETY: both UTF-16 buffers are NUL-terminated and live throughout the call. Without
    // MOVEFILE_REPLACE_EXISTING the move refuses an existing destination and never copies
    // across volumes.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(any(windows, test))]
use std::io;

#[cfg(windows)]
fn native_path(path: &Path) -> io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    let original: Vec<u16> = path.as_os_str().encode_wide().collect();
    const SEP: u16 = b'\\' as u16;
    const ALT_SEP: u16 = b'/' as u16;
    const QUERY: u16 = b'?' as u16;
    const COLON: u16 = b':' as u16;
    // Preserve std's fast path for existing namespaces and short absolute
    // names. Relative and long names must be normalized before prefixing.
    let existing_namespace = original.starts_with(&[SEP, SEP, QUERY, SEP])
        || original.starts_with(&[SEP, QUERY, QUERY, SEP]);
    let short_absolute = original.len() < 247
        && match original.as_slice() {
            [drive, COLON] | [drive, COLON, SEP | ALT_SEP, ..]
                if *drive != SEP && *drive != ALT_SEP =>
            {
                true
            }
            [SEP | ALT_SEP, SEP | ALT_SEP, ..] => true,
            _ => false,
        };
    if existing_namespace || short_absolute {
        return windows_path_units(original, false);
    }
    // std::fs::rename performs this normalization before its Win32 call.
    // Resolve relative paths and separators before adding a verbatim prefix;
    // std preserves paths that already use the verbatim namespace.
    let absolute = std::path::absolute(path)?;
    windows_path_units(absolute.as_os_str().encode_wide().collect(), true)
}

#[cfg(any(windows, test))]
fn windows_path_units(mut units: Vec<u16>, prefer_verbatim: bool) -> io::Result<Vec<u16>> {
    if units.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "publication path contains NUL",
        ));
    }
    // Paths requiring a prefix have been normalized by std::path::absolute.
    // Match std's conservative 248-unit legacy limit
    // (including NUL), so raw Win32 publication retains long-path support.
    if prefer_verbatim || units.len() >= 247 {
        const SEP: u16 = b'\\' as u16;
        const QUERY: u16 = b'?' as u16;
        const DOT: u16 = b'.' as u16;
        const COLON: u16 = b':' as u16;
        let (prefix, skip) = match units.as_slice() {
            [SEP, SEP, QUERY, SEP, ..] | [SEP, QUERY, QUERY, SEP, ..] => ("", 0),
            [SEP, SEP, DOT, SEP, ..] => (r"\\?\", 4),
            [SEP, SEP, ..] => (r"\\?\UNC\", 2),
            [_, COLON, SEP, ..] => (r"\\?\", 0),
            _ => ("", 0),
        };
        if !prefix.is_empty() {
            units = prefix
                .encode_utf16()
                .chain(units.into_iter().skip(skip))
                .collect();
        }
    }
    units.push(0);
    Ok(units)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn move_no_replace_write_through(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::ffi::{c_char, c_int, c_uint, CString};
    use std::os::unix::ffi::OsStrExt;
    let a = CString::new(from.as_os_str().as_bytes()).map_err(|_| std::io::ErrorKind::InvalidInput)?;
    let b = CString::new(to.as_os_str().as_bytes()).map_err(|_| std::io::ErrorKind::InvalidInput)?;
    #[cfg(target_os = "linux")]
    extern "C" {
        fn renameat2(oldfd: c_int, old: *const c_char, newfd: c_int, new: *const c_char, flags: c_uint) -> c_int;
    }
    #[cfg(target_os = "macos")]
    extern "C" {
        fn renamex_np(old: *const c_char, new: *const c_char, flags: c_uint) -> c_int;
    }
    #[cfg(target_os = "linux")]
    // SAFETY: both C strings stay live throughout the no-replace rename.
    let result = unsafe { renameat2(-100, a.as_ptr(), -100, b.as_ptr(), 1) };
    #[cfg(target_os = "macos")]
    // SAFETY: both C strings stay live throughout the no-replace rename.
    let result = unsafe { renamex_np(a.as_ptr(), b.as_ptr(), 4) };
    if result == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn move_no_replace_write_through(_from: &Path, _to: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "atomic no-replace move unavailable"))
}

/// Last change of an open file, including a rename, in milliseconds since the Unix epoch.
#[cfg(windows)]
pub fn file_change_ms(file: &std::fs::File) -> Option<i64> {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    #[derive(Default)]
    struct BasicInfo {
        created: i64,
        accessed: i64,
        written: i64,
        changed: i64,
        attributes: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(handle: crate::Handle, class: i32, info: *mut core::ffi::c_void, bytes: u32) -> i32;
    }
    const FILE_BASIC_INFO: i32 = 0;
    let mut info = BasicInfo::default();
    // SAFETY: the file owns the handle throughout the call and info is a live FILE_BASIC_INFO.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle().cast(), FILE_BASIC_INFO,
            (&mut info as *mut BasicInfo).cast(), std::mem::size_of::<BasicInfo>() as u32,
        )
    };
    (ok != 0 && info.changed > 0).then_some(info.changed / 10_000 - 11_644_473_600_000)
}

/// Delete the very file `file` has open, not whatever holds its name by now. The name is gone once
/// `file` closes, also under another reader, where the disk can do that.
#[cfg(windows)]
pub fn delete_open_entry(file: &std::fs::File) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    extern "system" {
        fn SetFileInformationByHandle(
            handle: crate::Handle,
            class: i32,
            info: *const core::ffi::c_void,
            bytes: u32,
        ) -> i32;
    }
    const DISPOSITION_EX: i32 = 21;
    const DISPOSITION: i32 = 4;
    // DELETE | POSIX_SEMANTICS | IGNORE_READONLY_ATTRIBUTE.
    let flags: u32 = 0x01 | 0x02 | 0x10;
    // SAFETY: `file` owns the handle during the call; FILE_DISPOSITION_INFO_EX is one DWORD, alive
    // through it.
    if unsafe {
        SetFileInformationByHandle(file.as_raw_handle().cast(), DISPOSITION_EX, (&flags as *const u32).cast(), 4)
    } != 0 {
        return Ok(());
    }
    let delete: u8 = 1;
    // SAFETY: the same handle; FILE_DISPOSITION_INFO is one BOOLEAN, alive through the call.
    if unsafe {
        SetFileInformationByHandle(file.as_raw_handle().cast(), DISPOSITION, (&delete as *const u8).cast(), 1)
    } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[allow(unused_imports)]
    use super::*;

    #[test]
    fn a_normalized_relative_path_keeps_stds_verbatim_semantics() {
        assert_eq!(
            windows_path_units(r"C:\resolved\short".encode_utf16().collect(), true).unwrap(),
            r"\\?\C:\resolved\short"
                .encode_utf16()
                .chain(Some(0))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn long_windows_paths_receive_the_correct_verbatim_prefix() {
        for (path, expected) in [
            (
                format!(r"C:\{}\artifact.bin", "a".repeat(260)),
                format!(r"\\?\C:\{}\artifact.bin", "a".repeat(260)),
            ),
            (
                format!(r"\\server\share\{}\artifact.bin", "a".repeat(260)),
                format!(r"\\?\UNC\server\share\{}\artifact.bin", "a".repeat(260)),
            ),
        ] {
            assert_eq!(
                windows_path_units(path.encode_utf16().collect(), false).unwrap(),
                expected.encode_utf16().chain(Some(0)).collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn windows_path_conversion_preserves_short_paths_and_refuses_nul() {
        for path in [r"C:\short", r"\\server\share\short", r"\\?\C:\verbatim"] {
            assert_eq!(
                windows_path_units(path.encode_utf16().collect(), false).unwrap(),
                path.encode_utf16().chain(Some(0)).collect::<Vec<_>>()
            );
        }
        assert_eq!(
            windows_path_units(vec![0], false).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
    }

    #[test]
    fn existing_long_verbatim_namespaces_are_preserved() {
        for prefix in [r"\\?\C:\", r"\??\C:\", r"\\?\UNC\server\share\"] {
            let path = format!("{prefix}{}", "x".repeat(260));
            assert_eq!(
                windows_path_units(path.encode_utf16().collect(), false).unwrap(),
                path.encode_utf16().chain(Some(0)).collect::<Vec<_>>()
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn native_publication_preserves_std_long_path_support() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-long-publication-{}",
            std::process::id()
        ));
        let directory = root
            .join("a".repeat(100))
            .join("b".repeat(100))
            .join("c".repeat(100));
        std::fs::create_dir_all(&directory).expect("std creates the long directory");
        let source = directory.join("source.part");
        let destination = directory.join("published.bin");
        std::fs::write(&source, b"verified bytes").expect("std writes the long staging path");
        let outcome = move_no_replace_write_through(&source, &destination);
        let bytes = std::fs::read(&destination);
        std::fs::remove_dir_all(&root).expect("clean the native fixture");
        assert!(
            outcome.is_ok(),
            "raw publication lost std long-path support: {outcome:?}"
        );
        assert_eq!(bytes.expect("published bytes"), b"verified bytes");
    }

    #[test]
    fn e36_no_replace_move_refuses_an_existing_target() {
        let dir = std::env::temp_dir().join(format!("e36-no-replace-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (from, to) = (dir.join("a.tmp"), dir.join("a"));
        std::fs::write(&to, b"winner").unwrap();
        std::fs::write(&from, b"late").unwrap();
        assert!(super::move_no_replace_write_through(&from, &to).is_err());
        assert_eq!(std::fs::read(&to).unwrap(), b"winner");
        std::fs::remove_file(&to).unwrap();
        super::move_no_replace_write_through(&from, &to).unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"late");
        assert!(!from.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn s1_replaces_an_existing_file_and_refuses_a_missing_source() {
        let dir = std::env::temp_dir().join(format!("s1-write-through-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (from, to) = (dir.join("a.tmp"), dir.join("a"));
        std::fs::write(&to, b"old").unwrap();
        std::fs::write(&from, b"new").unwrap();
        super::replace_write_through(&from, &to).unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"new");
        assert!(!from.exists());
        assert!(super::replace_write_through(&from, &to).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
