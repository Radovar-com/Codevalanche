//! Compare the agent checkout with its Git index without refreshing it.
//! These reads precede the program and hook checks for delivery.
use super::{current_branch, git_run, main_folder, prepare_after, read, rev, Agent, GitMerge, Missions, MissionsResult, Project, Run, Value};
use std::collections::BTreeSet;
use std::ops::ControlFlow;
use std::path::Path;

/// n10 D1: the files an agent's own checkout changed against the project's
/// branch: its commits, its edits and its new files. Never runs a program
/// the agent configured (RV2 A1). Only compare commits with Git diff.
/// Read tracked content without status, diff-files, hooks or filters.
pub fn changed_in_checkout(worktree: &str) -> Vec<String> {
    let w = Path::new(worktree);
    let Some(main) = main_folder(w) else { return vec![] };
    let mut files = BTreeSet::new();
    fn names(raw: &[u8]) -> impl Iterator<Item = String> + '_ {
        raw.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned())
    }
    if let (Some(target), Some(head)) = (current_branch(&main).and_then(|b| rev(&main, &format!("refs/heads/{b}^{{commit}}"))), rev(w, "HEAD")) {
        if let Ok(mb) = read(w, &["merge-base", &target, &head]) {
            if let Ok(raw) = git_run(w, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", &mb, "HEAD"], None, Run::Read) {
                files.extend(names(&raw));
            }
        }
    }
    files.extend(edits_unfiltered(w));
    files.into_iter().collect()
}

/// The edits and the new files, read without `status`, hooks or filters.
pub(super) fn edits_unfiltered(w: &Path) -> BTreeSet<String> {
    let mut files = BTreeSet::new();
    let _ = visit_edits(w, |path| {
        files.insert(path);
        ControlFlow::Continue(())
    });
    if let Ok(raw) = git_run(w, &["ls-files", "--others", "--exclude-standard", "-z"], None, Run::Read) {
        files.extend(raw.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()));
    }
    files
}

/// A file staged without changing its bytes is still part of the same review.
/// Compare the worktree content even when the index no longer lists an edit.
pub(crate) fn review_paths(worktree: &str) -> Option<Vec<String>> {
    let staged = git_run(Path::new(worktree), &[
        "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames",
        "--name-only", "-z", "HEAD", "--",
    ], None, Run::Offline).ok()?;
    let mut paths = changed_in_checkout(worktree);
    for path in staged.split(|b| *b == 0).filter(|p| !p.is_empty()) {
        paths.push(std::str::from_utf8(path).ok()?.to_owned());
    }
    paths.sort_unstable();
    paths.dedup();
    Some(paths)
}

/// Reuse the metadata already read for a regular file. Only a link in
/// place of a regular index entry needs the original target check.
fn is_worktree_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() || (m.is_symlink() && path.is_file()))
}

// An empty checkout may contain an uninitialized gitlink. Never let a Git
// command issued there discover the parent repository instead.
pub(super) fn nested_dir(root: &Path, path: &str) -> Result<Option<std::path::PathBuf>, ()> {
    if !root.is_absolute() || path.contains([':', '\\'])
        || path.split('/').any(|p| matches!(p, "" | "." | "..") || p.eq_ignore_ascii_case(".git"))
        || codevalanche_projects::files::is_protected_path(path)
    {
        return Err(());
    }
    let mut child = root.to_path_buf();
    for part in path.split('/') {
        child.push(part);
        match std::fs::symlink_metadata(&child) {
            Ok(m) if m.is_dir() && !m.is_symlink() && !codevalanche_platform::paths::is_reparse(&m) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            _ => return Err(()),
        }
    }
    match std::fs::symlink_metadata(child.join(".git")) {
        Ok(m) if (m.is_file() || m.is_dir()) && !m.is_symlink() && !codevalanche_platform::paths::is_reparse(&m) => Ok(Some(child)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && std::fs::read_dir(&child).is_ok_and(|mut d| d.next().is_none()) => Ok(None),
        _ => Err(()),
    }
}

fn local(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut full = vec!["--no-replace-objects"];
    full.extend_from_slice(args);
    git_run(dir, &full, None, Run::Offline).ok()
}

fn clean_link(child: &Path, oid: &str, depth: u8) -> bool {
    depth < 16
        && local(child, &["rev-parse", "--verify", "HEAD"]).is_some_and(|out| String::from_utf8_lossy(&out).trim() == oid)
        && local(child, &["diff-index", "--cached", "--quiet", "--ignore-submodules=none", "HEAD", "--"]).is_some()
        && local(child, &["ls-files", "--others", "--exclude-standard", "-z"]).is_some_and(|raw| raw.is_empty())
        && visit_at_depth(child, depth + 1, |_| ControlFlow::Break(())).is_continue()
}

fn link_oid(root: &Path, commit: &str, path: &str) -> Option<String> {
    if commit != "HEAD" && (!matches!(commit.len(), 40 | 64) || !commit.bytes().all(|b| b.is_ascii_hexdigit())) {
        return None;
    }
    let bytes = local(root, &["ls-tree", "-z", commit, "--", path])?;
    let (meta, name) = std::str::from_utf8(&bytes).ok()?.strip_suffix('\0')?.split_once('\t')?;
    let id = meta.strip_prefix("160000 commit ")?;
    (name == path && matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())).then(|| id.to_owned())
}

fn link_hash(oid: &str) -> String {
    use sha2::Digest;
    format!("{:x}", sha2::Sha256::digest(oid.as_bytes()))
}

/// Re-read only an actual gitlink when comparing an existing receipt.
pub(crate) fn current_link_hash(folder: &str, path: &str, checked: &str) -> Option<String> {
    let root = Path::new(folder);
    let child = nested_dir(root, path).ok()??;
    let oid = link_oid(root, checked, path)?;
    (link_oid(root, "HEAD", path)? == oid && clean_link(&child, &oid, 0)).then(|| link_hash(&oid))
}

/// Include initialized submodules even when no path reached the parent diff.
/// A new pointer must name a commit already available in the owner's repository.
pub(crate) fn checked_links(w: &Path, candidate: &Value) -> Result<Vec<(String, String)>, (&'static str, String)> {
    let mut hashes = Vec::new();
    if candidate.is_null() && !w.join(".git").exists() {
        return Ok(hashes);
    }
    let raw = git_run(w, &["ls-files", "-s", "-z"], None, Run::Read).map_err(|_| ("files_unknown", String::new()))?;
    for entry in raw.split(|b| *b == 0).filter(|e| e.starts_with(b"160000 ")) {
        let (meta, path) = std::str::from_utf8(entry).ok().and_then(|line| line.split_once('\t'))
            .ok_or_else(|| ("files_unknown", String::new()))?;
        let work = || ("submodule_work", path.to_owned());
        let Some(oid) = meta.strip_prefix("160000 ").and_then(|s| s.strip_suffix(" 0")) else { return Err(work()) };
        let changed = candidate["files"].as_array().is_some_and(|files| files.iter().any(|file| file == path));
        let Some(child) = nested_dir(w, path).map_err(|_| work())? else {
            if changed { return Err(work()); }
            continue;
        };
        if !clean_link(&child, oid, 0) {
            return Err(work());
        }
        if changed {
            let commit = candidate["commit"].as_str().ok_or_else(work)?;
            if link_oid(w, commit, path).as_deref() != Some(oid) {
                return Err(work());
            }
            let available = candidate["folder"].as_str()
                .and_then(|main| nested_dir(Path::new(main), path).ok().flatten())
                .and_then(|lib| local(&lib, &["cat-file", "-t", oid]))
                .is_some_and(|bytes| String::from_utf8_lossy(&bytes).trim() == "commit");
            if !available {
                return Err(("submodule_unavailable", path.to_owned()));
            }
            hashes.push((path.to_owned(), link_hash(oid)));
        }
    }
    Ok(hashes)
}

/// Both callers use the same test for an edit. A listing needs all paths,
/// while checkout_at can stop at the first edit outside the held set.
fn visit_edits(w: &Path, changed: impl FnMut(String) -> ControlFlow<()>) -> ControlFlow<()> {
    visit_at_depth(w, 0, changed)
}

fn visit_at_depth(w: &Path, depth: u8, mut changed: impl FnMut(String) -> ControlFlow<()>) -> ControlFlow<()> {
    let Ok(raw) = git_run(w, &["ls-files", "-s", "-z"], None, Run::Read) else {
        return ControlFlow::Break(());
    };
    let mut present = Vec::new();
    for entry in raw.split(|b| *b == 0).filter(|e| !e.is_empty()) {
        let entry = String::from_utf8_lossy(entry);
        let Some((meta, path)) = entry.split_once('\t') else { continue };
        let mut parts = meta.split_whitespace();
        let mode = parts.next().unwrap_or_default();
        if mode == "160000" {
            let clean = match nested_dir(w, path) {
                Ok(Some(child)) => clean_link(&child, parts.next().unwrap_or_default(), depth),
                Ok(None) => true,
                Err(()) => false,
            };
            if !clean {
                changed(path.to_owned())?;
            }
            continue;
        }
        // Links in the index and paths that cannot use --stdin-paths
        // always count as edits. A missing file also covers a rename.
        let file = w.join(path);
        if mode == "120000" || path.contains('\n') || !is_worktree_file(&file) {
            changed(path.to_owned())?;
        } else {
            present.push((path.to_owned(), parts.next().unwrap_or_default().to_owned()));
        }
    }
    let Some(hashes) = hash_no_filters(w, present.iter().map(|(path, _)| Path::new(path))) else {
        return present.into_iter().try_for_each(|(path, _)| changed(path));
    };
    let mismatched = present.into_iter().zip(hashes)
        .filter_map(|((path, blob), hash)| (blob != hash).then_some((path, blob)));
    compare_eol(w, mismatched, changed)
}

/// One batch, no filters or hooks. A missing or extra hash invalidates
/// the whole batch, so no path can be matched against the wrong blob.
fn hash_no_filters<P: AsRef<Path>>(w: &Path, paths: impl ExactSizeIterator<Item = P>) -> Option<Vec<String>> {
    use std::io::Write;
    let count = paths.len();
    if count == 0 {
        return Some(Vec::new());
    }
    let mut input = Vec::new();
    for path in paths {
        writeln!(input, "{}", path.as_ref().display()).ok()?;
    }
    let hashes = git_run(w, &["hash-object", "--no-filters", "--stdin-paths"], Some(input), Run::Literal).ok()?;
    let hashes: Vec<_> = String::from_utf8_lossy(&hashes).lines().map(|l| l.trim().to_owned()).collect();
    (hashes.len() == count).then_some(hashes)
}

/// Fold only CR immediately before LF. Leave binary data and lone CR
/// untouched. Reuse the read buffer instead of copying the whole file.
fn fold_crlf(mut bytes: Vec<u8>) -> Option<Vec<u8>> {
    if bytes.contains(&0) { return None; }
    let first = bytes.windows(2).position(|pair| pair == b"\r\n")?;
    let mut write = first;
    for read in first + 1..bytes.len() {
        if bytes[read] != b'\r' || bytes.get(read + 1) != Some(&b'\n') {
            bytes[write] = bytes[read];
            write += 1;
        }
    }
    bytes.truncate(write);
    Some(bytes)
}

/// RV4 F3: a Windows checkout may hold CRLF for a clean LF blob. Only
/// mismatching text with CRLF needs another batch. Never run clean filters.
fn compare_eol(
    w: &Path,
    mismatched: impl Iterator<Item = (String, String)>,
    mut changed: impl FnMut(String) -> ControlFlow<()>,
) -> ControlFlow<()> {
    let mut normalised = Vec::new();
    for (path, blob) in mismatched {
        match std::fs::read(w.join(&path)).ok().and_then(fold_crlf) {
            Some(lf) => normalised.push((path, blob, lf)),
            None => changed(path)?,
        }
    }
    if normalised.is_empty() {
        return ControlFlow::Continue(());
    }
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let scratch = std::env::temp_dir().join(format!(
        "codevalanche-eol-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let written = std::fs::create_dir_all(&scratch).is_ok()
        && normalised.iter().enumerate().all(|(i, (_, _, lf))| codevalanche_fs_journal::atomic::write_scratch_file(&scratch.join(i.to_string()), lf).is_ok());
    let files = (0..normalised.len()).map(|i| scratch.join(i.to_string()));
    let hashes = if written { hash_no_filters(w, files) } else { None };
    let _ = std::fs::remove_dir_all(&scratch);
    for (i, (path, blob, _)) in normalised.into_iter().enumerate() {
        if hashes.as_ref().and_then(|h| h.get(i)) != Some(&blob) {
            changed(path)?;
        }
    }
    ControlFlow::Continue(())
}

/// n10 D1 (K6.4): whether the checkout still holds exactly `commit` with no
/// tracked change outside `excluded` (the held files). Runs no program the
/// agent configured (see [`changed_in_checkout`]).
pub fn checkout_at(worktree: &str, commit: &str, excluded: &[String]) -> bool {
    let w = Path::new(worktree);
    if rev(w, "HEAD").as_deref() != Some(commit) {
        return false;
    }
    if git_run(w, &["diff-index", "--cached", "--quiet", "HEAD"], None, Run::Read).is_err() {
        return false;
    }
    let held: BTreeSet<_> = excluded.iter().map(String::as_str).collect();
    visit_edits(w, |path| {
        if held.contains(path.as_str()) { ControlFlow::Continue(()) } else { ControlFlow::Break(()) }
    }).is_continue()
}

#[cfg(test)]
mod tests {
    #[test]
    fn folding_crlf_reuses_the_buffer_and_matches_bytewise_replacement() {
        // All short combinations, including consecutive CR, NUL anywhere and non-UTF-8.
        for len in 0..=6 {
            for mut n in 0..4usize.pow(len) {
                let bytes: Vec<_> = (0..len).map(|_| {
                    let byte = [b'\r', b'\n', 0, 0xff][n % 4];
                    n /= 4;
                    byte
                }).collect();
                let mut expected = Vec::new();
                for &byte in &bytes {
                    if byte == b'\n' && expected.last() == Some(&b'\r') {
                        expected.pop();
                    }
                    expected.push(byte);
                }
                let folded = !bytes.contains(&0) && bytes.len() != expected.len();
                let address = bytes.as_ptr();
                let actual = super::fold_crlf(bytes);
                assert_eq!(actual.is_some(), folded);
                if let Some(actual) = actual {
                    assert_eq!(actual.as_ptr(), address);
                    assert_eq!(actual, expected);
                }
            }
        }
    }
}

/// Whether the commit a check ran on is in the repository of `candidate`, with exactly its content.
pub(crate) fn holds_tree(evidence: &Value, candidate: &Value) -> bool {
    let (Some(folder), Some(commit), Some(tree)) = (candidate["folder"].as_str(), evidence["candidateCommit"].as_str(), candidate["tree"].as_str()) else { return false };
    !commit.starts_with('-') && rev(Path::new(folder), &format!("{commit}^{{tree}}")).as_deref() == Some(tree)
}

/// What `candidate` holds at `path`, for a file no check opens by its name
/// (`.env`) that the owner chose to merge: a hash of Git's own id of it.
pub(crate) fn committed_file(candidate: &Value, path: &str) -> Option<String> {
    use sha2::Digest;
    let (folder, commit) = (candidate["folder"].as_str()?, candidate["commit"].as_str().filter(|c| !c.is_empty() && !c.starts_with('-'))?);
    if !codevalanche_projects::files::is_protected_path(path) {
        return None;
    }
    rev(Path::new(folder), &format!("{commit}:{path}")).map(|id| format!("{:x}", sha2::Sha256::digest(id.as_bytes())))
}

impl Missions {
    /// F10: the version a check would run on now, for a reviewer. Nothing is
    /// stored: no "Merge?" waits for the owner while the review goes on.
    pub(crate) fn frozen_candidate(&self, project: &Project, agent: &Agent) -> MissionsResult<Option<Value>> {
        let previous = project.settings.agent_merges.get(&agent.agent_id);
        if previous.is_some_and(|m| matches!(m["state"].as_str(), Some("undone" | "declined" | "owner"))) {
            return Ok(None);
        }
        let Some(worktree) = agent.worktree_path.as_deref() else { return Ok(None) };
        // N05: a version already made (a part of a team, or one that waits for
        // the owner) is the one to review, while nothing moved since.
        if let Some(made) = previous.filter(|m| matches!(m["state"].as_str(), Some("part" | "ready"))).map(|m| &m["candidate"]) {
            let still = made["worktree"] == worktree && made["commit"].as_str().is_some_and(|commit| super::team::clean(worktree, commit))
                && made["folder"].as_str().zip(made["baseBranch"].as_str()).is_some_and(|(folder, branch)|
                    rev(Path::new(folder), &format!("refs/heads/{branch}^{{commit}}")).as_deref() == made["target"].as_str());
            if still {
                return Ok(Some(made.clone()));
            }
        }
        let base = Self::kept_base(project, previous);
        let choices = previous.map(|p| p["choices"].clone()).unwrap_or(Value::Null);
        let reverted = previous.and_then(|p| p["revert"].as_str()).map(str::to_owned);
        let outcome = self.following_the_apps_change(&project.workspace_id, &agent.agent_id, || Ok(prepare_after(worktree, &agent.title, base.as_ref(), &choices, reverted.as_deref())))?;
        Ok(match outcome {
            GitMerge::Ready { candidate, .. } => Some(candidate),
            _ => None,
        })
    }
}
