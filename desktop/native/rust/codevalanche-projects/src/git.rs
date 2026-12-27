//! Git operations, review boundaries and supervised process launch sites.
#[path = "git_owned_worktree.rs"]
mod owned_worktree;
pub use owned_worktree::{handle_owned_worktree_in, handle_owned_worktree_in_with_settings, owned_worktree_path};
#[path = "git_hunks.rs"]
mod hunks;
#[path = "git_exclude.rs"]
pub(crate) mod exclude;
#[path = "git_output.rs"]
mod output;
pub use output::transfer_messages;
use output::{Keep, TRANSFER_LIMIT};
#[path = "git_remote.rs"]
mod remote;
pub use remote::fetch_branches;
#[path = "git_private.rs"]
mod private;
pub(crate) use private::Folder as PrivateFolder;
#[path = "git_ssh_command.rs"]
mod ssh_command;
#[path = "git_writes.rs"]
mod writes;
#[path = "git_summary.rs"]
mod summary;
use summary::numstat;
#[path = "git_switching.rs"]
mod switching;
/// Messages shared by Git actions, refusals and progress events.
mod texts {
    pub(super) const ENTER_VALID_BRANCH: &str = "Enter a valid branch name.";
    pub(super) const NO_FILTERS: &str = "Git executable filters are not supported for this operation.";
    pub(super) const SWITCH_DIRTY: &str = "Commit or discard local changes before switching branches.";
    pub(super) const BRANCH_READ_FAILED: &str = "Reading the Git branches stopped unexpectedly.";
    pub(super) const VALIDATING: &str = "Validating repository and requested Git action.";
    pub(super) const ALREADY_REPOSITORY: &str = "This workspace is already a Git repository.";
    pub(super) const INITIALIZE_FIRST: &str = "Initialize Git before running this action.";
    pub(super) const ACTIVITY_ACTION_REQUIRED: &str = "A supported Activity Git action is required.";
    pub(super) const OUTPUT_LIMIT_EXCEEDED: &str = "Git output exceeded the read limit.";
    pub(super) const CONFIG_INSPECTION_FAILED: &str = "Git could not inspect effective configuration.";
    pub(super) const COMMIT_MESSAGE_REQUIRED: &str = "Enter a commit message before committing.";
    pub(super) const COMMIT_MESSAGE_TOO_LONG: &str = "A commit message must be at most 4096 bytes.";
    pub(super) const STAGED_FILES_REQUIRED: &str = "Stage at least one file before committing.";
    pub(super) const UNSTAGE_STAGED_ONLY: &str = "Only a staged hunk can be unstaged.";
    pub(super) const STAGE_UNSTAGED_ONLY: &str = "Only an unstaged hunk can be staged or discarded; an untracked file is staged whole.";
    pub(super) const FILE_SELECTION_REQUIRED: &str = "Select at least one file before staging or unstaging.";
    pub(super) const CHANGE_ACTION_REQUIRED: &str = "A Git request must name a supported action.";
    pub(super) const WORKTREE_ACTION_REQUIRED: &str = "Only worktree-create and worktree-remove run in a chosen repository.";
    pub(super) const BRANCH_REQUIRED: &str = "A branch name is required.";
    pub(super) const INVALID_BRANCH: &str = "The branch name is invalid.";
    pub(super) const WORKTREE_SOURCE_REQUIRED: &str = "Choose a commit or the local files for a new owned copy.";
    pub(super) const INVALID_WORKTREE_START: &str = "Invalid starting commit or branch.";
    pub(super) const LOCAL_FILES_REQUIRE_HEAD: &str = "Local files start at the source checkout's HEAD.";
    pub(super) const WORKTREE_PATH_REQUIRED: &str = "A worktree path and its original branch are required.";
    pub(super) const ORIGINAL_BRANCH_REQUIRED: &str = "A worktree path and its original branch are required.";
    pub(super) const INVALID_ORIGINAL_BRANCH: &str = "The original branch name is invalid.";
    pub(super) const UNIQUE_WORKTREE_CHANGES: &str = "This worktree has work that exists nowhere else.";
    pub(super) const NOT_REPOSITORY_ROOT: &str = "This workspace is not the top level of a Git repository.";
    pub(super) const EXCLUDE_NOT_FILE: &str = "Git exclude file is not a physical file";
    pub(super) const EXCLUDE_UNREADABLE: &str = "Git exclude file could not be read";
    pub(super) const COMPARE_BRANCH_REQUIRED: &str = "Choose a branch to compare with.";
    pub(super) const COMPARE_BRANCH_MISSING: &str = "That branch is no longer in this repository.";
    pub(super) const COMPARE_UNRELATED: &str = "This branch and the current one share no history.";
    pub(super) const HISTORY_COMMIT_REQUIRED: &str = "Choose a commit from the history.";
    pub(super) const COMMIT_MISSING: &str = "That commit is no longer in this repository.";
    pub(super) const INVALID_REF_RECORD: &str = "Git ref capture contained an invalid record.";
    pub(super) const NATIVE_OWNER_REQUIRED: &str = "This Git operation requires its native GitHub or AI owner.";
    pub(super) const INVALID_DIFF_GROUP: &str = "A diff request must name the staged, unstaged, or untracked group.";
    pub(super) const MUTATION_SURFACE_REQUIRED: &str = "A Git mutation must name a supported Codevalanche surface.";
    pub(super) const GIT_ACTION_REQUIRED: &str = "A Git request must name the stage, unstage, discard, stage-hunk, unstage-hunk, discard-hunk, commit, suggest-commit-message, worktree-create or worktree-remove action.";
    pub(super) const INVALID_CHANGE_PATH: &str = "A change path must be repository-relative and must not look like a Git option.";
    pub(super) const INVALID_STATUS_RECORD: &str = "Git status contained an invalid record.";
    pub(super) const INVALID_STATUS_CODE: &str = "Git status contained an invalid status.";
    pub(super) const RENAME_SOURCE_MISSING: &str = "Git rename has no source path.";
    pub(super) const CHECKOUT_REQUIRED: &str = "Check out a branch before committing, pulling, or pushing.";
    pub(super) const PULL_DIRTY: &str = "Commit or discard local changes before pulling.";
    pub(super) const TRANSFER_MESSAGE_LENGTH: &str = "Enter a commit message between 1 and 1,000 characters.";
    pub(super) const COMMITTING: &str = "Staging workspace changes and creating a commit.";
    pub(super) const NOTHING_TO_COMMIT: &str = "There are no changes to commit.";
    pub(super) const PUSH_BRANCH_REQUIRED: &str = "Check out a branch before pushing.";
}
#[path = "git_untracked.rs"]
mod untracked;
pub use untracked::untracked_identity;
pub use switching::{ignored_in_the_way, IGNORED_IN_THE_WAY};
#[path = "git_settings.rs"]
mod settings_owner;
pub use settings_owner::{settings, settings_from_launch, settings_path_from_launch};
#[path = "git_worktree_source.rs"]
mod worktree_source;
#[path = "git_worktrees.rs"]
mod worktrees;
#[doc(hidden)]
pub use worktrees::STOP_CLEANUP_AFTER_MOVE;
#[path = "git_history.rs"]
mod history;
#[path = "git_page_paths.rs"]
mod page_paths;
pub use page_paths::workspace_page_exclusion;
#[path = "git_validation.rs"]
pub(crate) mod validation;
use crate::snapshots::{id, sha256};
use crate::{files::owners::CopyClaim, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

mod invocation;
mod command;
mod capture;
pub use command::{changed_files, checkpoint_run, filter_of, run, run_with_timeout};
use command::{
    Place, effective_scalars, execute, execute_index, execute_index_request, only_reads, verb,
    writes,
};
mod repository;
pub use repository::{
    commit_initial_files, commit_snapshot, initial_commit, initialize, initialize_repository,
    inspect, inspect_repository,
};
use repository::{bound, comparable, exclude_state, optional_repository_root};
#[cfg(test)]
use repository::excluded_state;
mod safety;
pub use safety::checked_discard_path;
use safety::{
    ceiling_text, executable_filters, external_filter_refusal, file_signature, git_path,
    path_arg,
};
mod status_read;
pub use status_read::status;
use status_read::{StatusEntries, check_token, status_entries};
mod revisions;
use revisions::{
    branches, commit_arg, commits, committed_paths, compare_base, diff, diff_bytes,
};
mod changes;
mod routes;
pub use routes::{handle, requires_external_owner};
pub(crate) use routes::handle_with_settings;
mod overrides;
pub(crate) use overrides::valid_overrides;
use overrides::{
    default_settings, prefixed, recover_workspace_overrides,
};
mod activity;
use activity::{mutate_activity, named};
mod transfer;
use transfer::{Refusal, failed, remote_activity};
mod checkouts;
pub use checkouts::{
    AGENT_COPY_CONVERSATION, AGENT_COPY_QUERY, AGENT_COPY_ROOT, AGENT_COPY_SHOWN_QUERY,
    agent_copy_root, branch_created_with_copy, handle_worktree_in, name_agent_copy,
    owned_worktree_source, registered_worktree, scope_to_agent_copy, scoped_to_agent_copy,
};
use checkouts::{
    create_owned_worktree, lfs_installed, refresh_new_copy, remove_worktree,
};

mod failures;
use failures::{availability_error, error, identity_refusal};

fn version_refusal(stdout: &str) -> ProjectsError {
    let re = regex::Regex::new(r"(?i)git version (\d+)\.(\d+)(?:\.(\d+))?").unwrap();
    failures::version_refusal(stdout, &re)
}
fn filter_refusal(names: &[String]) -> ProjectsError {
    let re = regex::Regex::new(r"(?i)^filter\.(.+)\.(?:clean|smudge|process)(?:\(user-level\))?$")
        .unwrap();
    failures::filter_refusal(names, &re)
}

#[allow(clippy::too_many_arguments)]
fn execute_index_capture(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
    timeout: Duration,
    keep: Keep,
    effective: &BTreeMap<String, String>,
    place: &Place,
) -> ProjectsResult<Vec<u8>> {
    crate::read_scope::check()?;
    let began = Instant::now();
    let executable = trusted_executable()?;
    let manager = remote::github_manager_for_remote(
        root, args, timeout.saturating_sub(began.elapsed()), codevalanche_platform::git_for_windows_manager,
    );
    let timeout = timeout.saturating_sub(began.elapsed());
    let mut cmd = Command::new(&executable);
    let transport = invocation::configure(&mut cmd, root, args, stdin, effective, place, manager);
    let mut child = codevalanche_platform::spawn_background(&mut cmd).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            error(
                "git_not_installed",
                "Git is not installed on this computer.",
            )
        } else {
            e.into()
        }
    })?;
    #[cfg(test)]
    perf_23n_activity_state_tests::COMMANDS.with(|c| c.borrow_mut().push(args[0].to_owned()));
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let out = std::thread::spawn(move || keep.read(out));
    let err = std::thread::spawn(move || {
        if transport {
            return output::messages(err, || {});
        }
        let mut b = vec![];
        let _ = err.take(1024 * 1024 + 1).read_to_end(&mut b);
        b
    });
    if let Some(data) = stdin {
        if let Err(e) = child.stdin.take().unwrap().write_all(data) {
            // It must not go on using the files of a request that is over.
            let _ = child.kill();
            let _ = child.wait();
            return Err(e.into());
        }
    }
    capture::finish(child, out, err, args, timeout, transport, difference)
}

/// Owned checkout creation is a native Git operation: respect the owner's
/// filters and hooks, with noninteractive stdin. No active-command deadline.
/// Its caller preserves the copy and branch whenever this operation fails.
fn native_worktree_add(root: &Path, copy: &Path, args: &[&str]) -> ProjectsResult<String> {
    let executable = trusted_executable()?;
    let start = |folder: &Path| {
        let mut command = Command::new(&executable);
        command.current_dir(folder).args(["--no-pager", "--literal-pathspecs"])
            .env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "Never").stdin(Stdio::null());
        command
    };
    let (mut command, mut refresh) = (start(root), start(copy));
    // Asked while Git works, so the answer costs a new copy no time.
    let project = root.to_path_buf();
    let filters = std::thread::spawn(move || {
        run(&project, &["config", "--includes", "--name-only", "--get-regexp", r"^filter\..*\.(smudge|process)$"])
            .is_ok_and(|names| names.lines().any(|name| !name.to_ascii_lowercase().starts_with("filter.lfs.")))
    });
    // Missing Git LFS is explicitly a soft environment notice (G3b.8).
    // Only that absent native driver is bypassed; all other filters/hooks stay.
    // Looked for in the folders Git uses: `git lfs` would start an alias of
    // that name from the project when the program is missing.
    if !lfs_installed(Command::new(&executable)) {
        for command in [&mut command, &mut refresh] {
            command.args(["-c", "filter.lfs.process=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.required=false"]);
        }
    }
    command.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = codevalanche_process_supervisor::spawn_background(&mut command)?;
    fn drain(mut pipe: impl Read) -> std::io::Result<Vec<u8>> {
        let mut kept = vec![]; let mut buffer = [0u8; 16384];
        loop { let size=pipe.read(&mut buffer)?; if size==0 { return Ok(kept) }
            let count=size.min((1024*1024usize).saturating_sub(kept.len()));kept.extend_from_slice(&buffer[..count]); }
    }
    let stdout=child.stdout.take().unwrap();let stderr=child.stderr.take().unwrap();
    let out=std::thread::spawn(move||drain(stdout));let err=std::thread::spawn(move||drain(stderr));
    let status=child.wait()?;
    let output=out.join().map_err(|_|std::io::Error::other("checkout stdout"))??;
    let error_output=err.join().map_err(|_|std::io::Error::other("checkout stderr"))??;
    if !status.success() { return Err(error("git_command_failed", &format!("Native Git checkout exited {}: {}{}",status.code().unwrap_or(-1),String::from_utf8_lossy(&output),String::from_utf8_lossy(&error_output)))) }
    if filters.join().unwrap_or(false) {
        // The copy is ready either way: without this, files show as changed.
        let _ = refresh_new_copy(refresh, copy, Duration::from_secs(10));
    }
    Ok(String::from_utf8_lossy(&output).into_owned())
}

fn trusted_executable() -> ProjectsResult<PathBuf> {
    use std::sync::{Mutex, OnceLock};
    static EXE: OnceLock<Mutex<Option<(PathBuf, String)>>> = OnceLock::new();
    let mut cell = EXE.get_or_init(|| Mutex::new(None)).lock().unwrap();
    if let Some((path, expected)) = &*cell {
        let file=std::fs::File::open(path).map_err(|_|availability_error("git_executable_changed","Git changed while the application was running. Restart Codevalanche to use the updated Git executable."))?;
        if file_signature(&file).as_deref() != Some(expected) {
            return Err(availability_error("git_executable_changed","Git changed while the application was running. Restart Codevalanche to use the updated Git executable."));
        }
        return Ok(path.clone());
    }
    let path = std::env::var_os("PATH")
        .and_then(|p| {
            std::env::split_paths(&p)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(if cfg!(windows) { "git.exe" } else { "git" }))
                .find_map(|p| p.canonicalize().ok().filter(|p| p.is_file()))
        })
        .ok_or_else(|| {
            error(
                "git_not_installed",
                "Git is not installed on this computer.",
            )
        })?;
    let file = std::fs::File::open(&path)?;
    let signature = file_signature(&file).ok_or_else(|| {
        error(
            "git_inspection_failed",
            "Git executable identity could not be read.",
        )
    })?;
    let mut command = Command::new(&path);
    command.arg("--version");
    let output = output_within(&mut command, CONFIG_READ_TIMEOUT)?.ok_or_else(|| {
        error("git_timed_out", "Git did not answer in time. Retry after the local Git operation has finished.")
    })?;
    let version = String::from_utf8_lossy(&output.stdout);
    let re = regex::Regex::new(r"git version (\d+)\.(\d+)").unwrap();
    let parts = re.captures(&version);
    if !output.status.success()
        || parts.as_ref().is_none_or(|c| {
            c[1].parse::<u32>().unwrap_or(0) < 2
                || c[1] == *"2" && c[2].parse::<u32>().unwrap_or(0) < 25
        })
    {
        return Err(version_refusal(&version));
    }
    *cell = Some((path.clone(), signature));
    Ok(path)
}
/// How long a configuration read may take when the caller sets no deadline.
const CONFIG_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// n10 H3.2: `command`'s output, or `None` when it did not end within
/// `timeout` (it is then killed and reaped, so no process is left).
fn output_within(command: &mut Command, timeout: Duration) -> std::io::Result<Option<std::process::Output>> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = codevalanche_process_supervisor::spawn_background(command)?;
    let pipe = |mut from: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut bytes = vec![];
            let _ = (&mut from).take(16 * 1024 * 1024).read_to_end(&mut bytes);
            bytes
        })
    };
    let out = pipe(Box::new(child.stdout.take().expect("piped")));
    let err = pipe(Box::new(child.stderr.take().expect("piped")));
    let began = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if began.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    Ok(Some(std::process::Output { status, stdout: out.join().unwrap_or_default(), stderr: err.join().unwrap_or_default() }))
}
fn inspect_config(executable: &Path, root: &Path, pattern: &str, timeout: Duration) -> ProjectsResult<String> {
    let began = Instant::now();
    let read = |ceiling: Option<&Path>| -> ProjectsResult<std::process::Output> {
        let mut cmd = Command::new(executable);
        capture::configure_read(&mut cmd, root, pattern, ceiling);
        output_within(&mut cmd, timeout.saturating_sub(began.elapsed()))?.ok_or_else(|| {
            error("git_timed_out","Git did not finish inspecting this folder in time. Retry after the local Git operation has finished.")
        })
    };
    capture::read_configuration(root, read)
}

fn activity_state(root: &Path) -> ProjectsResult<Value> {
    let Some(repository) = optional_repository_root(root)? else {
        return Ok(
            json!({"initialized":false,"repositoryRoot":null,"headSha":null,"currentBranch":null,"detached":false,"upstream":null,"ahead":0,"behind":0,"staged":0,"unstaged":0,"untracked":0,"conflicted":0,"dirty":false,"defaultBranch":null,"remotes":[],"branches":[]}),
        );
    };
    let (s, models, remotes, default) = activity::read(root)?;
    let mut branch_list = vec![];
    for b in models["branches"].as_array().unwrap() {
        branch_list.push(json!({"name":b["shortName"],"kind":"local","current":b["isHead"],"upstream":b["upstream"],"worktreePath":b["checkedOutInWorktree"].as_str().map(|p|if cfg!(windows){p.replace('/',"\\")}else{p.to_string()})}));
    }
    for b in models["remoteBranches"].as_array().unwrap() {
        if !b["shortName"].as_str().unwrap_or("").ends_with("/HEAD") {
            branch_list.push(json!({"name":b["shortName"],"kind":"remote","current":false,"upstream":null,"worktreePath":null}));
        }
    }
    activity::project(repository, s, remotes, default, branch_list)
}

/// `resolveRemoteName`: the requested remote, else the upstream's, else
/// `origin`, else the first; it must be a configured named remote.
fn resolve_remote(body: &Value, state: &Value) -> Result<String, (&'static str, String, Value)> {
    let (remote, remotes) = transfer::select_remote(body, state);
    let named = regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$").unwrap();
    if remote.is_empty() || !named.is_match(&remote) || !remotes.contains(&remote.as_str()) {
        return Err((
            "invalid_remote_name",
            "Choose a configured named remote.".into(),
            Value::Null,
        ));
    }
    Ok(remote)
}

fn normalize_overrides(raw: &Value) -> Value {
    let mut result = json!({});
    let defaults = default_settings();
    for (k, d) in defaults.as_object().unwrap() {
        let Some(v) = raw.get(k).filter(|v| !v.is_null()) else {
            continue;
        };
        overrides::normalize_entry(&mut result, k, d, v);
    }
    result
}

fn mutate_changes(root: &Path, body: &Value) -> ProjectsResult<Value> {
    let action = body["action"].as_str().unwrap_or("");
    let status = changes::reviewed_status(root, body, action)?;
    if action == "commit" {
        let (message, selected) = changes::commit_request(root, body, &status)?;
        if let Some(selected) = selected {
            return changes::commit_selected(root, &status, message, &selected);
        }
        let (sha, paths) = changes::commit_staged(root, message, &status)?;
        let reviewed = status["staged"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|entry| [entry["path"].as_str(), entry["renamedFrom"].as_str()])
            .flatten()
            .collect::<BTreeSet<_>>();
        let committed = paths.iter().map(String::as_str).collect::<BTreeSet<_>>();
        if committed != reviewed {
            return Err(error("commit_verification_failed",format!("Commit {sha} does not match the reviewed staged set. Review the repository before continuing.")));
        }
        return Ok(
            json!({"ok":true,"commit":{"sha":sha,"message":message,"committedPaths":paths},"changes":self::status(root)?}),
        );
    }
    // Back to the last commit needs no file, so no filter.
    if action != "unstage" && executable_filters(root) {
        return Err(external_filter_refusal(root));
    }
    if action.ends_with("-hunk") {
        return changes::apply_hunk(root, action, body);
    }
    let paths = changes::selected_paths(body)?;
    let eligible = |p: &str, group: &str| {
        status[group]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["path"] == p)
    };
    changes::apply_paths(root, body, action, &status, paths, eligible)
}

fn create_worktree_at(m: &Value, root: &Path, place: &Path, body: &Value, destination: Option<&Path>, read_git_settings: impl FnOnce() -> ProjectsResult<Value>, local_source: bool, branch: &str) -> ProjectsResult<Value> {
    if let Some(path) = destination.filter(|path| path.exists() && body["reuseOwn"] == true) {
        if let Some(source) = worktree_source::receipt(path)? {
            if registered_worktree(root, path) {
                return Ok(json!({"ok":true,"worktreePath":git_path(path),"reusedExisting":true,"worktreeSource":source}));
            }
            return Err(error("worktree_target_invalid", "The existing checkout's Git registration does not match its source."));
        }
    }
    if destination.is_none() { worktrees::finish_interrupted_cleanups(root, place)?; }
    let models = branches(root)?;
    if body["createBranch"] != true {
        if let Some(existing) = models["branches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["shortName"] == branch)
            .and_then(|b| b["checkedOutInWorktree"].as_str())
        {
            return checkouts::reuse(existing);
        }
    }
    let prefix = read_git_settings()?["effective"]["branchPrefix"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let mut branch = if body["createBranch"] == true && !prefix.is_empty() {
        prefixed(&prefix, branch)
    } else {
        branch.to_string()
    };
    // n10 Z9: `reuseOwn` asks for the checkout of this exact branch again
    // (the app's own checkout for one conversation, whose name it derives):
    // when the app closed after Git made it and before the app wrote it
    // down, the next ask finds it instead of making a second one and
    // leaving the first without its agent. A branch left without its
    // checkout is checked out again as it is, never renamed.
    let mut create_branch = body["createBranch"] == true;
    if body["reuseOwn"] == true && create_branch {
        if let Some(entry) = models["branches"].as_array().unwrap().iter().find(|b| b["shortName"] == branch.as_str()) {
            match entry["checkedOutInWorktree"].as_str() {
                Some(existing) if checkouts::inside_owned_parent(place, existing) => {
                    return checkouts::reuse(existing);
                }
                Some(_) => {}
                None => create_branch = false,
            }
        }
    }
    if create_branch {
        let taken = models["branches"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|b| b["shortName"].as_str())
            .collect::<BTreeSet<_>>();
        if taken.contains(branch.as_str()) {
            let base = branch.clone();
            branch = (2..500)
                .map(|n| format!("{base}-{n}"))
                .find(|n| !taken.contains(n.as_str()))
                .unwrap_or_else(|| format!("{base}-{}", taken.len() + 1));
        }
    }
    if destination.is_none() && executable_filters(root) {
        return Err(ProjectsError::new(
            409,
            "git_external_filter_blocked",
            texts::NO_FILTERS,
        ));
    }
    let slug = regex::Regex::new("[^A-Za-z0-9._-]+")
        .unwrap()
        .replace_all(branch.trim(), "-")
        .trim_start_matches(['.', '-'])
        .trim_end_matches('-')
        .chars()
        .take(80)
        .collect::<String>();
    let slug = if slug.is_empty() { "worktree" } else { &slug };
    checkouts::reserve(m, root, place, body, destination, local_source, &branch, create_branch, &models, slug)
}

fn reparse_points(root: &Path, current: &Path, out: &mut Vec<Value>) -> ProjectsResult<()> {
    for entry in std::fs::read_dir(current)? {
        let e = entry?;
        let metadata = std::fs::symlink_metadata(e.path())?;
        let linked = codevalanche_platform::paths::is_link_or_reparse(&metadata);
        if linked {
            out.push(json!({"relativePath":e.path().strip_prefix(root).unwrap().to_string_lossy().replace('\\',"/"),"target":std::fs::read_link(e.path()).ok().map(|p|p.to_string_lossy().into_owned())}));
        } else if metadata.is_dir() {
            reparse_points(root, &e.path(), out)?;
        }
    }
    Ok(())
}

fn remove_worktree_at(root: &Path, place: &Path, body: &Value, owned_parent: Option<&Path>) -> ProjectsResult<Value> {
    let (target, branch) = checkouts::removal_request(body)?;
    let (_claim, _guard) = (CopyClaim::take([CopyClaim::repository(root)]), crate::files::mutation_lock());
    let Some(path) = checkouts::removal_path(place, target, owned_parent)? else {
        return Ok(
            json!({"ok":false,"reason":"not_managed","message":"Codevalanche only removes worktrees it created. Remove this one with git yourself."}),
        );
    };
    let mut links = vec![];
    reparse_points(&path, &path, &mut links)?;
    if !links.is_empty() {
        return Ok(
            json!({"ok":false,"reason":"reparse_points_present","reparsePoints":links,"message":format!("This worktree contains links (junctions or symlinks) that point outside it. Git's removal walks through them and deletes what they point at, so nothing was removed. Remove the links first: {}",links.iter().map(|v|v["relativePath"].as_str().unwrap()).collect::<Vec<_>>().join(", "))}),
        );
    }
    checkouts::remove_after_review(root, body, &path, branch)
}

#[cfg(test)]
#[path = "git_exclude_tests.rs"]
mod f3_v2_exclude_tests;
#[cfg(test)]
#[path = "git_branch_compare_tests.rs"]
mod f29_branch_compare_tests;

#[cfg(test)]
#[path = "git_history_tests.rs"]
mod f44b_history_tests;

#[cfg(test)]
#[path = "git_panel_tests.rs"]
mod panel_tests;
#[cfg(test)]
#[path = "git_private_tests.rs"]
mod private_tests;

#[cfg(test)]
#[path = "git_perf_23n_tests.rs"]
mod perf_23n_activity_state_tests;
#[cfg(test)]
#[path = "git_save_tests.rs"]
mod save_tests;

#[cfg(test)]
mod split_tests;
