//! Small filesystem helpers: ancestry, subtree walks, staging and permission bits.

use super::*;

/// Component-wise containment with ASCII case folded.
///
/// [`SafeRelPath::starts_with`] compares byte-exactly and its documentation
/// hands this case explicitly to the caller. Conflict detection is that caller:
/// on Windows and default macOS, `Src/main.rs` and `src/main.rs` are one file,
/// and a plan that writes both is a plan whose second write silently wins.
/// Folding only ASCII is the honest limit — a full Unicode fold needs a case
/// table this crate will not carry, and the names Codevalanche writes are the ones
/// ASCII covers.
pub(super) fn is_at_or_under(child: &SafeRelPath, ancestor: &SafeRelPath) -> bool {
    let (child, ancestor) = (child.as_str(), ancestor.as_str());
    if ancestor.is_empty() {
        return true;
    }
    if child.len() < ancestor.len() {
        return false;
    }
    let (head, tail) = child.as_bytes().split_at(ancestor.len());
    head.eq_ignore_ascii_case(ancestor.as_bytes()) && matches!(tail.first(), None | Some(b'/'))
}

/// The ancestors of `rel` that do not exist yet, outermost first.
///
/// Walks upward from the path's own parent and stops at the first directory
/// that exists, so the result is exactly the chain a create would bring into
/// being — which is exactly the chain a rollback has to remove.
pub(super) fn missing_ancestors(root: &Path, rel: &SafeRelPath) -> FsResult<Vec<SafeRelPath>> {
    let mut chain: Vec<SafeRelPath> = Vec::new();
    let mut cursor = rel.parent();
    while let Some(current) = cursor {
        if current.as_str().is_empty() {
            break;
        }
        let meta = FileMeta::read(&paths::join_within(root, &current))?;
        match meta.kind {
            FileKind::Directory => break,
            FileKind::Absent => {
                cursor = current.parent();
                chain.push(current);
            }
            other => {
                return Err(FsError::new(
                    FsErrorCode::WrongKind,
                    format!("`{}` is a {}, not a directory", current.as_str(), other.as_str()),
                )
                .with_path(current.as_str()))
            }
        }
    }
    chain.reverse();
    Ok(chain)
}

/// Every path under `dir`, parents before children, within the walk budgets.
///
/// An explicit stack, never recursion: the depth of a user's directory tree is
/// input, and input that chooses the stack depth is input that can end the
/// process. A symlink anywhere in the subtree is refused rather than followed —
/// a recursive delete that follows a junction deletes whatever is on the other
/// end of it, which on a Windows workspace is routinely `node_modules` in
/// another repository.
pub(super) fn walk_subtree(
    root: &Path,
    dir: &SafeRelPath,
    limits: &FsLimits,
) -> FsResult<Vec<SafeRelPath>> {
    let mut found: Vec<SafeRelPath> = Vec::new();
    let mut stack: Vec<SafeRelPath> = vec![dir.clone()];
    let mut visited: usize = 0;

    while let Some(current) = stack.pop() {
        let absolute = paths::join_within(root, &current);
        let listing = match fs::read_dir(&absolute) {
            Ok(listing) => listing,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(FsError::from_io(
                    &error,
                    Some(&absolute),
                    "could not list a directory being removed",
                ))
            }
        };

        for entry in listing {
            let entry = entry.map_err(|error| {
                FsError::from_io(&error, Some(&absolute), "could not read a directory entry")
            })?;
            visited += 1;
            if visited > limits.max_walk_entries {
                return Err(FsError::limit_exceeded(format!(
                    "recursive delete would touch more than {} entries",
                    limits.max_walk_entries
                ))
                .with_path(dir.as_str()));
            }

            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                return Err(FsError::invalid_path(
                    entry.path(),
                    "directory entry is not valid UTF-8, so it cannot be journalled or restored",
                ));
            };
            let child = SafeRelPath::parse(Path::new(&format!("{}/{name}", current.as_str())))?;
            limits.check_depth(child.depth())?;

            let meta = FileMeta::read(&entry.path())?;
            match meta.kind {
                FileKind::Directory => {
                    found.push(child.clone());
                    stack.push(child);
                }
                FileKind::File => found.push(child),
                FileKind::Symlink => {
                    return Err(FsError::new(
                        FsErrorCode::UnexpectedLink,
                        "a symlink, junction, or reparse point is inside the directory; this \
                         kernel will not delete through one",
                    )
                    .with_path(child.as_str()))
                }
                FileKind::Other => {
                    return Err(FsError::new(
                        FsErrorCode::WrongKind,
                        "a device, pipe, or socket is inside the directory and has no pre-image",
                    )
                    .with_path(child.as_str()))
                }
                FileKind::Absent => {}
            }
        }
    }
    Ok(found)
}

/// How replacement content is staged: durable, permissions preserved, and no
/// parent creation, because prepare creates and journals the chain itself so a
/// rollback knows which directories to take back out.
pub(super) fn staging_options() -> AtomicWriteOptions {
    AtomicWriteOptions { create_parents: false, ..AtomicWriteOptions::durable() }
}

/// Creates the per-transaction scratch directory, tolerating one a dead process
/// left behind.
///
/// The root lock is already held, so any leftover here belongs to a process
/// that is gone; refusing on its account would let one crash fence a
/// deterministic transaction id off forever.
pub(super) fn open_staging(dir: &Path) -> FsResult<()> {
    fs::create_dir_all(dir)
        .map_err(|error| FsError::from_io(&error, Some(dir), "could not create the staging area"))
}

/// Removes a directory only if it is empty.
///
/// Used for every directory this crate created and now wants back. Never
/// `remove_dir_all`: the only directories this reaches are ones the transaction
/// brought into existence, and one that is *not* empty is one somebody else has
/// started using — sweeping its contents to tidy up after ourselves is how a
/// rollback becomes the incident.
pub(super) fn remove_dir_if_empty(dir: &Path) -> FsResult<()> {
    match fs::remove_dir(dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(FsError::from_io(
            &error,
            Some(dir),
            "could not remove directory; this kernel removes only empty ones, so entries are \
             still in it",
        )),
    }
}

/// Whether a `SetPermissions` would change anything observable on this
/// platform.
///
/// Windows has no executable bit — [`FileMeta`] reports `false` there always —
/// so comparing it would make every request for `executable: true` look like a
/// change that then does not happen, and the receipt would claim work nobody
/// did.
#[cfg(unix)]
pub(super) fn permissions_already_match(
    meta: &FileMeta,
    read_only: bool,
    executable: bool,
) -> bool {
    meta.read_only == read_only && meta.executable == executable
}

#[cfg(not(unix))]
pub(super) fn permissions_already_match(meta: &FileMeta, read_only: bool, _executable: bool) -> bool {
    meta.read_only == read_only
}

/// Sets only the bits this crate claims to control.
///
/// On unix the owner write bit carries `read_only` and the three execute bits
/// carry `executable`; every other bit of the mode is left exactly as it was,
/// because a permissions change requested for one attribute must not reset the
/// group and other bits somebody configured deliberately.
#[cfg(unix)]
pub(super) fn set_permission_bits(path: &Path, read_only: bool, executable: bool) -> FsResult<()> {
    use std::os::unix::fs::PermissionsExt as _;

    let metadata = fs::metadata(path)
        .map_err(|error| FsError::from_io(&error, Some(path), "could not read permissions"))?;
    let mut mode = metadata.permissions().mode();
    if executable {
        mode |= 0o111;
    } else {
        mode &= !0o111;
    }
    if read_only {
        mode &= !0o222;
    } else {
        mode |= 0o200;
    }
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|error| FsError::from_io(&error, Some(path), "could not set permissions"))
}

/// On Windows the only bit `std` exposes is the read-only attribute, and it is
/// the only one this crate claims to set. The executable flag is ignored rather
/// than emulated: executability there is a property of the file extension, and
/// renaming the user's file to make it "executable" is not a permissions
/// change.
#[cfg(not(unix))]
pub(super) fn set_permission_bits(path: &Path, read_only: bool, _executable: bool) -> FsResult<()> {
    let mut permissions = fs::metadata(path)
        .map_err(|error| FsError::from_io(&error, Some(path), "could not read permissions"))?
        .permissions();
    permissions.set_readonly(read_only);
    fs::set_permissions(path, permissions)
        .map_err(|error| FsError::from_io(&error, Some(path), "could not set permissions"))
}
