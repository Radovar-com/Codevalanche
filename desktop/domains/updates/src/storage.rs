//! The staging root is supplied by the shell, never by a renderer request.
use serde_json::Value;
use std::{
    fs::{self, File},
    io::Read,
    path::{Component, Path, PathBuf},
};

fn failure(_: std::io::Error) -> String {
    "update_staging_artifact_corrupt".into()
}
fn linked(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}
pub(crate) fn validate_ancestors(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("update_staging_artifact_corrupt".into());
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        if matches!(component, Component::ParentDir | Component::CurDir) {
            return Err("update_staging_artifact_corrupt".into());
        }
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if linked(&metadata) => {
                return Err("update_staging_artifact_corrupt".into())
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(failure(e)),
        }
    }
    Ok(())
}
pub(crate) fn create_dir(path: &Path) -> Result<(), String> {
    validate_ancestors(path)?;
    fs::create_dir_all(path).map_err(failure)?;
    validate_ancestors(path)
}
#[cfg(test)]
thread_local! {
    pub(super) static OPEN_FAILURE: std::cell::Cell<Option<std::io::ErrorKind>> =
        const { std::cell::Cell::new(None) };
}

fn open_handle(path: &Path, write: bool, create: bool) -> std::io::Result<File> {
    #[cfg(test)]
    if let Some(kind) = OPEN_FAILURE.with(std::cell::Cell::take) {
        return Err(kind.into());
    }
    codevalanche_fs_journal::atomic::open_with_options(path, |options| {
        options.read(true).write(write).create(create);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x00200000);
        }
    })
}

pub(crate) fn open_file(path: &Path, write: bool, create: bool) -> Result<File, String> {
    open_file_observed(path, write, create, |_| {})
}

/// Observe only a failed handle open. Validation and the outward error stay identical.
pub(super) fn open_file_observed(
    path: &Path,
    write: bool,
    create: bool,
    observe: impl FnOnce(&std::io::Error),
) -> Result<File, String> {
    validate_ancestors(path)?;
    let file = open_handle(path, write, create)
        .inspect_err(observe)
        .map_err(failure)?;
    let metadata = file.metadata().map_err(failure)?;
    if !metadata.is_file() || linked(&metadata) || link_count(&file)? != 1 {
        return Err("update_staging_artifact_corrupt".into());
    }
    Ok(file)
}
#[cfg(windows)]
fn link_count(file: &File) -> Result<u32, String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut information) } == 0 {
        return Err(failure(std::io::Error::last_os_error()));
    }
    Ok(information.nNumberOfLinks)
}
#[cfg(not(windows))]
fn link_count(file: &File) -> Result<u32, String> {
    use std::os::unix::fs::MetadataExt;
    Ok(file.metadata().map_err(failure)?.nlink() as u32)
}
pub(crate) fn read_json(path: &Path) -> Result<Option<Value>, String> {
    validate_ancestors(path)?;
    if !path.try_exists().map_err(failure)? {
        return Ok(None);
    }
    let file = open_file(path, false, false)?;
    let mut bytes = Vec::new();
    file.take(262145).read_to_end(&mut bytes).map_err(failure)?;
    if bytes.len() > 262144 {
        return Err("update_feed_invalid".into());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "update_feed_invalid".into())
}
pub(crate) fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path.parent().ok_or("update_metadata_persist_failed")?;
    create_dir(parent)?;
    validate_ancestors(path)?;
    if path.exists() {
        drop(open_file(path, false, false)?);
    }
    let mut bytes =
        serde_json::to_vec(value).map_err(|_| "update_metadata_persist_failed".to_string())?;
    bytes.push(b'\n');
    // The canonical writer stages under a unique sibling name, syncs it and
    // replaces the target write-through; the staging file never survives a failure.
    codevalanche_fs_journal::atomic::replace_file(path, &bytes)
        .map_err(|error| failure(std::io::Error::other(error)))?;
    sync_dir(parent)
}
pub(crate) fn sync_dir(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let _ = path;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        File::open(path).and_then(|f| f.sync_all()).map_err(failure)
    }
}
pub(crate) fn remove_file(path: &Path) -> Result<(), String> {
    validate_ancestors(path)?;
    if path.try_exists().map_err(failure)? {
        drop(open_file(path, false, false)?);
        fs::remove_file(path).map_err(failure)?;
    }
    Ok(())
}
pub(crate) fn promote(partial: &Path, final_path: &Path) -> Result<(), String> {
    validate_ancestors(final_path)?;
    if final_path.exists() {
        return Err("update_installer_promotion_collision".into());
    }
    let file = open_file(partial, true, false)?;
    file.sync_all().map_err(failure)?;
    drop(file);
    codevalanche_fs_journal::atomic::move_entry(partial, final_path).map_err(failure)?;
    open_file(final_path, true, false)?
        .sync_all()
        .map_err(failure)?;
    sync_dir(final_path.parent().unwrap())
}
pub(crate) fn safe_remove_tree(root: &Path, path: &Path) -> Result<(), String> {
    if path == root || !path.starts_with(root) {
        return Err("update_clear_failed".into());
    }
    validate_ancestors(path)?;
    if !path.exists() {
        return Ok(());
    }
    if path.is_dir() {
        for entry in fs::read_dir(path).map_err(failure)? {
            safe_remove_tree(root, &entry.map_err(failure)?.path())?;
        }
        fs::remove_dir(path).map_err(failure)
    } else {
        remove_file(path)
    }
}
