//! n10-G1a: where a project's Git repository is (K10.1, K10.2, G1a.1).
//!
//! A project folder that is not itself a repository may hold one in a
//! subfolder (the real case: `Desktop\SampleApp` holds the repository in
//! `Creator\`). The app looks for repositories in subfolders down to depth 2,
//! never inside build folders, `.git` or a checkout of its own; one is used
//! and said, several are a question asked once, none is "not found at depth 2"
//! (never "there is no repository"). A project folder inside a repository
//! keeps its place: the agent starts in the same subfolder of its checkout.
//! The app never runs `git init`. Paths are compared canonical, so a folder
//! reached through a junction or another letter case is the same folder.
use std::path::{Component, Path, PathBuf};
use std::process::Command;

/// How deep the app looks for a repository without the owner's say (K14).
pub const SCAN_DEPTH: usize = 2;
/// Folders the scan never enters (K10.1).
pub const SKIPPED_DIRS: [&str; 4] = ["_build", "node_modules", "target", ".git"];
/// The owner is told this, never "there is no repository" (G1a §4).
pub const NOT_FOUND_CODE: &str = "missions_repo_not_found_at_depth_2";
pub const NOT_FOUND_TEXT: &str = "No Git repository was found in the project folder or its subfolders up to depth 2.";
/// G1a.1: a repository with no commit yet cannot give checkouts.
pub const NO_COMMIT_CODE: &str = "missions_repo_has_no_commit";
pub const NO_COMMIT_TEXT: &str = "The repository has no commit yet; agents work together in the project folder.";

/// What the scan found for a project folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RepoScan {
    /// The project folder is a repository or inside one. `relative` is the
    /// project's folder inside it (empty when it is the repository's root).
    Contains { root: PathBuf, relative: PathBuf },
    /// Exactly one repository in a subfolder.
    One(PathBuf),
    /// Several repositories in subfolders, sorted: the owner chooses once.
    Many(Vec<PathBuf>),
    /// None down to depth 2.
    NotFound,
}

/// The repository agents of a project get their checkouts from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RepoChoice {
    /// Checkouts come from `root`; an agent works in `<checkout>/<relative>`.
    /// `announce`: found in a subfolder by the scan, so the owner is told once.
    Repo { root: PathBuf, relative: PathBuf, announce: bool },
    /// The owner has not chosen among these yet: one writer for the whole
    /// project meanwhile (K10.4).
    Ask(Vec<PathBuf>),
    /// No checkouts: the folder rule applies (K10.3). `code` says why.
    Folder { code: &'static str },
}

/// The repository a linked checkout (`git worktree`) was made from: the
/// folder that holds its common `.git`. `None` for a folder that is no checkout.
pub(crate) fn source_repository(checkout: &Path) -> Option<PathBuf> {
    let common = git(checkout, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    let common = PathBuf::from(common);
    let repo = if common.file_name().is_some_and(|n| n == ".git") { common.parent()?.to_path_buf() } else { common };
    repo.is_dir().then_some(repo)
}

pub(crate) fn git(dir: &Path, args: &[&str]) -> Option<String> {
    git_raw(dir, args).map(|out| out.trim().to_owned())
}

/// Git's answer as it printed it (porcelain lines begin with a space).
/// Every call here only reads the owner's folder, so it runs as
/// `merge.rs` `Run::Read` does: no index refresh (`index.lock`), no
/// fsmonitor daemon started in the owner's repository.
fn git_raw(dir: &Path, args: &[&str]) -> Option<String> {
    let mut command = Command::new("git");
    command
        .current_dir(dir)
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        // The app's own environment never points this question elsewhere.
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_CEILING_DIRECTORIES");
    codevalanche_platform::launch::hide_console(&mut command);
    let out = command.stdin(std::process::Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The folder as the file system names it: junctions and links resolved, the
/// real letter case, without Windows' `\\?\` prefix on a drive path.
pub fn canonical(path: &Path) -> Option<PathBuf> {
    let real = std::fs::canonicalize(path).ok()?;
    #[cfg(windows)]
    {
        let text = real.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return Some(PathBuf::from(rest));
            }
        }
    }
    Some(real)
}

/// The top of the work tree `dir` belongs to, canonical; `None` outside one.
fn toplevel(dir: &Path) -> Option<PathBuf> {
    let top = git(dir, &["rev-parse", "--show-toplevel"])?;
    if top.is_empty() {
        return None;
    }
    canonical(Path::new(&top))
}

/// Whether `root` is the top of a repository's main work tree: `.git` is a
/// folder there (a `.git` file is a checkout made by `git worktree` or a
/// submodule, never a repository the project is made of).
fn repository_root(dir: &Path) -> bool {
    dir.join(".git").is_dir() && toplevel(dir).is_some_and(|top| canonical(dir).is_some_and(|me| me == top))
}

/// Whether the repository has a commit (G1a.1).
pub fn has_commit(root: &Path) -> bool {
    git(root, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).is_some_and(|sha| !sha.is_empty())
}

fn skipped(name: &str) -> bool {
    SKIPPED_DIRS.iter().any(|skip| name.eq_ignore_ascii_case(skip))
}

fn collect(dir: &Path, depth: usize, found: &mut Vec<PathBuf>) {
    if depth > SCAN_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut children: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter(|entry| !skipped(&entry.file_name().to_string_lossy()))
        .map(|entry| entry.path())
        .collect();
    children.sort();
    for child in children {
        if child.join(".git").is_file() {
            // A checkout of its own (`git worktree`) or a submodule.
            continue;
        }
        if repository_root(&child) {
            if let Some(root) = canonical(&child) {
                found.push(root);
            }
            continue;
        }
        collect(&child, depth + 1, found);
    }
}

/// K10.1 and K10.2 for a project folder.
pub fn scan(project: &Path) -> RepoScan {
    let Some(me) = canonical(project) else { return RepoScan::NotFound };
    if let Some(top) = toplevel(&me) {
        let relative = me.strip_prefix(&top).map(Path::to_path_buf).unwrap_or_default();
        return RepoScan::Contains { root: top, relative };
    }
    let mut found = Vec::new();
    collect(&me, 1, &mut found);
    found.sort();
    found.dedup();
    match found.len() {
        0 => RepoScan::NotFound,
        1 => RepoScan::One(found.remove(0)),
        _ => RepoScan::Many(found),
    }
}

/// A path the owner gave (or chose) that is the root of a repository, canonical.
pub fn owner_root(path: &Path) -> Option<PathBuf> {
    let me = canonical(path)?;
    (me.join(".git").exists() && toplevel(&me).is_some_and(|top| top == me)).then_some(me)
}

/// Round 2 (16 Nov 2026): the repository `relative` (a zone path, made or
/// not yet) is in, inside `folder` and below it, at any depth: the scan stops
/// at depth 2 and runs when asked, so a repository made later three levels
/// down (`_sarcini-rulare/runda2-20261116/repo-a1`) was never seen. Only a
/// repository's main work tree with a commit counts; never `folder` itself,
/// never one of the app's own checkouts.
pub fn enclosing_root(folder: &Path, relative: &str) -> Option<PathBuf> {
    let folder = canonical(folder)?;
    let parts: Vec<&str> = relative.split(['/', '\\']).filter(|p| !p.is_empty() && *p != ".").collect();
    if parts.is_empty() || parts.iter().any(|p| *p == ".." || skipped(p) || p.starts_with(".creator")) {
        return None;
    }
    // The deepest folder of the path that exists now.
    let mut dir = folder.clone();
    for part in &parts {
        let next = dir.join(part);
        if !next.is_dir() {
            break;
        }
        dir = next;
    }
    let dir = canonical(&dir)?;
    let top = toplevel(&dir)?;
    (top != folder && top.starts_with(&folder) && top.join(".git").is_dir() && has_commit(&top)).then_some(top)
}

/// The repository for a project: the owner's `repoRoots` choice first (any
/// depth, K10.1), else the scan. A repository with no commit is a folder.
pub fn choose(project: &Path, repo_roots: &[String]) -> RepoChoice {
    let chosen = repo_roots.iter().find_map(|path| owner_root(Path::new(path)));
    let (root, relative, announce) = match chosen {
        Some(root) => {
            let relative = canonical(project)
                .and_then(|me| me.strip_prefix(&root).ok().map(Path::to_path_buf))
                .unwrap_or_default();
            (root, relative, false)
        }
        None => match scan(project) {
            RepoScan::Contains { root, relative } => (root, relative, false),
            RepoScan::One(root) => (root, PathBuf::new(), true),
            RepoScan::Many(roots) => return RepoChoice::Ask(roots),
            RepoScan::NotFound => return RepoChoice::Folder { code: NOT_FOUND_CODE },
        },
    };
    if !has_commit(&root) {
        return RepoChoice::Folder { code: NO_COMMIT_CODE };
    }
    RepoChoice::Repo { root, relative, announce }
}

/// n10-G1b.5: the files of `root`'s work tree that changed and are not
/// committed (untracked ones each by name), relative to it with `/`. The
/// app's own folders and the agents' copies under it are not the owner's.
pub fn uncommitted(root: &Path) -> Vec<String> {
    let Some(raw) = git_raw(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]) else { return vec![] };
    let mut out = vec![];
    let mut entries = raw.split('\0');
    while let Some(entry) = entries.next() {
        if entry.len() < 4 {
            continue;
        }
        let (status, path) = entry.split_at(3);
        // A rename or copy names its source after it.
        if status.starts_with('R') || status.starts_with('C') {
            entries.next();
        }
        let path = path.replace('\\', "/");
        let first = path.split('/').next().unwrap_or_default();
        if [".creator", ".creator-worktrees"].iter().any(|own| first.eq_ignore_ascii_case(own)) {
            continue;
        }
        out.push(path);
    }
    out
}

/// The folder an agent works in inside its checkout (K10.2): the project's
/// place in the repository, never above the checkout.
pub fn working_dir(checkout: &Path, relative: &Path) -> PathBuf {
    if relative.as_os_str().is_empty() {
        return checkout.to_path_buf();
    }
    if relative.components().all(|part| matches!(part, Component::Normal(_))) {
        checkout.join(relative)
    } else {
        checkout.to_path_buf()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@e")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@e")
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// 1.1.73.6: the repository an agent's copy came from, so its header
    /// names a base even when the project folder holds several repositories.
    #[test]
    fn a_copy_knows_the_repository_it_was_made_from() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("Creator").join("Creator");
        std::fs::create_dir_all(&repo).unwrap();
        run(&repo, &["init", "--quiet", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "a
").unwrap();
        run(&repo, &["add", "a.txt"]);
        run(&repo, &["commit", "--quiet", "-m", "a"]);
        let copy = dir.path().join("copy");
        run(&repo, &["worktree", "add", "--quiet", "-b", "agent", copy.to_str().unwrap()]);
        let found = source_repository(&copy).expect("the copy's repository");
        assert_eq!(std::fs::canonicalize(found).unwrap(), std::fs::canonicalize(&repo).unwrap());
        assert_eq!(source_repository(dir.path()), None, "a folder that is no checkout has none");
    }

    /// RV4 G-F1: reading the owner's folder never writes its index. A plain
    /// `git status` refreshes a stat-dirty index and takes `index.lock`, which
    /// can make the owner's own `git commit` fail at the same moment.
    #[test]
    fn n10_g1b_reads_leave_the_owner_index_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        run(root, &["init", "--quiet"]);
        run(root, &["config", "core.fsmonitor", "true"]);
        std::fs::write(root.join("a.txt"), "same\n").unwrap();
        run(root, &["add", "a.txt"]);
        run(root, &["-c", "core.fsmonitor=false", "commit", "--quiet", "-m", "one"]);
        // Same content, newer time: the index's stat data no longer matches.
        let file = std::fs::File::options().write(true).open(root.join("a.txt")).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(120)).unwrap();
        drop(file);
        std::fs::write(root.join("new.txt"), "n\n").unwrap();
        let index = root.join(".git/index");
        let before = (std::fs::read(&index).unwrap(), std::fs::metadata(&index).unwrap().modified().unwrap());
        assert_eq!(uncommitted(root), vec!["new.txt".to_owned()]);
        assert!(has_commit(root));
        assert!(owner_root(root).is_some());
        let after = (std::fs::read(&index).unwrap(), std::fs::metadata(&index).unwrap().modified().unwrap());
        assert!(before == after, "the owner's index was rewritten by a read");
        assert!(!root.join(".git/index.lock").exists());
    }
}
