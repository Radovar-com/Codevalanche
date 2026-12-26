use super::*;
use codevalanche_projects::git::{ignored_in_the_way, IGNORED_IN_THE_WAY};
use sha2::{Digest, Sha256};
use std::path::Path;
#[path = "lifecycle_recovery.rs"]
mod recovery;
struct LocalMutation {
    identity: recovery::RepositoryIdentity,
    original_head: String,
    original_status: Value,
    reviewed_digest: String,
    target_head: String,
    creation_marker: Option<String>,
    switch_marker: String,
    creation_attempted: bool,
    switch_attempted: bool,
    commit_attempted: bool,
    owned_commit: Option<(String, Value)>,
}
impl LocalMutation {
    fn attempted(&self) -> bool {
        self.creation_attempted || self.switch_attempted || self.commit_attempted
    }
}
fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn paths(status: &Value) -> Vec<String> {
    let mut out = status["staged"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|e| [e["path"].as_str(), e["renamedFrom"].as_str()])
        .flatten()
        .map(str::to_string)
        .collect::<Vec<_>>();
    out.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    out.dedup();
    out
}
fn raw(ctx: &Context, req: &Request, root: &Path, args: &[&str]) -> Result<String, GithubError> {
    transport::checked_git(ctx, req, root, args, None, 30000)
}
fn patch(ctx: &Context, req: &Request, root: &Path) -> Result<String, GithubError> {
    raw(
        ctx,
        req,
        root,
        &["diff", "--cached", "--find-renames", "--binary"],
    )
}
fn status(root: &Path) -> Result<Value, GithubError> {
    codevalanche_projects::git::status(root).map_err(|e| GithubError::new(&e.code, e.message))
}
fn activity_state(ctx: &Context, m: &Value) -> Result<Value, GithubError> {
    codevalanche_projects::git::handle(
        &ctx.projects,
        m,
        "GET",
        "",
        &BTreeMap::from([("view".into(), "activity-git".into())]),
        &Value::Null,
    )
    .map(|value| value["state"].clone())
    .map_err(|e| GithubError::new(&e.code, e.message))
}
fn same_token(a: &Value, b: &Value) -> Result<(), GithubError> {
    if a != b {
        Err(GithubError::new(
            "status_stale",
            "codevalanche_workspace_git_status_stale: The workspace changed since this view was loaded. Refresh Changes and review again.",
        ))
    } else {
        Ok(())
    }
}
pub(crate) fn publish(
    ctx: &Context,
    req: &Request,
    m: &Value,
    body: &Value,
    settings: &Value,
) -> Result<Response, GithubError> {
    let root = workspace_root(m).map_err(boundary::unknown)?;
    let initial = status(&root).map_err(|e| {
        if ["repository_not_initialized", "inside_another_repository"].contains(&e.code.as_str()) {
            GithubError::request("github_lifecycle_repository_unready")
        } else {
            e
        }
    })?;
    let previous = initial["branch"].as_str().unwrap_or("");
    let mut branch = body["lifecycle"]["branchName"]
        .as_str()
        .unwrap()
        .trim()
        .to_owned();
    let mode = body["lifecycle"]["branchMode"].as_str().unwrap();
    if previous.is_empty() || initial["headSha"].is_null() {
        return Err(GithubError::request("github_lifecycle_repository_unready"));
    }
    if initial["detached"] == true
        || initial["staged"].as_array().into_iter().flatten().any(|e| {
            ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].contains(
                &format!(
                    "{}{}",
                    e["indexStatus"].as_str().unwrap_or(""),
                    e["worktreeStatus"].as_str().unwrap_or("")
                )
                .as_str(),
            )
        })
    {
        return Err(GithubError::request(
            "github_lifecycle_repository_conflicted",
        ));
    }
    if !raw(ctx, req, &root, &["remote"])?
        .lines()
        .any(|s| s == "origin")
    {
        return Err(GithubError::new(
            "repository_not_on_forge",
            "github_lifecycle_remote_missing:origin",
        ));
    }
    if mode == "create" && body["lifecycle"]["applyPrefix"] != false {
        let prefix = settings["effective"]["branchPrefix"]
            .as_str()
            .unwrap_or("")
            .trim();
        let prefix = if prefix.is_empty() {
            String::new()
        } else {
            format!("{}/", prefix.trim_end_matches('/'))
        };
        if !branch.starts_with(&prefix) {
            branch = format!("{prefix}{}", branch.trim_start_matches('/'))
        }
    }
    raw(ctx, req, &root, &["check-ref-format", "--branch", &branch])
        .map_err(|_| GithubError::request("github_lifecycle_branch_invalid"))?;
    let mut receipt = json!({"receiptVersion":1,"warnings":[],"authority":{"scope":"workspace.edit","approved":true,"tenantId":ctx.projects.tenant_id,"userId":ctx.projects.owner_id,"workspaceId":m["id"],"requestId":uuid::Uuid::new_v4().to_string(),"reviewed":null},"repository":null,"branch":{"mode":mode,"name":branch,"previous":previous},"commit":null,"push":null,"pullRequest":null,"rollback":{"status":"not_needed","localRestoration":"not_needed","remoteDisposition":"not_published","actions":[],"errors":[]}});
    let mut local: Option<LocalMutation> = None;
    let mut in_the_way = Vec::new();
    let mut template = Value::Null;
    let mut pushed = false;
    let mut create_invoked = false;
    let mut remote_disposition = "not_published".to_owned();
    let mut remote_detail: Option<String> = None;
    let mut repository = String::new();
    let result = (|| -> Result<(), GithubError> {
        same_token(&body["lifecycle"]["statusToken"], &initial["statusToken"])?;
        let reviewed_paths = paths(&initial);
        if reviewed_paths.is_empty() {
            return Err(GithubError::request("github_lifecycle_nothing_staged"));
        }
        let mut create = body.clone();
        template = crate::pull_request_template::fill_template(&root, &mut create)?;
        let reviewed_patch = patch(ctx, req, &root)?;
        receipt["authority"]["reviewed"] =
            json!({"statusToken":initial["statusToken"],"stagedDigest":digest(&reviewed_patch)});
        repository = transport::fixed_repository(ctx, req, &root)?;
        let mut client = transport::client(ctx, req, &root, &repository)?;
        let inspected = transport::lifecycle_inspection(ctx, req, &root, &repository)?;
        receipt["repository"] = inspected.clone();
        let state = activity_state(ctx, m)?;
        if state["defaultBranch"].as_str() == Some(&branch)
            || inspected["defaultBranch"] == branch
            || body["base"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .is_some_and(|s| s.trim() == branch)
        {
            return Err(GithubError::request(
                "github_lifecycle_branch_is_protected_base",
            ));
        }
        let target_before = recovery::read_ref(ctx, req, &root, &branch)?;
        if mode == "create" {
            if target_before.is_some() {
                return Err(GithubError::request("github_lifecycle_branch_exists"));
            }
        } else {
            if target_before.is_none() {
                return Err(GithubError::request("github_lifecycle_branch_missing"));
            }
            let worktrees = raw(ctx, req, &root, &["worktree", "list", "--porcelain"])?;
            for block in worktrees.split("\n\n") {
                if block
                    .lines()
                    .any(|s| s == format!("branch refs/heads/{branch}"))
                {
                    if let Some(path) = block.lines().find_map(|s| s.strip_prefix("worktree ")) {
                        let current = root.canonicalize().ok();
                        if Path::new(path).canonicalize().ok() != current {
                            return Err(GithubError::request(
                                "github_lifecycle_branch_in_other_worktree",
                            ));
                        }
                    }
                }
            }
        }
        // The destination baseline belongs to this transaction before any
        // checkout. Cancellation after switch must never substitute the old
        // branch's HEAD for an existing, divergent destination.
        let start_head =
            target_before.unwrap_or_else(|| initial["headSha"].as_str().unwrap().to_owned());
        same_token(&initial["statusToken"], &status(&root)?["statusToken"])?;
        let identity = recovery::RepositoryIdentity::capture(ctx, req, &root)?;
        ctx.workspace(m["id"].as_str().unwrap(), "workspace.edit")
            .map_err(boundary::unknown)?;
        local = Some(LocalMutation {
            identity,
            original_head: initial["headSha"].as_str().unwrap().into(),
            original_status: initial["statusToken"].clone(),
            reviewed_digest: digest(&reviewed_patch),
            target_head: start_head.clone(),
            creation_marker: (mode == "create")
                .then(|| format!("codevalanche-pr-create-{}", uuid::Uuid::new_v4())),
            switch_marker: format!("codevalanche-pr-switch-{}", uuid::Uuid::new_v4()),
            creation_attempted: false,
            switch_attempted: false,
            commit_attempted: false,
            owned_commit: None,
        });
        if mode == "create" {
            let journal = local.as_mut().unwrap();
            journal.identity.verify(ctx, req, m, &root)?;
            journal.creation_attempted = true;
            raw(
                ctx,
                req,
                &root,
                &[
                    "update-ref",
                    "--create-reflog",
                    "-m",
                    journal.creation_marker.as_deref().unwrap(),
                    &format!("refs/heads/{branch}"),
                    &start_head,
                    &"0".repeat(start_head.len()),
                ],
            )?;
        }
        if previous != branch {
            let journal = local.as_mut().unwrap();
            journal.identity.verify(ctx, req, m, &root)?;
            journal.switch_attempted = true;
            transport::switch_branch(ctx, req, &root, &branch, &journal.switch_marker).map_err(|error| {
                in_the_way = ignored_in_the_way(&root, &format!("refs/heads/{branch}"));
                if in_the_way.is_empty() { error } else { GithubError::new(IGNORED_IN_THE_WAY, IGNORED_IN_THE_WAY) }
            })?;
        }
        let observed_head = raw(ctx, req, &root, &["rev-parse", "--verify", "HEAD"])?;
        if observed_head.trim() != start_head {
            return Err(GithubError::new(
                "status_stale",
                "The destination branch changed during checkout. Its commits were retained.",
            ));
        }
        let switched = status(&root)?;
        if paths(&switched) != reviewed_paths || patch(ctx, req, &root)? != reviewed_patch {
            return Err(GithubError::request(
                "github_lifecycle_review_changed_after_switch",
            ));
        }
        local
            .as_ref()
            .unwrap()
            .identity
            .verify(ctx, req, m, &root)?;
        // An attached branch may carry a different template. Never publish
        // text the user did not review after the checkout changed.
        let mut destination = body.clone();
        let observed = crate::pull_request_template::fill_template(&root, &mut destination)?;
        same_token(&template, &observed)?;
        same_token(&create["body"], &destination["body"])?;
        local.as_mut().unwrap().commit_attempted = true;
        ctx.workspace(m["id"].as_str().unwrap(), "workspace.edit")
            .map_err(boundary::unknown)?;
        let committed=codevalanche_projects::git::handle(&ctx.projects,m,"POST","",&BTreeMap::new(),&json!({"action":"commit","message":body["lifecycle"]["commitMessage"],"statusToken":switched["statusToken"]})).map_err(|e|GithubError::new(&e.code,e.message))?;
        let sha = committed["commit"]["sha"].as_str().ok_or_else(|| {
            GithubError::new(
                "commit_verification_failed",
                "github_lifecycle_commit_verification_unavailable",
            )
        })?;
        local.as_mut().unwrap().owned_commit =
            Some((sha.into(), committed["changes"]["statusToken"].clone()));
        let parents = raw(ctx, req, &root, &["rev-list", "--parents", "-n", "1", sha])?;
        let delta = raw(
            ctx,
            req,
            &root,
            &["diff", "--find-renames", "--binary", &start_head, sha],
        )?;
        if parents.split_whitespace().collect::<Vec<_>>() != vec![sha, start_head.as_str()] {
            return Err(GithubError::new(
                "commit_verification_failed",
                "github_lifecycle_commit_parent_mismatch",
            ));
        }
        if delta != reviewed_patch
            || digest(&delta)
                != receipt["authority"]["reviewed"]["stagedDigest"]
                    .as_str()
                    .unwrap()
        {
            return Err(GithubError::new("commit_verification_failed","github_lifecycle_committed_delta_mismatch: committed bytes do not match the reviewed staged bytes"));
        }
        receipt["commit"] = json!({"sha":sha,"previousHead":start_head,"committedPaths":committed["commit"]["committedPaths"]});
        let url = format!("https://github.com/{repository}.git");
        let lease = format!("--force-with-lease=refs/heads/{branch}:");
        let refspec = format!("{sha}:refs/heads/{branch}");
        local
            .as_ref()
            .unwrap()
            .identity
            .verify(ctx, req, m, &root)?;
        let push = transport::remote_git(
            ctx,
            req,
            &root,
            &["push", "--porcelain", &lease, &url, &refspec],
            &repository,
        );
        match push {
            Ok(out) if out.exit_code == Some(0) => {
                pushed = true;
                transport::record_published_head(ctx, req, &root, &branch, sha);
                receipt["push"] =
                    json!({"remote":"origin","branch":branch,"oid":sha,"confirmation":"command"});
            }
            out => {
                let rejected = out
                    .as_ref()
                    .is_ok_and(|o| o.stdout.to_lowercase().contains("[rejected]"));
                let observed = remote_oid(ctx, req, &root, &repository, &branch);
                match observed {
                    Err(e) => {
                        remote_disposition = "unknown_retained".into();
                        remote_detail =
                            Some(format!("Remote publication could not be confirmed: {e}"));
                        return Err(GithubError::new(
                            "remote_publish_unknown",
                            remote_detail.clone().unwrap(),
                        ));
                    }
                    Ok(observed) => {
                        if rejected {
                            remote_disposition = if observed.is_some() {
                                "concurrent_update_retained"
                            } else {
                                "not_published"
                            }
                            .into();
                            return Err(GithubError::new(
                                "remote_conflict",
                                observed
                                    .map(|s| format!("github_lifecycle_remote_ref_retained:{s}"))
                                    .unwrap_or("github_lifecycle_remote_lease_rejected".into()),
                            ));
                        }
                        if let Some(oid) = observed {
                            if oid != sha {
                                remote_disposition = "concurrent_update_retained".into();
                                return Err(GithubError::new(
                                    "remote_conflict",
                                    format!("github_lifecycle_remote_ref_retained:{oid}"),
                                ));
                            }
                            remote_detail=Some(format!("Remote branch matches the attempted OID, but the failed publish cannot prove Codevalanche created it: {oid}"));
                        } else {
                            remote_detail=Some("Remote branch was absent when probed, but the ambiguous publish may still complete after the probe; Codevalanche cannot prove it was not published.".into())
                        }
                        remote_disposition = "unknown_retained".into();
                        return Err(GithubError::new(
                            "remote_publish_unknown",
                            remote_detail.clone().unwrap(),
                        ));
                    }
                }
            }
        }
        create["head"] = json!(branch);
        let created = client.create(&create);
        create_invoked = created
            .as_ref()
            .err()
            .is_none_or(|error| error.code != "request_invalid");
        let url = created?;
        receipt["pullRequest"] = json!({"url":url});
        Ok(())
    })();
    if let Err(mut error) = result {
        if create_invoked && pushed {
            let detail=format!("Pull request creation outcome is unknown. Codevalanche retained the committed branch locally and remotely; check GitHub before retrying. Provider detail: {error}");
            receipt["rollback"] = json!({"status":"not_needed","localRestoration":"not_needed","remoteDisposition":"published_retained","actions":[],"errors":[detail]});
            error = GithubError::new("pull_request_unknown", detail)
        } else if let Some(journal) = local.as_ref().filter(|journal| journal.attempted()) {
            receipt["rollback"] = rollback(
                ctx,
                req,
                &root,
                &repository,
                previous,
                &branch,
                mode,
                m,
                journal,
                pushed,
                receipt["push"]["oid"].as_str(),
                &remote_disposition,
                remote_detail.as_deref(),
            )
        }
        let status = match error.code.as_str() {
            "request_invalid" => 400,
            "provider_unavailable" => 503,
            "provider_unauthenticated"
            | "repository_not_on_forge"
            | "repository_mismatch"
            | "remote_conflict"
            | "pull_request_template_unreadable"
            | "status_stale"
            | IGNORED_IN_THE_WAY => 409,
            _ => 502,
        };
        let mut answer = json!({"ok":false,"code":error.code,"error":lifecycle_message(&error),"receipt":receipt});
        if !in_the_way.is_empty() {
            answer["files"] = json!(in_the_way);
        }
        return Ok(Response::json(status, answer));
    }
    Ok(Response::json(
        201,
        json!({"ok":true,"pullRequest":{"url":receipt["pullRequest"]["url"],"template":template},"receipt":receipt}),
    ))
}
fn lifecycle_message(error: &GithubError) -> String {
    if [
        "provider_unauthenticated",
        "repository_not_on_forge",
        "provider_unavailable",
        "provider_failed",
        "payload_invalid",
        "pull_request_not_found",
        "request_invalid",
    ]
    .contains(&error.code.as_str())
    {
        error.to_string()
    } else {
        error.detail.clone()
    }
}
fn remote_oid(
    ctx: &Context,
    req: &Request,
    root: &Path,
    repository: &str,
    branch: &str,
) -> Result<Option<String>, GithubError> {
    let url = format!("https://github.com/{repository}.git");
    let refname = format!("refs/heads/{branch}");
    let out = transport::remote_git(
        ctx,
        req,
        root,
        &["ls-remote", "--exit-code", "--heads", &url, &refname],
        repository,
    )?;
    if out.exit_code == Some(2) && out.stdout.trim().is_empty() {
        return Ok(None);
    }
    if out.exit_code != Some(0) {
        return Err(GithubError::new("provider_failed", out.stderr));
    }
    let parts = out.stdout.split_whitespace().collect::<Vec<_>>();
    if parts.len() != 2
        || parts[1] != refname
        || !regex::Regex::new("^[a-f0-9]{40}$")
            .unwrap()
            .is_match(parts[0])
    {
        return Err(GithubError::payload("github_remote_ref_payload_invalid"));
    }
    Ok(Some(parts[0].into()))
}
#[allow(clippy::too_many_arguments)]
fn rollback(
    ctx: &Context,
    req: &Request,
    root: &Path,
    repository: &str,
    previous: &str,
    branch: &str,
    mode: &str,
    manifest: &Value,
    journal: &LocalMutation,
    pushed: bool,
    oid: Option<&str>,
    disposition: &str,
    detail: Option<&str>,
) -> Value {
    let mut actions = vec![];
    let mut errors = vec![];
    let mut remote = disposition.to_owned();
    // Rollback is a compensating operation and must survive request cancellation.
    let mut cleanup = req.clone();
    cleanup.cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Err(error) = journal.identity.verify(ctx, &cleanup, manifest, root) {
        return json!({"status":"partial","localRestoration":"partial","remoteDisposition":if pushed{"published_retained"}else{disposition},"actions":[],"errors":[format!("rollback_repository_identity_changed:{error}")]});
    }
    if pushed {
        if let Some(oid) = oid {
            let url = format!("https://github.com/{repository}.git");
            let lease = format!("--force-with-lease=refs/heads/{branch}:{oid}");
            let spec = format!(":refs/heads/{branch}");
            let deleted = transport::remote_git(
                ctx,
                &cleanup,
                root,
                &["push", "--porcelain", &lease, &url, &spec],
                repository,
            )
            .is_ok_and(|o| o.exit_code == Some(0));
            if deleted
                || remote_oid(ctx, &cleanup, root, repository, branch).is_ok_and(|v| v.is_none())
            {
                actions.push("delete_remote_branch".to_owned());
                remote = "deleted".into()
            } else {
                match remote_oid(ctx, &cleanup, root, repository, branch) {
                    Ok(Some(current)) if current != oid => {
                        remote = "concurrent_update_retained".into();
                        errors.push(format!(
                            "delete_remote_branch:remote_ref_advanced:{current}"
                        ))
                    }
                    _ => {
                        remote = "unknown_retained".into();
                        errors.push(
                            "delete_remote_branch:remote outcome could not be confirmed".into(),
                        )
                    }
                }
            }
        }
    }
    let local_start = errors.len();
    recovery::restore_local(
        ctx,
        &cleanup,
        manifest,
        root,
        previous,
        branch,
        mode,
        journal,
        &mut actions,
        &mut errors,
    );
    let local = if errors.len() == local_start {
        "complete"
    } else {
        "partial"
    };
    if let Some(detail) = detail {
        errors.push(detail.into())
    }
    json!({"status":if errors.is_empty(){"complete"}else{"partial"},"localRestoration":local,"remoteDisposition":remote,"actions":actions,"errors":errors})
}
pub(crate) fn generate(
    ctx: &Context,
    req: &Request,
    m: &Value,
    body: &Value,
) -> Result<Response, GithubError> {
    let settings = git_settings(ctx, m).map_err(boundary::unknown)?;
    let model = boundary::trim(body["modelId"].as_str().unwrap_or(""));
    let model = if model.is_empty() {
        boundary::trim(ctx.default_model_id.as_deref().unwrap_or(""))
    } else {
        model
    };
    if model.is_empty() || model == "auto" {
        return Ok(Response::json(
            409,
            json!({"ok":false,"code":"model_not_configured","error":"Choose a default model in Settings (not Auto) so Codevalanche knows which model writes the message."}),
        ));
    }
    let root = workspace_root(m).map_err(boundary::unknown)?;
    let state = activity_state(ctx, m)?;
    let head = boundary::trim(body["head"].as_str().unwrap_or(""));
    let head = if head.is_empty() {
        state["currentBranch"].as_str().unwrap_or("")
    } else {
        head
    };
    let default = state["defaultBranch"].as_str().unwrap_or("main");
    let base = boundary::trim(body["base"].as_str().unwrap_or(""));
    let base = if base.is_empty() { default } else { base };
    if head.is_empty() || head == base {
        return Ok(Response::json(
            409,
            json!({"ok":false,"code":"head_unready","error":"Check out the branch the pull request will come from, or name a head branch."}),
        ));
    }
    let range = format!("{base}..{head}");
    let diff_range = format!("{base}...{head}");
    let log = raw(
        ctx,
        req,
        &root,
        &[
            "log",
            "--format=%s",
            "--max-count=50",
            "--end-of-options",
            &range,
        ],
    )?;
    let stat = raw(
        ctx,
        req,
        &root,
        &["diff", "--stat", "--end-of-options", &diff_range],
    )?;
    let patch = raw(
        ctx,
        req,
        &root,
        &["diff", "--find-renames", "--end-of-options", &diff_range],
    )?;
    let commits = log
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    if commits.is_empty() && patch.trim().is_empty() {
        return Ok(Response::json(
            409,
            json!({"ok":false,"code":"no_commits_ahead","error":format!("{head} has no commits beyond {base}, so there is nothing to describe.")}),
        ));
    }
    let cut = String::from_utf16_lossy(&patch.encode_utf16().take(24000).collect::<Vec<_>>());
    let truncated = patch.encode_utf16().count() > 24000;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let source = "the branch's commits and changes (commit subjects, file names and diff)";
    let content=format!("Commits on the head branch (newest first):\n{}\n\nDiff stat against the base branch:\n{}\n\nDiff excerpt:\n```diff\n{}\n```",if commits.is_empty(){"(no commits found)".into()}else{commits.iter().map(|s|format!("- {s}")).collect::<Vec<_>>().join("\n")},if stat.trim().is_empty(){"(no stat available)"}else{stat.trim()},cut.trim_end());
    let mut prompt = format!(
        "Head branch: {head}\nBase branch: {base}\n\n{}",
        codevalanche_github::task::envelope(source, &content, &id[..16])?
    );
    if truncated {
        prompt.push_str("\n(The diff was truncated for length.)")
    }
    let mut template = json!({});
    let source_template = crate::pull_request_template::fill_template(&root, &mut template)?;
    if let Some(template) = template["body"].as_str().filter(|s| !s.is_empty()) {
        let id = uuid::Uuid::new_v4().simple().to_string();
        prompt.push_str(&format!("\n\nThe repository's pull request template; fill in its sections rather than replacing them:\n{}",codevalanche_github::task::envelope("the repository's pull request template file",template.trim(),&id[..16])?))
    }
    let instructions = settings["effective"]["pullRequestInstructions"]
        .as_str()
        .unwrap_or("")
        .trim();
    if !instructions.is_empty() {
        prompt.push_str(&format!(
            "\n\nPull request instructions from the user (follow these exactly):\n{instructions}"
        ))
    }
    prompt.push_str("\n\nWrite the title line, a blank line, then the description.");
    let system="You write pull request titles and descriptions for a branch the user is about to open against a base branch. Answer with exactly two parts: the first line is the title (at most 72 characters), then a blank line, then the description in Markdown. The description says what changed, why, and how it was verified, from the commits and the diff summary only. Never invent verification that did not happen. No code fences around the whole answer, no preamble.";
    let generated = ctx
        .generation
        .generate(
            &ctx.projects,
            codevalanche_workspace_web_core::GenerationKind::PullRequestDescription,
            model,
            system,
            &prompt,
            &req.cancelled,
        )
        .map_err(boundary::unknown)?;
    let normalized = generated.text.replace("\r\n", "\n").replace('\r', "\n");
    let mut text = boundary::trim(&normalized).to_owned();
    if let Some(c) = regex::Regex::new(r"(?s)^```[a-zA-Z]*\n(.*?)\n```$")
        .unwrap()
        .captures(&text)
    {
        text = boundary::trim(&c[1]).into()
    }
    let mut lines = text.lines();
    let first = lines.next().unwrap_or("");
    let title = regex::Regex::new(r"^#+\s*").unwrap().replace(first, "");
    let title = regex::Regex::new(r"(?i)^title\s*:\s*")
        .unwrap()
        .replace(&title, "");
    let title = regex::Regex::new(r#"^["'`]|["'`]$"#)
        .unwrap()
        .replace_all(&title, "");
    let title = boundary::trim(&title);
    let title = String::from_utf16_lossy(&title.encode_utf16().take(boundary::PR_TITLE_UTF16).collect::<Vec<_>>());
    let title = boundary::trim(&title).to_owned();
    let body = String::from_utf16_lossy(
        &lines
            .collect::<Vec<_>>()
            .join("\n")
            .trim_start_matches('\n')
            .replace('\0', "")
            .encode_utf16()
            .take(boundary::PR_BODY_UTF16)
            .collect::<Vec<_>>(),
    );
    let body = boundary::trim(&body).to_owned();
    if title.is_empty() {
        return Ok(Response::json(
            409,
            json!({"ok":false,"code":"model_empty_answer","error":"The model returned no title. Try again or write one by hand."}),
        ));
    }
    Ok(Response::json(
        200,
        json!({"ok":true,"suggestion":{"title":title,"body":body,"template":source_template,"modelId":generated.model_id,"instructionsApplied":!instructions.is_empty(),"instructionsSource":settings["sources"]["pullRequestInstructions"]}}),
    ))
}
