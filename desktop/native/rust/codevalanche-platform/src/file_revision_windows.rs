//! Windows can mark the verified object itself for deletion. Do not fall
//! back to reopening the name if the filesystem cannot do this.
use std::fs::File;
use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
use std::path::Path;
use windows_sys::Win32::Storage::FileSystem::{
    FileBasicInfo, FileDispositionInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
    SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FILE_DISPOSITION_INFO,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
};

fn open(path: &Path, delete: bool) -> Option<File> {
    // Refuse concurrent writers and name changes for the duration of validation.
    File::options()
        .access_mode(FILE_READ_ATTRIBUTES | if delete { DELETE } else { 0 })
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()
}

pub type Revision = (u32, u32, u32, i64, i64, i64, u32, u32);

fn fingerprint(file: &File) -> Option<Revision> {
    let handle = file.as_raw_handle() as _;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: file owns the handle throughout the call and info is an
    // exclusively borrowed BY_HANDLE_FILE_INFORMATION output.
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return None;
    }
    // SAFETY: the same borrowed File keeps the handle live. FileBasicInfo
    // requires an aligned, writable FILE_BASIC_INFO of the supplied size.
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&raw mut basic).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    } == 0
        || info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || info.nNumberOfLinks != 1
        || (info.nFileIndexHigh == 0 && info.nFileIndexLow == 0)
        || basic.ChangeTime <= 0
    {
        return None;
    }
    Some((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
        basic.CreationTime,
        basic.ChangeTime,
        basic.LastWriteTime,
        info.nFileSizeHigh,
        info.nFileSizeLow,
    ))
}

/// The caller can obtain its own storage identity from the same open file.
pub fn inspect(path: &Path) -> Option<(File, Revision)> {
    let file = open(path, false)?;
    let revision = fingerprint(&file)?;
    Some((file, revision))
}
pub fn remove_exact(path: &Path, matches: impl FnOnce(Revision) -> bool) -> bool {
    let Some(file) = open(path, true) else {
        return false;
    };
    if !fingerprint(&file).is_some_and(matches) {
        return false;
    }
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: a live handle opened with DELETE, using the exact documented
    // disposition layout. No path is resolved again to choose the target.
    unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle() as _,
            FileDispositionInfo,
            (&raw const disposition).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        ) != 0
    }
}

#[test]
fn verified_revision_from_file_matches_size_and_rejects_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fixture");
    std::fs::write(&path, b"one").unwrap();
    let (file, first) = inspect(&path).unwrap();
    assert_eq!(first.7, 3);
    drop(file);
    std::fs::write(&path, b"longer").unwrap();
    assert!(!remove_exact(&path, |current| current == first));
    assert_eq!(std::fs::read(path).unwrap(), b"longer");
}
