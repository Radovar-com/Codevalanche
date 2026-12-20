//! Windows file identity for cleanup's existing dev/ino/change-time contract.
use std::fs::{Metadata, OpenOptions};
use std::os::windows::{
    fs::OpenOptionsExt,
    io::AsRawHandle,
};
use std::path::Path;
#[repr(C)]
#[derive(Default)]
struct FileTime {
    low: u32,
    high: u32,
}
#[repr(C)]
#[derive(Default)]
struct Information {
    attributes: u32,
    created: FileTime,
    accessed: FileTime,
    written: FileTime,
    volume: u32,
    size_high: u32,
    size_low: u32,
    links: u32,
    index_high: u32,
    index_low: u32,
}
#[repr(C)]
#[derive(Default)]
struct BasicInformation {
    created: i64,
    accessed: i64,
    written: i64,
    changed: i64,
    attributes: u32,
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetFileInformationByHandle(
        handle: *mut core::ffi::c_void,
        class: u32,
        info: *mut core::ffi::c_void,
        size: u32,
    ) -> i32;
    fn GetFileInformationByHandle(handle: *mut core::ffi::c_void, info: *mut Information) -> i32;
    fn GetFileInformationByHandleEx(
        handle: *mut core::ffi::c_void,
        class: u32,
        info: *mut core::ffi::c_void,
        size: u32,
    ) -> i32;
}
pub fn identity(path: &Path, meta: &Metadata) -> Option<(u64, u64, i64, i64)> {
    if !local(meta) {
        return None;
    }
    // FILE_READ_ATTRIBUTES, all sharing, BACKUP_SEMANTICS and OPEN_REPARSE_POINT:
    // the identity query never follows a substituted final junction/symlink.
    let file = OpenOptions::new()
        .access_mode(0x80)
        .share_mode(7)
        .custom_flags(0x02200000)
        .open(path)
        .ok()?;
    handle_identity(&file)
}
fn handle_identity(file: &std::fs::File) -> Option<(u64, u64, i64, i64)> {
    let mut info = Information::default();
    let mut basic = BasicInformation::default();
    // SAFETY: both repr(C) outputs match their information classes and the
    // file owns the live handle for both calls.
    unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), &mut info) == 0
            || GetFileInformationByHandleEx(
                file.as_raw_handle(),
                0,
                &mut basic as *mut _ as *mut core::ffi::c_void,
                std::mem::size_of::<BasicInformation>() as u32,
            ) == 0
        {
            return None;
        }
    }
    if info.links != 1
        || (info.index_low == 0 && info.index_high == 0)
        || info.attributes & NON_LOCAL != 0
    {
        return None;
    }
    Some((
        info.volume as u64,
        ((info.index_high as u64) << 32) | info.index_low as u64,
        basic.changed,
        0,
    ))
}

use codevalanche_platform_core::NON_LOCAL_ATTRIBUTES as NON_LOCAL;
pub fn pin(path: &Path) -> Option<Vec<std::fs::File>> {
    use std::path::{Component, PathBuf};
    if !path.is_absolute() {
        return None;
    }
    let mut at = PathBuf::new();
    let mut held = Vec::new();
    for component in path.components() {
        at.push(component.as_os_str());
        match component {
            Component::Prefix(_) | Component::RootDir => continue,
            Component::Normal(_) => {}
            _ => return None,
        }
        // BACKUP_SEMANTICS | OPEN_REPARSE_POINT. A read handle without
        // FILE_SHARE_DELETE prevents a directory rename until we finish.
        let guard = OpenOptions::new()
            .read(true)
            .share_mode(3)
            .custom_flags(0x02200000)
            .open(&at)
            .ok()?;
        let meta = guard.metadata().ok()?;
        if !meta.is_dir() || !local(&meta) {
            return None;
        }
        held.push(guard);
    }
    Some(held)
}

use codevalanche_platform_core::local_entry as local;

pub(super) fn remove(candidate: &super::File) -> std::io::Result<()> {
    let file = OpenOptions::new()
        .access_mode(0x80000000 | 0x10000) // GENERIC_READ | DELETE
        .share_mode(0)
        .custom_flags(0x00200000)
        .open(&candidate.path)?;
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.permissions().readonly()
        || !local(&meta)
        || meta.len() != candidate.bytes
        || super::millis(meta.modified()) != candidate.mtime
        || handle_identity(&file) != Some(candidate.identity)
        || !candidate.verified(&file)
    {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let mut delete: u8 = 1;
    // SAFETY: the verified File owns this handle with DELETE access through the
    // synchronous call. FileDispositionInfo (4) takes FILE_DISPOSITION_INFO,
    // a single BOOLEAN, backed here by one initialized byte.
    let ok = unsafe {
        SetFileInformationByHandle(file.as_raw_handle(), 4, (&raw mut delete).cast(), 1)
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn dead(pid: u32) -> bool {
    codevalanche_process_birth::process_alive(pid) == Some(false)
}

pub(super) fn probe(candidate: &super::File) -> bool {
    let Ok(file) = OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000)
        .open(&candidate.path)
    else {
        return false;
    };
    handle_identity(&file) == Some(candidate.identity) && candidate.verified(&file)
}
