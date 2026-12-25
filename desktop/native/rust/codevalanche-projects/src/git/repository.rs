//! Repository boundaries, initialization and managed saves.
use super::{
    Path, PathBuf, ProjectsContext, ProjectsError, ProjectsResult, error, executable_filters,
    execute, git_path, json, page_paths, run,
};

pub(super) fn bound(root: &Path) -> ProjectsResult<String> {
    let top = match run(root, &["rev-parse", "--show-toplevel"]) {
        Ok(s) => s.trim().to_string(),
        Err(e) if e.message.contains("not a git repository") => {
            return Err(error(
                "repository_not_initialized",
                super::texts::NOT_REPOSITORY_ROOT,
            ))
        }
        Err(e) => return Err(e),
    };
    let physical = root.canonicalize()?;
    let repository_path = PathBuf::from(&top).canonicalize()?;
    if comparable(&physical) != comparable(&repository_path) {
        let message=format!("This folder belongs to the Git repository at {}. Open that repository root as a project to use Git.",git_path(&repository_path));
        let mut e = ProjectsError::new(409, "inside_another_repository", message);
        e.details = Some(json!({"repositoryRoot":git_path(&repository_path)}));
        return Err(e);
    }
    Ok(git_path(&physical))
}
pub(super) fn comparable(p: &Path) -> String {
    let s = git_path(p).replace('\\', "/");
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}
pub(super) fn optional_repository_root(root: &Path) -> ProjectsResult<Option<String>> {
    match bound(root) {
        Ok(repository) => Ok(Some(repository)),
        Err(e) if matches!(e.code.as_str(),
            "repository_not_initialized" | "inside_another_repository" | "git_not_installed"
        ) => Ok(None),
        Err(e) => Err(e),
    }
}
pub fn inspect_repository(root: &Path) -> ProjectsResult<(bool, Option<String>)> {
    if optional_repository_root(root)?.is_none() {
        return Ok((false, None));
    }
    let head = run(root, &["rev-parse", "--verify", "HEAD"]).ok().map(|s| s.trim().to_string());
    Ok((true, head))
}
pub fn initialize_repository(root: &Path) -> ProjectsResult<bool> {
    if root.join(".git").exists() {
        return Ok(false);
    }
    match bound(root) {
        Err(e) if e.code == "repository_not_initialized" => {}
        Err(e) => return Err(e),
        Ok(_) => return Ok(false),
    }
    run(root, &["init", "--initial-branch", "main"])?;
    exclude_state(root)?;
    let marker = root.join(".git/codevalanche-managed-v1");
    crate::fs::write_atomic(&marker, b"codevalanche-managed-v1\n")?;
    Ok(true)
}
pub(super) fn exclude_state(root: &Path) -> ProjectsResult<()> {
    let common = run(root, &["rev-parse", "--git-common-dir"])?;
    let common = root.join(common.trim());
    crate::fs::assert_physical_directory(&common)?;
    let info = common.join("info");
    std::fs::create_dir_all(&info)?;
    crate::fs::assert_physical_directory(&info)?;
    let file = info.join("exclude");
    if std::fs::symlink_metadata(&file).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(error(
            "path_through_link",
            super::texts::EXCLUDE_NOT_FILE,
        ));
    }
    if let Some(bytes) = excluded_state(std::fs::read(&file), &file)? {
        crate::fs::write_atomic(&file, &bytes)?
    }
    Ok(())
}
/// The exclude file with Codevalanche's two lines added, or `None` when both
/// are already there.
pub(super) fn excluded_state(read: std::io::Result<Vec<u8>>, file: &Path) -> ProjectsResult<Option<Vec<u8>>> {
    // Only a file that is really absent counts as empty: any other failed read
    // (a file another program holds open, no access) writes nothing, so the
    // owner's own exclude lines are never replaced (F3-V2 F1).
    let mut bytes = match read {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound
            && std::fs::symlink_metadata(file).is_err_and(|m| m.kind() == std::io::ErrorKind::NotFound) => Vec::new(),
        Err(_) => return Err(error("git_exclude_unreadable", super::texts::EXCLUDE_UNREADABLE)),
    };
    let text = String::from_utf8_lossy(&bytes);
    let missing = ["/.creator/", "/.creator-worktrees/"]
        .into_iter()
        .filter(|line| !text.lines().any(|s| s == *line))
        .collect::<Vec<_>>();
    if missing.is_empty() {
        return Ok(None);
    }
    if !bytes.is_empty() && !bytes.ends_with(b"\n") {
        bytes.push(b'\n')
    }
    bytes.extend_from_slice(format!("{}\n", missing.join("\n")).as_bytes());
    Ok(Some(bytes))
}

pub fn commit_initial_files(
    root: &Path,
    message: &str,
    paths: &[String],
) -> ProjectsResult<Option<String>> {
    crate::read_scope::git_save(|| commit_owned(root, message, paths, true))
}
pub fn commit_snapshot(
    root: &Path,
    message: &str,
    paths: &[String],
) -> ProjectsResult<Option<String>> {
    crate::read_scope::git_save(|| commit_managed(root, message, paths))
}
fn commit_managed(root: &Path, message: &str, paths: &[String]) -> ProjectsResult<Option<String>> {
    let common = run(root, &["rev-parse", "--git-common-dir"])?;
    let marker = root.join(common.trim()).join("codevalanche-managed-v1");
    if std::fs::read_to_string(&marker)
        .ok()
        .is_none_or(|s| s.trim() != "codevalanche-managed-v1")
    {
        return Ok(None);
    }
    commit_owned(root, message, paths, false)
}
fn commit_owned(
    root: &Path,
    message: &str,
    paths: &[String],
    _initial: bool,
) -> ProjectsResult<Option<String>> {
    if executable_filters(root) {
        return Ok(None);
    }
    let mut stageable = vec![];
    for p in paths {
        if page_paths::is_private(p) { continue; }
        if root.join(p).exists() || run(root, &["ls-files", "--error-unmatch", "--", p]).is_ok() {
            stageable.push(p.clone())
        }
    }
    if stageable.is_empty() {
        return Ok(None);
    }
    page_paths::assert_index_safe(root)?;
    if run(root, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        run(root, &["reset", "--quiet", "HEAD"])?;
    }
    let mut data = stageable.join("\0").into_bytes();
    data.push(0);
    let staged = execute(
        root,
        &[
            "add",
            "--all",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        Some(&data),
        false,
    );
    match staged {
        // A filter of a repository inside this one, answered as its own.
        Err(e) if e.code == "external_filter_blocked" => return Ok(None),
        staged => staged?,
    };
    let patch = run(root, &["diff", "--cached", "--name-only"])?;
    if patch.trim().is_empty() {
        return Ok(None);
    }
    page_paths::assert_index_safe(root)?;
    run(
        root,
        &[
            "-c",
            "user.name=Codevalanche V2",
            "-c",
            "user.email=codevalanche-v2@local",
            "commit",
            "--no-verify",
            "--no-gpg-sign",
            "-m",
            message,
        ],
    )?;
    Ok(Some(run(root, &["rev-parse", "HEAD"])?.trim().into()))
}
pub fn initialize(_ctx: &ProjectsContext, root: &Path) -> ProjectsResult<bool> {
    initialize_repository(root)
}
pub fn inspect(root: &Path) -> ProjectsResult<(bool, Option<String>)> {
    inspect_repository(root)
}
pub fn initial_commit(
    _ctx: &ProjectsContext,
    root: &Path,
    message: &str,
    paths: &[String],
) -> ProjectsResult<Option<String>> {
    commit_initial_files(root, message, paths)
}
