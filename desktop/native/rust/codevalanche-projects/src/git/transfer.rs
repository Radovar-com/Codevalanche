//! Remote selection, pull, push and commit progress.
use super::{
    Path, ProjectsResult, TRANSFER_LIMIT, Value, activity_state, exclude_state, resolve_remote,
    executable_filters, json, page_paths, run, run_with_timeout, switching,
    texts, wire::TransferPhase as Phase,
};

/// The Activity Git refusal shape with every field Node's `fail` carries.
pub(super) fn failed(
    code: &str,
    message: String,
    state: &Value,
    progress: &[Value],
    detail: Value,
    failure: Value,
    receipt: &Value,
) -> Value {
    json!(super::wire::ActivityReply { ok: false, result: super::wire::ActivityResult {
        ok: false, code, message, state: state.clone(), progress: json!(progress), detail, failure,
        push: receipt.clone(), created_branch: Value::Null,
    }})
}
/// One line of an action's progress.
pub(super) fn step<T: Into<String>>(phase: Phase, message: Option<T>) -> Value {
    json!(super::wire::TransferStep { phase, message: message.map(Into::into) })
}
pub(super) type Refusal = Option<(&'static str, String, Value)>;
fn refuse(code: &'static str, message: impl Into<String>) -> ProjectsResult<Refusal> {
    Ok(Some((code, message.into(), Value::Null)))
}
/// Commit, fetch, pull, push and commit-and-push (`workspaceActivityGit.ts`).
/// `Ok(Some(..))` is a refusal answered with the current state; an `Err` of a
/// Git command is read in plain words by the caller.
pub(super) fn remote_activity(
    root: &Path,
    body: &Value,
    action: &str,
    state: &mut Value,
    progress: &mut Vec<Value>,
    receipt: &mut Value,
    read_settings: &impl Fn() -> ProjectsResult<Value>,
) -> ProjectsResult<Refusal> {
    if state["detached"] == true && action != "fetch" {
        return refuse(
            "detached_head",
            super::texts::CHECKOUT_REQUIRED,
        );
    }
    if action != "fetch" {
        if let Some(default) = state["defaultBranch"].as_str() {
            let publishes_default = matches!(action, "push" | "commit_and_push")
                && resolve_remote(body, state).is_ok_and(|r| tracked_branch(state, &r) == Some(default));
            if (state["currentBranch"].as_str() == Some(default) || publishes_default)
                && body["confirmDefaultBranch"] != true {
                return refuse(
                    "default_branch_confirmation_required",
                    format!("Confirm this action on the default branch ({default})."),
                );
            }
        }
    }
    match action {
        "commit" => commit_all(root, body, progress),
        "fetch" => {
            let remote = match resolve_remote(body, state) {
                Ok(r) => r,
                Err(refusal) => return Ok(Some(refusal)),
            };
            progress.push(step(Phase::Fetching, Some(format!("Fetching {remote}."))));
            run_with_timeout(root, &["fetch", &remote], TRANSFER_LIMIT)?;
            Ok(None)
        }
        "pull" => {
            if state["dirty"] == true {
                return refuse("dirty_worktree", super::texts::PULL_DIRTY);
            }
            let remote = match resolve_remote(body, state) {
                Ok(r) => r,
                Err(refusal) => return Ok(Some(refusal)),
            };
            if executable_filters(root) {
                return refuse(
                    "git_external_filter_blocked",
                    texts::NO_FILTERS,
                );
            }
            progress.push(step(Phase::Pulling, Some(format!("Pulling {remote} with fast-forward only."))));
            // A local branch can track a differently named remote branch.
            // Use the upstream only for the chosen remote. Never merge divergence.
            let branch = tracked_branch(state, &remote)
                .unwrap_or_else(|| state["currentBranch"].as_str().unwrap_or(""));
            switching::pull(root, &remote, branch)
        }
        "push" => push_current_branch(root, body, state, progress, receipt, read_settings),
        _ => {
            // Don't stage or commit anything if the chosen destination is invalid.
            if let Err(refusal) = resolve_remote(body, state) {
                return Ok(Some(refusal));
            }
            if let Some(refusal) = commit_all(root, body, progress)? {
                return Ok(Some(refusal));
            }
            *state = activity_state(root)?;
            progress.push(step(Phase::Committed, state["headSha"].as_str()));
            push_current_branch(root, body, state, progress, receipt, read_settings)
        }
    }
}
fn commit_all(root: &Path, body: &Value, progress: &mut Vec<Value>) -> ProjectsResult<Refusal> {
    let message = body["message"].as_str().unwrap_or("").trim();
    if message.is_empty() || message.encode_utf16().count() > 1000 || message.contains(['\0', '\r']) {
        return refuse(
            "invalid_commit_message",
            super::texts::TRANSFER_MESSAGE_LENGTH,
        );
    }
    if executable_filters(root) {
        return refuse(
            "git_external_filter_blocked",
            texts::NO_FILTERS,
        );
    }
    progress.push(step(Phase::Committing, Some(super::texts::COMMITTING)));
    page_paths::assert_index_safe(root)?;
    exclude_state(root)?;
    run(root, &["add", "-A"])?;
    if run(root, &["diff", "--cached", "--name-only"])?.trim().is_empty() {
        return refuse("no_changes", super::texts::NOTHING_TO_COMMIT);
    }
    page_paths::assert_index_safe(root)?;
    run(
        root,
        &["-c", "user.useConfigOnly=true", "commit", "--no-verify", "--no-gpg-sign", "-m", message],
    )?;
    Ok(None)
}
pub(super) fn select_remote<'a>(body: &Value, state: &'a Value) -> (String, Vec<&'a str>) {
    let remotes: Vec<&str> = state["remotes"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let requested = body["remote"].as_str().filter(|s| !s.is_empty());
    let upstream = state["upstream"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|u| u.split('/').next().unwrap_or(""))
        .filter(|s| !s.is_empty());
    let fallback = if remotes.contains(&"origin") { Some("origin") } else { remotes.first().copied() };
    let remote = requested.or(upstream).or(fallback).unwrap_or("").trim().to_string();
    (remote, remotes)
}

fn tracked_branch<'a>(state: &'a Value, remote: &str) -> Option<&'a str> {
    let (name, branch) = state["upstream"].as_str()?.split_once('/')?;
    (name == remote && !branch.is_empty() && !branch.starts_with('-')).then_some(branch)
}

fn push_current_branch(
    root: &Path,
    body: &Value,
    state: &Value,
    progress: &mut Vec<Value>,
    receipt: &mut Value,
    read_settings: &impl Fn() -> ProjectsResult<Value>,
) -> ProjectsResult<Refusal> {
    let remote = match resolve_remote(body, state) {
        Ok(r) => r,
        Err(refusal) => return Ok(Some(refusal)),
    };
    let Some(branch) = state["currentBranch"].as_str().filter(|s| !s.is_empty()).map(str::to_string) else {
        return refuse("detached_head", super::texts::PUSH_BRANCH_REQUIRED);
    };
    let local = branch;
    let branch = tracked_branch(state, &remote).unwrap_or(&local);
    // Always specify both ends so a renamed local branch and a tag with
    // the same name cannot change the destination or the checked lease.
    let refspec = format!("refs/heads/{local}:refs/heads/{branch}");
    // A leased push names the remote-tracking tip read once here; a forced
    // push is admitted only when the branch has contained that tip
    // (`--force-if-includes`, done here because Git ignores it with an
    // explicit lease value). No setting leads to a bare --force.
    let mut lease = None;
    if read_settings()?["effective"]["forcePushWithLease"] == true {
        let tip = remote_tracking_tip(root, &remote, branch);
        if !tip.is_empty() && !has_contained_tip(root, &local, &tip) {
            return Ok(Some((
                "force_push_unseen_remote_commits",
                format!("{remote}/{branch} has commits your branch never contained, so Codevalanche did not force push over them. Pull or rebase onto them first, then push again."),
                json!("remote_moved"),
            )));
        }
        lease = Some(format!("--force-with-lease=refs/heads/{branch}:{tip}"));
    }
    progress.push(step(Phase::Pushing, Some(if lease.is_some() {
        format!("Force pushing {branch} to {remote} with a lease on the known remote tip.")
    } else {
        format!("Pushing {branch} to {remote}.")
    })));
    let mut args = vec!["push", "--porcelain"];
    if body["setUpstream"] == true || state["upstream"].as_str().is_none_or(str::is_empty) {
        args.push("--set-upstream");
    }
    if let Some(lease) = &lease {
        args.push(lease);
    }
    args.push(&remote);
    args.push(&refspec);
    run_with_timeout(root, &args, TRANSFER_LIMIT)?;
    *receipt = json!(super::wire::ActivityPush { remote: &remote, branch, lease });
    Ok(None)
}
/// The remote-tracking tip for `remote/branch`, or "" when there is none.
fn remote_tracking_tip(root: &Path, remote: &str, branch: &str) -> String {
    let tip = run(root, &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{remote}/{branch}")])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let hex = tip.len() == 40 && tip.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if hex { tip } else { String::new() }
}
/// True when `tip` is reachable from the branch now, or from one of its last
/// 200 reflog entries. Any Git error answers false: never forced blind.
fn has_contained_tip(root: &Path, branch: &str, tip: &str) -> bool {
    let unreachable = |excluded: &[String]| -> Option<u64> {
        let mut args = vec!["rev-list".to_string(), "--ignore-missing".into(), "--count".into(), tip.into()];
        args.extend(excluded.iter().map(|e| format!("^{e}")));
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        run(root, &refs).ok()?.trim().parse().ok()
    };
    if unreachable(&[format!("refs/heads/{branch}")]) == Some(0) {
        return true;
    }
    let Ok(log) = run(root, &["log", "-g", "--format=%H", "-n200", &format!("refs/heads/{branch}")]) else {
        return false;
    };
    let mut entries: Vec<String> = vec![];
    for line in log.lines().map(str::trim) {
        let hex = line.len() == 40 && line.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if hex && !entries.iter().any(|e| e == line) {
            entries.push(line.to_string());
        }
    }
    !entries.is_empty() && unreachable(&entries) == Some(0)
}
