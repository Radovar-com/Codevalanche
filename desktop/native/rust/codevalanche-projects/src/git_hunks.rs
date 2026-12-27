//! What Changes hands back to Git: one part of a file's diff, and the files taken out of the index.
use super::{error, execute, run, status_entries};
use crate::ProjectsResult;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

/// The bytes before the first hunk, and each hunk with its header as text. A
/// file does not have to be UTF-8, so what goes back to Git stays bytes.
pub(super) fn hunks(patch: &[u8]) -> (Vec<u8>, Vec<(String, Vec<u8>, u64, u64)>) {
    let mut prefix = vec![];
    let mut result: Vec<(String, Vec<u8>, u64, u64)> = vec![];
    for line in patch.split_inclusive(|b| *b == b'\n') {
        if line.starts_with(b"@@ ") {
            result.push((
                String::from_utf8_lossy(line).trim_end_matches(['\r', '\n']).to_string(),
                line.to_vec(),
                0,
                0,
            ))
        } else if let Some(h) = result.last_mut() {
            h.1.extend_from_slice(line);
            if line.starts_with(b"+") {
                h.2 += 1
            }
            if line.starts_with(b"-") {
                h.3 += 1
            }
        } else {
            prefix.extend_from_slice(line)
        }
    }
    (prefix, result)
}
/// The diff of one file, given the `git diff` that ends in its path. Asked
/// alone, a staged file that was renamed looks new, and taking its one "part"
/// out of the index would leave only the deletion of the old file there: such
/// a file is compared with the one it was.
pub(super) fn with_its_origin(root: &Path, args: Vec<&str>, group: &str) -> ProjectsResult<Vec<u8>> {
    let alone = execute(root, &args, None, false)?;
    let new = hunks(&alone).0.split(|b| *b == b'\n').any(|line| line.starts_with(b"new file mode "));
    if group != "staged" || !new {
        return Ok(alone);
    }
    let staged = status_entries(root)?.staged;
    let mut args: Vec<&str> = args;
    let path = args.pop().unwrap_or_default();
    let Some(origin) = staged.iter().find(|entry| entry.path == path)
        .and_then(|entry| entry.renamed_from.as_deref().filter(|_| entry.index_status == "R")) else { return Ok(alone) };
    args.extend([origin, path]);
    execute(root, &args, None, false)
}
/// A part of a renamed file changes only its text: the file keeps its new name
/// in the index, and the old one stays out of it.
pub(super) fn without_the_rename(prefix: &[u8]) -> Vec<u8> {
    let mut lines = prefix.split_inclusive(|b| *b == b'\n');
    if !lines.any(|line| line.starts_with(b"rename from ")) {
        return prefix.to_vec();
    }
    let name = lines.find_map(|line| line.strip_prefix(b"+++ ")).unwrap_or_default();
    [b"--- ", name, b"+++ ", name].concat()
}
/// The file a staged one was renamed from. A copy names its source too, but leaves it where it was.
pub(super) fn renamed_from(entry: &Value) -> Option<&str> {
    entry["renamedFrom"].as_str().filter(|_| entry["indexStatus"] == "R")
}
/// Takes files out of the index and reads none of them.
pub(super) const UNTRACK: [&str; 4] = ["update-index", "--force-remove", "-z", "--stdin"];
/// Half of a rename left behind would be a deletion in the next commit.
pub(super) fn add_renamed_from(status: &Value, paths: &[String], data: &mut Vec<u8>) {
    for entry in status["staged"].as_array().into_iter().flatten() {
        if let (true, Some(from)) = (entry["path"].as_str().is_some_and(|p| paths.iter().any(|chosen| chosen == p)), renamed_from(entry)) {
            data.extend_from_slice(from.as_bytes());
            data.push(0);
        }
    }
}
/// The content each ticked file has in the index, for the files whose staged
/// version is the only one. Git's partial commit reads the disk instead, so a
/// file that was removed or renamed away and stands there again, also as one
/// Git ignores, would go into the commit without having been ticked.
pub(super) fn approved(root: &Path, status: &Value, selected: &BTreeSet<String>, pair: Option<(&str, &str)>) -> ProjectsResult<BTreeMap<String, String>> {
    let has = |group: &str, path: &str| status[group].as_array().into_iter().flatten().any(|entry| entry["path"] == path);
    let mut staged = BTreeSet::new();
    for entry in status["staged"].as_array().into_iter().flatten() {
        let Some(path) = entry["path"].as_str().filter(|path| selected.contains(*path)) else { continue };
        let gone = if entry["indexStatus"] == "D" { Some(path) } else { renamed_from(entry) };
        if let Some(gone) = gone.filter(|gone| !(selected.contains(*gone) && has("untracked", gone))) {
            if root.join(gone).symlink_metadata().is_ok() && pair != Some((gone, path)) {
                return Err(error("removed_file_on_disk", gone));
            }
        }
        staged.insert(path);
    }
    let raw = run(root, &["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z"])?;
    Ok(contents(&raw).into_iter().filter(|(path, _)| staged.contains(path.as_str())).collect())
}
/// Whether the commit holds the ticked files and nothing else, each staged one
/// with the content it had in the index. The old file of a rename, ticked with
/// its earlier text, is in the commit unchanged.
pub(super) fn is_what_was_approved(root: &Path, sha: &str, paths: &[String], asked: &BTreeSet<String>, status: &Value, approved: &BTreeMap<String, String>) -> ProjectsResult<bool> {
    let back = |path: &String| {
        status["staged"].as_array().into_iter().flatten().any(|entry| renamed_from(entry) == Some(path.as_str()))
            && status["untracked"].as_array().into_iter().flatten().any(|entry| entry["path"] == path.as_str())
    };
    let made = paths.iter().cloned().collect::<BTreeSet<_>>();
    if !made.is_subset(asked) || !asked.difference(&made).all(back) {
        return Ok(false);
    }
    let raw = run(root, &["diff-tree", "--root", "-m", "--first-parent", "--no-commit-id", "--raw", "--no-abbrev", "--no-renames", "-r", "-z", sha, "--"])?;
    let now = contents(&raw);
    Ok(approved.iter().all(|(path, content)| now.get(path) == Some(content)))
}
/// The new content of every file in a `--raw -z` listing.
fn contents(raw: &str) -> BTreeMap<String, String> {
    let mut fields = raw.split('\0');
    let mut found = BTreeMap::new();
    while let (Some(change), Some(path)) = (fields.next(), fields.next()) {
        if let Some(content) = change.split(' ').nth(3) {
            found.insert(path.to_owned(), content.to_owned());
        }
    }
    found
}

/// A literal Git path can still name an entire directory. Adding a child can
/// also evict the file that used to be its parent. Check both directions
/// before even an intent-to-add, including a rename's hidden source name.
pub(super) fn check_scope(root: &Path, status: &Value, paths: &[u8], commit: bool) -> ProjectsResult<()> {
    let refuse = || error("selection_path_overlap", "");
    let names = std::str::from_utf8(paths).map_err(|_| refuse())?;
    // Selected names remain UTF-8. Git's NUL-delimited index can also contain
    // other names, whose directory components still count for overlap.
    fn ancestors(path: &[u8]) -> impl Iterator<Item = &[u8]> {
        path.iter().enumerate().filter_map(move |(i, &byte)| {
            (byte == b'/').then_some(&path[..i])
        })
    }
    let chosen = names.split_terminator('\0').map(str::as_bytes).collect::<BTreeSet<_>>();
    let parents = chosen.iter().flat_map(|path| ancestors(path)).collect::<BTreeSet<_>>();
    // A partial commit of both forms reads from disk, even for the side
    // that no longer exists there. It must not prepare any paths first.
    if commit && !chosen.is_disjoint(&parents) {
        return Err(refuse());
    }
    let overlaps = |path: &[u8]| {
        !chosen.contains(path)
            && (parents.contains(path) || ancestors(path).any(|p| chosen.contains(p)))
    };
    for group in ["staged", "unstaged", "untracked"] {
        for entry in status[group].as_array().into_iter().flatten() {
            if entry["path"].as_str().map(str::as_bytes).is_some_and(overlaps)
                || renamed_from(entry).map(str::as_bytes).is_some_and(overlaps)
            {
                return Err(refuse());
            }
        }
    }
    // Porcelain omits unchanged and skip-worktree entries. Include those
    // when an addition could displace a file that is not shown in Changes.
    let adding = status["untracked"].as_array().into_iter().flatten()
        .any(|v| v["path"].as_str().is_some_and(|p| chosen.contains(p.as_bytes())));
    if adding {
        let listing = execute(root, &["ls-files", "-z", "--cached"], None, false)?;
        if listing.split(|&byte| byte == 0).any(overlaps) {
            return Err(refuse());
        }
    }
    Ok(())
}

/// A case-only rename on a case-insensitive disk gives Git two spellings for one
/// file. A partial commit reads both from disk, even the one being removed.
/// Recognise only a single staged rename in one directory, with just the new
/// spelling present. A real second directory entry must still be refused.
pub(super) fn case_pair<'a>(root: &Path, status: &'a Value, selected: &BTreeSet<String>) -> Option<(&'a str, &'a str)> {
    if selected.len() != 1 {
        return None;
    }
    let entry = status["staged"].as_array()?.iter().find(|entry| entry["path"].as_str().is_some_and(|p| selected.contains(p)))?;
    let (from, to) = (renamed_from(entry)?, entry["path"].as_str()?);
    let parent = Path::new(to).parent()?;
    if from == to || !from.eq_ignore_ascii_case(to) || parent != Path::new(from).parent()? {
        return None;
    }
    if !root.join(from).symlink_metadata().ok()?.is_file() || !root.join(to).symlink_metadata().ok()?.is_file() {
        return None;
    }
    let (old, new) = (Path::new(from).file_name()?, Path::new(to).file_name()?);
    let mut found = false;
    for item in std::fs::read_dir(root.join(parent)).ok()? {
        let name = item.ok()?.file_name();
        if name == old {
            return None;
        }
        found |= name == new;
    }
    found.then_some((from, to))
}

/// Keep Git's index locked and untouched. In a private copy, reset every
/// other staged path to HEAD. Check both the deletion and the addition
/// against the reviewed index before allowing Git to create the commit.
pub(super) fn commit_pair(root: &Path, status: &Value, message: &str, (from, to): (&str, &str)) -> ProjectsResult<()> {
    let stale = || error("status_stale", to);
    let head = status["headSha"].as_str().ok_or_else(stale)?;
    let places = run(root, &["rev-parse", "--absolute-git-dir", "--git-path", "index"])?;
    let [folder, place] = places.lines().collect::<Vec<_>>()[..] else {
        return Err(stale());
    };
    let own = super::private::Index::copy(root.join(place), true)?;
    let index = own.path();
    if super::status(root)?["statusToken"] != status["statusToken"] {
        return Err(stale());
    }
    let git = |args: &[&str], data: Option<&[u8]>| super::execute_index(root, args, data, false, Some(&index));
    let raw = ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", head, "--"];
    let diff = |bytes| String::from_utf8(bytes).map_err(|_| stale());
    let before = diff(git(&raw, None)?)?;
    let mut other = Vec::new();
    let mut wanted = Vec::new();
    let mut fields = before.split_terminator('\0');
    while let Some(record) = fields.next() {
        let path = fields.next().ok_or_else(stale)?;
        if path == from || path == to {
            if !record.ends_with(if path == from { " D" } else { " A" }) {
                return Err(stale());
            }
            wanted.push(format!("{record}\0{path}\0"));
        } else {
            other.extend_from_slice(path.as_bytes());
            other.push(0);
        }
    }
    if !other.is_empty() {
        git(&["reset", "--quiet", head, "--pathspec-from-file=-", "--pathspec-file-nul"], Some(&other))?;
    }
    if wanted.len() != 2 || diff(git(&raw, None)?)? != wanted.concat()
        || run(root, &["rev-parse", "HEAD"])?.trim() != head
        || ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]
            .iter().any(|name| Path::new(folder).join(name).try_exists().unwrap_or(true))
    {
        return Err(stale());
    }
    git(&["-c", "user.useConfigOnly=true", "commit", "--no-verify", "--no-gpg-sign", "--no-status", "-m", message], None)?;
    Ok(())
}

#[cfg(test)]
#[path = "git_choice_tests.rs"]
mod choice_tests;
