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
pub fn sweep_atomic_temp_files(
    workspace_root: &Path,
    stale_before_ms: i64,
) -> FsResult<AtomicTempSweepReport> {
    let mut candidates = Vec::new();
    collect(workspace_root, &mut candidates)?;
    candidates.sort();

    let mut removed_paths = Vec::new();
    for (path, pid) in candidates {
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if transient_disappearance(&error) => continue,
            Err(error) => return Err(FsError::from_io(&error, Some(&path), "inspect atomic temp")),
        };
        if !metadata.file_type().is_file() || metadata_is_link_or_reparse(&metadata)
            || modified_ms(&metadata, &path)? >= stale_before_ms || possibly_active(pid)
        {
            continue;
        }
        match fs::remove_file(&path) {
            Ok(()) => removed_paths.push(path),
            Err(error) if transient_disappearance(&error) => {}
            Err(error) => {
                return Err(FsError::from_io(&error, Some(&path), "remove stale atomic temp"))
            }
        }
    }

    Ok(AtomicTempSweepReport { removed_paths })
}

fn collect(directory: &Path, files: &mut Vec<(PathBuf, u32)>) -> FsResult<()> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if should_ignore_traversal_error(&error, directory) => return Ok(()),
        Err(error) => {
            return Err(FsError::from_io(
                &error,
                Some(directory),
                "list directory during atomic temp sweep",
            ))
        }
    };

    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) if transient_disappearance(&error) => continue,
            Err(error) => {
                return Err(FsError::from_io(
                    &error,
                    Some(directory),
                    "read directory entry during atomic temp sweep",
                ))
            }
        };
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) if transient_disappearance(&error) => continue,
            Err(error) => {
                return Err(FsError::from_io(
                    &error,
                    Some(&path),
                    "inspect directory entry during atomic temp sweep",
                ))
            }
        };

        if file_type.is_dir() {
            if matches!(link_or_reparse_state(&path)?, Some(false)) {
                let name = entry.file_name();
                if !IGNORED_DIRECTORIES.iter().any(|ignored| name == *ignored) {
                    collect(&path, files)?;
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
