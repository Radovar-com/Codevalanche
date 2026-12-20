//! Read-only archive sidecar I/O and file identity checks.
use super::schema::{project, Kind};
use super::{io, parse, Error, JsValueGuard, Result, J};
use std::collections::HashSet;
use std::fs::{self, File, Metadata};
use std::io::Read;
use std::path::Path;

pub(super) fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(metadata.is_file() && !metadata.file_type().is_symlink()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(Error::Unavailable),
    }
}
#[cfg(unix)]
fn same_file(left: &Metadata, right: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    left.dev() == right.dev() && left.ino() == right.ino()
}
#[cfg(not(any(unix, windows)))]
fn same_file(left: &Metadata, right: &Metadata) -> bool {
    left.len() == right.len() && left.created().ok() == right.created().ok()
}
#[cfg(not(windows))]
fn verified_open(path: &Path) -> Result<(File, Metadata)> {
    let stat = io(fs::symlink_metadata(path))?;
    if !stat.is_file() || stat.file_type().is_symlink() {
        return Err(Error::Unavailable);
    }
    let file = io(File::open(path))?;
    if !same_file(&stat, &io(file.metadata())?) {
        return Err(Error::Unavailable);
    }
    Ok((file, stat))
}
#[cfg(not(windows))]
fn same_path(file: &File, path: &Path) -> Result<bool> {
    Ok(same_file(&io(file.metadata())?, &io(fs::metadata(path))?))
}
#[cfg(windows)]
mod windows_identity {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    #[repr(C)]
    #[derive(Default)]
    struct Time {
        low: u32,
        high: u32,
    }
    #[repr(C)]
    #[derive(Default)]
    struct Information {
        attributes: u32,
        created: Time,
        accessed: Time,
        written: Time,
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(handle: *mut c_void, information: *mut Information) -> i32;
    }
    fn information(file: &File) -> Result<Information> {
        let mut info = Information::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(Error::Unavailable);
        }
        Ok(info)
    }
    fn identity(file: &File) -> Result<(u32, u32, u32)> {
        let info = information(file)?;
        Ok((info.volume, info.index_high, info.index_low))
    }
    pub(super) fn open(path: &Path) -> Result<(File, Metadata)> {
        // Obtain the lstat identity through a reparse-point handle on stable Rust.
        // MetadataExt's file_index/volume_serial_number require nightly.
        let observed = io(fs::OpenOptions::new()
            .read(true)
            .custom_flags(0x00200000)
            .open(path))?;
        let info = information(&observed)?;
        if info.attributes & 0x400 != 0 || info.attributes & 0x10 != 0 {
            return Err(Error::Unavailable);
        }
        let metadata = io(observed.metadata())?;
        let file = io(File::open(path))?;
        if identity(&observed)? != identity(&file)? {
            return Err(Error::Unavailable);
        }
        Ok((file, metadata))
    }
    pub(super) fn same_path(file: &File, path: &Path) -> Result<bool> {
        Ok(identity(file)? == identity(&io(File::open(path))?)?)
    }
}
#[cfg(windows)]
fn verified_open(path: &Path) -> Result<(File, Metadata)> {
    windows_identity::open(path)
}
#[cfg(windows)]
fn same_path(file: &File, path: &Path) -> Result<bool> {
    windows_identity::same_path(file, path)
}
pub(super) fn read_bounded(path: &Path, max: usize, budget: &mut usize, real: &Path) -> Result<J> {
    let observed = io(fs::symlink_metadata(path))?;
    if !observed.is_file() || observed.file_type().is_symlink() {
        return Err(Error::Unavailable);
    }
    if observed.len() > max as u64 {
        return Err(Error::Capacity);
    }
    let (file, stat) = verified_open(path)?;
    if stat.len() > max as u64 || io(file.metadata())?.len() > max as u64 {
        return Err(Error::Capacity);
    }
    let canonical = io(fs::canonicalize(path))?;
    if !canonical.starts_with(real) || canonical == real || !same_path(&file, &canonical)? {
        return Err(Error::Unavailable);
    }
    let mut bytes = Vec::new();
    io(file.take(max as u64 + 1).read_to_end(&mut bytes))?;
    *budget += bytes.len();
    if bytes.len() > max || *budget > 128 * 1024 * 1024 {
        return Err(Error::Capacity);
    }
    parse(&String::from_utf8_lossy(&bytes))
}
pub(super) fn is_deleted(ids: &HashSet<Vec<u16>>, row: &J) -> bool {
    matches!(row.get("id"),Some(J::String(id))if ids.contains(id))
}
pub(super) fn read_deleted(path: &Path) -> Result<HashSet<Vec<u16>>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashSet::new()),
        Err(_) => return Err(Error::Unavailable),
    };
    let raw = JsValueGuard::new(parse(&String::from_utf8_lossy(&bytes))?);
    let J::Array(rows) = &*raw else {
        return Err(Error::Unavailable);
    };
    let mut ids = HashSet::new();
    for row in rows {
        let row = project(
            row,
            &[
                ("conversationId", Kind::String(1, 96), None),
                ("projectId", Kind::String(0, usize::MAX), None),
                ("deletedAt", Kind::Date, None),
                ("runIds", Kind::Strings, None),
            ],
        )?;
        if let Some(J::String(id)) = row.get("conversationId") {
            ids.insert(id.clone());
        }
    }
    Ok(ids)
}
