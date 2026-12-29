//! Hard-link detection — the escape a reparse-point walk cannot see.
//!
//! A hard link is a second DIRECTORY ENTRY for the same file data. It carries no
//! reparse tag, `canonicalize` returns the link's own path, and an `lstat` walk sees
//! an ordinary file. Containment that checks only reparse points and canonical
//! prefixes therefore lets `mklink /H inside.txt C:\outside\secret.txt` read and
//! rewrite data outside the granted root. `mklink /H` needs no elevation.
//!
//! The check is therefore link COUNT, not link target — Windows offers no way to
//! enumerate a file's other names cheaply, so the fail-closed reading is: a file
//! inside the granted root that has more than one name is refused, whether or not
//! the other name happens to be inside the root too. That is strictly stricter than
//! necessary and deliberately so.

use std::path::Path;

/// Number of directory entries referring to this file's data.
///
/// `Ok(1)` is the ordinary case. Anything else, including an error, must be treated
/// as a refusal by the caller.
#[cfg(windows)]
// `std` exposes `MetadataExt::number_of_links` solely
// on nightly (rust-lang/rust#63010), so the count has to come from the Win32 call
// directly. Scope: one handle, one out-parameter, no pointer arithmetic, no lifetimes
// escaping the call.
#[allow(unsafe_code)]
pub fn link_count(path: &Path) -> std::io::Result<u32> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };

    let file = std::fs::OpenOptions::new().read(true).open(path)?;
    let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &raw mut information) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(information.nNumberOfLinks)
}

#[cfg(not(windows))]
pub fn link_count(path: &Path) -> std::io::Result<u32> {
    use std::os::unix::fs::MetadataExt;
    Ok(std::fs::symlink_metadata(path)?.nlink() as u32)
}

/// Which object an open handle is: volume and file index on Windows, device
/// and inode elsewhere. Two handles with the same identity are the same file,
/// whatever names led to them.
#[cfg(windows)]
pub fn file_identity(file: &std::fs::File) -> std::io::Result<(u64, u64)> {
    file_identity_and_attributes(file).map(|(id, _)| id)
}

/// Read the identity and reparse flags from the same open handle.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn file_identity_and_attributes(file: &std::fs::File) -> std::io::Result<((u64, u64), u32)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };

    // SAFETY: BY_HANDLE_FILE_INFORMATION is a plain C struct of integers and
    // FILETIMEs, for which all-zero bytes are a valid value.
    let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the handle belongs to `file`, which is borrowed and open for the
    // whole call, and `information` is a live, writable struct of the right type.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &raw mut information) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let id = (
        u64::from(information.dwVolumeSerialNumber),
        (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow),
    );
    Ok((id, information.dwFileAttributes))
}

#[cfg(not(windows))]
pub fn file_identity(file: &std::fs::File) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok((metadata.dev(), metadata.ino()))
}

/// Finishes a publication that a crash cut in half: `published` still carries the staged
/// name it was linked from, and every reader refuses a file with two names. Only a sibling
/// that `is_stage` recognises and that is the very same file loses its name; the data keeps
/// `published`. Any other second name stays, and stays refused. The caller has already
/// contained the folder.
pub fn drop_staged_twin(published: &Path, is_stage: impl Fn(&str) -> bool) -> std::io::Result<bool> {
    let twin = staged_twin(published, is_stage)?;
    twin.map_or(Ok(false), |staged| std::fs::remove_file(staged).map(|()| true))
}

/// The staged name `published` still carries, for a reader that must leave the folder as it is.
pub fn staged_twin(published: &Path, is_stage: impl Fn(&str) -> bool) -> std::io::Result<Option<std::path::PathBuf>> {
    let plain = std::fs::symlink_metadata(published)?;
    let Some(folder) = published.parent().filter(|_| plain.is_file()) else {
        return Ok(None);
    };
    if link_count(published)? != 2 {
        return Ok(None);
    }
    let same = file_identity(&std::fs::File::open(published)?)?;
    for entry in std::fs::read_dir(folder)? {
        let entry = entry?;
        let staged = entry.file_name().to_str().is_some_and(&is_stage) && entry.file_type()?.is_file();
        if staged && file_identity(&std::fs::File::open(entry.path())?)? == same {
            return Ok(Some(entry.path()));
        }
    }
    Ok(None)
}
