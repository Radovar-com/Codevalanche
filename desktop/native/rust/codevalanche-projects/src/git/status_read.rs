//! Porcelain status, content identity and stale review checks.
use super::{
    Duration, Keep, Path, ProjectsError, ProjectsResult, Value, bound, error,
    execute_index_request, json, run, sha256, summary, untracked_identity,
};

pub fn status(root: &Path) -> ProjectsResult<Value> {
    Ok(json!(snapshot(root)?))
}

pub(super) fn snapshot(root: &Path) -> ProjectsResult<super::wire::TreeStatus<'static>> {
    // One private folder serves every read of this answer.
    crate::read_scope::one_read(|| read_status(root))
}
fn read_status(root: &Path) -> ProjectsResult<super::wire::TreeStatus<'static>> {
    let repository = bound(root)?;
    let StatusEntries {
        head,
        branch,
        detached,
        upstream,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        fingerprint,
        ..
    } = status_entries(root)?;
    let patch_fingerprint = |args: &[&str]| {
        execute_index_request(root, args, None, false, None, Duration::from_secs(30), Keep::Fingerprint)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
    };
    // Without an older version of a file the comparison is unknown (its totals
    // say null); the porcelain and the files themselves still name the change.
    let unknown = |e: &ProjectsError| e.code == "git_inspection_failed";
    let staged_patch = match patch_fingerprint(&["diff", "--cached", "--find-renames", "--binary"]) {
        Err(e) if unknown(&e) => "unknown".into(),
        patch => patch?,
    };
    let unstaged_patch = match patch_fingerprint(&["diff", "--find-renames", "--binary"]) {
        Err(e) if unknown(&e) => {
            let files = unstaged.iter().map(|f| json!([f.path, untracked_identity(root, &f.path)])).collect::<Vec<_>>();
            crate::read_scope::check()?;
            format!("unknown {}", Value::Array(files))
        }
        patch => patch?,
    };
    let mut identities = vec![];
    for file in &untracked {
        crate::read_scope::check()?;
        let p = file.path.as_str();
        let identity = untracked_identity(root, p);
        crate::read_scope::check()?;
        identities.push(json!([p, identity]));
    }
    let token=sha256(json!({"repositoryRoot":repository,"branch":branch,"detached":detached,"headSha":head,"porcelain":Value::Array(fingerprint).to_string(),"stagedPatch":staged_patch,"unstagedPatch":unstaged_patch,"untrackedContent":identities}).to_string().as_bytes());
    let warning = if !run(
        root,
        &["ls-files", "-z", "--", ".creator", ".creator-worktrees"],
    )?
    .is_empty()
    {
        Some(super::wire::Warning {
            code: "app_state_already_tracked",
            cleanup_command: "git rm -r --cached --ignore-unmatch -- .creator .creator-worktrees",
        })
    } else {
        None
    };
    Ok(super::wire::TreeStatus {
        repository_root: repository,
        tracked_app_state_warning: warning,
        head_sha: head,
        branch,
        detached,
        upstream,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        status_token: token,
        diff_totals: summary::diff_totals(root),
    })
}

/// What one `git status --porcelain=v2` says: the branch line and every
/// changed path. `status` adds the change token (both patches, every
/// untracked file's content), the app-state warning and the line totals --
/// a dozen more Git runs that the Activity poll never reads.
pub(super) struct StatusEntries {
    pub(super) head: Option<String>,
    pub(super) branch: Option<String>,
    pub(super) detached: bool,
    pub(super) upstream: Option<String>,
    /// Git compares with the upstream only when that branch is there.
    pub(super) upstream_exists: bool,
    pub(super) ahead: Option<u64>,
    pub(super) behind: Option<u64>,
    pub(super) staged: Vec<super::wire::ChangedPath>,
    pub(super) unstaged: Vec<super::wire::ChangedPath>,
    pub(super) untracked: Vec<super::wire::ChangedPath>,
    pub(super) fingerprint: Vec<Value>,
}

pub(super) fn status_entries(root: &Path) -> ProjectsResult<StatusEntries> {
    let raw = run(
        root,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "-z",
        ],
    )?;
    let mut head = None;
    let mut branch = None;
    let mut detached = false;
    let mut upstream = None;
    let mut upstream_exists = false;
    let mut ahead = None;
    let mut behind = None;
    let mut staged = vec![];
    let mut unstaged = vec![];
    let mut untracked = vec![];
    let mut fingerprint = vec![];
    let mut records = raw.split('\0').filter(|s| !s.is_empty());
    while let Some(record) = records.next() {
        if let Some(s) = record.strip_prefix("# branch.oid ") {
            if s != "(initial)" {
                head = Some(s.to_string())
            }
            continue;
        }
        if let Some(s) = record.strip_prefix("# branch.head ") {
            if s == "(detached)" {
                detached = true
            } else {
                branch = Some(s.to_string())
            }
            continue;
        }
        if let Some(s) = record.strip_prefix("# branch.upstream ") {
            upstream = Some(s.to_string());
            continue;
        }
        if let Some(s) = record.strip_prefix("# branch.ab ") {
            upstream_exists = true;
            let a = s.split_whitespace().collect::<Vec<_>>();
            ahead = a
                .first()
                .and_then(|s| s.trim_start_matches('+').parse::<u64>().ok());
            behind = a
                .get(1)
                .and_then(|s| s.trim_start_matches('-').parse::<u64>().ok());
            continue;
        }
        let kind = record.chars().next().unwrap_or(' ');
        if kind == '!' {
            continue;
        }
        if kind == '?' {
            let p = &record[2..];
            untracked.push(super::wire::ChangedPath {
                path: p.to_owned(), index_status: "?".into(), worktree_status: "?".into(), renamed_from: None,
            });
            fingerprint.push(json!([
                "untracked",
                p,
                null,
                ".",
                "?",
                null,
                null,
                null,
                null,
                null,
                null,
                null
            ]));
            continue;
        }
        let fields = record
            .splitn(
                if kind == '2' {
                    10
                } else if kind == 'u' {
                    11
                } else {
                    9
                },
                ' ',
            )
            .collect::<Vec<_>>();
        if fields.len() < 9 {
            return Err(error(
                "git_inspection_failed",
                super::texts::INVALID_STATUS_RECORD,
            ));
        }
        let xy = fields[1].as_bytes();
        if xy.len() != 2 {
            return Err(error(
                "git_inspection_failed",
                super::texts::INVALID_STATUS_CODE,
            ));
        }
        let p = fields[fields.len() - 1];
        let origin =
            if kind == '2' {
                Some(records.next().ok_or_else(|| {
                    error("git_inspection_failed", super::texts::RENAME_SOURCE_MISSING)
                })?)
            } else {
                None
            };
        let x = if xy[0] == b'.' {
            " ".to_string()
        } else {
            (xy[0] as char).to_string()
        };
        let y = if xy[1] == b'.' {
            " ".to_string()
        } else {
            (xy[1] as char).to_string()
        };
        let change = super::wire::ChangedPath {
            path: p.to_owned(), index_status: x.clone(), worktree_status: y.clone(), renamed_from: origin.map(str::to_owned),
        };
        if x != " " {
            staged.push(change.clone())
        }
        if y != " " {
            unstaged.push(change)
        }
        if kind == 'u' {
            fingerprint.push(json!([
                "unmerged",
                p,
                null,
                (xy[0] as char).to_string(),
                (xy[1] as char).to_string(),
                null,
                null,
                null,
                null,
                fields[6],
                fields[2],
                [fields[7], fields[8], fields[9]]
            ]));
        } else {
            fingerprint.push(json!([
                if kind == '2' {
                    if xy[0] == b'C' {
                        "copied"
                    } else {
                        "renamed"
                    }
                } else {
                    "ordinary"
                },
                p,
                origin,
                (xy[0] as char).to_string(),
                (xy[1] as char).to_string(),
                fields[6],
                fields[7],
                fields[3],
                fields[4],
                fields[5],
                fields[2],
                null
            ]));
        }
    }
    Ok(StatusEntries {
        head,
        branch,
        detached,
        upstream,
        upstream_exists,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        fingerprint,
    })
}
pub(super) fn check_token(s: &Value, body: &Value) -> ProjectsResult<()> {
    if body["statusToken"] != s["statusToken"] {
        return Err(error(
            "status_stale",
            "The workspace changed since this view was loaded. Refresh Changes and review again.",
        ));
    }
    Ok(())
}
