//! File handles and path validation for regenerable snapshot caches.
use super::is_reparse as is_reparse_point;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub fn open_snapshot(path: &Path) -> Option<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    #[cfg(not(windows))]
    if !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    options.open(path).ok()
}

#[cfg(windows)]
pub fn idle_generation(path: &Path) -> io::Result<bool> {
    use std::os::windows::fs::OpenOptionsExt;
    // A normal Windows reader may allow delete sharing. Require no open
    // readers or writers before rotating a generation, even in that case.
    match fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .custom_flags(0x0020_0000)
        .open(path)
    {
        Ok(file) => {
            let metadata = file.metadata()?;
            Ok(metadata.is_file()
                && !is_reparse_point(&metadata)
                && !metadata.permissions().readonly())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(e) if matches!(e.raw_os_error(), Some(32 | 33)) => Ok(false),
        Err(e) => Err(e),
    }
}
#[cfg(not(windows))]
pub fn idle_generation(_: &Path) -> io::Result<bool> {
    Ok(true)
}

#[derive(Debug)]
pub enum DirectoryError {
    Refused(PathBuf),
    Io(io::Error),
}

#[cfg(windows)]
pub fn anchor(_root: &Path, path: &Path) -> Result<Vec<fs::File>, DirectoryError> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::path::Component;
    let refused = || DirectoryError::Refused(path.to_owned());
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(refused());
    }
    let mut held = Vec::new();
    let mut at = PathBuf::new();
    for component in path.components() {
        at.push(component.as_os_str());
        if !matches!(component, Component::Normal(_)) {
            continue;
        }
        let open = || {
            fs::OpenOptions::new()
                .read(true)
                .share_mode(3) // allow read/write, deny rename and deletion
                .custom_flags(0x0200_0000 | 0x0020_0000) // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
                .open(&at)
        };
        let handle = match open() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => match fs::create_dir(&at) {
                Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => {
                    return Err(DirectoryError::Io(e))
                }
                _ => open().map_err(DirectoryError::Io)?,
            },
            result => result.map_err(DirectoryError::Io)?,
        };
        let metadata = handle.metadata().map_err(DirectoryError::Io)?;
        if !metadata.is_dir() || is_reparse_point(&metadata) {
            return Err(refused());
        }
        held.push(handle);
    }
    Ok(held)
}

#[cfg(not(windows))]
fn ensure_concrete_directory(path: &Path) -> Result<(), DirectoryError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.is_dir()
                || metadata.file_type().is_symlink()
                || is_reparse_point(&metadata)
            {
                return Err(DirectoryError::Refused(path.to_owned()));
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path
                .parent()
                .ok_or_else(|| DirectoryError::Refused(path.to_owned()))?;
            ensure_concrete_directory(parent)?;
            fs::create_dir(path).map_err(DirectoryError::Io)?;
            let metadata = fs::symlink_metadata(path).map_err(DirectoryError::Io)?;
            if !metadata.is_dir()
                || metadata.file_type().is_symlink()
                || is_reparse_point(&metadata)
            {
                return Err(DirectoryError::Refused(path.to_owned()));
            }
            Ok(())
        }
        Err(error) => Err(DirectoryError::Io(error)),
    }
}

#[cfg(not(windows))]
pub fn anchor(root: &Path, path: &Path) -> Result<Vec<fs::File>, DirectoryError> {
    ensure_concrete_directory(root)?;
    ensure_concrete_directory(path)?;
    Ok(Vec::new())
}
