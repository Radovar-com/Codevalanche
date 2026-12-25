//! Undo of a delivered merge: the revert, checked before and after.
//! Moved out of `merge.rs` unchanged (28 Nov 2026); a private item is `pub(super)`, the same callers as before.

use super::*;

// ------------------------------------------------------------- undo

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Undo {
    /// Coordinator like threads, rule 5 (Maintainer, 16 Nov 2026): after a merge,
    /// Undo is a commit that reverses it (`git revert`), the new HEAD;
    /// history is never rewritten (probe A4, 1.1.69.7: no `git reset`).
    Reverted(String),
    /// Not offered now (K5.6), with why: `branch_changed`, `staged_changes`,
    /// `changed_after`, `head_moved` (the merge is no longer on the branch)
    /// may pass ([`undo_waits`]); `already_pushed`, `maybe_pushed` do not.
    NotOffered(&'static str),
    Failed(String),
}

/// Why Undo is not offered now but may be again by itself, so the offer is
/// computed again on each pass (probe A4): the folder back on the branch,
/// the staged changes committed or unstaged.
pub fn undo_waits(reason: &str) -> bool {
    matches!(reason, "branch_changed" | "staged_changes" | "changed_after" | "head_moved")
}

/// Undo merge (rule 5): a reverse commit of the merge (`git revert`) on the
/// branch it went to, never a reset, so it stays possible after the folder
/// visits other branches or more work lands, as long as that does not touch
/// the merge's files. A merge commit is reversed against its first parent
/// (`-m 1`). The app's merge is ONE squashed commit C brought in by
/// fast-forward (`prepare`, `deliver`), so one revert commit reverses all of
/// it. Never in F: a reset of the branch, a rewrite, `--no-verify` (the
/// hooks run as for the merge). It writes files through the filters set in
/// git: what starts programs is compared first, as for a merge (`base`),
/// and a change refuses it (RV2 round 3, H5).
pub fn undo_merge(folder: &str, target: &str, before: &str, commit: &str, base: Option<&Value>, pushed: &crate::approvals::PushedCommits) -> Undo {
    let main = Path::new(folder);
    let lock = repo_lock(main);
    let _repo = lock.lock().unwrap_or_else(|p| p.into_inner());
    if before.is_empty() {
        return Undo::NotOffered("head_moved");
    }
    if let Err(reason) = undo_or_revert_offer(folder, target, commit, pushed) {
        return Undo::NotOffered(reason);
    }
    match program_rows(None, main, base) {
        (reason, rows) if rows.is_empty() && reason != "nobase" => {}
        _ => return Undo::NotOffered("programs_changed"),
    }
    let parents = read(main, &["rev-list", "--parents", "-n", "1", commit]).map(|l| l.split_whitespace().count().saturating_sub(1)).unwrap_or(1);
    let mut args = vec!["revert", "--no-edit"];
    if parents > 1 {
        args.extend(["-m", "1"]);
    }
    args.push(commit);
    match git(main, &args, Run::Hooks) {
        Ok(_) => match rev(main, "HEAD") {
            Some(head) => Undo::Reverted(head),
            None => Undo::Failed("git revert gave no commit".into()),
        },
        Err((_, message)) => {
            // A hook that refused the commit leaves the reverse half made:
            // only C's files were touched, and none had the owner's changes
            // (`revert_offer`), so it is taken back and F is as before.
            if read(main, &["rev-parse", "-q", "--verify", "REVERT_HEAD"]).is_ok() {
                let _ = read(main, &["revert", "--abort"]);
            }
            Undo::Failed(message)
        }
    }
}

/// One command of the offer, which the app computes by itself.
fn look(dir: &Path, args: &[&str]) -> Result<String, (i32, String)> {
    git(dir, args, Run::Look)
}
fn contains(dir: &Path, commit: &str, tip: &str) -> bool {
    look(dir, &["merge-base", "--is-ancestor", commit, tip]).is_ok()
}

/// Z2 (3 Dec 2026): the reverse commit of `commit` already on the branch
/// `target` of `folder`, when the app did not record it. `undo_merge` runs
/// `git revert` with the owner's hooks (up to `HOOK_TIMEOUT`); when the app
/// is closed or falls during it, git goes on and makes the reverse commit,
/// but the merge is still stored as delivered. Without this, the card kept
/// saying "merged", Undo was refused forever ("changed after it": its own
/// reverse commit changed the files) and "Merge again" never came back. As
/// for a fast-forward done before the delivery was recorded (1.1.70 Astra
/// #7), what git did is taken as done. Read only, no hook: the newest commit
/// after `commit` on `target` that git wrote as its reverse ("This reverts
/// commit <commit>"), touching the same files, and not reversed again.
pub fn revert_already_made(folder: &str, target: &str, commit: &str) -> Option<String> {
    let main = Path::new(folder);
    if commit.len() < 40 || target.is_empty() || !main.is_dir() {
        return None;
    }
    let tip = look(main, &["rev-parse", "--verify", "-q", &format!("refs/heads/{target}^{{commit}}")]).ok().filter(|t| !t.is_empty())?;
    let reverses = |of: &str| look(main, &["rev-list", "-F", &format!("--grep=This reverts commit {of}"), &format!("{of}..{tip}")]).ok();
    let revert = reverses(commit)?.lines().next().map(str::trim).filter(|r| !r.is_empty())?.to_owned();
    if !reverses(&revert)?.trim().is_empty() {
        return None; // brought back after: the merge is in again
    }
    let files = |c: &str| look(main, &["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", &format!("{c}^"), c]).ok();
    (files(commit)? == files(&revert)?).then_some(revert)
}

/// Whether "Undo merge" is offered now, and why not (K5.6, K13.3): the
/// folder on the branch the merge went to, the merge on it, nothing staged,
/// the merge not pushed, and none of its files changed after it
/// ([`revert_offer`]). A merge that was (or may have been) pushed is still
/// not undone by the app (K5.6, n10 S3 22): what to do with published work
/// stays the owner's, in git. `pushed`: the commits the journal says an
/// approved push sent (n10 S3, test 22), to any URL, so no remote branch
/// needs to show them.
pub fn undo_or_revert_offer(folder: &str, target: &str, commit: &str, pushed: &crate::approvals::PushedCommits) -> Result<(), &'static str> {
    let main = Path::new(folder);
    if commit.is_empty() || !main.is_dir() {
        return Err("head_moved");
    }
    if look(main, &["symbolic-ref", "--short", "-q", "HEAD"]).ok().as_deref() != Some(target) {
        return Err("branch_changed");
    }
    if !contains(main, commit, "HEAD") {
        return Err("head_moved");
    }
    if look(main, &["diff", "--cached", "--quiet"]).is_err() {
        return Err("staged_changes");
    }
    // A remote branch has it.
    match look(main, &["branch", "-r", "--contains", commit]) {
        Ok(remotes) if remotes.is_empty() => {}
        _ => return Err("already_pushed"),
    }
    // n10 S3 (K7.9, test 22): an approved push the journal holds sent it.
    if pushed.commits.iter().any(|sent| contains(main, commit, sent)) {
        return Err("already_pushed");
    }
    // One that cannot be told commit by commit may have (RV1 m3, RV2 W1), or
    // one of several refs that failed part way (RV2 W2).
    if pushed.undetermined || pushed.maybe.iter().any(|sent| contains(main, commit, sent)) {
        return Err("maybe_pushed");
    }
    revert_offer(main, commit)
}

/// Rule 5: the reverse commit cannot conflict or touch the owner's unsaved
/// work: the merge commit is on the branch, nothing is staged, and none of
/// its files changed after it, committed or not.
pub fn revert_offer(main: &Path, commit: &str) -> Result<(), &'static str> {
    if !contains(main, commit, "HEAD") {
        return Err("head_moved");
    }
    if look(main, &["diff", "--cached", "--quiet"]).is_err() {
        return Err("staged_changes");
    }
    let files = look(main, &["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", &format!("{commit}^"), commit]).map_err(|_| "head_moved")?;
    let files: Vec<String> = files.split('\0').filter(|f| !f.is_empty()).map(str::to_owned).collect();
    if files.is_empty() {
        return Err("head_moved");
    }
    let touched = |names: &str| names.split('\0').any(|name| files.iter().any(|f| f == name));
    // Committed after it, then not committed. What cannot be read counts as
    // changed: Undo is offered only when it is known to be safe.
    match look(main, &["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", commit, "HEAD"]) {
        Ok(names) if !touched(&names) => {}
        _ => return Err("changed_after"),
    }
    match codevalanche_projects::git::changed_files(main) {
        // `XY name`, and the old name of a rename on its own.
        Ok(rows) if !rows.split('\0').any(|row| touched(row) || row.get(3..).is_some_and(touched)) => {}
        _ => return Err("changed_after"),
    }
    match nothing_in_the_way(main, commit) {
        Ok(true) => Ok(()),
        _ => Err("changed_after"),
    }
}

/// `git revert` brings back what the merge deleted, over a file ignored since
/// then (a local settings file), and has no option that keeps it. True when
/// only what the merge itself put there stands in those places. The disk says
/// what stands there: on Windows `Local.env` is the place of `local.env`, which
/// git, asked for the name, does not say.
fn nothing_in_the_way(main: &Path, commit: &str) -> Result<bool, (i32, String)> {
    let named = |filter: &str| look(main, &["diff-tree", "--no-commit-id", "--name-only", "--no-renames", filter, "-r", "-z", &format!("{commit}^"), commit]);
    let (deleted, added) = (named("--diff-filter=D")?, named("--diff-filter=A")?);
    // Each place the merge filled, and the folders it needed for it.
    let filled: BTreeSet<String> = added.split('\0').filter(|path| !path.is_empty()).flat_map(|path| {
        path.match_indices('/').map(|(at, _)| &path[..at]).chain([path]).map(str::to_ascii_lowercase)
    }).collect();
    let places: BTreeSet<&str> = deleted.split('\0').filter(|path| !path.is_empty()).filter_map(|path| occupied(main, path)).collect();
    if places.iter().any(|place| !filled.contains(&place.to_ascii_lowercase())) {
        return Ok(false);
    }
    // A folder the merge made can hold files of the owner too.
    let places: Vec<String> = places.into_iter().map(|place| format!(":(top,icase,literal){place}")).collect();
    for places in places.chunks(100) {
        let mut args = vec!["ls-files", "--others", "-z", "--"];
        args.extend(places.iter().map(String::as_str));
        if !look(main, &args)?.is_empty() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// What is on the disk where `path` would be written: the path itself, or a
/// file where it needs a folder.
fn occupied<'a>(main: &Path, path: &'a str) -> Option<&'a str> {
    let on_disk = |place: &str| std::fs::symlink_metadata(main.join(place)).ok();
    for (at, _) in path.match_indices('/') {
        if !on_disk(&path[..at])?.is_dir() {
            return Some(&path[..at]);
        }
    }
    on_disk(path).map(|_| path)
}

impl Missions {
    /// Z2: the app fell while git made the reverse commit of "Undo merge":
    /// what git did is recorded, once. `true` when that was the case.
    pub(super) fn undone_while_down(&self, workspace_id: &str, agent: &Agent, merge: &Value) -> MissionsResult<bool> {
        let field = |key: &str| merge[key].as_str().unwrap_or_default().to_owned();
        let Some(revert) = revert_already_made(&field("folder"), &field("target"), &field("commit")) else {
            return Ok(false);
        };
        self.record_undone(workspace_id, agent, merge, revert)?;
        Ok(true)
    }

    /// The merge is undone by the reverse commit `reverted`: stored, with its line.
    pub(super) fn record_undone(&self, workspace_id: &str, agent: &Agent, merge: &Value, reverted: String) -> MissionsResult<()> {
        let mut next = merge.clone();
        next["state"] = json!("undone");
        next["atMs"] = json!(self.ports.now_ms());
        next.as_object_mut().map(|o| o.remove("undo"));
        next["revert"] = json!(reverted);
        let id = agent.agent_id.clone();
        let stored = next.clone();
        let line = OwedLine::new(agent, "undone", &next, self.ports.now_ms());
        let ws = workspace_id.to_owned();
        let project = self.store.update_project_with(workspace_id, move |p, conn, now| {
            if let Some(team) = stored["team"].as_array() {
                for member in team.iter().filter_map(Value::as_str) {
                    if let Some(m) = p.settings.agent_merges.get_mut(member)
                        .filter(|m| m["state"] == "included" && m["teamLeader"] == id && m["commit"] == stored["commit"]) {
                        m["state"] = json!("undone");
                    }
                }
            }
            p.settings.agent_merges.insert(id, stored.clone());
            line.keep(conn, &ws, now)
        })?;
        self.tell_lines_now(workspace_id);
        self.ports.changed(&project);
        Ok(())
    }
}

#[cfg(test)]
#[path = "undo_tests.rs"]
mod undo_tests;
