//! Create and remove worktrees and scope a workspace to an owned copy.
use super::{
    BTreeMap, Command, CopyClaim, Duration, Instant, Path, PathBuf, ProjectsContext,
    ProjectsError, ProjectsResult, Stdio, Value, comparable, error,
    create_worktree_at, git_path, json, named, owned_worktree_path, private,
    remove_worktree_at, run, settings, sha256, validation, worktree_source, worktrees,
};

/// n10-G1a (K10.1, K10.2): `worktree-create` and `worktree-remove` for a
/// project whose repository is not its folder: Git runs in `repo_root` (a
/// repository in a subfolder of the project, or the one the owner chose),
/// while the checkouts stay where every checkout of the project lives,
/// `<project folder>/.creator-worktrees/`, so the app's checkout boundary
/// (one folder per project) is unchanged. `repo_root` must be a
/// repository's root; the request is validated as `handle` validates it.
pub fn handle_worktree_in(
    ctx: &ProjectsContext,
    m: &Value,
    repo_root: &Path,
    body: &Value,
) -> ProjectsResult<Value> {
    validation::validate("POST", &BTreeMap::new(), body)?;
    let place = ctx.root(m)?;
    match body["action"].as_str() {
        Some("worktree-create") => create_worktree(ctx, m, repo_root, &place, body),
        Some("worktree-remove") => remove_worktree(repo_root, &place, body),
        _ => Err(ProjectsError::new(400, "action_invalid", super::texts::WORKTREE_ACTION_REQUIRED)),
    }
}

/// Host-only destination derived from the authenticated project and agent,
/// never an arbitrary path supplied in a tool request.
/// Sol W14 C1: the branch a removed copy may take with it (`git branch -d`,
/// never forced): only the one the app saw checked out when it created the
/// copy, and only while the copy still has that branch. A copy whose receipt
/// recorded none (older, reused or unknown) keeps every branch.
pub fn branch_created_with_copy<'a>(recorded: Option<&str>, current: Option<&'a str>) -> Option<&'a str> {
    let current = current.map(str::trim).filter(|c| !c.is_empty())?;
    (recorded.map(str::trim) == Some(current)).then_some(current)
}

/// SOL-24n 0010: the query parameter an agent's conversation sends so that
/// Activity, Changes, Files and Commit & PR read and act on that agent's own
/// copy instead of the project folder. The server derives the folder itself
/// (`owned_worktree_path`); a path from the client is never used.
pub const AGENT_COPY_QUERY: &str = "agentConversationId";
/// Sent beside it by a change to a file the editor read from the agent's copy.
/// When the copy is gone, the change is refused instead of reaching the
/// project folder's file of the same name.
pub const AGENT_COPY_SHOWN_QUERY: &str = "agentCopyShown";
/// In-memory manifest fields of a manifest scoped to an agent's copy (never written).
pub const AGENT_COPY_ROOT: &str = "codevalancheAgentCopyRoot";
pub const AGENT_COPY_CONVERSATION: &str = "codevalancheAgentCopyConversationId";

/// The agent's own copy for `conversation`, when the app made one and it still exists.
pub fn agent_copy_root(ctx: &ProjectsContext, m: &Value, conversation: &str) -> Option<PathBuf> {
    let conversation = conversation.trim();
    if conversation.is_empty() || conversation.len() > 200 {
        return None;
    }
    let path = owned_worktree_path(ctx, m, conversation);
    worktrees::physical_file(&path.join(".git")).ok()?;
    crate::fs::assert_physical_directory(&path).ok()?;
    path.canonicalize().ok()
}

/// `m` scoped to the agent's copy named by `conversation` (`AGENT_COPY_QUERY`),
/// or `m` unchanged when there is none (no copy made, or it was removed).
pub fn scope_to_agent_copy(ctx: &ProjectsContext, m: Value, conversation: Option<&str>) -> Value {
    let Some(conversation) = conversation else { return m };
    let Some(root) = agent_copy_root(ctx, &m, conversation) else { return m };
    let mut scoped = m;
    scoped[AGENT_COPY_ROOT] = json!(root.to_string_lossy());
    scoped[AGENT_COPY_CONVERSATION] = json!(conversation.trim());
    scoped["gitInitialized"] = json!(true);
    scoped
}

/// Whether `m` is scoped to an agent's copy.
pub fn scoped_to_agent_copy(m: &Value) -> bool {
    m[AGENT_COPY_ROOT].as_str().is_some_and(|s| !s.is_empty())
}

/// Says in a Files answer whose files it holds: `agentCopy` is the conversation
/// whose copy was read, or null for the project folder.
pub fn name_agent_copy(m: &Value, answer: &mut Value) {
    if let Some(answer) = answer.as_object_mut() {
        answer.insert("agentCopy".into(), m[AGENT_COPY_CONVERSATION].clone());
    }
}

/// The creation provenance recorded for an owned checkout.
pub fn owned_worktree_source(checkout: &Path) -> ProjectsResult<Option<Value>> {
    worktree_source::receipt(checkout)
}

/// A physical, linked Git worktree whose administration links back to exactly
/// this folder and belongs to this repository. Useful at the spawn boundary.
pub fn registered_worktree(repo: &Path, path: &Path) -> bool {
    let inspect = || -> ProjectsResult<bool> {
        crate::fs::assert_physical_directory(path)?;
        let marker = path.join(".git");
        worktrees::physical_file(&marker)?;
        let common = repo.join(run(repo, &["rev-parse", "--git-common-dir"])?.trim()).canonicalize()?;
        let pointer = std::fs::read_to_string(&marker)?;
        let Some(raw) = pointer.strip_prefix("gitdir: ") else { return Ok(false) };
        let admin = path.join(raw.trim_end_matches(['\r','\n'])).canonicalize()?;
        crate::fs::assert_physical_directory(&admin)?;
        if admin.parent() != Some(common.join("worktrees").canonicalize()?.as_path()) { return Ok(false) }
        let backlink = std::fs::read_to_string(admin.join("gitdir"))?;
        Ok(Path::new(backlink.trim_end_matches(['\r','\n'])).canonicalize()? == marker.canonicalize()?)
    };
    inspect().unwrap_or(false)
}

/// `root` is where Git runs; `place` is the folder whose
/// `.creator-worktrees/` holds the checkout (the same folder, except for
/// `handle_worktree_in`).
fn create_worktree(
    ctx: &ProjectsContext,
    m: &Value,
    root: &Path,
    place: &Path,
    body: &Value,
) -> ProjectsResult<Value> {
    create_owned_worktree(m, root, place, body, None, || settings(ctx, m))
}

pub(super) fn create_owned_worktree(
    m: &Value, root: &Path,
    place: &Path,
    body: &Value,
    destination: Option<&Path>,
    read_git_settings: impl FnOnce() -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let branch = body["branch"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ProjectsError::new(400, "branch_required", super::texts::BRANCH_REQUIRED))?;
    if !named(branch) { return Err(ProjectsError::new(400, "branch_invalid", super::texts::INVALID_BRANCH)); }
    let _claim = CopyClaim::take([CopyClaim::repository(root), CopyClaim::project(m["id"].as_str().unwrap_or(""))]);
    let local_source = match body.get("worktreeSource") {
        None | Some(Value::Null) => false,
        Some(value) if destination.is_some() && value == "commit" => false,
        Some(value) if destination.is_some() && value == "local" && body["createBranch"] == true => true,
        _ => return Err(error("worktree_source_invalid", super::texts::WORKTREE_SOURCE_REQUIRED)),
    };
    let set_aside = match worktrees::set_aside_before_create(root, destination) { Ok(kept) => kept, Err(refused) => return Ok(refused) };
    Ok(worktrees::note_set_aside(create_worktree_at(m, root, place, body, destination, read_git_settings, local_source, branch)?, set_aside))
}

pub(super) fn reuse(existing: &str) -> ProjectsResult<Value> {
    let path = Path::new(existing);
    crate::fs::assert_physical_directory(path)?;
    if !path.join(".git").exists() {
        return Ok(
            json!({"ok":false,"reason":"worktree_incomplete","message":format!("The worktree at {existing} has missing or incomplete Git metadata. Restore its .git file or remove it with Git before trying again. Its existing files were preserved.")}),
        );
    }
    Ok(json!({"ok":true,"worktreePath":existing,"reusedExisting":true}))
}

pub(super) fn inside_owned_parent(place: &Path, existing: &str) -> bool {
    let own = place.join(".creator-worktrees");
    let own = own.canonicalize().unwrap_or(own);
    let path = Path::new(existing);
    let path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    comparable(&path).starts_with(&(comparable(&own) + "/"))
}

pub(super) fn reserve(
    m: &Value,
    root: &Path,
    place: &Path,
    body: &Value,
    destination: Option<&Path>,
    local_source: bool,
    branch: &str,
    create_branch: bool,
    models: &Value,
    slug: &str,
) -> ProjectsResult<Value> {
    let parent = place.join(".creator-worktrees");
    let digest = sha256(branch);
    let suffix = &digest[..12];
    let path = destination.map(Path::to_path_buf).unwrap_or_else(|| parent.join(format!("{slug}-{suffix}")));
    #[cfg(windows)]
    let path = {
        use std::os::windows::ffi::OsStrExt;
        // Git for Windows also allocates space under .git/worktrees/<name>.
        // A short checkout name leaves that space while preserving the branch.
        const WORKTREE_PATH_BUDGET: usize = 209;
        if destination.is_none() && path.as_os_str().encode_wide().count() > WORKTREE_PATH_BUDGET {
            parent.join(format!("wt-{suffix}"))
        } else {
            path
        }
    };
    if path.exists() {
        return Ok(
            json!({"ok":false,"reason":"git_failed","message":format!("A folder already exists at {}. Nothing was created.",path.display())}),
        );
    }
    let start = body["startPoint"].as_str().unwrap_or("HEAD");
    if !named(start) {
        return Err(ProjectsError::new(
            400,
            "start_point_invalid",
            super::texts::INVALID_WORKTREE_START,
        ));
    }
    let source = if destination.is_some() && create_branch {
        if local_source && start != "HEAD" {
            return Err(error("worktree_source_invalid", super::texts::LOCAL_FILES_REQUIRE_HEAD));
        }
        Some(worktree_source::Snapshot::capture(m, root, start, local_source)?)
    } else {
        None
    };
    let start = source.as_ref().map(|source| source.head.as_str()).unwrap_or(start);
    worktrees::reserve_and_add(
        root,
        &path,
        branch,
        create_branch,
        start,
        models,
        destination.is_some(),
        source.as_ref(),
    )
}

pub(super) fn remove_worktree(root: &Path, place: &Path, body: &Value) -> ProjectsResult<Value> {
    remove_worktree_at(root, place, body, None)
}

pub(super) fn removal_request(body: &Value) -> ProjectsResult<(&str, &str)> {
    let target = body["worktreePath"].as_str().ok_or_else(|| {
        ProjectsError::new(
            400,
            "worktree_target_required",
            super::texts::WORKTREE_PATH_REQUIRED,
        )
    })?;
    let branch = body["originalBranch"].as_str().ok_or_else(|| {
        ProjectsError::new(
            400,
            "worktree_target_required",
            super::texts::ORIGINAL_BRANCH_REQUIRED,
        )
    })?;
    if !named(branch) {
        return Err(ProjectsError::new(
            400,
            "original_branch_invalid",
            super::texts::INVALID_ORIGINAL_BRANCH,
        ));
    }
    Ok((target, branch))
}

pub(super) fn removal_path(place: &Path, target: &str, owned_parent: Option<&Path>) -> ProjectsResult<Option<PathBuf>> {
    let parent = owned_parent.map(Path::to_path_buf).unwrap_or_else(|| place.join(".creator-worktrees"));
    let requested = PathBuf::from(target);
    crate::fs::assert_physical_directory(&parent)?;
    crate::fs::assert_physical_directory(&requested)?;
    let parent = parent.canonicalize()?;
    let path = requested.canonicalize()?;
    if !comparable(&path).starts_with(&(comparable(&parent) + "/")) {
        return Ok(None);
    }
    crate::fs::assert_physical_directory(&parent)?;
    crate::fs::assert_physical_directory(&path)?;
    Ok(Some(path))
}

pub(super) fn remove_after_review(root: &Path, body: &Value, path: &Path, branch: &str) -> ProjectsResult<Value> {
    let range = format!("{branch}..HEAD");
    let inspect = || -> ProjectsResult<(bool, Value)> {
        let lines = |args: &[&str]| -> ProjectsResult<Vec<String>> {
            Ok(run(path, args)?.lines().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect())
        };
        let mut uncommitted = lines(&["status", "--porcelain", "--untracked-files=normal", "--ignored=matching"])?;
        uncommitted.retain(|line| !line.strip_prefix("!! ").is_some_and(worktrees::made_again));
        let commits = lines(&["log", "--oneline", "--end-of-options", &range])?;
        let clean = uncommitted.is_empty() && commits.is_empty();
        Ok((clean, json!({"uncommittedFiles":uncommitted,"unmergedCommits":commits,"isClean":clean})))
    };
    let would_discard = |inspection: Value| {
        json!({"ok":false,"reason":"would_discard_work","inspection":inspection,"message":super::texts::UNIQUE_WORKTREE_CHANGES})
    };
    let (clean, inspection) = inspect()?;
    if !clean && body["discardChanges"] != true {
        return Ok(would_discard(inspection));
    }
    let canonical_target = git_path(path);
    if let Err((reason, message)) = worktrees::not_in_use(path) { return Ok(json!({"ok":false,"reason":reason,"message":message})); }
    let result = if clean {
        match run(root, &["worktree", "remove", &canonical_target]) {
            // Git would look for changes through the project's filter. The app
            // looks again without it, then asks Git not to. A copy with a
            // repository inside stays, as Git itself keeps it.
            Err(e) if e.code == "external_filter_blocked" && !worktrees::holds_repository(path)? => {
                let (clean, inspection) = inspect()?;
                if !clean {
                    return Ok(would_discard(inspection));
                }
                run(root, &["worktree", "remove", "--force", &canonical_target])
            }
            removed => removed,
        }
    } else {
        run(root, &["worktree", "remove", "--force", &canonical_target])
    };
    match result {
        Ok(_) => Ok(json!({"ok":true,"discarded":if clean{Value::Null}else{inspection}})),
        Err(e) => Ok(worktrees::removal_failed(root, path, &canonical_target, e.message)),
    }
}

pub(super) fn lfs_installed(mut ask: Command) -> bool {
    ask.arg("--exec-path").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    let own = codevalanche_process_supervisor::spawn_background(&mut ask)
        .and_then(|child| child.wait_with_output())
        .map(|out| PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()))
        .unwrap_or_default();
    // Git for Windows adds its own folder of programs.
    let beside = own.ancestors().nth(2).filter(|_| cfg!(windows)).map(|top| top.join("bin"));
    let path = std::env::var_os("PATH").unwrap_or_default();
    let name = if cfg!(windows) { "git-lfs.exe" } else { "git-lfs" };
    std::iter::once(own.clone()).chain(beside).chain(std::env::split_paths(&path))
        .any(|folder| folder.is_absolute() && folder.join(name).is_file())
}
/// Git compares whole seconds, so it opens every file written in the second of
/// the index, and without its filter such a file looks changed. One refresh in
/// a later second, with the filters that made the files, settles them.
/// Git works on a copy of the index: stopping it leaves no `index.lock`.
pub(super) fn refresh_new_copy(mut git: Command, copy: &Path, limit: Duration) -> Option<()> {
    let ended = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?;
    let next = Instant::now() + Duration::from_millis(1_020 - u64::from(ended.subsec_millis()));
    let place = run(copy, &["rev-parse", "--git-path", "index"]).ok()?;
    let index = private::Index::copy(copy.join(place.trim_end_matches(['\r', '\n'])), false).ok()?;
    std::thread::sleep(next.saturating_duration_since(Instant::now()));
    git.args(["-c", "core.fsmonitor=false", "update-index", "-q", "--refresh"]).env("GIT_INDEX_FILE", git_path(&index.path()));
    // Ends the filter together with Git.
    let done = codevalanche_process_supervisor::bounded_probe::run(&mut git, limit, 1 << 16, &std::sync::atomic::AtomicBool::new(false)).ok()?;
    let date = std::fs::metadata(index.path()).ok()?.modified().ok()?;
    done.success.then(|| index.publish(date).ok())?
}
