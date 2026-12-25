//! Last local checkout checks before a fast-forward.
use super::{checked_links, git_failed, git_run, GitMerge, Path, Run, Value};

/// Only after program_rows: status can run the project's clean filters.
/// Keep both names of a rename, in the agent and owner checkouts alike.
pub(super) fn tracked_status(dir: &Path) -> Result<Vec<u8>, (i32, String)> {
    git_run(dir, &["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames"], None, Run::Read)
}

/// A check may be hours old. Do not fast-forward a pointer that is no
/// longer available locally, or leave uncommitted nested work behind.
pub(super) fn link_failure(w: &Path, candidate: &Value, branch: &str, target: &str) -> Option<GitMerge> {
    if !w.is_dir() {
        return None;
    }
    let (reason, path) = checked_links(w, candidate).err()?;
    let message = if path.is_empty() {
        reason.to_owned()
    } else {
        format!("{reason}: {path}")
    };
    Some(git_failed(branch, target, message))
}
