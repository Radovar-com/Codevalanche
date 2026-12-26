//! Small profile-document operations shared by the in-process domain owners.
use serde_json::Value;
use std::{
    fs::{self, File, OpenOptions},
    io::Read,
    path::Path,
};

fn plain_ancestors(path: &Path) -> Result<(), String> {
    for parent in path.ancestors() {
        match fs::symlink_metadata(parent) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Err("profile_path_redirected".into());
                }
                if codevalanche_platform::paths::is_reparse(&metadata) {
                    return Err("profile_path_redirected".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("profile_path_unreadable".into()),
        }
    }
    Ok(())
}

fn single_file(file: &File) -> Result<(), String> {
    let metadata = file.metadata().map_err(|_| "profile_file_unreadable")?;
    if !metadata.is_file() {
        return Err("profile_file_invalid".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err("profile_file_linked".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut information = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: The File owns a live readable handle; the API writes one sized record.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), information.as_mut_ptr()) }
            == 0
        {
            return Err("profile_file_unreadable".into());
        }
        // SAFETY: The preceding successful call initialized the complete record.
        let information = unsafe { information.assume_init() };
        if information.nNumberOfLinks != 1 || information.dwFileAttributes & 0x400 != 0 {
            return Err("profile_file_linked".into());
        }
    }
    Ok(())
}

/// The same no-alias, single-link authority without a data read: native empty
/// bookkeeping files may hold byte-range locks while their metadata is valid.
pub fn open_plain_file(path: &Path) -> Result<Option<File>, String> {
    plain_ancestors(path)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("profile_file_unreadable".into()),
    };
    single_file(&file)?;
    Ok(Some(file))
}

pub fn read_bytes(path: &Path, max_bytes: usize) -> Result<Option<Vec<u8>>, String> {
    let Some(file) = open_plain_file(path)? else {
        return Ok(None);
    };
    if file
        .metadata()
        .map_err(|_| "profile_file_unreadable")?
        .len()
        > max_bytes as u64
    {
        return Err("profile_file_too_large".into());
    }
    let mut bytes = Vec::new();
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| "profile_file_unreadable")?;
    if bytes.len() > max_bytes {
        return Err("profile_file_too_large".into());
    }
    Ok(Some(bytes))
}

pub fn read_json(path: &Path) -> Result<Option<Value>, String> {
    read_bytes(path, usize::MAX)?
        .map(|bytes| {
            crate::wire::parse_node_json(&String::from_utf8_lossy(&bytes))
                .map_err(|_| "profile_document_invalid".into())
        })
        .transpose()
}

pub fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    let result = crate::json_compat::to_vec_pretty(value);
    let mut bytes = result.map_err(|_| "profile_document_invalid")?;
    bytes.push(b'\n');
    write_bytes_atomic(path, &bytes)
}

/// Tests only: this process ends just before it writes the file so named.
#[cfg(test)]
pub(crate) static STOP_BEFORE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    #[cfg(test)]
    if STOP_BEFORE.get().is_some_and(|name| path.file_name().is_some_and(|file| file == name.as_str())) {
        std::process::exit(73);
    }
    plain_ancestors(path)?;
    let parent = path.parent().ok_or("profile_path_invalid")?;
    fs::create_dir_all(parent).map_err(|_| "profile_write_failed")?;
    plain_ancestors(parent)?;
    if path.exists() {
        let file = File::open(path).map_err(|_| "profile_file_unreadable")?;
        single_file(&file)?;
    }
    // P12: the canonical writer stages (0600 on Unix), syncs and publishes in one rename.
    codevalanche_fs_atomic::atomic::replace_private_file(path, bytes).map_err(|_| "profile_write_failed")?;
    Ok(())
}
