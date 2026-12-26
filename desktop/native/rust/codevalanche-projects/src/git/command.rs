//! Index selection, read authority and configuration for Git commands.
use super::{
    BTreeMap, CONFIG_READ_TIMEOUT, Duration, Instant, Keep, Path, PathBuf, ProjectsResult,
    execute_index_capture, git_path, inspect_config, page_paths, private, trusted_executable,
};

pub(super) fn execute(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
) -> ProjectsResult<Vec<u8>> {
    execute_index(root, args, stdin, difference, None)
}
pub(super) fn execute_index(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
    index: Option<&Path>,
) -> ProjectsResult<Vec<u8>> {
    execute_index_timeout(
        root,
        args,
        stdin,
        difference,
        index,
        Duration::from_secs(30),
    )
}
fn execute_index_timeout(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
    index: Option<&Path>,
    timeout: Duration,
) -> ProjectsResult<Vec<u8>> {
    execute_index_request(root, args, stdin, difference, index, timeout, Keep::All)
}
pub(super) fn execute_index_request(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
    index: Option<&Path>,
    timeout: Duration,
    keep: Keep,
) -> ProjectsResult<Vec<u8>> {
    // n10 H3.2: one deadline for the whole invocation, the configuration
    // read before the command included (it had none: a stuck git held the
    // caller for ever).
    crate::read_scope::check()?;
    let began = Instant::now();
    let executable = trusted_executable()?;
    let load = || effective_scalars(&executable, root, timeout);
    // Only commands that read the content of files use the private folder.
    let reads_files = index.is_none() && stdin.is_none() && private::reads_files(args);
    let shares = if crate::read_scope::in_git_save() {
        reads_no_file(args)
    } else {
        matches!(args.first().copied(), Some(
            "status" | "diff" | "diff-tree" | "log" | "show" | "rev-parse" | "ls-files"
            | "for-each-ref" | "symbolic-ref" | "remote" | "worktree" | "config" | "merge-base"
        )) && !args.contains(&"commit")
    };
    let effective = if shares {
        crate::read_scope::git_settings(root, &executable, load)?
    } else {
        load()?
    };
    let rules = super::writes::rules(root, args, began + timeout)?;
    let left = timeout.saturating_sub(began.elapsed());
    if reads_files {
        return private_read(root, args, difference, matches!(keep, Keep::Fingerprint), &effective, left, false);
    }
    let answer = execute_index_capture(root, args, stdin, difference, left, keep, &effective, &Place::Project { index, trusted: false, rules: rules.as_ref() });
    let answer = match rules {
        Some(rules) if answer.is_ok() => rules.finish().and(answer),
        _ => answer,
    };
    if writes(args) {
        crate::read_scope::forget_private_folders();
    }
    #[cfg(test)]
    super::save_tests::after(root, args);
    answer
}
/// The Git command in `args`, after the settings given with it.
pub(super) fn verb<'a>(args: &[&'a str]) -> &'a str {
    match args {
        ["-c", _, rest @ ..] => verb(rest),
        [verb, ..] => verb,
        [] => "",
    }
}
/// Commands that can change the index, the files, a branch or the commits.
pub(super) fn writes(args: &[&str]) -> bool {
    [
        "add", "apply", "branch", "checkout", "checkout-index", "commit", "fetch", "init", "merge", "pull", "push",
        "reset", "restore", "rm", "switch", "update-index", "update-ref", "worktree",
    ].contains(&verb(args)) && !only_reads(args)
}
/// Commands that never write, whatever repository they run in.
pub(super) fn only_reads(args: &[&str]) -> bool {
    match args {
        ["worktree", "list", ..] | ["branch", "--show-current", ..] => true,
        [verb, ..] => [
            "status", "diff", "diff-tree", "show", "log", "rev-parse", "rev-list", "ls-files",
            "for-each-ref", "merge-base", "cat-file", "check-attr",
        ].contains(verb),
        [] => false,
    }
}
/// The commands of a managed save that never read or list the files. Line
/// endings and the ignore file cannot change what they say, so they share one
/// read of the settings. Every other command of the save reads them again.
fn reads_no_file(args: &[&str]) -> bool {
    matches!(args, ["rev-parse" | "config" | "check-attr", ..] | ["diff", "--cached", "--name-only"] | ["ls-files", "--error-unmatch", ..])
        || args == page_paths::INDEX_CHECK
}
/// Which repository a command gets.
pub(super) enum Place<'a> {
    Project { index: Option<&'a Path>, trusted: bool, rules: Option<&'a super::writes::Rules> },
    /// A private folder, and the command as its caller wrote it.
    Private(&'a private::Folder, &'a [&'a str]),
}
fn private_read(
    root: &Path,
    args: &[&str],
    difference: bool,
    fingerprint: bool,
    effective: &BTreeMap<String, String>,
    timeout: Duration,
    trusted: bool,
) -> ProjectsResult<Vec<u8>> {
    let until = Instant::now() + timeout;
    private::open(root, &private::Request { effective, until, trusted, depth: 0 })?
        .answer(args, difference, fingerprint, until)
}
/// The changed files of `root` as `git status --porcelain=v1 -z` names them,
/// for a caller whose own Git already accepts the folder's owner.
pub fn changed_files(root: &Path) -> ProjectsResult<String> {
    let effective = effective_scalars(&trusted_executable()?, root, CONFIG_READ_TIMEOUT)?;
    let args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
    let raw = private_read(root, &args, false, false, &effective, CONFIG_READ_TIMEOUT, true)?;
    Ok(String::from_utf8_lossy(&raw).into_owned())
}

pub fn run(root: &Path, args: &[&str]) -> ProjectsResult<String> {
    Ok(String::from_utf8_lossy(&execute(root, args, None, false)?).into_owned())
}

pub fn checkpoint_run(
    root: &Path,
    git_dir: &Path,
    index: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
) -> ProjectsResult<Vec<u8>> {
    let mut all = vec![
        format!("--git-dir={}", git_path(git_dir)),
        format!("--work-tree={}", git_path(root)),
    ];
    all.extend(args.iter().map(|s| s.to_string()));
    let all = all.iter().map(String::as_str).collect::<Vec<_>>();
    execute_index(root, &all, stdin, false, Some(index))
}

/// The filter the attributes give a file, as `git check-attr` sees them with
/// the option `from`.
pub fn filter_of(root: &Path, path: &str, from: Option<&str>, timeout: Duration) -> ProjectsResult<Option<String>> {
    super::writes::filter_of(root, path, from, Instant::now() + timeout)
}
pub fn run_with_timeout(root: &Path, args: &[&str], timeout: Duration) -> ProjectsResult<String> {
    Ok(String::from_utf8_lossy(&execute_index_timeout(
        root, args, None, false, None, timeout,
    )?)
    .into_owned())
}

pub(super) fn effective_scalars(executable: &Path, root: &Path, timeout: Duration) -> ProjectsResult<BTreeMap<String, String>> {
    #[cfg(test)]
    super::perf_23n_activity_state_tests::record_config_read();
    let raw = inspect_config(
        executable,
        root,
        r"^(user\.(name|email)|core\.(autocrlf|longpaths|excludesfile))$",
        timeout,
    )?;
    let mut values = BTreeMap::new();
    for record in raw.split('\0') {
        if let Some((k, v)) = record.split_once('\n') {
            values.insert(k.to_lowercase(), v.to_string());
        }
    }
    if !values.contains_key("core.excludesfile") {
        let xdg = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .or_else(|| std::env::var_os("USERPROFILE"))
                    .map(|p| PathBuf::from(p).join(".config"))
            });
        if let Some(p) = xdg {
            values.insert(
                "core.excludesfile".into(),
                p.join("git/ignore").to_string_lossy().into_owned(),
            );
        }
    }
    Ok(values)
}
