//! OS primitives for journal publication, snapshot reads and safe sweeps.
#![forbid(unsafe_code)]

use std::{fs, io, path::Path};

pub fn replace_contended(error: &io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

#[cfg(windows)]
pub fn sweep_link(meta: &fs::Metadata) -> bool {
    is_reparse(meta)
}
#[cfg(not(windows))]
pub fn sweep_link(meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

/// Keep a stable generation through a rename, without allowing in-place writes.
pub fn open_generation(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0x01 | 0x04);
    }
    options.open(path)
}

#[cfg(windows)]
pub fn symlink_file(source: impl AsRef<Path>, link: impl AsRef<Path>) -> io::Result<()> {
    std::os::windows::fs::symlink_file(source, link)
}
#[cfg(unix)]
pub fn symlink_file(source: impl AsRef<Path>, link: impl AsRef<Path>) -> io::Result<()> {
    std::os::unix::fs::symlink(source, link)
}

/// Inspect the supplied directory entry without following it. Callers must
/// obtain this metadata via symlink_metadata (or an equivalent handle).
#[cfg(windows)]
pub fn is_reparse(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub fn is_reparse(_: &std::fs::Metadata) -> bool {
    false
}

#[cfg(windows)]
// std opens long paths for us, but the write-through primitive takes
// literal native names. Resolve only the parent, never the final link.
pub fn publish_path(path: &Path) -> std::io::Result<std::borrow::Cow<'_, Path>> {
    use std::os::windows::ffi::OsStrExt;
    if path.is_absolute() && path.as_os_str().encode_wide().count() < 260 {
        return Ok(path.into());
    }
    let absolute = std::path::absolute(path)?;
    if absolute.as_os_str().encode_wide().count() < 260 {
        return Ok(path.into());
    }
    match (absolute.parent(), absolute.file_name()) {
        (Some(parent), Some(leaf)) => Ok(parent.canonicalize()?.join(leaf).into()),
        _ => Ok(path.into()),
    }
}
