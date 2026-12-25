//! What a copy of the project was made from: its branch, its commit and the
//! programs git runs there. Its work goes back to that branch and no other.

use super::*;

/// What the app keeps when it makes an agent's checkout (K5.1): the branch
/// it was made from, its commit, the hooks path, the files of its own hooks
/// folder, and the project's `reference` (taken now when the project has
/// none yet, RV2 round 3 H1). `None` when `worktree` is not a git checkout
/// or cannot be read: the agent then has no base, and its merge is held (H6).
///
/// `from`: the project's branch when the copy was asked for. The owner may have switched the folder
/// while git was copying: the copy belongs to the branch its files came from, never to the new one.
pub fn worktree_base(worktree: &str, reference: Option<&Value>, from: Option<&str>) -> Option<Value> {
    let w = Path::new(worktree);
    let main = main_folder(w)?;
    let sha = rev(w, "HEAD")?;
    let now = current_branch(&main);
    let either = || from.map(str::to_owned).into_iter().chain(now.clone());
    let tip = |branch: &String| format!("refs/heads/{branch}^{{commit}}");
    let branch = either().find(|branch| rev(&main, &tip(branch)).as_deref() == Some(sha.as_str()))
        .or_else(|| either().find(|branch| is_ancestor(&main, &sha, &tip(branch))))
        .or_else(|| now.clone())?;
    let hooks_path = git(w, &["config", "core.hooksPath"], Run::Plain).ok().filter(|h| !h.is_empty());
    let (shared, own) = programs_snapshot(&main, Some(w)).ok()?;
    Some(json!({"branch": branch, "sha": sha, "hooksPath": hooks_path, "hookDirs": own["hookDirs"], "worktree": w.display().to_string(),
        "reference": reference.cloned().unwrap_or(shared)}))
}

impl Missions {
    /// The branch the agent's repository is on now, before its copy is made.
    pub(crate) fn branch_before_copy(&self, project: &Project, agent_id: &str) -> Option<String> {
        match self.ports.repo_choice(&self.for_agent(project, agent_id)) {
            crate::repo_roots::RepoChoice::Repo { root, .. } if !root.as_os_str().is_empty() => current_branch(&root),
            _ => None,
        }
    }
}
