//! Diffs, commit comparisons, branches, tags and linked checkouts.
use super::{
    BTreeMap, Path, ProjectsError, ProjectsResult, Value, bound, error, execute, hunks, json,
    run,
};

pub(super) fn diff(root: &Path, path: &str, group: &str, ignore: bool) -> ProjectsResult<String> {
    Ok(String::from_utf8_lossy(&diff_bytes(root, path, group, ignore)?).into_owned())
}
pub(super) fn diff_bytes(root: &Path, path: &str, group: &str, ignore: bool) -> ProjectsResult<Vec<u8>> {
    #[cfg(test)]
    super::perf_23n_activity_state_tests::DIFF_READS.with(|n| n.set(n.get() + 1));
    bound(root)?;
    let mut args = vec!["diff"];
    if group == "staged" {
        args.push("--cached")
    }
    if ignore {
        args.push("--ignore-space-change")
    }
    if group == "untracked" {
        args.extend(["--no-index", "--binary", "--", "/dev/null", path]);
        return execute(root, &args, None, true);
    }
    args.extend(["--find-renames", "--binary", "--", path]);
    hunks::with_its_origin(root, args, group)
}
/// f29: the branch named by `base` and the commit where HEAD left it (`git merge-base`).
pub(super) fn compare_base(root: &Path, q: &BTreeMap<String, String>) -> ProjectsResult<(String, String)> {
    bound(root)?;
    let base = q.get("base").map(String::as_str).unwrap_or("").trim().to_string();
    if base.is_empty()
        || base.starts_with(['-', '.', '/'])
        || base.contains("..")
        || base.contains("@{")
        || base.chars().any(|c| c <= ' ' || c == '\u{7f}' || "~^:?*[\\".contains(c))
    {
        return Err(ProjectsError::new(400, "compare_base_invalid", super::texts::COMPARE_BRANCH_REQUIRED));
    }
    let sha = run(root, &["rev-parse", "--verify", "--quiet", &format!("{base}^{{commit}}")])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s.len() >= 40)
        .ok_or_else(|| ProjectsError::new(404, "compare_base_missing", super::texts::COMPARE_BRANCH_MISSING))?;
    let merge = run(root, &["merge-base", &sha, "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s.len() >= 40)
        .ok_or_else(|| ProjectsError::new(409, "compare_base_unrelated", super::texts::COMPARE_UNRELATED))?;
    Ok((base, merge))
}
/// f44b: a commit named by its full or short hex id, and its first parent (`None` for a root commit).
pub(super) fn commit_arg(root: &Path, q: &BTreeMap<String, String>) -> ProjectsResult<(String, Option<String>)> {
    bound(root)?;
    let sha = q.get("sha").map(String::as_str).unwrap_or("").trim();
    if sha.len() < 7 || sha.len() > 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ProjectsError::new(400, "commit_invalid", super::texts::HISTORY_COMMIT_REQUIRED));
    }
    let missing = || ProjectsError::new(404, "commit_missing", super::texts::COMMIT_MISSING);
    let ancestry = run(root, &["rev-list", "--parents", "-n", "1", &format!("{sha}^{{commit}}")]).map_err(|_| missing())?;
    let mut ids = ancestry.split_whitespace();
    let full = ids.next().map(str::to_owned).ok_or_else(missing)?;
    Ok((full, ids.next().map(str::to_owned)))
}
pub(super) fn committed_paths(root: &Path, sha: &str) -> ProjectsResult<Vec<String>> {
    let ancestry = run(root, &["rev-list", "--parents", "-n", "1", sha])?;
    let mut args = vec!["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z"];
    match ancestry.split_whitespace().nth(1) {
        Some(first_parent) => args.push(first_parent),
        None => args.push("--root"),
    }
    args.extend([sha, "--"]);
    Ok(run(root, &args)?.split('\0').filter(|path| !path.is_empty()).map(str::to_owned).collect())
}

pub(super) fn commits(root: &Path) -> Vec<Value> {
    run(
        root,
        &["log", "-n", "12", "--pretty=format:%H%x09%cI%x09%s"],
    )
    .map(|s| {
        s.lines()
            .map(|line| {
                let parts = line.splitn(3, '\t').collect::<Vec<_>>();
                json!({"sha":parts.first(),"createdAt":parts.get(1),"message":parts.get(2)})
            })
            .collect()
    })
    .unwrap_or_default()
}
pub(super) fn branches(root: &Path) -> ProjectsResult<Value> {
    bound(root)?;
    let raw = run(root, &["worktree", "list", "--porcelain", "-z"])?;
    let mut worktrees = vec![];
    let mut current: Option<super::wire::Worktree<'_>> = None;
    for record in raw.split('\0') {
        if let Some(path) = record.strip_prefix("worktree ") {
            if let Some(row) = current.take() {
                worktrees.push(json!(row));
            }
            current = Some(super::wire::Worktree {
                path,
                head_oid: None,
                branch: None,
                detached: false,
                bare: false,
                locked: None,
                prunable: None,
            });
        } else if let Some(row) = current.as_mut() {
            if let Some(oid) = record.strip_prefix("HEAD ") {
                row.head_oid = Some(oid);
            } else if let Some(branch) = record.strip_prefix("branch ") {
                row.branch = Some(branch);
            } else if record == "detached" {
                row.detached = true;
            } else if record == "bare" {
                row.bare = true;
            } else if record.starts_with("locked") {
                row.locked = Some(super::wire::WorktreeHold {
                    locked: true,
                    reason: record.strip_prefix("locked "),
                });
            } else if record.starts_with("prunable") {
                row.prunable = Some(super::wire::WorktreePrune {
                    prunable: true,
                    reason: record.strip_prefix("prunable "),
                });
            }
        }
    }
    if let Some(row) = current {
        worktrees.push(json!(row));
    }
    let raw=run(root,&["for-each-ref","--format=%(refname)%09%(objectname)%09%(objecttype)%09%(upstream:short)%09%(HEAD)%09%(committerdate:iso-strict)%09%(subject)","refs/heads","refs/remotes","refs/tags"])?;
    let mut locals = vec![];
    let mut remotes = vec![];
    let mut tags = vec![];
    for line in raw.lines().filter(|s| !s.is_empty()) {
        let f = line.splitn(7, '\t').collect::<Vec<_>>();
        if f.len() != 7 {
            return Err(error(
                "git_inspection_failed",
                super::texts::INVALID_REF_RECORD,
            ));
        }
        let (scope, short) = if let Some(s) = f[0].strip_prefix("refs/heads/") {
            ("local", s)
        } else if let Some(s) = f[0].strip_prefix("refs/remotes/") {
            ("remote", s)
        } else if let Some(s) = f[0].strip_prefix("refs/tags/") {
            ("tag", s)
        } else {
            ("other", f[0])
        };
        let mut value = json!(super::wire::ListedReference {
            ref_name: f[0],
            short_name: short,
            scope,
            object_name: f[1],
            object_type: f[2],
            upstream: (!f[3].is_empty()).then_some(f[3]),
            is_head: f[4].trim() == "*",
            committer_date_iso: (!f[5].is_empty()).then_some(f[5]),
            subject: f[6],
        });
        match scope {
            "local" => {
                value["checkedOutInWorktree"] = worktrees
                    .iter()
                    .find(|w| w["branch"] == f[0])
                    .map(|w| w["path"].clone())
                    .unwrap_or(Value::Null);
                locals.push(value)
            }
            "remote" => remotes.push(value),
            "tag" => tags.push(value),
            _ => {}
        }
    }
    Ok(json!({"branches":locals,"remoteBranches":remotes,"tags":tags,"worktrees":worktrees}))
}
