use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_github::{
    client::{GhRequest, GhTransport, DEFAULT_TIMEOUT_MS},
    error::CommandResult,
    model,
};
use codevalanche_workspace_web_core::CommandSpec;
use std::{path::Path, sync::atomic::AtomicBool};
pub(crate) struct NativeGh<'a> {
    pub ctx: &'a Context,
    pub cancelled: &'a AtomicBool,
    pub repository: Option<String>,
}
impl GhTransport for NativeGh<'_> {
    fn execute(&mut self, request: GhRequest<'_>) -> codevalanche_github::Result<CommandResult> {
        codevalanche_github::args::assert_allowed(request.args, self.repository.as_deref())?;
        let access = self
            .ctx
            .github
            .as_ref()
            .filter(|a| !a.token.trim().is_empty())
            .ok_or_else(|| {
                GithubError::new(
                    "provider_unauthenticated",
                    "Sign in to GitHub before reading pull requests (gh auth login).",
                )
            })?;
        if request.token != access.token.trim() {
            return Err(GithubError::new(
                "provider_unauthenticated",
                "GitHub request authority changed.",
            ));
        }
        let mut spec = CommandSpec::new(&access.executable, request.cwd);
        spec.args = request.args.to_vec();
        spec.env = self
            .ctx
            .github_env()
            .map_err(|e| GithubError::new("provider_unavailable", e.message))?;
        spec.env
            .insert("GH_TOKEN".into(), access.token.trim().into());
        if let Some(repository) = &self.repository {
            spec.env.insert("GH_REPO".into(), repository.clone());
        }
        spec.timeout_ms = request.timeout_ms;
        spec.max_output = request.max_bytes;
        let output = self.ctx.processes.run(&spec, self.cancelled).map_err(|e| {
            let code = if e.code == "process_timed_out" {
                "WORKSPACE_COMMAND_TIMEOUT"
            } else if e.code == "process_spawn_failed" && !access.executable.is_file() {
                "ENOENT"
            } else {
                &e.code
            };
            let mut error =
                codevalanche_github::error::classify_spawn(code, &e.message, request.timeout_ms);
            error.detail = redact(self.ctx, &error.detail);
            error
        })?;
        if output.stdout.len().saturating_add(output.stderr.len()) > request.max_bytes {
            return Err(GithubError::new(
                "provider_unavailable",
                "The GitHub CLI output exceeded its buffer limit.",
            ));
        }
        let exit_code = output.exit_code.ok_or_else(|| {
            GithubError::new(
                "provider_unavailable",
                "The GitHub CLI was terminated before it produced a result.",
            )
        })?;
        Ok(CommandResult {
            exit_code,
            stdout: redact(self.ctx, &output.stdout),
            stderr: redact(self.ctx, &output.stderr),
        })
    }
}
pub(crate) fn redact(ctx: &Context, text: &str) -> String {
    let mut s = text.to_owned();
    if let Some(a) = &ctx.github {
        if !a.token.is_empty() {
            s = s.replace(&a.token, "[REDACTED]");
            if !a.token.trim().is_empty() {
                s = s.replace(a.token.trim(), "[REDACTED]");
            }
            s = s.replace(
                &STANDARD.encode(format!("x-access-token:{}", a.token.trim())),
                "[REDACTED]",
            )
        }
    }
    s
}
pub(crate) fn client<'a>(
    ctx: &'a Context,
    req: &'a Request,
    root: &Path,
    repository: &str,
) -> Result<GithubClient<NativeGh<'a>>, GithubError> {
    let token = ctx.github.as_ref().map_or("", |a| a.token.as_str());
    GithubClient::new(
        NativeGh {
            ctx,
            cancelled: &req.cancelled,
            repository: Some(repository.into()),
        },
        repository,
        root,
        token,
    )
}
/// Reads and watcher merges retain gh's incumbent choice among configured
/// remotes. Only task/create/import operations carry an explicit repository.
fn workspace_run(
    ctx: &Context,
    req: &Request,
    root: &Path,
    args: &[String],
    timeout_ms: u64,
) -> Result<CommandResult, GithubError> {
    let mut transport = NativeGh {
        ctx,
        cancelled: &req.cancelled,
        repository: None,
    };
    let token = ctx.github.as_ref().map_or("", |a| a.token.trim());
    let result = transport.execute(GhRequest {
        args,
        cwd: root,
        timeout_ms,
        max_bytes: 8 * 1024 * 1024,
        token,
    })?;
    if result.exit_code != 0 {
        return Err(codevalanche_github::error::classify_failure(&result));
    }
    Ok(result)
}
fn read_pr_json(
    ctx: &Context,
    req: &Request,
    root: &Path,
    args: &[String],
) -> Result<Value, GithubError> {
    let result = workspace_run(ctx, req, root, args, DEFAULT_TIMEOUT_MS)?;
    serde_json::from_str(&result.stdout)
        .map_err(|_| GithubError::payload("GitHub returned invalid JSON"))
}
pub(crate) fn list(
    ctx: &Context,
    req: &Request,
    root: &Path,
    filter: &Value,
) -> Result<Value, GithubError> {
    let value = read_pr_json(ctx, req, root, &model::list_args(filter)?)?;
    model::list(&value)
}
pub(crate) fn get(
    ctx: &Context,
    req: &Request,
    root: &Path,
    number: u64,
) -> Result<Value, GithubError> {
    let value = read_pr_json(ctx, req, root, &model::view_args(&json!(number))?)?;
    model::detail(&value)
}
/// f30 (pas 2, lot 3): the conversation and inline review comments of one PR,
/// as Activity reads them, so the PR panel's "Ask agent to resolve" hands the
/// agent the reviewer's words. Best effort: a failed read is no comments.
pub(crate) fn comments(ctx: &Context, req: &Request, root: &Path, number: u64) -> Value {
    let mut all = Vec::new();
    for (review, kind) in [(false, "issue"), (true, "review")] {
        let read = codevalanche_github::args::comments_args(number, review)
            .and_then(|args| workspace_run(ctx, req, root, &args, 15000))
            .ok()
            .and_then(|result| serde_json::from_str::<Value>(&result.stdout).ok());
        if let Some(list) = read {
            all.extend(codevalanche_github::activity::comments(&list, kind));
        }
    }
    Value::Array(all)
}
pub(crate) fn merge(
    ctx: &Context,
    req: &Request,
    root: &Path,
    number: u64,
    method: &str,
) -> Result<(), GithubError> {
    let args: Vec<String> = serde_json::from_value(codevalanche_github::watch::watch_merge_args(
        &json!(number),
        method,
    ))
    .map_err(|_| GithubError::request("pull_request_merge_method_invalid"))?;
    workspace_run(ctx, req, root, &args, 60000)?;
    Ok(())
}

/// After a pull request merges on GitHub, bring the local default branch
/// (e.g. `main`) up to date strictly via fast-forward. Never force-updates,
/// never prompts for credentials, and never deletes any branch or worktree.
/// Best-effort: returns a status object and never fails a completed merge.
pub(crate) fn sync_default_branch_after_merge(
    ctx: &Context,
    req: &Request,
    root: &Path,
) -> Value {
    let default_branch = resolve_default_branch(ctx, req, root);
    let Some(default_branch) = default_branch else {
        return json!({"defaultBranch": null, "synced": false, "reason": "default_branch_unknown"});
    };
    let Ok(repository) = fixed_repository(ctx, req, root) else {
        return json!({"defaultBranch": default_branch, "synced": false, "reason": "remote_unavailable"});
    };
    let url = format!("https://github.com/{repository}.git");
    let refspec = format!("refs/heads/{default_branch}:refs/remotes/origin/{default_branch}");
    let fetched = remote_git(
        ctx,
        req,
        root,
        &["fetch", "--no-tags", &url, &refspec],
        &repository,
    );
    if !fetched.is_ok_and(|out| out.exit_code == Some(0)) {
        return json!({"defaultBranch": default_branch, "synced": false, "reason": "fetch_failed"});
    }
    fast_forward_local_default_branch(ctx, req, root, &default_branch)
}

fn resolve_default_branch(ctx: &Context, req: &Request, root: &Path) -> Option<String> {
    if let Ok(raw) = checked_git(
        ctx,
        req,
        root,
        &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        None,
        15000,
    ) {
        let trimmed = raw.trim();
        if let Some(name) = trimmed.strip_prefix("origin/") {
            if !name.is_empty() {
                return Some(name.to_owned());
            }
        }
    }
    for candidate in ["main", "master"] {
        let ref_name = format!("refs/heads/{candidate}");
        if checked_git(ctx, req, root, &["rev-parse", "--verify", &ref_name], None, 15000).is_ok() {
            return Some(candidate.to_owned());
        }
    }
    None
}

pub(crate) fn fast_forward_local_default_branch(
    ctx: &Context,
    req: &Request,
    root: &Path,
    default_branch: &str,
) -> Value {
    let remote_ref = format!("refs/remotes/origin/{default_branch}");
    let local_ref = format!("refs/heads/{default_branch}");
    let Ok(remote_sha) = checked_git(ctx, req, root, &["rev-parse", "--verify", &remote_ref], None, 15000) else {
        return json!({"defaultBranch": default_branch, "synced": false, "reason": "remote_ref_missing"});
    };
    let remote_sha = remote_sha.trim().to_owned();
    let Ok(local_sha) = checked_git(ctx, req, root, &["rev-parse", "--verify", &local_ref], None, 15000) else {
        return json!({"defaultBranch": default_branch, "synced": false, "reason": "local_branch_missing"});
    };
    let local_sha = local_sha.trim().to_owned();
    if local_sha == remote_sha {
        return json!({"defaultBranch": default_branch, "synced": true, "alreadyUpToDate": true});
    }
    let is_ancestor = git(
        ctx,
        req,
        root,
        &["merge-base", "--is-ancestor", &local_sha, &remote_sha],
        None,
        15000,
    )
    .is_ok_and(|out| out.exit_code == Some(0));
    if !is_ancestor {
        return json!({"defaultBranch": default_branch, "synced": false, "reason": "diverged"});
    }
    let current_head = checked_git(
        ctx,
        req,
        root,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        None,
        15000,
    )
    .ok()
    .map(|s| s.trim().to_owned());
    if current_head.as_deref() == Some(default_branch) {
        let dirty = checked_git(ctx, req, root, &["status", "--porcelain=v1"], None, 15000)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(true);
        if dirty {
            return json!({"defaultBranch": default_branch, "synced": false, "reason": "working_tree_dirty"});
        }
        let merged = checked_git(ctx, req, root, &["merge", "--ff-only", &remote_ref], None, 30000).is_ok();
        return if merged {
            json!({"defaultBranch": default_branch, "synced": true})
        } else {
            json!({"defaultBranch": default_branch, "synced": false, "reason": "ff_merge_failed"})
        };
    }
    let checked_out_elsewhere = checked_git(ctx, req, root, &["worktree", "list", "--porcelain"], None, 15000)
        .ok()
        .is_some_and(|list| {
            list.split("\n\n").any(|block| {
                block.lines().any(|line| line == format!("branch {local_ref}"))
            })
        });
    if checked_out_elsewhere {
        return json!({"defaultBranch": default_branch, "synced": false, "reason": "checked_out_in_other_worktree"});
    }
    let updated = checked_git(
        ctx,
        req,
        root,
        &["update-ref", &local_ref, &remote_sha, &local_sha],
        None,
        15000,
    )
    .is_ok();
    if updated {
        json!({"defaultBranch": default_branch, "synced": true})
    } else {
        json!({"defaultBranch": default_branch, "synced": false, "reason": "update_ref_failed"})
    }
}
/// f30: approve, request changes or comment on one pull request, as the person.
pub(crate) fn review(
    ctx: &Context,
    req: &Request,
    root: &Path,
    number: u64,
    event: &str,
    body: &str,
) -> Result<(), GithubError> {
    let args = codevalanche_github::model::review_args(number, event, body)?;
    workspace_run(ctx, req, root, &args, 60000)?;
    Ok(())
}
/// f30b: one inline review comment, as the person (`gh api` POST pulls/N/comments).
pub(crate) fn line_comment(ctx: &Context, req: &Request, root: &Path, number: u64, body: &Value) -> Result<(), GithubError> {
    let args = codevalanche_github::args::line_comment_args(
        number,
        body["path"].as_str().unwrap_or(""),
        body["line"].as_u64().unwrap_or(0),
        body["commitId"].as_str().unwrap_or(""),
        body["body"].as_str().unwrap_or(""),
    )?;
    workspace_run(ctx, req, root, &args, 60000)?;
    Ok(())
}
pub(crate) fn task_repository(
    ctx: &Context,
    req: &Request,
    root: &Path,
) -> Result<String, GithubError> {
    let raw = git(
        ctx,
        req,
        root,
        &[
            "config",
            "--local",
            "--no-includes",
            "--get",
            "remote.origin.url",
        ],
        None,
        30000,
    )?;
    if raw.exit_code != Some(0) {
        return Err(GithubError::new(
            "repository_not_on_forge",
            "github_task_no_remote",
        ));
    }
    let origin = boundary::trim(&raw.stdout);
    let repo = origin
        .strip_prefix("https://github.com/")
        .or_else(|| origin.strip_prefix("git@github.com:"))
        .unwrap_or("");
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    if !codevalanche_github::source::valid_repository(repo) {
        return Err(GithubError::new(
            "repository_not_on_forge",
            "github_task_no_remote",
        ));
    }
    Ok(repo.into())
}
pub(crate) fn fixed_repository(
    ctx: &Context,
    req: &Request,
    root: &Path,
) -> Result<String, GithubError> {
    let raw = checked_git(
        ctx,
        req,
        root,
        &[
            "config",
            "--local",
            "--no-includes",
            "--get",
            "remote.origin.url",
        ],
        None,
        30000,
    )?;
    let repo = boundary::trim(&raw)
        .strip_prefix("https://github.com/")
        .and_then(|s| s.strip_suffix(".git"))
        .filter(|s| codevalanche_github::source::valid_repository(s))
        .ok_or_else(|| {
            GithubError::new("repository_not_on_forge", "github_lifecycle_origin_invalid")
        })?;
    let push = git(
        ctx,
        req,
        root,
        &[
            "config",
            "--local",
            "--no-includes",
            "--get-all",
            "remote.origin.pushurl",
        ],
        None,
        30000,
    )?;
    if push.exit_code != Some(1) || !push.stdout.trim().is_empty() || !push.stderr.trim().is_empty()
    {
        return Err(GithubError::new(
            "repository_mismatch",
            "github_lifecycle_origin_pushurl_blocked",
        ));
    }
    Ok(repo.into())
}
pub(crate) fn create_client<'a>(
    ctx: &'a Context,
    req: &'a Request,
    root: &Path,
) -> Result<(GithubClient<NativeGh<'a>>, String), GithubError> {
    let head = checked_git(
        ctx,
        req,
        root,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        None,
        30000,
    )
    .map_err(|_| GithubError::request("github_pull_request_head_unready"))?
    .trim()
    .to_owned();
    let status = checked_git(
        ctx,
        req,
        root,
        &["status", "--porcelain=v1", "-z"],
        None,
        30000,
    )?;
    if head.is_empty()
        || status.split('\0').any(|s| {
            s.starts_with("UU ")
                || s.starts_with("AA ")
                || s.starts_with("DD ")
                || s.starts_with("AU ")
                || s.starts_with("UA ")
                || s.starts_with("DU ")
                || s.starts_with("UD ")
        })
    {
        return Err(GithubError::request("github_pull_request_head_unready"));
    }
    let repository = fixed_repository(ctx, req, root)?;
    let inspection = lifecycle_inspection(ctx, req, root, &repository)?;
    if inspection["defaultBranch"].as_str() != Some(head.as_str()) {
        publish_head(ctx, req, root, &repository, &head)?;
    }
    Ok((client(ctx, req, root, &repository)?, head))
}
/// Create pull request first publishes the checked-out branch: a branch committed in the app but never pushed would otherwise
/// make `gh pr create` fail. Fast-forward only, never forced, and never the
/// repository's default branch.
fn publish_head(
    ctx: &Context,
    req: &Request,
    root: &Path,
    repository: &str,
    head: &str,
) -> Result<(), GithubError> {
    let sha = checked_git(ctx, req, root, &["rev-parse", "--verify", "HEAD"], None, 30000)?
        .trim()
        .to_owned();
    let url = format!("https://github.com/{repository}.git");
    let refspec = format!("{sha}:refs/heads/{head}");
    let out = remote_git(ctx, req, root, &["push", "--porcelain", &url, &refspec], repository)?;
    if out.exit_code == Some(0) {
        record_published_head(ctx, req, root, head, &sha);
        return Ok(());
    }
    if format!("{}{}", out.stdout, out.stderr)
        .to_lowercase()
        .contains("[rejected]")
    {
        return Err(GithubError::new(
            "remote_conflict",
            "github_pull_request_head_behind_remote",
        ));
    }
    Err(GithubError::new(
        "provider_failed",
        if out.stderr.trim().is_empty() {
            "git push failed".to_owned()
        } else {
            out.stderr.trim().to_owned()
        },
    ))
}
/// The push goes to the origin URL through a helper, so the checkout itself
/// never learned about it: the branch kept saying "no upstream" (1.1.72.12
/// probe, 21 Nov 2026). Record what `git push -u origin` would have: the
/// remote-tracking ref, and origin as the branch's upstream when it had none.
/// The push already succeeded, so a failure here changes nothing else.
pub(crate) fn record_published_head(ctx: &Context, req: &Request, root: &Path, head: &str, sha: &str) {
    let tracking = format!("refs/remotes/origin/{head}");
    if checked_git(ctx, req, root, &["update-ref", &tracking, sha], None, 30000).is_err() {
        return;
    }
    let upstream = format!("{head}@{{upstream}}");
    let has_upstream = git(ctx, req, root, &["rev-parse", "--abbrev-ref", &upstream], None, 30000)
        .is_ok_and(|out| out.exit_code == Some(0));
    if !has_upstream {
        let remote = format!("branch.{head}.remote");
        let merge = format!("branch.{head}.merge");
        let branch = format!("refs/heads/{head}");
        let _ = checked_git(ctx, req, root, &["config", "--local", &remote, "origin"], None, 30000)
            .and_then(|_| checked_git(ctx, req, root, &["config", "--local", &merge, &branch], None, 30000));
    }
}
pub(crate) fn lifecycle_inspection(
    ctx: &Context,
    req: &Request,
    root: &Path,
    repository: &str,
) -> Result<Value, GithubError> {
    let mut transport = NativeGh {
        ctx,
        cancelled: &req.cancelled,
        repository: Some(repository.into()),
    };
    let token = ctx.github.as_ref().map_or("", |a| a.token.trim());
    let args = vec![
        "auth".into(),
        "status".into(),
        "--hostname".into(),
        "github.com".into(),
    ];
    let auth = transport.execute(GhRequest {
        args: &args,
        cwd: root,
        timeout_ms: 10000,
        max_bytes: 8 * 1024 * 1024,
        token,
    })?;
    if auth.exit_code != 0 {
        return Err(GithubError::new(
            "provider_unauthenticated",
            if !auth.stderr.is_empty() {
                auth.stderr
            } else if !auth.stdout.is_empty() {
                auth.stdout
            } else {
                "gh auth status failed".into()
            },
        ));
    }
    let args = vec![
        "repo".into(),
        "view".into(),
        repository.into(),
        "--json".into(),
        "defaultBranchRef,isPrivate,nameWithOwner,url".into(),
    ];
    let result = transport.execute(GhRequest {
        args: &args,
        cwd: root,
        timeout_ms: 30000,
        max_bytes: 8 * 1024 * 1024,
        token,
    })?;
    if result.exit_code != 0 {
        return Err(codevalanche_github::error::classify_failure(&result));
    }
    let invalid = || GithubError::payload("gh_repo_view_payload_invalid");
    let value: Value = serde_json::from_str(&result.stdout).map_err(|_| invalid())?;
    let branch = &value["defaultBranchRef"];
    if !value.is_object()
        || !value["isPrivate"].is_boolean()
        || !(branch.is_null()
            || branch.is_object()
                && branch["name"].as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 255
                        && !s.starts_with('-')
                        && !s.contains("..")
                        && !s.contains("@{")
                        && !s
                            .chars()
                            .any(|c| c <= ' ' || c == '\x7f' || "~^:?*[\\".contains(c))
                }))
    {
        return Err(invalid());
    }
    let name = value["nameWithOwner"].as_str().unwrap_or("");
    let url = value["url"]
        .as_str()
        .and_then(|s| url::Url::parse(s).ok())
        .filter(|u| {
            u.scheme() == "https"
                && u.host_str() == Some("github.com")
                && regex::Regex::new(r"^/[^/]+/[^/]+/?$")
                    .unwrap()
                    .is_match(u.path())
        })
        .ok_or_else(invalid)?;
    if !regex::Regex::new(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
        .unwrap()
        .is_match(name)
    {
        return Err(invalid());
    }
    let urlname = url.path().trim_matches('/');
    let urlname = urlname.strip_suffix(".git").unwrap_or(urlname);
    if !name.eq_ignore_ascii_case(repository) || !urlname.eq_ignore_ascii_case(repository) {
        return Err(GithubError::new(
            "repository_mismatch",
            "github_lifecycle_repository_mismatch",
        ));
    }
    Ok(
        json!({"nameWithOwner":name,"url":value["url"],"visibility":if value["isPrivate"]==true{"private"}else{"public"},"defaultBranch":branch["name"]}),
    )
}
pub(crate) fn fill_template(root: &Path, body: &mut Value) -> Result<Value, GithubError> {
    use std::io::Read;
    let unreadable = || GithubError::new("pull_request_template_unreadable", "pull_request_template_unreadable");
    let explicit = body.get("body").is_some();
    let mut template = Value::Null;
    let mut content = String::new();
    for (directory, relative) in [(".github", ".github"), ("root", ""), ("docs", "docs")] {
        let dir = root.join(relative);
        match std::fs::symlink_metadata(&dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !relative.is_empty() => continue,
            Ok(meta) if !meta.is_dir() && !meta.is_symlink() => continue,
            Err(_) => return Err(unreadable()),
            _ => {}
        }
        codevalanche_projects::fs::assert_physical_directory(&dir).map_err(|_| unreadable())?;
        let mut names = Vec::new();
        for entry in std::fs::read_dir(&dir).map_err(|_| unreadable())? {
            let entry = entry.map_err(|_| unreadable())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.to_ascii_lowercase().strip_prefix("pull_request_template")
                .is_some_and(|s| ["", ".md", ".markdown", ".txt"].contains(&s))
                && !entry.file_type().map_err(|_| unreadable())?.is_dir()
            {
                names.push(name);
            }
        }
        names.sort_by_key(|s| (s.to_ascii_lowercase(), s.clone()));
        if let Some(name) = names.first() {
            let path = codevalanche_projects::fs::checked_path(&dir, name, false)
                .map_err(|_| unreadable())?;
            if !path.is_file() {
                return Err(unreadable());
            }
            // Same limit as the PR body. Refuse before generation, checkout
            // or push, even when the editor has since supplied custom text.
            std::fs::File::open(&path).map_err(|_| unreadable())?
                .take(80_001).read_to_string(&mut content).map_err(|_| unreadable())?;
            if content.contains('\0') || content.encode_utf16().count() > 20_000 {
                return Err(unreadable());
            }
            let relative = if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
            template = json!({"kind":"single","relativePath":relative,"name":null,"directory":directory});
            break;
        }
    }
    if explicit && body["body"] != content {
        return Ok(Value::Null);
    }
    body["body"] = json!(content);
    Ok(template)
}
/// Every new Git invocation uses the native host's approved executable and a
/// closed argv assembled by this domain. Ambient credentials/config are absent.
pub(crate) fn git(
    ctx: &Context,
    req: &Request,
    root: &Path,
    args: &[&str],
    repository: Option<&str>,
    timeout: u64,
) -> Result<codevalanche_workspace_web_core::CommandOutput, GithubError> {
    git_env(ctx, req, root, args, repository, timeout, &BTreeMap::new())
}
pub(crate) fn switch_branch(
    ctx: &Context,
    req: &Request,
    root: &Path,
    branch: &str,
    marker: &str,
) -> Result<String, GithubError> {
    let output = git_env(
        ctx,
        req,
        root,
        &["switch", branch],
        None,
        30000,
        &BTreeMap::from([("GIT_REFLOG_ACTION".into(), marker.into())]),
    )?;
    if output.exit_code != Some(0) {
        return Err(GithubError::new(
            "provider_failed",
            output.stderr.trim().to_owned(),
        ));
    }
    Ok(output.stdout)
}
pub(crate) fn read_tree_index(
    ctx: &Context,
    req: &Request,
    root: &Path,
    index: &Path,
    tree: &str,
) -> Result<(), GithubError> {
    let output = git_env(
        ctx,
        req,
        root,
        &["read-tree", tree],
        None,
        30000,
        &BTreeMap::from([("GIT_INDEX_FILE".into(), git_environment_path(index))]),
    )?;
    if output.exit_code != Some(0) {
        return Err(GithubError::new(
            "provider_failed",
            output.stderr.trim().to_owned(),
        ));
    }
    Ok(())
}
fn git_environment_path(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
            return format!("//{}", rest.replace('\\', "/"));
        }
        return value
            .strip_prefix(r"\\?\")
            .unwrap_or(&value)
            .replace('\\', "/");
    }
    #[cfg(not(windows))]
    {
        value.into_owned()
    }
}
fn git_env(
    ctx: &Context,
    req: &Request,
    root: &Path,
    args: &[&str],
    repository: Option<&str>,
    timeout: u64,
    extra: &BTreeMap<String, String>,
) -> Result<codevalanche_workspace_web_core::CommandOutput, GithubError> {
    codevalanche_projects::fs::assert_physical_directory(root).map_err(boundary::unknown)?;
    if args
        .first()
        .is_some_and(|s| ["switch", "checkout", "reset"].contains(s))
    {
        let filters = git_env(
            ctx,
            req,
            root,
            &[
                "config",
                "--includes",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(clean|smudge|process)$",
            ],
            None,
            30000,
            &BTreeMap::new(),
        )?;
        if filters.exit_code != Some(1) && filters.exit_code != Some(0) {
            return Err(GithubError::new(
                "provider_failed",
                "Git filter configuration could not be verified.",
            ));
        }
        let drivers = filters
            .stdout
            .lines()
            .map(|s| s.split('.').skip(1).collect::<Vec<_>>())
            .filter_map(|mut p| {
                p.pop();
                (!p.is_empty()).then(|| p.join("."))
            })
            .collect::<std::collections::BTreeSet<_>>();
        if !drivers.is_empty() {
            return Err(GithubError::new("external_filter_blocked",format!("This repository requires Git filters ({}). Codevalanche cannot run these filters safely. Use your Git client for this operation.",drivers.into_iter().collect::<Vec<_>>().join(", "))));
        }
        let top = git_env(
            ctx,
            req,
            root,
            &["rev-parse", "--show-toplevel"],
            None,
            30000,
            &BTreeMap::new(),
        )?;
        if top.exit_code != Some(0)
            || Path::new(top.stdout.trim()).canonicalize().ok() != root.canonicalize().ok()
        {
            return Err(GithubError::new(
                "repository_mismatch",
                "The Git working tree no longer matches this workspace.",
            ));
        }
    }
    let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let mut spec = CommandSpec::new(&ctx.git_executable, root);
    let page_exclusion = codevalanche_projects::git::workspace_page_exclusion(args);
    spec.args = vec![
        "--no-pager".into(),
        if page_exclusion.is_some() { "--noglob-pathspecs".into() } else { "--literal-pathspecs".into() },
        "--no-replace-objects".into(),
    ];
    for setting in [
        format!("core.hooksPath={null}"),
        format!("core.attributesFile={null}"),
        "init.templateDir=".into(),
        "core.fsmonitor=false".into(),
        "core.untrackedCache=false".into(),
        "gc.auto=0".into(),
        "maintenance.auto=false".into(),
        "commit.gpgSign=false".into(),
        "credential.helper=".into(),
        "credential.interactive=false".into(),
        "core.askPass=false".into(),
        "core.pager=false".into(),
        "diff.external=".into(),
        "protocol.ext.allow=never".into(),
        "protocol.file.allow=never".into(),
        "submodule.recurse=false".into(),
        "http.followRedirects=false".into(),
    ] {
        spec.args.extend(["-c".into(), setting])
    }
    spec.env = ctx
        .command_env()
        .into_iter()
        .filter(|(k, _)| {
            !k.to_ascii_uppercase().starts_with("GIT_")
                && !matches!(
                    k.to_ascii_uppercase().as_str(),
                    "HOME" | "USERPROFILE" | "XDG_CONFIG_HOME" | "SSH_ASKPASS" | "GIT_ASKPASS"
                )
        })
        .collect();
    let isolated = ctx.private_dir("git").map_err(boundary::unknown)?;
    for (k, v) in [
        ("GIT_CONFIG_GLOBAL", null),
        ("GIT_CONFIG_SYSTEM", null),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        ("GIT_TERMINAL_PROMPT", "0"),
        ("GIT_OPTIONAL_LOCKS", "0"),
        ("GIT_ATTR_NOSYSTEM", "1"),
        ("GIT_PAGER", ""),
        ("LC_ALL", "C"),
    ] {
        spec.env.insert(k.into(), v.into());
    }
    for k in ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"] {
        spec.env
            .insert(k.into(), isolated.to_string_lossy().into_owned());
    }
    if let Some(repository) = repository {
        if !codevalanche_github::source::valid_repository(repository) {
            return Err(GithubError::request(
                "github_lifecycle_repository_identity_invalid",
            ));
        }
        if let Some(access) = ctx.github.as_ref().filter(|a| !a.token.trim().is_empty()) {
            // Git interprets these values in-process. No secret appears on argv or disk.
            spec.env.insert("GIT_CONFIG_COUNT".into(), "1".into());
            spec.env.insert(
                "GIT_CONFIG_KEY_0".into(),
                format!("http.https://github.com/{repository}.git.extraHeader"),
            );
            spec.env.insert(
                "GIT_CONFIG_VALUE_0".into(),
                format!(
                    "Authorization: Basic {}",
                    STANDARD.encode(format!("x-access-token:{}", access.token.trim()))
                ),
            );
        }
    }
    spec.env.extend(extra.clone());
    if extra.contains_key("GIT_REFLOG_ACTION") {
        spec.args
            .extend(["-c".into(), "core.logAllRefUpdates=always".into()]);
    }
    if args
        .first()
        .is_some_and(|s| ["switch", "checkout", "reset"].contains(s))
    {
        spec.args
            .push(format!("--work-tree={}", root.to_string_lossy()));
    }
    let mut actual = args.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    if let Some(exclude) = page_exclusion {
        actual.extend(["--", "."].into_iter().chain(exclude).map(str::to_owned));
    }
    if args
        .first()
        .is_some_and(|s| ["diff", "show", "log"].contains(s))
    {
        actual.splice(1..1, ["--no-ext-diff".into(), "--no-textconv".into()]);
    }
    spec.args.extend(actual);
    spec.timeout_ms = timeout;
    spec.max_output = 16 * 1024 * 1024;
    let mut output = ctx
        .processes
        .run(&spec, &req.cancelled)
        .map_err(|e| GithubError::new("provider_unavailable", redact(ctx, &e.message)))?;
    output.stdout = redact(ctx, &output.stdout);
    output.stderr = redact(ctx, &output.stderr);
    Ok(output)
}
/// Credential-bearing pushes never read the checkout's Git config. A disposable
/// bare helper supplies only the already verified commit's physical object store.
pub(crate) fn remote_git(
    ctx: &Context,
    req: &Request,
    root: &Path,
    args: &[&str],
    repository: &str,
) -> Result<codevalanche_workspace_web_core::CommandOutput, GithubError> {
    let common = checked_git(
        ctx,
        req,
        root,
        &["rev-parse", "--git-common-dir"],
        None,
        30000,
    )?;
    let objects = root.join(common.trim()).join("objects");
    codevalanche_projects::fs::assert_physical_directory(&objects).map_err(boundary::unknown)?;
    let objects = objects
        .canonicalize()
        .map_err(|e| GithubError::new("provider_failed", e.to_string()))?;
    let alternates = objects.join("info/alternates");
    if alternates.exists()
        && !std::fs::read(&alternates)
            .map_err(|e| GithubError::new("provider_failed", e.to_string()))?
            .is_empty()
    {
        return Err(GithubError::new(
            "repository_mismatch",
            "github_credential_object_alternates_blocked",
        ));
    }
    let parent = ctx
        .private_dir("git")
        .map_err(boundary::unknown)?
        .canonicalize()
        .map_err(|e| GithubError::new("provider_failed", e.to_string()))?;
    let helper = parent.join(format!(
        "r-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    ));
    std::fs::create_dir(&helper).map_err(|e| GithubError::new("provider_failed", e.to_string()))?;
    let identity = same_file::Handle::from_path(&helper)
        .map_err(|e| GithubError::new("provider_failed", e.to_string()))?;
    let result = (|| {
        checked_git(
            ctx,
            req,
            &helper,
            &["init", "--bare", "--quiet"],
            None,
            30000,
        )?;
        let extra = BTreeMap::from([(
            "GIT_OBJECT_DIRECTORY".into(),
            git_environment_path(&objects),
        )]);
        git_env(ctx, req, &helper, args, Some(repository), 120000, &extra)
    })();
    if same_file::Handle::from_path(&helper).is_ok_and(|h| h == identity)
        && codevalanche_projects::fs::assert_physical_directory(&helper).is_ok()
    {
        let _ = std::fs::remove_dir_all(&helper);
    }
    result
}
pub(crate) fn checked_git(
    ctx: &Context,
    req: &Request,
    root: &Path,
    args: &[&str],
    repo: Option<&str>,
    timeout: u64,
) -> Result<String, GithubError> {
    let result = git(ctx, req, root, args, repo, timeout)?;
    if result.exit_code != Some(0) {
        return Err(GithubError::new(
            "provider_failed",
            if result.stderr.is_empty() {
                format!(
                    "git {} exited {}",
                    args.first().unwrap_or(&""),
                    result.exit_code.unwrap_or(-1)
                )
            } else {
                result.stderr.trim().into()
            },
        ));
    }
    Ok(result.stdout)
}

/// The files read's `gh` door: the workspace's own `gh`, one process per call,
/// under the command deadline the read computed. A killed child never leaves a
/// stdout receipt here, so a timeout is reported as a settled temporal stop
/// with no bytes accounted (the read then ends as its budget, as Node's does
/// for a child its runner killed).
pub(crate) struct StatsRunner<'a> {
    pub ctx: &'a Context,
    pub cancelled: &'a AtomicBool,
    pub root: std::path::PathBuf,
}
impl crate::files::StatsGh for StatsRunner<'_> {
    fn run(
        &mut self,
        args: &[String],
        repository: Option<&str>,
        timeout_ms: f64,
        max_buffer: f64,
        _deadline_at: f64,
    ) -> Result<crate::files::Run, crate::files::Failure> {
        let mut transport = NativeGh {
            ctx: self.ctx,
            cancelled: self.cancelled,
            repository: repository.map(str::to_owned),
        };
        let token = self.ctx.github.as_ref().map_or("", |a| a.token.trim());
        let outcome = transport.execute(GhRequest {
            args,
            cwd: &self.root,
            timeout_ms: timeout_ms.ceil().max(1.0) as u64,
            max_bytes: max_buffer.max(0.0) as usize,
            token,
        });
        match outcome {
            Ok(result) => Ok(crate::files::Run {
                exit_code: result.exit_code,
                stdout: result.stdout,
                stderr: result.stderr,
                stdout_bytes: None,
            }),
            Err(error) => {
                let timed_out = error.detail.starts_with("The GitHub CLI did not answer within");
                Err(crate::files::Failure {
                    stdout_bytes: timed_out.then_some(0.0),
                    timed_out,
                    output_exceeded: error.detail.contains("exceeded its buffer limit"),
                    error: Some(error),
                    ..Default::default()
                })
            }
        }
    }
}
