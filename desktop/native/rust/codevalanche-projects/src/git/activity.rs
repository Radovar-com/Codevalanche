//! Activity polling and branch operations.
use super::{
    BTreeSet, Path, ProjectsError, ProjectsResult, Value, branches, error, exclude_state,
    executable_filters, failed, json, activity_state, StatusEntries, prefixed,
    remote_activity, run, status_entries, step, switching, texts, validation, wire::TransferPhase as Phase, writes,
};

/// The Activity panel's Git line, read every 5 s while the panel is open.
///
/// It reads only `status_entries` (one `git status`), not `status`, whose
/// change token diffs both sides with `--binary` and hashes every untracked
/// file: 1.8 s of the 2.8 s this took on a large repository (perf-23n). The
/// status and the branch reads are independent read-only Git runs
/// (`GIT_OPTIONAL_LOCKS=0`, so `status` takes no index lock), so they run at
/// the same time; errors still surface in the order they did before.
pub(super) fn read(root: &Path) -> ProjectsResult<(StatusEntries, Value, Vec<String>, Option<String>)> {
    let (s, refs) = std::thread::scope(|scope| {
        let refs = scope.spawn(crate::read_scope::child(|| -> ProjectsResult<(Value, Vec<String>, Option<String>)> {
            let models = branches(root)?;
            let remotes = run(root, &["remote"])?
                .lines()
                .map(str::to_string)
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>();
            let tracked = models["branches"].as_array().into_iter().flatten()
                .find(|b| b["isHead"] == true).and_then(|b| b["upstream"].as_str())
                .and_then(|s| s.split_once('/')).map(|(r, _)| r);
            let mut remote_default = None;
            for remote in remotes.iter().filter(|r| match tracked {
                Some(name) => r.as_str() == name,
                None => r.as_str() == "origin" || !remotes.iter().any(|s| s == "origin"),
            })
            {
                if let Ok(s) = run(
                    root,
                    &[
                        "symbolic-ref",
                        "--quiet",
                        "--short",
                        &format!("refs/remotes/{remote}/HEAD"),
                    ],
                ) {
                    remote_default = Some(
                        s.trim()
                            .trim_start_matches(&format!("{remote}/"))
                            .to_string(),
                    );
                    break;
                }
            }
            Ok((models, remotes, remote_default))
        }));
        let s = status_entries(root);
        let refs = refs.join().unwrap_or_else(|_| {
            Err(error("git_inspection_failed", super::texts::BRANCH_READ_FAILED))
        });
        (s, refs)
    });
    let mut s = s?;
    if s.head.is_some() && !s.upstream_exists {
        // Named in the settings but not there: a clone of an empty repository,
        // or a branch deleted after its merge. Nothing was published to it, so
        // Push has to be offered as for a branch without one.
        s.upstream = None;
    }
    let (models, remotes, default) = refs?;
    Ok((s, models, remotes, default))
}

pub(super) fn branch_list(models: &Value) -> ProjectsResult<Vec<super::wire::ActivityBranch>> {
    let invalid = || error("git_inspection_failed", super::texts::BRANCH_READ_FAILED);
    let mut list = Vec::new();
    for b in models["branches"].as_array().ok_or_else(invalid)? {
        list.push(super::wire::ActivityBranch {
            name: b["shortName"].as_str().ok_or_else(invalid)?.to_string(),
            kind: super::wire::BranchOrigin::Local,
            current: b["isHead"].as_bool().ok_or_else(invalid)?,
            upstream: b["upstream"].as_str().map(str::to_owned),
            worktree_path: b["checkedOutInWorktree"].as_str().map(|p| {
                if cfg!(windows) { p.replace('/', "\\") } else { p.to_string() }
            }),
        });
    }
    for b in models["remoteBranches"].as_array().ok_or_else(invalid)? {
        let name = b["shortName"].as_str().ok_or_else(invalid)?;
        if !name.ends_with("/HEAD") {
            list.push(super::wire::ActivityBranch {
                name: name.to_string(),
                kind: super::wire::BranchOrigin::Remote,
                current: false,
                upstream: None,
                worktree_path: None,
            });
        }
    }
    Ok(list)
}

pub(super) fn project(
    repository: String,
    s: StatusEntries,
    remotes: Vec<String>,
    mut default: Option<String>,
    mut branch_list: Vec<super::wire::ActivityBranch>,
) -> ProjectsResult<Value> {
    branch_list.sort_by(|a, b| {
        b.current.cmp(&a.current).then_with(|| crate::recovery::locale_compare(&a.name, &b.name))
    });
    if default.is_none() {
        for name in ["main", "master"] {
            if branch_list
                .iter()
                .any(|b| b.name == name && b.kind == super::wire::BranchOrigin::Local)
            {
                default = Some(name.into());
                break;
            }
        }
    }
    let staged = s.staged.len();
    let unstaged = s.unstaged.len();
    let untracked = s.untracked.len();
    let conflicted = s
        .staged
        .iter()
        .filter(|v| {
            v.index_status == "U" || v.worktree_status == "U"
                || v.index_status == v.worktree_status && matches!(v.index_status.as_str(), "A" | "D")
        })
        .count();
    Ok(json!(super::wire::RepositoryOverview {
        initialized: true,
        repository_root: Some(repository),
        head_sha: s.head,
        current_branch: s.branch,
        detached: s.detached,
        upstream: s.upstream,
        ahead: s.ahead.unwrap_or(0),
        behind: s.behind.unwrap_or(0),
        staged,
        unstaged,
        untracked,
        conflicted,
        dirty: staged + unstaged + untracked + conflicted > 0,
        default_branch: default,
        remotes,
        branches: branch_list,
    }))
}
pub(super) fn named(s: &str) -> bool {
    !s.trim().is_empty() && !s.starts_with('-') && !s.contains(['\0', '\r', '\n'])
}
pub(super) fn mutate_activity(
    root: &Path,
    body: &Value,
    read_settings: &impl Fn() -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let action = body["action"].as_str().unwrap_or("");
    let mut state = activity_state(root)?;
    validation::check_reviewed_branch(&state, body)?;
    let mut progress = vec![
        step(Phase::Validating, Some(super::texts::VALIDATING)),
    ];
    let mut created = Value::Null;
    let mut receipt = Value::Null;
    let fail = |code: &str, message: String, state: &Value, progress: &Vec<Value>| {
        failed(code, message, state, progress, Value::Null, Value::Null, &Value::Null)
    };
    if action == "init" {
        if state["initialized"] == true {
            return Ok(fail(
                "repository_already_initialized",
                super::texts::ALREADY_REPOSITORY.into(),
                &state,
                &progress,
            ));
        }
        let branch = body["defaultBranch"].as_str().unwrap_or("main");
        if !named(branch) || run(root, &["check-ref-format", "--branch", branch]).is_err() {
            return Ok(fail(
                "invalid_branch_name",
                texts::ENTER_VALID_BRANCH.into(),
                &state,
                &progress,
            ));
        }
        progress.push(step(Phase::Initializing, Some(format!("Initializing {branch}."))));
        run(root, &["init", "--initial-branch", branch])?;
        exclude_state(root)?;
    } else {
        if state["initialized"] != true {
            return Ok(fail(
                "repository_not_initialized",
                super::texts::INITIALIZE_FIRST.into(),
                &state,
                &progress,
            ));
        }
        match action {
            "create_branch" => {
                let raw = body["name"].as_str().unwrap_or("").trim();
                let prefix = read_settings()?["effective"]["branchPrefix"]
                    .as_str()
                    .unwrap_or("")
                    .to_string();
                let branch = if body["applyPrefix"] == false || prefix.is_empty() {
                    raw.into()
                } else {
                    prefixed(&prefix, raw)
                };
                if !named(&branch) || run(root, &["check-ref-format", "--branch", &branch]).is_err()
                {
                    return Ok(fail(
                        "invalid_branch_name",
                        texts::ENTER_VALID_BRANCH.into(),
                        &state,
                        &progress,
                    ));
                }
                if state["branches"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|b| b["name"] == branch && b["kind"] == "local")
                {
                    return Ok(fail(
                        "branch_already_exists",
                        format!("Branch {branch} already exists."),
                        &state,
                        &progress,
                    ));
                }
                progress.push(
                    step(Phase::CreatingBranch, Some(format!("Creating {branch}."))),
                );
                if executable_filters(root) {
                    return Ok(fail(
                        "git_external_filter_blocked",
                        texts::NO_FILTERS.into(),
                        &state,
                        &progress,
                    ));
                }
                if body["checkout"] == false {
                    run(root, &["branch", &branch])?;
                } else {
                    run(root, &["switch", "-c", &branch])?;
                }
                created = json!(branch)
            }
            "checkout_branch" => {
                if let Some(refusal) = switching::to_branch(root, body["name"].as_str().unwrap_or(""), &state, &mut progress, &fail)? {
                    return Ok(refusal);
                }
            }
            "commit" | "fetch" | "pull" | "push" | "commit_and_push" => {
                match remote_activity(root, body, action, &mut state, &mut progress, &mut receipt, read_settings) {
                    Ok(None) => {}
                    Ok(Some((code, message, failure))) => {
                        return Ok(switching::with_its_files(failed(code, message, &state, &progress, Value::Null, failure, &receipt)))
                    }
                    Err(e)
                        if action != "commit"
                            && ["git_command_failed", "git_timed_out"].contains(&e.code.as_str()) =>
                    {
                        let words = crate::git_plain_words::describe(&e.message, e.code == "git_timed_out");
                        return Ok(failed(
                            "git_command_failed",
                            words.message,
                            &state,
                            &progress,
                            json!(words.detail),
                            json!(words.code),
                            &receipt,
                        ));
                    }
                    Err(e) if [writes::REFUSED, writes::SSH_REFUSED, "external_filter_blocked"].contains(&e.code.as_str()) => {
                        let code = if e.code == "external_filter_blocked" { "git_external_filter_blocked".into() } else { e.code };
                        return Ok(failed(&code, e.message, &state, &progress, Value::Null, Value::Null, &receipt));
                    }
                    Err(e) => return Err(e),
                }
            }
            _ => {
                return Err(ProjectsError::new(
                    400,
                    "activity_git_intent_invalid",
                    super::texts::ACTIVITY_ACTION_REQUIRED,
                ))
            }
        }
    }
    progress.push(step(Phase::Refreshing, Some("Refreshing repository state.")));
    state = activity_state(root)?;
    progress.push(step(Phase::Complete, Some("Git action completed.")));
    Ok(
        json!(super::wire::ActivityReply { ok: true, result: super::wire::ActivityResult {
            ok: true, code: "complete", message: "Git action completed.".into(), state, progress: json!(progress),
            detail: Value::Null, failure: Value::Null, push: receipt, created_branch: created,
        }}),
    )
}

#[test]
fn activity_branch_contract_keeps_local_and_remote_refs_and_refuses_incomplete_sources() {
    let source = json!({
        "branches": [{"shortName": "main", "isHead": true, "upstream": "origin/main", "checkedOutInWorktree": "tree"}],
        "remoteBranches": [{"shortName": "origin/HEAD"}, {"shortName": "origin/main"}]
    });
    let rows = branch_list(&source).expect("well formed branch models");
    assert_eq!(json!(rows), json!([
        {"name":"main","kind":"local","current":true,"upstream":"origin/main","worktreePath":"tree"},
        {"name":"origin/main","kind":"remote","current":false,"upstream":null,"worktreePath":null}
    ]));
    assert!(branch_list(&json!({"branches": []})).is_err());
    assert!(branch_list(&json!({"branches": [{}], "remoteBranches": []})).is_err());
    assert_eq!(json!(super::wire::RepositoryOverview::default())["initialized"], false);
}
