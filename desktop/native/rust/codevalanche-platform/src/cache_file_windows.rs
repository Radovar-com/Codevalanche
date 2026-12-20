//! Windows custody for app-owned disposable cache entries only. Never remove by
//! path after checking a file. Refuse shared files, every reparse point and
//! offline placeholders. A refusal is a missed optimization.
use std::fs::{File, Metadata, OpenOptions};
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use std::path::{Component, Path};
use windows_sys::Win32::{
    Foundation::GENERIC_READ,
    Storage::FileSystem::{
        FileDispositionInfo, GetFileInformationByHandle, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    },
};

pub use codevalanche_platform_core::local_entry as local;

pub fn pin(path: &Path) -> Option<Vec<File>> {
    if !path.is_absolute() {
        return None;
    }
    let mut at = std::path::PathBuf::new();
    let mut held = Vec::new();
    for component in path.components() {
        at.push(component.as_os_str());
        match component {
            Component::Prefix(_) | Component::RootDir => continue,
            Component::Normal(_) => {}
            _ => return None,
        }
        held.push(pin_one(&at)?);
    }
    Some(held)
}

pub fn pin_one(path: &Path) -> Option<File> {
    let dir = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let meta = dir.metadata().ok()?;
    (meta.is_dir() && local(&meta)).then_some(dir)
}

pub fn discard(path: &Path, verify: impl FnOnce(&mut File, &Metadata) -> bool) -> bool {
    // All parent handles are retained by the caller. Denying all shares
    // excludes even readers which themselves allow a delete.
    let Ok(mut file) = OpenOptions::new()
        .access_mode(GENERIC_READ | DELETE)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
    else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    if !meta.is_file() || !local(&meta) || meta.permissions().readonly() {
        return false;
    }
    let handle = file.as_raw_handle();
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the live file owns handle, and info is writable for the whole call.
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
        || info.nNumberOfLinks != 1
        || !verify(&mut file, &meta)
    {
        return false;
    }
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: same exclusive handle and a correctly sized FILE_DISPOSITION_INFO.
    // Classic disposition respects read-only protection and sharing violations.
    unsafe {
        SetFileInformationByHandle(
            handle,
            FileDispositionInfo,
            (&raw const disposition).cast(),
            std::mem::size_of_val(&disposition) as u32,
        ) != 0
    }
}

pub const SUPPORTED: bool = true;

pub fn modified(meta: &Metadata) -> Option<u64> {
    Some(meta.last_write_time())
}

pub fn claim_options() -> Option<fn(&mut OpenOptions)> {
    Some(|options| {
        options.share_mode(0).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    })
}
