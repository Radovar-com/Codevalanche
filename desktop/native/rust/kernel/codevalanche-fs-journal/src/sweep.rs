//! Removal of abandoned atomic-publication staging files.

use crate::{FsError, FsResult};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

// A substring such as "budget.tmp.final.xlsx" is user data. Accept only
// the complete temporary names used by current and legacy publishers.
fn stage_owner(name: &str) -> Option<u32> {
    let decimal = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    if let Some(suffix) = name.strip_prefix(".creator-contained-fs-partial-") {
        if decimal(suffix) {
            // The first format used just a counter.
            return Some(0);
        }
        let (pid, serial) = suffix.split_once('-')?;
        let valid = decimal(serial) || serial.strip_suffix(".tmp")
            .and_then(|s| s.split_once('-'))
            .is_some_and(|(a, b)| decimal(a) && decimal(b));
        return (valid && decimal(pid)).then(|| pid.parse().ok()).flatten();
    }
    let (leaf, suffix) = name.rsplit_once(".tmp.")?;
    let (pid, nonce) = suffix.split_once('.')?;
    if leaf.is_empty() || !decimal(pid) {
        return None;
    }
    let hex = |part: &str| part.bytes().all(|b| b.is_ascii_hexdigit());
    let mut groups = nonce.split('-');
    let uuid = [8, 4, 4, 4, 12].into_iter().all(|length| {
        groups.next().is_some_and(|part| part.len() == length && hex(part))
    }) && groups.next().is_none();
    if !uuid && !(matches!(nonce.len(), 8 | 16 | 32) && hex(nonce)) {
        return None;
    }
    pid.parse().ok()
}

/// The contained API reserves this prefix, but an external editor can still
/// create similarly named documents. Only sweep known stages with no live owner.
pub fn is_abandoned_contained_stage(name: &str) -> bool {
    let Some(suffix) = name.strip_prefix(".creator-contained-fs-partial-") else {
        return false;
    };
    if let Some(serial) = suffix.strip_prefix("orphan-") {
        return !serial.is_empty() && serial.bytes().all(|b| b.is_ascii_digit());
    }
    stage_owner(name).is_some_and(|pid| !possibly_active(pid))
}

fn possibly_active(pid: u32) -> bool {
    if pid == 0 { return false; }
    #[cfg(windows)]
    return codevalanche_process_birth::process_alive(pid) != Some(false);
    #[cfg(not(windows))]
    crate::lock::is_process_alive(pid)
}
const IGNORED_DIRECTORIES: [&str; 3] = [".git", "node_modules", ".next"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AtomicTempSweepReport {
    pub removed_paths: Vec<PathBuf>,
}

/// Remove publication debris older than `stale_before_ms` without ever
/// following a symlink, junction, or other Windows reparse point.
///
/// Project reads run this first, so only a root that cannot be listed is an
/// error. Anything below it that cannot be listed, inspected or deleted is
/// passed over: it stays, and is not in `removed_paths`.
pub fn sweep_atomic_temp_files(
    workspace_root: &Path,
    stale_before_ms: i64,
) -> FsResult<AtomicTempSweepReport> {
    let mut candidates = Vec::new();
    match collect(workspace_root, &mut candidates) {
        Ok(()) => {}
        Err(error) if should_ignore_traversal_error(&error, workspace_root) => {}
        Err(error) => {
            return Err(FsError::from_io(
                &error,
                Some(workspace_root),
                "list directory during atomic temp sweep",
            ))
        }
    }
    candidates.sort();

    let mut removed_paths = Vec::new();
    for (path, pid) in candidates {
        // Without its kind and its age nothing proves that it is debris.
        let Ok(metadata) = fs::symlink_metadata(&path) else { continue };
        let Ok(modified) = modified_ms(&metadata, &path) else { continue };
        if !metadata.file_type().is_file() || metadata_is_link_or_reparse(&metadata)
            || modified >= stale_before_ms || possibly_active(pid)
        {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            removed_paths.push(path);
        }
    }

    Ok(AtomicTempSweepReport { removed_paths })
}

/// Fails only when `directory` itself cannot be listed to its end. What was
/// found until then is kept.
fn collect(directory: &Path, files: &mut Vec<(PathBuf, u32)>) -> io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else { continue };
        if file_type.is_dir() {
            if matches!(link_or_reparse_state(&path), Ok(Some(false))) {
                let name = entry.file_name();
                if !IGNORED_DIRECTORIES.iter().any(|ignored| name == *ignored) {
                    // Closed to this account, or gone: passed over.
                    let _ = collect(&path, files);
                }
            }
        } else if file_type.is_file() {
            if let Some(pid) = entry.file_name().to_str().and_then(stage_owner) {
                files.push((path, pid));
            }
        }
    }
    Ok(())
}

fn should_ignore_traversal_error(error: &io::Error, directory: &Path) -> bool {
    if transient_disappearance(error) {
        return true;
    }
    if error.kind() != io::ErrorKind::PermissionDenied {
        return false;
    }
    match fs::symlink_metadata(directory) {
        Ok(metadata) => !metadata.is_dir() || metadata_is_link_or_reparse(&metadata),
        Err(stat_error) => transient_disappearance(&stat_error),
    }
}

fn transient_disappearance(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory)
}

fn modified_ms(metadata: &fs::Metadata, path: &Path) -> FsResult<i64> {
    let modified = metadata.modified().map_err(|error| {
        FsError::from_io(&error, Some(path), "read atomic temp modification time")
    })?;
    let millis = match modified.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(duration) => duration.as_millis() as i128,
        Err(error) => -(error.duration().as_millis() as i128),
    };
    i64::try_from(millis).map_err(|_| FsError::limit_exceeded("atomic temp mtime exceeds i64"))
}

fn link_or_reparse_state(path: &Path) -> FsResult<Option<bool>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata_is_link_or_reparse(&metadata))),
        Err(error) if transient_disappearance(&error) => Ok(None),
        Err(error) => Err(FsError::from_io(&error, Some(path), "inspect atomic sweep directory")),
    }
}

use codevalanche_fs_journal_platform::sweep_link as metadata_is_link_or_reparse;

#[cfg(test)]
mod tests {
    use super::{link_or_reparse_state, should_ignore_traversal_error, sweep_atomic_temp_files};
    use std::fs;
    use std::time::{Duration, SystemTime};

    fn scratch(label: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-atomic-sweep-{label}-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("create scratch root");
        root
    }

    #[test]
    fn removes_only_stale_known_temp_families_and_skips_heavy_directories() {
        let root = scratch("families");
        let stale = root.join("nested/state.json.tmp.12.deadbeef");
        let contained = root.join("nested/.creator-contained-fs-partial-42");
        let fresh = root.join("nested/fresh.tmp.1.cafe");
        let ordinary = root.join("nested/ordinary.txt");
        let ignored = root.join("node_modules/pkg/stale.tmp.9.feed");
        fs::create_dir_all(stale.parent().unwrap()).expect("nested");
        fs::create_dir_all(ignored.parent().unwrap()).expect("ignored");
        for path in [&stale, &contained, &fresh, &ordinary, &ignored] {
            fs::write(path, b"payload").expect("seed file");
        }

        let now = SystemTime::now();
        let old = now - Duration::from_secs(60);
        let future = now + Duration::from_secs(60);
        for path in [&stale, &contained] {
            fs::File::options()
                .write(true)
                .open(path)
                .expect("open stale")
                .set_times(fs::FileTimes::new().set_modified(old))
                .expect("age stale temp");
        }
        fs::File::options()
            .write(true)
            .open(&fresh)
            .expect("open fresh")
            .set_times(fs::FileTimes::new().set_modified(future))
            .expect("keep temp fresh");
        let stale_before =
            now.duration_since(SystemTime::UNIX_EPOCH).expect("clock").as_millis() as i64;
        let report = sweep_atomic_temp_files(&root, stale_before).expect("sweep");

        assert_eq!(report.removed_paths, vec![contained.clone(), stale.clone()]);
        assert!(!stale.exists());
        assert!(!contained.exists());
        assert!(fresh.exists());
        assert!(ordinary.exists());
        assert!(ignored.exists());
        fs::remove_dir_all(root).expect("cleanup");
    }

    #[test]
    fn sibling_cleanup_keeps_user_documents_and_a_live_stage() {
        let root = scratch("safe-cleanup");
        let documents = [
            "budget.tmp.final.xlsx",
            "notes.tmp.12.bad.txt",
            "report.creator-contained-fs-partial-42",
            ".creator-contained-fs-partial-notes.md",
        ];
        for name in documents {
            fs::write(root.join(name), b"user").unwrap();
        }
        let target = root.join("document.txt");
        let options = crate::atomic::AtomicWriteOptions {
            temp_prefix: ".creator-contained-fs-partial-".into(),
            ..crate::atomic::AtomicWriteOptions::durable()
        };
        let mut writer = crate::atomic::AtomicWrite::begin(&target, &options, &crate::FsLimits::DEFAULT).unwrap();
        writer.write_all(b"new").unwrap();
        writer.prepare().unwrap();
        let report = sweep_atomic_temp_files(&root, i64::MAX).unwrap();
        assert!(report.removed_paths.is_empty(), "{report:?}");
        writer.commit_writable().unwrap();
        assert_eq!(fs::read(target).unwrap(), b"new");
        for name in documents {
            assert_eq!(fs::read(root.join(name)).unwrap(), b"user");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn permission_denied_is_ignored_only_when_the_directory_was_replaced() {
        let root = scratch("permission-filter");
        let replaced = root.join("replaced");
        let stable = root.join("stable");
        fs::write(&replaced, b"now a file").expect("seed replacement");
        fs::create_dir(&stable).expect("seed directory");
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);

        assert!(should_ignore_traversal_error(&denied, &replaced));
        assert!(!should_ignore_traversal_error(&denied, &stable));
        assert!(should_ignore_traversal_error(
            &std::io::Error::from(std::io::ErrorKind::NotFound),
            &root.join("gone")
        ));
        fs::remove_dir_all(root).expect("cleanup");
    }

    #[test]
    fn a_directory_that_disappears_before_reparse_inspection_is_transient() {
        let root = scratch("vanished-entry");
        let vanished = root.join("gone");
        assert_eq!(link_or_reparse_state(&vanished).expect("inspect"), None);
        fs::remove_dir_all(root).expect("cleanup");
    }

    /// A stage of a process that is gone everywhere: no process has the number 0.
    fn seed_stage(directory: &std::path::Path) -> std::path::PathBuf {
        fs::create_dir_all(directory).expect("stage folder");
        let path = directory.join("state.json.tmp.0.deadbeef");
        fs::write(&path, b"stage").expect("seed stage");
        path
    }

    /// `closed` takes away, or gives back, what `right` names for this folder.
    /// False: this account is not held by it (root), so nothing can be proven.
    fn set_closed(directory: &std::path::Path, closed: bool, right: Right) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = match (closed, &right) {
                (false, _) => 0o755,
                (true, Right::List) => 0o000,
                (true, Right::Delete) => 0o555,
            };
            fs::set_permissions(directory, fs::Permissions::from_mode(mode)).expect("chmod");
        }
        #[cfg(windows)]
        {
            // Everyone, by its number: list, or delete a child and any file below.
            let rule = match right {
                Right::List => "*S-1-1-0:(RD)",
                Right::Delete => "*S-1-1-0:(OI)(CI)(DE,DC)",
            };
            let mut command = std::process::Command::new("icacls.exe");
            command.arg(directory);
            if closed {
                command.args(["/deny", rule]);
            } else {
                command.args(["/remove:d", "*S-1-1-0"]);
            }
            assert!(command.output().expect("icacls").status.success());
        }
        let held = match right {
            Right::List => fs::read_dir(directory).is_err(),
            Right::Delete => fs::remove_file(directory.join("probe")).is_err(),
        };
        if closed && !held {
            eprintln!("SKIPPED, NOT PROVEN: this account is not held by permissions (root?)");
        }
        held
    }
    enum Right {
        List,
        Delete,
    }

    #[test]
    fn a_folder_that_may_not_be_listed_is_passed_over() {
        let root = scratch("closed-folder");
        // On both sides of the closed folder, whatever order the system lists in.
        let open = [seed_stage(&root.join("a")), seed_stage(&root.join("c"))];
        let closed = root.join("b");
        let kept = seed_stage(&closed);
        if set_closed(&closed, true, Right::List) {
            let report = sweep_atomic_temp_files(&root, i64::MAX);
            set_closed(&closed, false, Right::List);
            assert_eq!(report.expect("the sweep goes on").removed_paths, open);
            assert!(kept.exists());
        }
        set_closed(&closed, false, Right::List);
        fs::remove_dir_all(root).expect("cleanup");
    }

    #[test]
    fn a_stage_that_may_not_be_deleted_is_kept_and_not_reported() {
        let root = scratch("kept-stage");
        let open = [seed_stage(&root.join("a")), seed_stage(&root.join("c"))];
        let closed = root.join("b");
        let kept = seed_stage(&closed);
        fs::write(closed.join("probe"), b"").expect("probe");
        if set_closed(&closed, true, Right::Delete) {
            let report = sweep_atomic_temp_files(&root, i64::MAX);
            set_closed(&closed, false, Right::Delete);
            assert_eq!(report.expect("the sweep goes on").removed_paths, open);
            assert!(kept.exists());
        }
        set_closed(&closed, false, Right::Delete);
        fs::remove_dir_all(root).expect("cleanup");
    }

    #[test]
    fn a_root_that_may_not_be_listed_is_still_an_error() {
        let root = scratch("closed-root");
        let kept = seed_stage(&root);
        if set_closed(&root, true, Right::List) {
            let report = sweep_atomic_temp_files(&root, i64::MAX);
            set_closed(&root, false, Right::List);
            assert_eq!(report.expect_err("the root").code, crate::FsErrorCode::PermissionDenied);
            assert!(kept.exists());
        }
        set_closed(&root, false, Right::List);
        fs::remove_dir_all(root).expect("cleanup");
    }

    #[cfg(unix)]
    #[test]
    fn never_descends_through_directory_symlinks() {
        use std::os::unix::fs::symlink;

        let root = scratch("symlink-root");
        let outside = scratch("symlink-outside");
        let precious = outside.join("precious.tmp.9.dead");
        fs::write(&precious, b"keep").expect("seed outside");
        symlink(&outside, root.join("linked")).expect("link outside");

        let report = sweep_atomic_temp_files(&root, i64::MAX).expect("sweep");
        assert!(report.removed_paths.is_empty());
        assert!(precious.exists());

        fs::remove_file(root.join("linked")).expect("unlink");
        fs::remove_dir_all(root).expect("cleanup root");
        fs::remove_dir_all(outside).expect("cleanup outside");
    }
}
