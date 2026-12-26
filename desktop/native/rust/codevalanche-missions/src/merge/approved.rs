//! What a yes on a held card is for: the held list and, with it, everything
//! else the merge would bring into the project at that moment.
use super::checkout::{edits_unfiltered, nested_dir};
use super::*;

/// Settings of the agent's that git would follow while it reads W's files.
pub(super) fn changes_settings(rows: &[(String, &'static str)]) -> bool {
    rows.iter().any(|(p, _)| config_row_key(p).is_some() || p == ".git/info/attributes" || p.starts_with(UNREADABLE_ROW))
}

/// Names the held `rows` with what is in them, and every other file the merge
/// onto `x` would bring, with what is in it now. A choice kept under it counts
/// for nothing else: any file changed since is a new list to look at. The same
/// before and after the app commits the agent's leftovers. `nobase`: nothing
/// was kept to know what settings changed, so none counts as accepted.
pub(super) fn shown_hash(w: &Path, x: &str, rows: &[(String, &'static str)], nobase: bool) -> String {
    let mut all = Sha256::new();
    all.update(list_hash(w, rows));
    for path in work_paths(w, x, nobase || changes_settings(rows)) {
        all.update(format!("\0{path}\0{}", now_in(w, &path)));
    }
    format!("{:x}", all.finalize())[..32].to_owned()
}

/// The files that differ from where the branch left `x`: committed, edited
/// and new. With settings nobody accepted yet, W's files are compared without
/// `git status`, which would follow them.
fn work_paths(w: &Path, x: &str, unaccepted: bool) -> BTreeSet<String> {
    let mut paths = BTreeSet::new();
    let mut names = |raw: &[u8], skip: usize| paths.extend(raw.split(|b| *b == 0).filter(|e| e.len() > skip).map(|e| String::from_utf8_lossy(&e[skip..]).into_owned()));
    if let Ok(mb) = read(w, &["merge-base", x, "HEAD"]) {
        if let Ok(raw) = git_run(w, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", &mb, "HEAD"], None, Run::Read) {
            names(&raw, 0);
        }
    }
    if unaccepted {
        paths.extend(edits_unfiltered(w));
    } else if let Ok(raw) = git_run(w, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], None, Run::Read) {
        names(&raw, 3);
    }
    // A repository inside W reads `folder/` until `git add`, `folder` after it.
    paths.into_iter().map(|p| p.trim_end_matches('/').to_owned()).collect()
}

/// What `git add` would take of `path` now, as text.
fn now_in(w: &Path, path: &str) -> String {
    let file = w.join(path);
    let Ok(meta) = std::fs::symlink_metadata(&file) else { return "-".into() };
    if meta.is_symlink() {
        return format!("link {:?}", std::fs::read_link(&file).ok());
    }
    if meta.is_dir() {
        let commit = nested_dir(w, path.trim_end_matches('/')).ok().flatten().and_then(|child| rev(&child, "HEAD"));
        return format!("folder {commit:?}");
    }
    let mut one = Sha256::new();
    match std::fs::File::open(&file).and_then(|mut f| std::io::copy(&mut f, &mut one)) {
        Ok(_) => format!("{} {:x}", if runs(&meta) { "program" } else { "file" }, one.finalize()),
        Err(error) => format!("unread {:?}", error.kind()),
    }
}

impl Missions {
    /// The held card made again from what is there now, and the answer to the old one refused.
    pub(super) fn show_again(&self, project: &Project, agent: &Agent, merge: Value) -> MissionsResult<()> {
        if self.merge_may_run(project, agent) {
            self.prepare_and_store(project, agent, Some(merge), false)?;
        }
        Err(MissionsError::conflict("projects_merge_changed",
            "This work changed since the card was shown, so nothing was merged. Read the new one first."))
    }

    /// Whether the agent's checkout still holds what this held card is about.
    pub(super) fn still_shown(&self, agent: &Agent, merge: &Value) -> bool {
        let Some(w) = agent.worktree_path.as_deref().map(Path::new) else { return false };
        let target = merge["target"].as_str().unwrap_or_default();
        let Some(x) = main_folder(w).and_then(|main| rev(&main, &format!("refs/heads/{target}^{{commit}}"))) else { return false };
        let rows: Vec<(String, &'static str)> = merge["held"].as_array().into_iter().flatten()
            .filter_map(|r| Some((r["path"].as_str()?.to_owned(), match r["why"].as_str() {
                _ if r["programs"] == true => PROGRAMS,
                Some("name") => "name",
                Some("content") => "content",
                Some("size") => "size",
                Some("build") => "build",
                _ => "hooks",
            }))).collect();
        merge["heldHash"].as_str() == Some(shown_hash(w, &x, &rows, merge["reason"] == "nobase").as_str())
    }

    /// "Merge with them" on a held list of what starts programs (RV2 round 3,
    /// H1/H3/H7): what is there now becomes the project's reference and this
    /// agent's own base, only while it is exactly what the list was made from
    /// (`seen`); otherwise a new list and `None`. The only way the reference
    /// changes. `Some(hash)`: the hash of the list's other rows.
    pub(super) fn accept_programs(&self, project: &Project, agent: &Agent, merge: &Value) -> MissionsResult<Option<Option<String>>> {
        let Some(worktree) = agent.worktree_path.as_deref() else { return Ok(None) };
        let w = Path::new(worktree);
        let now = main_folder(w).and_then(|main| programs_snapshot(&main, Some(w)).ok().map(|now| (main, now)));
        let Some((main, (shared, own))) = now.filter(|(_, (shared, own))| merge["seen"].as_str() == Some(seen_hash(shared, own).as_str())) else {
            self.prepare_and_store(project, agent, Some(merge.clone()), false)?;
            return Ok(None);
        };
        let rest: Vec<(String, &'static str)> = merge["held"].as_array().into_iter().flatten().filter(|r| r["programs"] != true)
            .filter_map(|r| Some((r["path"].as_str()?.to_owned(), if r["why"] == "hooks" { "hooks" } else { return None })))
            .collect();
        let x = rev(&main, &format!("refs/heads/{}^{{commit}}", merge["target"].as_str().unwrap_or_default())).unwrap_or_default();
        let rest = (!rest.is_empty()).then(|| shown_hash(w, &x, &rest, false));
        // A base for an agent that had none: its branch and commit as now.
        let mut base = merge.get("base").filter(|b| b.is_object()).cloned().unwrap_or_else(|| json!({
            "branch": current_branch(&main), "sha": rev(w, "HEAD"), "hooksPath": git(w, &["config", "core.hooksPath"], Run::Plain).ok().filter(|h| !h.is_empty()),
            "worktree": worktree}));
        base["hookDirs"] = own["hookDirs"].clone();
        let id = agent.agent_id.clone();
        self.store.update_project(&project.workspace_id, move |p| {
            p.settings.merge_reference = Some(shared);
            p.settings.agent_merges.entry(id).or_insert_with(|| json!({}))["base"] = base;
            Ok(())
        })?;
        Ok(Some(rest))
    }
}

#[cfg(unix)]
fn runs(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn runs(_: &std::fs::Metadata) -> bool {
    false
}
