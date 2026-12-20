use crate::{err, Result};
use std::{
    fs::{self, OpenOptions},
    io::Read,
    path::Path,
};
pub fn indirection(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        m.file_type().is_symlink()
    }
}
pub fn entries(root: &Path) -> Result<Vec<fs::DirEntry>> {
    let mut entries = fs::read_dir(root)
        .map_err(|_| err("scanBlocked"))?
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(|_| err("scanBlocked"))?;
    entries.sort_by(|a, b| {
        codevalanche_projects::recovery::locale_compare(
            &a.file_name().to_string_lossy(),
            &b.file_name().to_string_lossy(),
        )
    });
    Ok(entries)
}
pub fn read(root: &Path, name: &str, limit: usize) -> Result<Vec<u8>> {
    let path = codevalanche_projects::fs::checked_path(root, name, false)
        .map_err(|_| err("scanBlocked"))?;
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(err("missing")),
        Err(_) => return Err(err("scanBlocked")),
    };
    if indirection(&meta) || !meta.is_file() || meta.len() > limit as u64 {
        return Err(err("scanBlocked"));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(path).map_err(|_| err("scanBlocked"))?;
    let actual = file.metadata().map_err(|_| err("scanBlocked"))?;
    if indirection(&actual) || !actual.is_file() || actual.len() > limit as u64 {
        return Err(err("scanBlocked"));
    }
    let mut bytes = vec![];
    file.by_ref()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| err("scanBlocked"))?;
    if bytes.len() > limit {
        return Err(err("scanBlocked"));
    }
    Ok(bytes)
}
pub fn write(root: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let path = codevalanche_projects::fs::checked_path(root, name, true)
        .map_err(|_| err("scanBlocked"))?;
    codevalanche_projects::fs::write_atomic(&path, bytes).map_err(|_| err("scanBlocked"))
}

#[cfg(windows)]
pub fn single_link(path: &Path) -> bool {
    use std::os::{windows::fs::OpenOptionsExt, windows::io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let Ok(file) = OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000)
        .open(path)
    else {
        return false;
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    unsafe {
        GetFileInformationByHandle(file.as_raw_handle(), &mut info) != 0
            && info.nNumberOfLinks == 1
            && info.dwFileAttributes & 0x400 == 0
    }
}

pub(crate) fn native_path_text(path: &Path) -> String {
    let value = path.to_string_lossy();
    if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    value.strip_prefix(r"\\?\").unwrap_or(&value).to_owned()
}
