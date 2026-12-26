//! Puts the content Git holds back into a file the turn emptied, only while it is that same empty
//! file: Git works in a folder of its own, and what was saved meanwhile is the person's.
use super::{git, normalize_directory_path, Anchor};
use codevalanche_contained_fs::hard_link::{file_identity, link_count};
use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
use std::fs::{File, Metadata, OpenOptions};
use std::io::Read;
use std::path::Path;
use std::time::SystemTime;

/// Opens a regular file without following a link. Kept open, its identity cannot go to another file.
pub(super) fn observe(path: &Path) -> Option<(File, Metadata)> {
    let file = open(path, OpenOptions::new().read(true)).ok()?;
    let meta = file.metadata().ok()?;
    meta.is_file().then_some((file, meta))
}

fn open(path: &Path, options: &mut OpenOptions) -> std::io::Result<File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    options.open(path)
}

/// The bytes put back, or `None` when the file was left as it is.
pub(super) fn from_index(anchor: &Anchor, path: &str, observed: &File, modified: SystemTime) -> Option<u64> {
    let root = Path::new(&anchor.repository_root);
    let inside = ContainedFs::open(FsGrant::new(root, GrantMode::ReadWrite).ok()?);
    inside.resolve(path, Access::Write).ok()?;
    let stage = tempfile::tempdir().ok()?;
    let prefix = format!("--prefix={}/", normalize_directory_path(stage.path().to_str()?));
    git(root, &["checkout-index", &prefix, "--", path])?;
    let (mut source, meta) = observe(&stage.path().join(path))?;
    fill_if_still_empty(&inside.resolve(path, Access::Write).ok()?, observed, modified, &mut source, meta.len())
}

pub(super) fn fill_if_still_empty(
    path: &Path,
    observed: &File,
    modified: SystemTime,
    source: &mut impl Read,
    len: u64,
) -> Option<u64> {
    if len == 0 || len > codevalanche_fs_atomic::FsLimits::DEFAULT.max_file_bytes {
        return None;
    }
    // All of it first: a copy that cannot be read whole writes nothing.
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(usize::try_from(len).ok()?).ok()?;
    bytes.resize(usize::try_from(len).ok()?, 0);
    source.read_exact(&mut bytes).ok()?;
    if source.read(&mut [0]).ok()? != 0 {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        // Nobody else writes or renames it meanwhile, and one open for writing refuses this.
        use std::os::windows::fs::OpenOptionsExt;
        options.write(true).share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ);
    }
    #[cfg(not(windows))]
    options.append(true);
    let mut file = open(path, &mut options).ok()?;
    if file_identity(&file).ok()? != file_identity(observed).ok()? || link_count(path).ok()? != 1 {
        return None;
    }
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.permissions().readonly() || meta.len() != 0 || meta.modified().ok()? != modified {
        return None;
    }
    put_back(path, &mut file, &bytes, |out, data| std::io::Write::write(out, data))
}

/// One write: a second one could land after an edit made in between. Cut short, by a full disk, the
/// file is empty again.
pub(super) fn put_back(
    path: &Path,
    file: &mut File,
    bytes: &[u8],
    write: impl FnOnce(&mut File, &[u8]) -> std::io::Result<usize>,
) -> Option<u64> {
    let written = write(file, bytes).ok()?;
    if written != bytes.len() {
        if file.metadata().ok()?.len() == written as u64 {
            file.set_len(0).ok()?;
        }
        return None;
    }
    file.sync_all().ok()?;
    let (now, meta) = observe(path)?;
    (meta.len() == bytes.len() as u64 && file_identity(&now).ok()? == file_identity(file).ok()?).then_some(meta.len())
}
