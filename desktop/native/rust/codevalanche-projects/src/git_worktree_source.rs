use super::{execute, git_path, json, run, ProjectsError, ProjectsResult, Value};
use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode, Refusal};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{Read, Seek, SeekFrom},
    ops::Range,
    path::{Path, PathBuf},
};

pub(super) struct Snapshot {
    pub(super) head: String,
    pub(super) provenance: Value,
    files: BTreeMap<String, Option<Range<u64>>>,
    spool: Option<RefCell<File>>,
}

fn names(root: &Path, args: &[&str]) -> ProjectsResult<BTreeSet<String>> {
    let output = execute(root, args, None, false)?;
    Ok(output
        .split(|byte| *byte == 0)
        .filter(|item| !item.is_empty())
        .filter_map(|item| std::str::from_utf8(item).ok().map(str::to_owned))
        .collect())
}

fn eligible(path: &str) -> bool {
    if path.ends_with('/') {
        return false;
    }
    let mut parts = path.split('/').peekable();
    let mut parent = "";
    while let Some(name) = parts.next() {
        if parts.peek().is_some() && crate::files::tree::generated(name, parent) {
            return false;
        }
        parent = name;
    }
    crate::files::tree::readable(path).is_ok_and(|normalized| normalized == path)
}

fn filesystem(root: &Path, mode: GrantMode) -> ProjectsResult<ContainedFs> {
    crate::fs::assert_physical_directory(root)?;
    FsGrant::new(root, mode)
        .map(ContainedFs::open)
        .map_err(snapshot_error)
}

fn snapshot_error(error: impl std::fmt::Display) -> ProjectsError {
    ProjectsError::new(409, "worktree_source_unavailable", &error.to_string())
}

fn conflicts(a: &str, b: &str) -> bool {
    let (a, b) = if cfg!(windows) {
        (a.to_lowercase(), b.to_lowercase())
    } else {
        (a.to_owned(), b.to_owned())
    };
    a == b
        || a.strip_prefix(&b)
            .is_some_and(|suffix| suffix.starts_with('/'))
        || b.strip_prefix(&a)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

impl Snapshot {
    pub(super) fn capture(m: &Value, root: &Path, start: &str, local: bool) -> ProjectsResult<Self> {
        // The app's own changes of these files wait while they are read, not while Git copies.
        let _files = local.then(|| crate::files::MutationGuard::for_drafts(m));
        crate::read_scope::one_read(|| Self::read(root, start, local))
    }
    fn read(root: &Path, start: &str, local: bool) -> ProjectsResult<Self> {
        let head = run(
            root,
            &[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{start}^{{commit}}"),
            ],
        )?
        .trim()
        .to_owned();
        let branch = run(root, &["branch", "--show-current"])?.trim().to_owned();
        let dirty = !execute(
            root,
            &["status", "--porcelain", "-z", "--untracked-files=normal"],
            None,
            false,
        )?
        .is_empty();
        let mut files = BTreeMap::new();
        let mut spool: Option<File> = None;
        let mut skipped_links = Vec::new();
        if local {
            let source = filesystem(root, GrantMode::ReadOnly)?;
            let mut changed = names(
                root,
                &["diff", "--name-only", "--no-renames", "-z", &head, "--"],
            )?;
            let mut deleted = names(
                root,
                &["diff", "--name-only", "--diff-filter=D", "--no-renames", "-z", &head, "--"],
            )?;
            deleted.extend(names(root, &["ls-files", "--deleted", "-z"])?);
            let untracked = names(root, &["ls-files", "--others", "--exclude-standard", "-z"])?;
            changed.extend(names(root, &["ls-files", "--modified", "-z"])?);
            changed.extend(deleted.iter().cloned());
            changed.extend(untracked.iter().cloned());
            let mut ignored = names(
                root,
                &["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"],
            )?;
            // A staged deletion can be recreated as an ignored untracked
            // file. It is still listed by the diff against HEAD.
            ignored.extend(names(
                root,
                &["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
            )?);
            for path in changed.into_iter().filter(|path| {
                eligible(path)
                    && !ignored.contains(path)
                    && !path.match_indices('/').any(|(end, _)| ignored.contains(&path[..=end]))
            }) {
                // Treat Git's deletion as authoritative when a parent
                // directory was replaced by a file on disk.
                if deleted.contains(&path) && !untracked.contains(&path) {
                    files.insert(path, None);
                    continue;
                }
                let checked = match source.resolve(&path, Access::Read) {
                    Ok(path) => path,
                    Err(Refusal::PathReparsePoint { .. } | Refusal::PathHardLink { .. }) => {
                        skipped_links.push(path);
                        continue
                    }
                    Err(error) => return Err(snapshot_error(error)),
                };
                let span = match std::fs::metadata(checked) {
                    Ok(m) if m.is_file() => {
                        let spool = match &mut spool {
                            Some(spool) => spool,
                            none => none.insert(tempfile::tempfile().map_err(|error| {
                                snapshot_error(format!("Cannot stage local file {path}: {error}"))
                            })?),
                        };
                        let start = spool.stream_position()?;
                        let size = source.copy_to(&path, spool).map_err(|error| {
                            snapshot_error(format!("Cannot capture local file {path}: {error}"))
                        })?;
                        Some(start..start + size)
                    }
                    Ok(m) if m.is_dir() => None,
                    Ok(_) => continue,
                    Err(e)
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                        ) =>
                    {
                        None
                    }
                    Err(e) => return Err(e.into()),
                };
                files.insert(path, span);
            }
        }
        if local && run(root, &["rev-parse", "HEAD"])?.trim() != head {
            return Err(snapshot_error(
                "The source changed commits while its local files were being captured.",
            ));
        }
        if let Some(path) = local.then(crate::read_scope::unsettled).flatten() {
            let path = git_path(path.strip_prefix(root).unwrap_or(&path));
            return Err(snapshot_error(format!("Cannot capture local file {path}: it changed meanwhile")));
        }
        let mut provenance = json!({
            "mode": if local { "local" } else { "commit" },
            "repository": git_path(root),
            "branch": (!branch.is_empty()).then_some(branch),
            "commit": head,
            "hasLocalChanges": dirty,
            "copiedPaths": files.len(),
            "index": "commit",
        });
        if local {
            provenance["skippedLinks"] = json!({"count": skipped_links.len(), "paths": skipped_links});
        }
        Ok(Self {
            head,
            provenance,
            files,
            spool: spool.map(RefCell::new),
        })
    }

    pub(super) fn apply(&self, checkout: &Path) -> ProjectsResult<()> {
        if run(checkout, &["rev-parse", "HEAD"])?.trim() != self.head {
            return Err(snapshot_error(
                "The copy changed branches or commits while it was being created.",
            ));
        }
        if self.files.is_empty() {
            return Ok(());
        }
        // Native checkout hooks can write files. Preserve the hook's work if it
        // overlaps a file the owner chose to copy.
        let mut changed = names(
            checkout,
            &[
                "diff",
                "--name-only",
                "--no-renames",
                "-z",
                &self.head,
                "--",
            ],
        )?;
        changed.extend(names(checkout, &["ls-files", "--others", "-z"])?);
        if self
            .files
            .keys()
            .any(|path| changed.iter().any(|existing| conflicts(path, existing)))
        {
            return Err(snapshot_error(
                "The checkout already contains changes at one of the captured paths.",
            ));
        }

        let target = filesystem(checkout, GrantMode::ReadWrite)?;
        let mut parents = BTreeSet::new();
        for (path, span) in &self.files {
            if span.is_none() && target.exists(path).map_err(snapshot_error)? {
                target.remove_file(path).map_err(snapshot_error)?;
                parents.extend(path.match_indices('/').map(|(end, _)| &path[..end]));
            }
        }
        // Tracked descendants are gone. Remove only their empty parents so
        // a file can take the place of a directory. Never remove recursively.
        for parent in parents.into_iter().rev() {
            let directory = target.resolve(parent, Access::Write).map_err(snapshot_error)?;
            match std::fs::remove_dir(directory) {
                Ok(()) => {}
                Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::DirectoryNotEmpty) => {}
                Err(error) => return Err(error.into()),
            }
        }
        for (path, span) in &self.files {
            if let Some(span) = span {
                let mut spool = self.spool.as_ref().ok_or_else(|| snapshot_error("Local copy data is missing."))?.borrow_mut();
                spool.seek(SeekFrom::Start(span.start))?;
                let length = span.end - span.start;
                let (staged, written) = target.stage_write_from(path, (&mut *spool).take(length)).map_err(snapshot_error)?;
                if written != length {
                    return Err(snapshot_error(format!("Captured local file {path} is incomplete.")));
                }
                staged.commit().map_err(snapshot_error)?;
            }
        }
        Ok(())
    }
}

fn receipt_path(checkout: &Path) -> PathBuf {
    checkout.with_file_name(format!(
        ".{}.source.json",
        checkout.file_name().unwrap().to_string_lossy()
    ))
}

/// `branch` is the one this creation makes, with the commit it starts at.
pub(super) fn reserve(checkout: &Path, branch: Option<(&str, &str)>) -> ProjectsResult<()> {
    let mut receipt = json!({"phase": "pending"});
    if let Some((name, commit)) = branch {
        receipt["branch"] = json!({"name": name, "commit": commit});
    }
    crate::fs::write_json(&receipt_path(checkout), &receipt)
}

/// The creation ended in a refusal that kept the copy: no crash cut it.
pub(super) fn preserve(checkout: &Path) -> ProjectsResult<()> {
    crate::fs::write_json(&receipt_path(checkout), &json!({"phase": "preserved"}))
}

/// The receipt of a creation the app never saw end. No agent worked there.
pub(super) fn interrupted(checkout: &Path) -> ProjectsResult<Option<Value>> {
    let path = receipt_path(checkout);
    if !path.try_exists()? {
        return Ok(None);
    }
    Ok(Some(crate::fs::read_json(&path)?).filter(|receipt| receipt["phase"] == "pending"))
}

pub(super) fn finish(checkout: &Path, source: &Value) -> ProjectsResult<()> {
    crate::fs::write_json(
        &receipt_path(checkout),
        &json!({"phase": "complete", "source": source}),
    )
}

pub(super) fn receipt(checkout: &Path) -> ProjectsResult<Option<Value>> {
    let path = receipt_path(checkout);
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(_) => {
            let receipt = crate::fs::read_json(&path)?;
            if receipt["phase"] != "complete" || !receipt["source"].is_object() {
                return Err(snapshot_error(
                    "This copy could not be finished. Its files were kept.",
                ));
            }
            Ok(Some(receipt["source"].clone()))
        }
    }
}
