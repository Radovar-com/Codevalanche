//! Leaving what is checked out: another branch, or a change discarded, and what refuses it.
use super::{error, executable_filters, named, run, run_with_timeout, step, texts, wire::TransferPhase as Phase, Refusal, TRANSFER_LIMIT};
use crate::ProjectsResult;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::Path;
use std::time::Duration;

/// The refusal of the Activity Git action that asked, or `None` once the branch is checked out.
pub fn to_branch(
    root: &Path,
    branch: &str,
    state: &Value,
    progress: &mut Vec<Value>,
    fail: &dyn Fn(&str, String, &Value, &Vec<Value>) -> Value,
) -> ProjectsResult<Option<Value>> {
    if !named(branch) {
        return Ok(Some(fail(
            "invalid_branch_name",
            texts::ENTER_VALID_BRANCH.into(),
            state,
            progress,
        )));
    }
    if state["dirty"] == true {
        return Ok(Some(fail(
            "dirty_worktree",
            texts::SWITCH_DIRTY.into(),
            state,
            progress,
        )));
    }
    let known = |kind: &str| {
        let listed = state["branches"].as_array().map_or(&[][..], Vec::as_slice);
        listed.iter().any(|b| b["name"] == branch && b["kind"] == kind)
    };
    // A branch that is only on the server starts here as a branch of the same name that follows it.
    let remote = !known("local") && known("remote");
    if !remote && !known("local") {
        return Ok(Some(fail(
            "branch_not_found",
            format!("Branch {branch} was not found."),
            state,
            progress,
        )));
    }
    if state["detached"] == true && holds_commits_of_no_branch(root)? {
        return Ok(Some(fail(
            "commits_on_no_branch",
            // The screens say it in the person's language, by its code.
            "commits_on_no_branch".into(),
            state,
            progress,
        )));
    }
    progress.push(
        step(Phase::CheckingOut, Some(format!("Checking out {branch}."))),
    );
    if executable_filters(root) {
        return Ok(Some(fail(
            "git_external_filter_blocked",
            texts::NO_FILTERS.into(),
            state,
            progress,
        )));
    }
    // Git writes over an ignored file (a local settings file) without a word unless told not to.
    let (switched, target) = if remote {
        let target = format!("refs/remotes/{branch}");
        (run(root, &["switch", "--no-overwrite-ignore", "--track", &target]), target)
    } else {
        (run(root, &["switch", "--no-overwrite-ignore", branch]), format!("refs/heads/{branch}"))
    };
    let Err(refused) = switched else { return Ok(None) };
    let files = ignored_in_the_way(root, &target);
    if files.is_empty() {
        return Err(refused);
    }
    let mut answer = fail(IGNORED_IN_THE_WAY, IGNORED_IN_THE_WAY.into(), state, progress);
    answer["result"]["files"] = json!(files);
    Ok(Some(answer))
}
/// The screens say it in the person's language, by this code, with the files.
pub const IGNORED_IN_THE_WAY: &str = "ignored_files_in_the_way";
/// The two steps of `git pull`: the settings are read again after the remote
/// answered, just before the files change.
pub fn pull(root: &Path, remote: &str, branch: &str) -> ProjectsResult<Refusal> {
    run_with_timeout(root, &["fetch", "--", remote, branch], TRANSFER_LIMIT)?;
    let merge = ["merge", "--ff-only", "--no-overwrite-ignore", "--no-verify-signatures", "FETCH_HEAD"];
    let Err(refused) = run_with_timeout(root, &merge, Duration::from_secs(120)) else { return Ok(None) };
    let files = ignored_in_the_way(root, "FETCH_HEAD");
    if files.is_empty() {
        return Err(refused);
    }
    Ok(Some((IGNORED_IN_THE_WAY, IGNORED_IN_THE_WAY.into(), json!({ "files": files }))))
}
/// A refusal that names files answers them beside its code, as a branch change does.
pub fn with_its_files(mut answer: Value) -> Value {
    if answer["result"]["failure"]["files"].is_array() {
        answer["result"]["files"] = answer["result"]["failure"]["files"].take();
        answer["result"]["failure"] = Value::Null;
    }
    answer
}
/// Why Git refused to bring `target` into the folder, when it is for files it ignores here; else empty.
pub fn ignored_in_the_way(root: &Path, target: &str) -> Vec<String> {
    in_the_way(root, target).unwrap_or_default()
}
/// The files Git does not follow here that stand where `target` has its own.
/// Asked of the folder and the two commits, never read from Git's sentence.
fn in_the_way(root: &Path, target: &str) -> ProjectsResult<Vec<String>> {
    // A comparison runs in a private folder, which knows commits but not the branches here.
    let target = run(root, &["rev-parse", "--verify", &format!("{target}^{{commit}}")])?;
    let added = run(root, &["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--diff-filter=A", "HEAD", target.trim()])?;
    let places: BTreeSet<&str> = added.split_terminator('\0').filter_map(|path| occupied(root, path)).take(PLACES_ASKED).collect();
    if places.is_empty() {
        return Ok(vec![]);
    }
    let places: Vec<String> = places.into_iter().map(|place| name_on_disk(root, place)).collect();
    let mut args = vec!["ls-files", "--others", "-z", "--"];
    args.extend(places.iter().map(String::as_str));
    Ok(run(root, &args)?.split_terminator('\0').map(str::to_owned).collect())
}
/// Places given to one Git command, so that it stays short enough for Windows.
const PLACES_ASKED: usize = 100;
/// What is on the disk where `path` would be written: the path itself, or a file where it needs a folder.
fn occupied<'a>(root: &Path, path: &'a str) -> Option<&'a str> {
    let folders = path.match_indices('/').map(|(at, _)| &path[..at]);
    for folder in folders {
        if !std::fs::symlink_metadata(root.join(folder)).ok()?.is_dir() {
            return Some(folder);
        }
    }
    std::fs::symlink_metadata(root.join(path)).is_ok().then_some(path)
}
/// `place` as the disk spells it: on Windows `Local.env` stands in the place of
/// `local.env`, and Git does not know it by the other name.
fn name_on_disk(root: &Path, place: &str) -> String {
    let mut spelled = String::new();
    for part in place.split('/') {
        let names: Vec<String> = std::fs::read_dir(root.join(&spelled)).into_iter().flatten().flatten().filter_map(|entry| entry.file_name().into_string().ok()).collect();
        let other_case = || names.iter().find(|name| name.to_lowercase() == part.to_lowercase());
        let name = if names.iter().any(|name| name == part) { part } else { other_case().map_or(part, String::as_str) };
        if !spelled.is_empty() {
            spelled.push('/');
        }
        spelled.push_str(name);
    }
    spelled
}
/// Commits made while no branch was checked out: after a switch nothing would lead to them.
fn holds_commits_of_no_branch(root: &Path) -> ProjectsResult<bool> {
    let args = ["rev-list", "--max-count=1", "HEAD", "--not", "--branches", "--tags", "--remotes"];
    Ok(!run(root, &args)?.trim().is_empty())
}
/// A conflict and a repository inside this one have no patch that undoes them.
pub fn refuse_what_a_patch_cannot_discard(root: &Path, status: &Value, paths: &[String]) -> ProjectsResult<()> {
    let unstaged = status["unstaged"].as_array().map_or(&[][..], Vec::as_slice);
    for change in unstaged {
        let Some(path) = change["path"].as_str().filter(|p| paths.iter().any(|chosen| chosen == p)) else { continue };
        let (x, y) = (change["indexStatus"].as_str().unwrap_or(""), change["worktreeStatus"].as_str().unwrap_or(""));
        if x == "U" || y == "U" || (x == y && ["A", "D"].contains(&x)) {
            return Err(error("discard_conflict", path));
        }
        if run(root, &["ls-files", "--stage", "--", path])?.starts_with("160000 ") {
            return Err(error("discard_submodule", path));
        }
    }
    Ok(())
}
