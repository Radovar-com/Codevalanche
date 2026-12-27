//! Retained directory authority for workspace I/O. Names are always relative
//! to handles opened without following links, never ambient path reopens.
use crate::meta::{system_time_to_millis, FileKind, FileMeta};
use crate::{FsError, FsErrorCode, FsResult};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, Metadata, OpenOptions};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub struct WorkspaceFs {
    root: PathBuf,
    directory: Dir,
    #[cfg(windows)]
    physical: PathBuf,
    #[cfg(windows)]
    root_ancestors: Vec<Dir>,
}
/// A folder kept open between two names in it: its path as it was asked for, and its handle.
pub type HeldFolder = Option<(PathBuf, Dir)>;
impl WorkspaceFs {
    pub fn open(root: &Path) -> FsResult<Self> {
        if !root.is_absolute() {
            return Err(FsError::invalid_path(root, "retained workspace root must be absolute"));
        }
        // Resolve the operator-selected parent once (for example macOS /var),
        // then reject links at every grant component, including the workspace
        // name itself. Subsequent names are relative to this retained handle.
        let physical = if let Some(name) = root.file_name() {
            std::fs::canonicalize(root.parent().unwrap())
                .map_err(|error| io_error(error, root))?
                .join(name)
        } else {
            root.to_path_buf()
        };
        Self::open_physical(root, physical)
    }

    /// The folder itself, whatever its name: it stays the same when the folder is moved on its disk, and
    /// another folder put at the same place has its own. A disk's number changes between starts on some
    /// Linux file systems, so it counts only where the folder has no time of birth.
    pub fn folder_identity(&self) -> FsResult<String> {
        use cap_fs_ext::MetadataExt as _;
        let folder = self.directory.dir_metadata().map_err(|error| io_error(error, &self.root))?;
        let born = folder.created().ok()
            .and_then(|at| at.into_std().duration_since(std::time::UNIX_EPOCH).ok())
            .map(|age| age.as_nanos());
        Ok(match born {
            Some(born) => format!("{}-{born}", folder.ino()),
            None => format!("{}-on-{}", folder.ino(), folder.dev()),
        })
    }

    pub(crate) fn open_resolved(root: &Path) -> FsResult<Self> {
        if !root.is_absolute() {
            return Err(FsError::invalid_path(root, "retained workspace root must be absolute"));
        }
        // An existing grant is already resolved. Reopening it must not resolve
        // a link subsequently introduced at one of its ancestors.
        Self::open_physical(root, root.to_path_buf())
    }

    fn open_physical(root: &Path, physical: PathBuf) -> FsResult<Self> {
        let anchor = physical.ancestors().last().ok_or_else(|| {
            FsError::invalid_path(root, "workspace root has no filesystem anchor")
        })?;
        let mut directory = Dir::open_ambient_dir(anchor, cap_std::ambient_authority())
            .map_err(|error| io_error(error, root))?;
        #[cfg(windows)]
        let mut root_ancestors = Vec::new();
        for component in physical
            .strip_prefix(anchor)
            .map_err(|_| FsError::invalid_path(root, "invalid filesystem anchor"))?
            .components()
        {
            if let std::path::Component::Normal(name) = component {
                let child = open_child_dir(&directory, name, root)?;
                #[cfg(windows)]
                root_ancestors.push(directory);
                directory = child;
            } else {
                return Err(FsError::invalid_path(root, "workspace root is not canonical"));
            }
        }
        Ok(Self {
            root: root.to_path_buf(),
            directory,
            #[cfg(windows)]
            physical,
            #[cfg(windows)]
            root_ancestors,
        })
    }
    pub(crate) fn relative(&self, path: &Path) -> FsResult<PathBuf> {
        let relative = if path.is_absolute() {
            path.strip_prefix(&self.root).map_err(|_| {
                FsError::new(FsErrorCode::PathEscape, "workspace path is outside its retained root")
                    .with_path(path)
            })?
        } else {
            path
        };
        let mut clean = PathBuf::new();
        for component in relative.components() {
            match component {
                std::path::Component::Normal(name) => clean.push(name),
                std::path::Component::CurDir => {}
                _ => {
                    return Err(FsError::new(
                        FsErrorCode::PathEscape,
                        "workspace path cannot escape its retained root",
                    )
                    .with_path(path))
                }
            }
        }
        Ok(clean)
    }
    pub fn open_dir(&self, path: &Path) -> FsResult<Dir> {
        let rel = self.relative(path)?;
        let mut directory = self.directory.try_clone().map_err(|error| io_error(error, path))?;
        for name in rel.components() {
            directory = open_child_dir(&directory, name.as_os_str(), path)?;
        }
        Ok(directory)
    }
    pub fn parent(&self, path: &Path, create: bool) -> FsResult<(Dir, OsString)> {
        let rel = self.relative(path)?;
        let leaf = rel
            .file_name()
            .ok_or_else(|| FsError::invalid_path(path, "cannot mutate the workspace root"))?
            .to_os_string();
        let mut directory = self.directory.try_clone().map_err(|error| io_error(error, path))?;
        for name in rel.parent().unwrap_or(Path::new("")).components() {
            let name = name.as_os_str();
            if create {
                match directory.create_dir(name) {
                    Ok(()) => sync_dir(&directory, path)?,
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(io_error(error, path)),
                }
            }
            directory = open_child_dir(&directory, name, path)?;
        }
        Ok((directory, leaf))
    }
    pub fn root_metadata(&self) -> FsResult<Metadata> {
        self.directory.dir_metadata().map_err(|error| io_error(error, &self.root))
    }
    pub fn metadata(&self, path: &Path) -> FsResult<Option<Metadata>> {
        self.metadata_in(path, &mut None)
    }
    /// What is at `path`. The folder it was found in stays in `folder`, for the next name in it
    /// and for `open_file_in`, without walking down to it again.
    pub fn metadata_in(&self, path: &Path, folder: &mut HeldFolder) -> FsResult<Option<Metadata>> {
        let (parent, leaf) = match self.held(path, folder) {
            Ok(value) => value,
            Err(error) if matches!(error.code, FsErrorCode::NotFound | FsErrorCode::WrongKind) => {
                return Ok(None)
            }
            Err(error) => return Err(error),
        };
        match parent.symlink_metadata(leaf) {
            Ok(metadata) => Ok(Some(metadata)),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                Ok(None)
            }
            Err(error) => Err(io_error(error, path)),
        }
    }
    fn held<'a>(&self, path: &Path, folder: &'a mut HeldFolder) -> FsResult<(&'a Dir, OsString)> {
        let above = path.parent().unwrap_or(Path::new(""));
        let kept = folder.take().filter(|(of, _)| of == above);
        let (dir, leaf) = match (kept, path.file_name()) {
            (Some((_, dir)), Some(leaf)) => (dir, leaf.to_os_string()),
            _ => self.parent(path, false)?,
        };
        Ok((&folder.insert((above.to_path_buf(), dir)).1, leaf))
    }
    pub fn names(&self, path: &Path) -> FsResult<Vec<OsString>> {
        Ok(self.entries(path)?.into_iter().map(|(name, _)| name).collect())
    }
    /// The names in a folder, and whether the folder itself lists each as a plain file. That
    /// only spares a question: whoever reads the file looks again at what is there.
    pub fn entries(&self, path: &Path) -> FsResult<Vec<(OsString, bool)>> {
        let directory = self.open_dir(path)?;
        let mut result = Vec::new();
        for entry in directory.entries().map_err(|error| io_error(error, path))? {
            let entry = entry.map_err(|error| io_error(error, path))?;
            result.push((entry.file_name(), entry.file_type().is_ok_and(|kind| kind.is_file())));
        }
        result.sort();
        Ok(result)
    }
    pub fn open_file(&self, path: &Path) -> FsResult<std::fs::File> {
        self.open_file_in(path, &mut None)
    }
    pub fn open_file_in(&self, path: &Path, folder: &mut HeldFolder) -> FsResult<std::fs::File> {
        let (parent, leaf) = self.held(path, folder)?;
        open_file_at(parent, &leaf, path)
    }
    pub fn hash_file(&self, path: &Path, limits: &crate::FsLimits) -> FsResult<String> {
        use std::io::Read;
        let mut file = self.open_file(path)?;
        let mut hasher = codevalanche_sha256::Sha256::new();
        let mut bytes = vec![0u8; 128 * 1024];
        let mut total = 0u64;
        loop {
            let count = file.read(&mut bytes).map_err(|error| io_error(error, path))?;
            if count == 0 {
                break;
            }
            total += count as u64;
            limits.check_file_bytes(total)?;
            hasher.update(&bytes[..count]);
        }
        Ok(codevalanche_sha256::to_hex(&hasher.finalize()))
    }
    #[cfg(windows)]
    fn pinned_parent(&self, path: &Path) -> FsResult<(Vec<Dir>, Dir)> {
        let relative = self.relative(path)?;
        let mut pinned = Vec::new();
        let mut current = self.directory.try_clone().map_err(|error| io_error(error, path))?;
        for name in relative.parent().unwrap_or(Path::new("")).components() {
            let child = open_child_dir(&current, name.as_os_str(), path)?;
            pinned.push(current);
            current = child;
        }
        Ok((pinned, current))
    }
    /// Keeps the folders above a replayed name in place while something is done by its path.
    #[cfg(windows)]
    pub fn pin_replay_parent(&self, path: &Path) -> FsResult<(Vec<Dir>, Dir)> {
        let relative = self.relative(path)?;
        if relative.file_name().is_none() || self.physical.join(&relative) != path {
            return Err(FsError::invalid_path(path, "expected a resolved path below the workspace"));
        }
        self.pinned_parent(path)
    }
    /// Windows' standard link API accepts absolute link contents. Keep every
    /// namespace ancestor open without FILE_SHARE_DELETE, as cap-std does for
    /// Windows path lookups, so its destination cannot be redirected while the
    /// syscall runs. The target is link data, never an I/O authority.
    #[cfg(windows)]
    pub fn symlink_contents(
        &self,
        target: &Path,
        path: &Path,
        directory: bool,
    ) -> FsResult<()> {
        let relative = self.relative(path)?;
        if relative.file_name().is_none() {
            return Err(FsError::invalid_path(path, "link must have a leaf name"));
        }
        let (_pinned, parent) = self.pinned_parent(path)?;
        let _root_pins = &self.root_ancestors;
        let destination = self.physical.join(relative);
        if directory {
            std::os::windows::fs::symlink_dir(target, &destination)
        } else {
            std::os::windows::fs::symlink_file(target, &destination)
        }
        .map_err(|error| io_error(error, path))?;
        sync_dir(&parent, path)
    }
    pub fn read_link(&self, path: &Path) -> FsResult<PathBuf> {
        let (parent, leaf) = self.parent(path, false)?;
        parent.read_link_contents(leaf).map_err(|error| io_error(error, path))
    }
}
pub(crate) fn open_file_at(
    directory: &Dir,
    name: &std::ffi::OsStr,
    diagnostic: &Path,
) -> FsResult<std::fs::File> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let file = directory.open_with(name, &options).map_err(|error| {
        // Windows refuses to open a folder as a file, and says "access denied".
        if directory
            .symlink_metadata(name)
            .is_ok_and(|found| file_meta(&found).kind == FileKind::Directory)
        {
            FsError::new(FsErrorCode::WrongKind, "a folder is in the file's place")
                .with_path(diagnostic)
                .with_os(&error)
        } else {
            io_error(error, diagnostic)
        }
    })?;
    if file_meta(&file.metadata().map_err(|error| io_error(error, diagnostic))?).kind
        != FileKind::File
    {
        return Err(FsError::new(
            FsErrorCode::WrongKind,
            "snapshot content must be a regular file",
        )
        .with_path(diagnostic));
    }
    Ok(file.into_std())
}
fn open_child_dir(directory: &Dir, name: &std::ffi::OsStr, diagnostic: &Path) -> FsResult<Dir> {
    directory.open_dir_nofollow(name).map_err(|error| {
        if directory.symlink_metadata(name).is_ok_and(|metadata| is_link(&metadata)) {
            FsError::new(FsErrorCode::UnexpectedLink, "workspace directory is a symbolic link")
                .with_path(diagnostic)
        } else if error.kind() == std::io::ErrorKind::NotADirectory {
            FsError::new(FsErrorCode::WrongKind, "workspace parent is not a directory")
                .with_path(diagnostic)
        } else {
            io_error(error, diagnostic)
        }
    })
}
pub fn file_meta(metadata: &Metadata) -> FileMeta {
    let kind = if is_link(metadata) {
        FileKind::Symlink
    } else if metadata.is_dir() {
        FileKind::Directory
    } else if metadata.is_file() {
        FileKind::File
    } else {
        FileKind::Other
    };
    #[cfg(unix)]
    let executable = {
        use cap_std::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = false;
    FileMeta {
        kind,
        size: if kind == FileKind::File { metadata.len() } else { 0 },
        modified_ms: metadata
            .modified()
            .ok()
            .and_then(|time| system_time_to_millis(time.into_std())),
        read_only: metadata.permissions().readonly(),
        executable,
    }
}
pub fn sync_dir(directory: &Dir, diagnostic: &Path) -> FsResult<()> {
    #[cfg(unix)]
    {
        directory
            .open(".")
            .and_then(|file| file.sync_all())
            .map_err(|error| io_error(error, diagnostic))?;
    }
    #[cfg(not(unix))]
    let _ = (directory, diagnostic);
    Ok(())
}
pub fn io_error(error: std::io::Error, path: &Path) -> FsError {
    FsError::from_io(&error, Some(path), "retained workspace filesystem operation failed")
}

pub fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use cap_std::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.is_symlink()
    }
}
pub fn is_directory_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use cap_std::fs::MetadataExt;
        is_link(metadata) && metadata.file_attributes() & 0x10 != 0
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    fn scratch() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "cv-retained-windows-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&path).unwrap();
        path
    }
    #[test]
    fn every_windows_lookup_ancestor_is_pinned_against_rename() {
        let base = scratch();
        let root = base.join("workspace");
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        let filesystem = WorkspaceFs::open(&root).unwrap();
        let (pins, parent) = filesystem.pinned_parent(Path::new("a/b/link")).unwrap();
        assert!(std::fs::rename(root.join("a"), root.join("moved")).is_err());
        drop(parent);
        drop(pins);
        drop(filesystem);
        std::fs::remove_dir_all(base).unwrap();
    }
    #[test]
    fn absolute_windows_link_contents_roundtrip_without_touching_target() {
        let base = scratch();
        let root = base.join("workspace");
        std::fs::create_dir(&root).unwrap();
        let target = base.join("outside.bin");
        std::fs::write(&target, b"outside precious").unwrap();
        let link = root.join("link");
        std::os::windows::fs::symlink_file(&target, &link).unwrap();
        let contents = std::fs::read_link(&link).unwrap();
        std::fs::remove_file(&link).unwrap();
        let filesystem = WorkspaceFs::open(&root).unwrap();
        filesystem.symlink_contents(&contents, Path::new("link"), false).unwrap();
        assert_eq!(filesystem.read_link(Path::new("link")).unwrap(), contents);
        assert_eq!(std::fs::read(target).unwrap(), b"outside precious");
        drop(filesystem);
        std::fs::remove_dir_all(base).unwrap();
    }
}
