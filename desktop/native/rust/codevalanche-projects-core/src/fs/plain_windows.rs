//! Windows can check a local directory in one open. OBJ_DONT_REPARSE applies
//! to the *whole name*, unlike FILE_FLAG_OPEN_REPARSE_POINT on the last item.
//! No authority or attributes survive the call. If the check is inconclusive,
//! keep the component walk and its original errors.
use std::{fs::File, os::windows::io::FromRawHandle, path::Path};
use windows_sys::{
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{NtOpenFile, FILE_DIRECTORY_FILE},
    },
    Win32::{
        Foundation::{OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE, UNICODE_STRING},
        Storage::FileSystem::{
            GetDriveTypeW, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        },
        System::IO::IO_STATUS_BLOCK,
    },
};

fn drive_name(path: &Path) -> Option<Vec<u16>> {
    let path = path.to_str()?;
    let path = path.strip_prefix(r"\\?\").unwrap_or(path);
    let bytes = path.as_bytes();
    if bytes.len() < 4 || !bytes[0].is_ascii_alphabetic() || &bytes[1..3] != br":\" {
        return None;
    }
    let rest = &path[3..];
    // Require the very same spelling under Win32 and the native name parser.
    if rest.contains('/') || rest.split('\\').any(|s| s.is_empty() || s == ".") {
        return None;
    }
    codevalanche_contained_fs::path_guard::lexical_components(rest).ok()?;
    let drive = [u16::from(bytes[0]), b':' as u16, b'\\' as u16, 0];
    const DRIVE_FIXED: u32 = 3;
    // SAFETY: drive is an absolute, NUL-terminated drive root, live until return.
    if unsafe { GetDriveTypeW(drive.as_ptr()) } != DRIVE_FIXED {
        return None;
    }
    let name: Vec<_> = r"\??\".encode_utf16().chain(path.encode_utf16()).collect();
    (name.len() < 260).then_some(name)
}

pub(super) fn plain_directory(path: &Path) -> bool {
    let Some(mut name) = drive_name(path) else {
        return false;
    };
    let bytes = (name.len() * 2) as u16;
    let text = UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: name.as_mut_ptr(),
    };
    let attrs = OBJECT_ATTRIBUTES {
        Length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
        ObjectName: &text,
        Attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        ..Default::default()
    };
    let mut handle = std::ptr::null_mut();
    let mut status = IO_STATUS_BLOCK::default();
    // SAFETY: the length-bounded UTF-16 name, descriptor, attributes and both
    // out parameters are live for this synchronous open. No user I/O is issued.
    let result = unsafe {
        NtOpenFile(
            &mut handle,
            FILE_READ_ATTRIBUTES,
            &attrs,
            &mut status,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_DIRECTORY_FILE,
        )
    };
    if result < 0 || handle.is_null() {
        return false;
    }
    // SAFETY: A successful open transfers one fresh file handle to this File.
    let dir = unsafe { File::from_raw_handle(handle) };
    result == 0
        && dir
            .metadata()
            .is_ok_and(|info| info.is_dir() && !super::is_reparse(&info))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambiguous_names_use_the_original_walk() {
        for s in [
            r"C:\",
            r"relative\file",
            r"C:a",
            r"\\server\share\x",
            r"\\?\UNC\s\x",
            r"C:\a\..\b",
            r"C:\a.\b",
            r"C:\a \b",
            r"C:\a\b:ads",
            r"C:\CON\sub",
            r"C:\a\.\b",
            r"C:\a\\b",
            r"C:\a/b",
            r"\\.\C:\folder",
            "C:\\a\0b",
        ] {
            assert!(drive_name(Path::new(s)).is_none(), "{s}");
        }
    }

    #[test]
    fn native_directory_check_distinguishes_files_and_missing_entries() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("proiect ă").join("child");
        std::fs::create_dir_all(&dir).unwrap();
        let doc = dir.join("workspace.json");
        std::fs::write(&doc, b"{}").unwrap();
        assert!(plain_directory(&dir));
        assert!(plain_directory(&dir.canonicalize().unwrap()));
        assert!(!plain_directory(&doc));
        assert!(!plain_directory(&dir.join("missing")));
    }
}
