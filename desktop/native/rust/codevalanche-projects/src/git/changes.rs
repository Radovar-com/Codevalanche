//! Apply only reviewed changes and verify the resulting index and commit.
use super::{
    BTreeMap, BTreeSet, CONFIG_READ_TIMEOUT, Duration, Keep, Path, ProjectsResult, Value,
    check_token, checked_discard_path, committed_paths, diff_bytes, effective_scalars, error,
    executable_filters, execute, execute_index_request, external_filter_refusal, hunks,
    identity_refusal, json, output, page_paths, path_arg, run, status, switching,
    trusted_executable, untracked_identity,
};

/// The index without the entries of `files`, as one hash.
fn index_without(root: &Path, files: &BTreeSet<String>) -> ProjectsResult<Vec<u8>> {
    execute_index_request(root, &output::INDEX, None, false, None, Duration::from_secs(30), Keep::IndexWithout(files.clone()))
}
/// P1-8: commits exactly the files ticked in Changes.
///
/// 1.1.71 committed the whole index, so a file staged earlier and left
/// unticked went into the commit with the ticked one. Git's own partial commit
/// (`commit --only`) records the on-disk version of each named path and leaves
/// every other index entry exactly as it was, on Git 2.25 and later, through
/// Git's own index lock and HEAD update (the same path as a terminal commit).
/// A ticked untracked file is first made known with `--intent-to-add`, which
/// is undone if the commit does not happen.
pub(super) fn commit_selected(
    root: &Path,
    status: &Value,
    message: &str,
    selected: &BTreeSet<String>,
) -> ProjectsResult<Value> {
    let entry = |group: &str, p: &str| status[group].as_array()?.iter().find(|v| v["path"] == p).cloned();
    let mut pathspec = BTreeSet::new();
    let mut untracked = vec![];
    for p in selected {
        let staged = entry("staged", p);
        let unstaged = entry("unstaged", p).is_some();
        let new = entry("untracked", p).is_some();
        if staged.is_none() && !unstaged && !new {
            return Err(error(
                "path_not_changed",
                format!("\"{p}\" has no change in the reviewed status. Refresh Changes and try again."),
            ));
        }
        if staged.is_some() && (unstaged || new) {
            // `--only` takes the file from disk; committing it would silently
            // swap the staged version the person may be looking at.
            return Err(error(
                "selection_ambiguous",
                format!("\"{p}\" has a staged version and a newer edit on disk. Stage or discard the newer edit, then commit it."),
            ));
        }
        if let Some(from) = staged.as_ref().and_then(hunks::renamed_from) {
            pathspec.insert(from.to_string());
        }
        if new {
            untracked.push(p.as_str());
        }
        pathspec.insert(p.clone());
    }
    if executable_filters(root) {
        return Err(external_filter_refusal(root));
    }
    let mut data = pathspec
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join("\0")
        .into_bytes();
    data.push(0);
    hunks::check_scope(root, status, &data, true)?;
    let pair = hunks::case_pair(root, status, selected);
    let approved = hunks::approved(root, status, selected, pair)?;
    let before = index_without(root, &pathspec)?;
    if !untracked.is_empty() {
        let mut args = vec!["add", "--intent-to-add", "--"];
        args.extend(untracked.iter().copied());
        execute(root, &args, None, false)?;
    }
    if let Some(pair) = pair {
        hunks::commit_pair(root, status, message, pair)?;
    } else if let Err(failure) = execute(
        root,
        &[
            "-c",
            "user.useConfigOnly=true",
            "commit",
            "--no-verify",
            "--no-gpg-sign",
            "--only",
            "-m",
            message,
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        Some(&data),
        false,
    ) {
        if !untracked.is_empty() {
            let mut args = vec!["rm", "--cached", "--quiet", "-f", "--ignore-unmatch", "--"];
            args.extend(untracked.iter().copied());
            let _ = execute(root, &args, None, false);
        }
        return Err(failure);
    }
    let sha = run(root, &["rev-parse", "HEAD"])?.trim().to_string();
    if status["headSha"] == sha {
        return Err(error("commit_verification_failed","Git reported success but HEAD did not advance. Refresh Changes."));
    }
    let paths = committed_paths(root, &sha)?;
    if !hunks::is_what_was_approved(root, &sha, &paths, &pathspec, status, &approved)? {
        return Err(error("commit_verification_failed",format!("Commit {sha} does not match the selected files. Review the repository before continuing.")));
    }
    if before != index_without(root, &pathspec)? {
        return Err(error("commit_verification_failed",format!("Commit {sha} changed staged files that were not selected. Review the repository before continuing.")));
    }
    commit_reply(root, sha, message, paths)
}

pub(super) fn commit_reply(
    root: &Path,
    sha: String,
    message: &str,
    paths: Vec<String>,
) -> ProjectsResult<Value> {
    Ok(json!(super::wire::CommitReply {
        ok: true,
        commit: super::wire::SavedCommit { sha, message, committed_paths: paths },
        changes: super::status_read::snapshot(root)?,
    }))
}

pub(super) fn reviewed_status(root: &Path, body: &Value, action: &str) -> ProjectsResult<Value> {
    if action == "discard" || action == "discard-hunk" {
        if body["confirm"] != true {
            return Err(error(
                "discard_confirmation_required",
                if action == "discard" {
                    "Discarding changes cannot be undone. Confirm the files to discard first."
                } else {
                    "Discarding a hunk cannot be undone. Confirm it first."
                },
            ));
        }
    }
    let status = status(root)?;
    check_token(&status, body)?;
    Ok(status)
}

pub(super) fn commit_request<'a>(
    root: &Path,
    body: &'a Value,
    status: &Value,
) -> ProjectsResult<(&'a str, Option<BTreeSet<String>>)> {
    let message = body["message"].as_str().unwrap_or("").trim();
    if message.is_empty() {
        return Err(error(
            "commit_message_invalid",
            super::texts::COMMIT_MESSAGE_REQUIRED,
        ));
    }
    if message.len() > 4096 || message.contains('\0') {
        return Err(error(
            "commit_message_invalid",
            super::texts::COMMIT_MESSAGE_TOO_LONG,
        ));
    }
    // P1-8: the files ticked in Changes, when there are any, are the whole
    // commit. Without a selection the commit stays the staged set.
    let selected = match body["paths"].as_array().filter(|a| !a.is_empty()) {
        Some(list) => Some(
            list.iter()
                .map(path_arg)
                .collect::<ProjectsResult<BTreeSet<_>>>()?,
        ),
        None => None,
    };
    if selected.is_none() {
        page_paths::assert_index_safe(root)?;
    }
    if selected.is_none() && status["staged"].as_array().is_none_or(Vec::is_empty) {
        return Err(error(
            "nothing_staged",
            super::texts::STAGED_FILES_REQUIRED,
        ));
    }
    let mut missing = vec![];
    for key in ["user.name", "user.email"] {
        if effective_scalars(&trusted_executable()?, root, CONFIG_READ_TIMEOUT)?
            .get(key)
            .is_none_or(|s| s.trim().is_empty())
        {
            missing.push(key)
        }
    }
    if !missing.is_empty() {
        return Err(identity_refusal(
            missing.into_iter().map(str::to_owned).collect(),
        ));
    }
    Ok((message, selected))
}

pub(super) fn commit_staged(root: &Path, message: &str, status: &Value) -> ProjectsResult<(String, Vec<String>)> {
    run(
        root,
        &[
            "-c",
            "user.useConfigOnly=true",
            "commit",
            "--no-verify",
            "--no-gpg-sign",
            "-m",
            message,
        ],
    )?;
    let sha = run(root, &["rev-parse", "HEAD"])?.trim().to_string();
    let paths = committed_paths(root, &sha)?;
    if status["headSha"] == sha {
        return Err(error("commit_verification_failed","Git reported success but HEAD did not advance. The index was left as it was; refresh Changes."));
    }
    Ok((sha, paths))
}

pub(super) fn apply_hunk(root: &Path, action: &str, body: &Value) -> ProjectsResult<Value> {
    let path = path_arg(&body["path"])?;
    let group = if action == "unstage-hunk" {
        "staged"
    } else {
        "unstaged"
    };
    if body["group"] != group {
        return Err(error(
            "group_invalid",
            if action == "unstage-hunk" {
                super::texts::UNSTAGE_STAGED_ONLY
            } else {
                super::texts::STAGE_UNSTAGED_ONLY
            },
        ));
    }
    let raw = diff_bytes(root, &path, group, false)?;
    let (prefix, hs) = hunks::hunks(&raw);
    if hs.is_empty() {
        return Err(error(
            "hunk_unavailable",
            format!("\"{path}\" has no text hunks to act on."),
        ));
    }
    let index = body["hunkIndex"].as_u64().unwrap_or(u64::MAX) as usize;
    let h = hs
        .get(index)
        .filter(|h| body["hunkHeader"] == h.0)
        .ok_or_else(|| {
            error(
                "hunk_stale",
                "That hunk is no longer where the panel saw it. Refresh Changes and try again.",
            )
        })?;
    let patch = [hunks::without_the_rename(&prefix).as_slice(), h.1.as_slice()].concat();
    let args = if action == "stage-hunk" {
        vec!["apply", "--cached", "--whitespace=nowarn"]
    } else if action == "unstage-hunk" {
        vec!["apply", "--cached", "--reverse", "--whitespace=nowarn"]
    } else {
        checked_discard_path(root, &path)?;
        vec!["apply", "--reverse", "--whitespace=nowarn"]
    };
    execute(root, &args, Some(&patch), false)?;
    Ok(json!(super::wire::Changes { ok: true, changes: super::status_read::snapshot(root)? }))
}

pub(super) fn selected_paths(body: &Value) -> ProjectsResult<Vec<String>> {
    let paths = body["paths"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            error(
                "paths_required",
                super::texts::FILE_SELECTION_REQUIRED,
            )
        })?
        .iter()
        .map(path_arg)
        .collect::<ProjectsResult<Vec<_>>>()?;
    let paths = paths
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    Ok(paths)
}

pub(super) fn apply_paths(
    root: &Path,
    body: &Value,
    action: &str,
    status: &Value,
    paths: Vec<String>,
    eligible: impl Fn(&str, &str) -> bool,
) -> ProjectsResult<Value> {
    for p in &paths {
        if if action == "unstage" {
            !eligible(p, "staged")
        } else {
            !eligible(p, "unstaged") && !eligible(p, "untracked")
        } {
            return Err(error(
                "path_not_changed",
                format!(
                    "\"{p}\" {} in the reviewed status. Refresh Changes and try again.",
                    if action == "unstage" {
                        "is not staged"
                    } else if action == "stage" {
                        "has no working-tree change to stage"
                    } else {
                        "has no working-tree change to discard"
                    }
                ),
            ));
        }
    }
    let mut data = paths.join("\0").into_bytes();
    data.push(0);
    match action {
        "stage" => {
            hunks::check_scope(root, status, &data, false)?;
            execute(
                root,
                &["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
                Some(&data),
                false,
            )?;
        }
        "unstage" => {
            hunks::add_renamed_from(status, &paths, &mut data);
            hunks::check_scope(root, status, &data, false)?;
            if status["headSha"].is_null() {
                // Before the first commit, not staged means not in the index.
                execute(root, &hunks::UNTRACK, Some(&data), false)?;
                return Ok(json!(super::wire::Changes { ok: true, changes: super::status_read::snapshot(root)? }));
            }
            execute(
                root,
                &[
                    "reset",
                    "--quiet",
                    "HEAD",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                Some(&data),
                false,
            )?;
        }
        "discard" => {
            for p in &paths {
                checked_discard_path(root, p)?;
            }
            switching::refuse_what_a_patch_cannot_discard(root, status, &paths)?;
            let mut reviewed = BTreeMap::new();
            for p in &paths {
                if eligible(p, "untracked") {
                    let identity=untracked_identity(root,p).ok_or_else(||error("path_check_failed",format!("\"{p}\" could not be verified as a stable file or link. Nothing at this path was discarded.")))?;
                    reviewed.insert(p.clone(), identity);
                }
            }
            check_token(&self::status(root)?, body)?;
            let tracked = paths
                .iter()
                .filter(|p| eligible(p, "unstaged"))
                .map(String::as_str)
                .collect::<Vec<_>>();
            if !tracked.is_empty() {
                let mut args = vec!["diff", "--binary", "--"];
                args.extend(tracked);
                let patch = execute(root, &args, None, false)?;
                if !patch.is_empty() {
                    execute(
                        root,
                        &["apply", "--reverse", "--whitespace=nowarn"],
                        Some(&patch),
                        false,
                    )?;
                }
            }
            for p in &paths {
                if eligible(p, "untracked") {
                    let target = checked_discard_path(root, p)?;
                    if untracked_identity(root, p).as_ref() != reviewed.get(p) {
                        return Err(error("status_stale",format!("\"{p}\" changed after review. Review Changes again before discarding it.")));
                    }
                    std::fs::remove_file(target)?;
                }
            }
        }
        _ => {
            return Err(error(
                "action_invalid",
                super::texts::CHANGE_ACTION_REQUIRED,
            ))
        }
    }
    Ok(json!(super::wire::Changes { ok: true, changes: super::status_read::snapshot(root)? }))
}
