//! Filesystem replay shared by transaction recovery and external-turn recovery.
//! All workspace effects use retained directory capabilities, not checked paths.
use crate::atomic::AtomicWriteOptions;
use crate::blobs::BlobStore;
use crate::capability::{io_error, sync_dir, WorkspaceFs};
use crate::error::{FsError, FsErrorCode, FsResult};
use crate::limits::FsLimits;
use crate::meta::FileMeta;
use crate::paths::{join_within, validate_within};
use cap_fs_ext::DirExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
static DIRECTORY_STAGE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// A diagnostic path, never an I/O authority. Actual replay re-resolves names
/// relative to retained handles even if this check preceded a directory swap.
pub(crate) fn checked_path(root: &Path, path: &Path) -> FsResult<PathBuf> {
    let relative = validate_within(root, path)?;
    if relative.as_str().is_empty() {
        return Err(FsError::invalid_path(path, "recovery cannot replace the workspace root"));
    }
    let filesystem = WorkspaceFs::open(root)?;
    match filesystem.parent(path, false) {
        Ok(_) => {}
        Err(error) if matches!(error.code, FsErrorCode::NotFound | FsErrorCode::WrongKind) => {}
        Err(error) => return Err(error),
    }
    Ok(join_within(root, &relative))
}

pub(crate) fn restore_file(
    filesystem: &WorkspaceFs,
    store: &BlobStore,
    digest: &str,
    path: &Path,
    prior: &FileMeta,
    unix_mode: Option<u32>,
    limits: &FsLimits,
    stage_prefix: Option<&str>,
) -> FsResult<()> {
    let (parent, name) = filesystem.parent(path, true)?;
    let mut options = AtomicWriteOptions::durable();
    if let Some(prefix) = stage_prefix {
        options.temp_prefix = prefix.into();
    }
    let mut writer = crate::capability::begin_at(&parent, &name, path, &options, limits)?;
    store.copy_verified_to(digest, &mut writer, limits)?;
    let existing = match parent.symlink_metadata(&name) {
        Ok(metadata) => metadata.permissions(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => parent
            .symlink_metadata(writer.temp_path().file_name().unwrap())
            .map_err(|error| io_error(error, path))?
            .permissions(),
        Err(error) => return Err(io_error(error, path)),
    };
    let permissions = desired_permissions(existing, prior, unix_mode);
    // Convert through the existing temp handle; obtaining a std permission
    // value must not reopen the diagnostic path after a parent swap.
    crate::capability::set_cap_permissions(&mut writer, permissions)?;
    // A turn removed this name before: whatever is there now was saved since.
    if stage_prefix.is_some() {
        return crate::capability::commit_new(writer, filesystem);
    }
    writer.commit()?;
    Ok(())
}

pub(crate) fn delete_exact(filesystem: &WorkspaceFs, path: &Path) -> FsResult<()> {
    let (parent, name) = match filesystem.parent(path, false) {
        Ok(value) => value,
        Err(error) if matches!(error.code, FsErrorCode::NotFound | FsErrorCode::WrongKind) => {
            return Ok(())
        }
        Err(error) => return Err(error),
    };
    let metadata = match parent.symlink_metadata(&name) {
        Ok(value) => value,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(())
        }
        Err(error) => return Err(io_error(error, path)),
    };
    if metadata.is_dir() {
        parent.remove_dir(&name).map_err(|error| io_error(error, path))?;
    } else {
        #[cfg(windows)]
        if !metadata.is_symlink() && metadata.permissions().readonly() {
            let mut permissions = metadata.permissions();
            permissions.set_readonly(false);
            parent
                .set_symlink_permissions(&name, permissions)
                .map_err(|error| io_error(error, path))?;
        }
        #[cfg(windows)]
        let removed = if crate::capability::is_directory_link(&metadata) {
            parent.remove_dir(&name)
        } else {
            parent.remove_file(&name)
        };
        #[cfg(not(windows))]
        let removed = parent.remove_file(&name);
        removed.map_err(|error| io_error(error, path))?;
    }
    sync_dir(&parent, path)
}

pub(crate) fn create_dir_with_permissions(
    filesystem: &WorkspaceFs,
    path: &Path,
    prior: &FileMeta,
    unix_mode: Option<u32>,
    stage_prefix: &str,
) -> FsResult<()> {
    let (parent, name) = filesystem.parent(path, true)?;
    match parent.symlink_metadata(&name) {
        Ok(metadata) if metadata.is_dir() && !crate::capability::is_link(&metadata) => {
            return Ok(())
        }
        Ok(_) => {
            return Err(FsError::new(FsErrorCode::WrongKind, "replay directory name is occupied")
                .with_path(path))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(io_error(error, path)),
    }
    if stage_prefix.is_empty()
        || stage_prefix.len() > 64
        || stage_prefix.contains(['/', '\\', ':', '\0'])
    {
        return Err(FsError::invalid_path(path, "invalid replay directory staging prefix"));
    }
    let mut stage = None;
    for _ in 0..64 {
        let serial = DIRECTORY_STAGE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let candidate = format!("{stage_prefix}{}-{serial}", std::process::id());
        match parent.create_dir(&candidate) {
            Ok(()) => {
                stage = Some(candidate);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(io_error(error, path)),
        }
    }
    let stage = stage.ok_or_else(|| {
        FsError::new(FsErrorCode::AlreadyExists, "replay directory stage names are occupied")
            .with_path(path)
    })?;
    let outcome = (|| {
        let directory = parent.open_dir_nofollow(&stage).map_err(|error| io_error(error, path))?;
        #[cfg(unix)]
        {
        let handle = directory.open(".").map_err(|error| io_error(error, path))?;
        let permissions = desired_permissions(
            handle.metadata().map_err(|error| io_error(error, path))?.permissions(),
            prior,
            unix_mode,
        );
        handle.set_permissions(permissions).map_err(|error| io_error(error, path))?;
        #[cfg(unix)]
        handle.sync_all().map_err(|error| io_error(error, path))?;
        drop(handle);
        }
        #[cfg(not(unix))]
        {
            let permissions = desired_permissions(
                directory.dir_metadata().map_err(|error| io_error(error, path))?.permissions(),
                prior,
                unix_mode,
            );
            // A directory cannot be opened as an ordinary readable file on
            // Windows. Keep permission changes relative to its retained handle.
            directory.set_symlink_permissions(".", permissions).map_err(|error| io_error(error, path))?;
        }
        drop(directory);
        parent.rename(&stage, &parent, &name).map_err(|error| io_error(error, path))?;
        sync_dir(&parent, path)
    })();
    if outcome.is_err() {
        let _ = parent.remove_dir(&stage);
    }
    outcome
}

pub(crate) fn restore_permissions(
    filesystem: &WorkspaceFs,
    path: &Path,
    prior: &FileMeta,
    unix_mode: Option<u32>,
) -> FsResult<()> {
    let (parent, name) = filesystem.parent(path, false)?;
    let metadata = parent.symlink_metadata(&name).map_err(|error| io_error(error, path))?;
    if crate::capability::is_link(&metadata) {
        return Err(FsError::new(
            FsErrorCode::UnexpectedLink,
            "cannot set replay permissions on a link",
        )
        .with_path(path));
    }
    let permissions = desired_permissions(metadata.permissions(), prior, unix_mode);
    #[cfg(unix)]
    {
        let handle = if metadata.is_dir() {
            filesystem.open_dir(path)?.open(".").map_err(|error| io_error(error, path))?
        } else {
            cap_std::fs::File::from_std(filesystem.open_file(path)?)
        };
        handle.set_permissions(permissions).map_err(|error| io_error(error, path))?;
        handle.sync_all().map_err(|error| io_error(error, path))?;
    }
    #[cfg(not(unix))]
    parent.set_symlink_permissions(&name, permissions).map_err(|error| io_error(error, path))?;
    sync_dir(&parent, path)
}
fn desired_permissions(
    mut permissions: cap_std::fs::Permissions,
    prior: &FileMeta,
    unix_mode: Option<u32>,
) -> cap_std::fs::Permissions {
    #[cfg(unix)]
    {
        use cap_std::fs::PermissionsExt;
        let mode = permissions.mode();
        permissions.set_mode(unix_mode.unwrap_or_else(|| {
            if prior.executable {
                mode | 0o111
            } else {
                mode & !0o111
            }
        }));
    }
    #[cfg(windows)]
    {
        let _ = unix_mode;
        permissions.set_readonly(prior.read_only);
    }
    #[cfg(not(any(unix, windows)))]
    let _ = (prior, unix_mode);
    permissions
}
pub(crate) fn create_symlink(
    filesystem: &WorkspaceFs,
    target: &Path,
    path: &Path,
    directory: bool,
) -> FsResult<()> {
    let (parent, name) = filesystem.parent(path, true)?;
    #[cfg(windows)]
    let _ = &name;
    #[cfg(unix)]
    {
        let _ = directory;
        parent.symlink_contents(target, &name).map_err(|error| io_error(error, path))?;
    }
    #[cfg(windows)]
    filesystem.symlink_contents(target, path, directory)?;
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (target, directory);
        return Err(FsError::new(FsErrorCode::UnexpectedLink, "symbolic links unsupported"));
    }
    sync_dir(&parent, path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn checked_parent_swap_cannot_redirect_blob_restore_outside_the_workspace() {
        let serial = DIRECTORY_STAGE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let base =
            std::env::temp_dir().join(format!("cv-replay-swap-{}-{serial}", std::process::id()));
        let root = base.join("workspace");
        let outside = base.join("outside");
        fs::create_dir_all(root.join("parent")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let target = root.join("parent/file");
        fs::write(&target, b"inside").unwrap();
        fs::write(outside.join("file"), b"outside precious").unwrap();
        let prior = FileMeta::read(&target).unwrap();
        let store = BlobStore::open(&base.join("blobs")).unwrap();
        let digest = store.put_bytes(b"restored", &FsLimits::DEFAULT).unwrap();
        let checked = checked_path(&root, Path::new("parent/file")).unwrap();
        fs::rename(root.join("parent"), root.join("parked")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("parent")).unwrap();
        let filesystem = WorkspaceFs::open(&root).unwrap();
        let outcome = restore_file(
            &filesystem,
            &store,
            &digest,
            &checked,
            &prior,
            None,
            &FsLimits::DEFAULT,
            None,
        );
        let actual = fs::read(outside.join("file")).unwrap();
        fs::remove_dir_all(&base).unwrap();
        assert_eq!(
            actual, b"outside precious",
            "a prior path check must not authorize following a later outside link"
        );
        assert!(outcome.is_err(), "a replaced parent must be refused");
    }

    #[test]
    fn checked_parent_swap_cannot_redirect_delete_or_permission_replay() {
        let serial = DIRECTORY_STAGE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir()
            .join(format!("cv-replay-delete-swap-{}-{serial}", std::process::id()));
        let root = base.join("workspace");
        let outside = base.join("outside");
        fs::create_dir_all(root.join("parent")).unwrap();
        fs::create_dir(&outside).unwrap();
        let target = root.join("parent/file");
        let precious = outside.join("file");
        fs::write(&target, b"inside").unwrap();
        fs::write(&precious, b"outside precious").unwrap();
        fs::set_permissions(&precious, fs::Permissions::from_mode(0o640)).unwrap();
        let prior = FileMeta::read(&target).unwrap();
        let filesystem = WorkspaceFs::open(&root).unwrap();
        let checked = checked_path(&root, Path::new("parent/file")).unwrap();
        fs::rename(root.join("parent"), root.join("parked")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("parent")).unwrap();
        assert!(restore_permissions(&filesystem, &checked, &prior, Some(0o777)).is_err());
        assert!(delete_exact(&filesystem, &checked).is_err());
        assert_eq!(fs::read(&precious).unwrap(), b"outside precious");
        assert_eq!(fs::metadata(&precious).unwrap().permissions().mode() & 0o7777, 0o640);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn new_directory_publishes_the_requested_mode_without_stage_litter() {
        let serial = DIRECTORY_STAGE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let base =
            std::env::temp_dir().join(format!("cv-replay-mode-{}-{serial}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let target = base.join("restored");
        let prior = FileMeta {
            kind: crate::meta::FileKind::Directory,
            size: 0,
            modified_ms: None,
            read_only: false,
            executable: true,
        };
        create_dir_with_permissions(
            &WorkspaceFs::open(&base).unwrap(),
            &target,
            &prior,
            Some(0o777),
            ".creator-turn-test-",
        )
        .unwrap();
        assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o7777, 0o777);
        assert_eq!(fs::read_dir(&base).unwrap().count(), 1);
        fs::remove_dir_all(&base).unwrap();
    }
}
