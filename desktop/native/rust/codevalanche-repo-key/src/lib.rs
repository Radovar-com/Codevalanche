//! `repoKey`: which PCs have the same project.
//!
//! The key is the SHA-256 (lower-case hex) of a fixed label and the
//! project's normalised `origin` remote URL: `host/path`, the host in lower
//! case, without scheme, user, password, port, a trailing `/` or `.git`. So
//! `https://github.com/Owner/Repo.git`, `git@github.com:Owner/Repo` and
//! `ssh://git@github.com:22/Owner/Repo/` give one key on every PC.
//!
//! It names no path, user or credential: only a one-way hash of a public
//! remote. A project without an `origin`, or whose origin is a local path,
//! has no key (it cannot be the "same project" on another PC).
//!
//! The remote is read from the repository's own config file, never by
//! running git: a linked worktree (`.git` file → `gitdir:` → `commondir`)
//! reads its main repository's config.
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// Bumped only if the normalisation changes (old and new keys never match).
pub const REPO_KEY_LABEL: &str = "codevalanche-repo-key/v1\n";
/// A config file larger than this is not read.
const MAX_CONFIG_BYTES: u64 = 256 * 1024;

/// `host/path` for a remote URL another PC can reach; `None` for a local path
/// or something that is not a remote URL.
pub fn normalize_remote_url(raw: &str) -> Option<String> {
    let url = raw.trim();
    if url.is_empty() || url.chars().any(char::is_control) || url.contains(char::is_whitespace) {
        return None;
    }
    let (host_part, path) = if let Some((scheme, rest)) = url.split_once("://") {
        let scheme = scheme.to_ascii_lowercase();
        if !matches!(scheme.as_str(), "https" | "http" | "ssh" | "git" | "git+ssh" | "ssh+git") {
            return None;
        }
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let host = authority.rsplit('@').next().unwrap_or(authority);
        // `ssh://git@host:22/path`: the port is not part of the project's name.
        let host = match host.rsplit_once(':') {
            Some((name, port)) if !name.ends_with(']') && port.bytes().all(|b| b.is_ascii_digit()) => name,
            Some((name, port)) if name.ends_with(']') && port.bytes().all(|b| b.is_ascii_digit()) => name,
            _ => host,
        };
        (host.to_owned(), path.to_owned())
    } else {
        // scp-like `[user@]host:path`; a Windows drive (`C:\`, `C:/`) is local.
        let (before, path) = url.split_once(':')?;
        if before.contains('/') || before.contains('\\') || before.len() <= 1 || path.starts_with('\\') {
            return None;
        }
        let host = before.rsplit('@').next().unwrap_or(before);
        (host.to_owned(), path.to_owned())
    };
    let host = host_part.trim_matches(['[', ']']).to_ascii_lowercase();
    if host.is_empty() || !host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'_')) {
        return None;
    }
    let mut path = path.trim_matches('/').trim_start_matches('~').trim_matches('/').to_owned();
    while let Some(stripped) = path.strip_suffix('/') {
        path = stripped.to_owned();
    }
    if let Some(stripped) = path.strip_suffix(".git") {
        path = stripped.trim_end_matches('/').to_owned();
    }
    if path.is_empty() || path.contains('\\') || path.split('/').any(|segment| segment.is_empty() || segment == "..") {
        return None;
    }
    Some(format!("{host}/{path}"))
}

/// The key for a remote URL, or `None` when it is not a shareable remote.
pub fn repo_key_for_remote(raw: &str) -> Option<String> {
    let normalized = normalize_remote_url(raw)?;
    let digest = Sha256::digest(format!("{REPO_KEY_LABEL}{normalized}").as_bytes());
    Some(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Is `value` a key's shape (64 lower-case hex)?
pub fn is_repo_key(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn read_small(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_CONFIG_BYTES {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

/// The repository's common git directory for a project folder.
fn git_common_dir(root: &Path) -> Option<PathBuf> {
    let dot_git = root.join(".git");
    let metadata = std::fs::metadata(&dot_git).ok()?;
    let git_dir = if metadata.is_dir() {
        dot_git
    } else {
        let text = read_small(&dot_git)?;
        let target = text.lines().find_map(|line| line.trim().strip_prefix("gitdir:"))?.trim();
        let target = Path::new(target);
        if target.is_absolute() { target.to_path_buf() } else { root.join(target) }
    };
    match read_small(&git_dir.join("commondir")) {
        Some(common) => {
            let common = Path::new(common.trim());
            Some(if common.is_absolute() { common.to_path_buf() } else { git_dir.join(common) })
        }
        None => Some(git_dir),
    }
}

/// The `url` of `[remote "origin"]` in a git config text (the first one).
pub fn origin_url_in_config(config: &str) -> Option<String> {
    let mut in_origin = false;
    for line in config.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            let section: String = line.chars().filter(|c| !c.is_whitespace()).collect();
            in_origin = section.eq_ignore_ascii_case("[remote\"origin\"]");
            continue;
        }
        if !in_origin || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        let Some((name, value)) = line.split_once('=') else { continue };
        if name.trim().eq_ignore_ascii_case("url") {
            let value = value.trim().trim_matches('"').to_owned();
            return (!value.is_empty()).then_some(value);
        }
    }
    None
}

/// The key of the project at `root`, or `None` (no repository, no origin,
/// a local origin, or an unreadable config).
pub fn repo_key(root: &Path) -> Option<String> {
    let config = read_small(&git_common_dir(root)?.join("config"))?;
    repo_key_for_remote(&origin_url_in_config(&config)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_project_has_one_key_whatever_the_remote_spelling() {
        let expected = normalize_remote_url("https://github.com/Owner/Repo.git").unwrap();
        assert_eq!(expected, "github.com/Owner/Repo");
        for spelling in [
            "https://github.com/Owner/Repo",
            "https://user:token@GitHub.com/Owner/Repo.git",
            "http://github.com/Owner/Repo/",
            "git@github.com:Owner/Repo.git",
            "github.com:Owner/Repo",
            "ssh://git@github.com/Owner/Repo",
            "ssh://git@github.com:22/Owner/Repo.git/",
            "git://github.com/Owner/Repo",
            "  https://github.com/Owner/Repo.git  ",
        ] {
            assert_eq!(normalize_remote_url(spelling).as_deref(), Some(expected.as_str()), "{spelling}");
            assert_eq!(repo_key_for_remote(spelling), repo_key_for_remote("https://github.com/Owner/Repo.git"));
        }
        assert_ne!(repo_key_for_remote("https://github.com/Owner/Other"), repo_key_for_remote("https://github.com/Owner/Repo"));
    }

    #[test]
    fn a_local_or_odd_origin_has_no_key_and_a_key_leaks_nothing() {
        for local in ["C:\\work\\repo", "C:/work/repo", "/home/me/repo", "../repo", "file:///home/me/repo", "", "https://", "https://host/", "https://host/../x", "ftp://host/repo"] {
            assert_eq!(repo_key_for_remote(local), None, "{local}");
        }
        let key = repo_key_for_remote("https://user:secret@example.com/team/project.git").unwrap();
        assert!(is_repo_key(&key));
        assert!(!key.contains("secret") && !key.contains("example"));
    }

    #[test]
    fn the_origin_comes_from_the_config_file_also_for_a_linked_worktree() {
        let main = tempfile::tempdir().unwrap();
        let git = main.path().join(".git");
        std::fs::create_dir_all(git.join("worktrees").join("feature")).unwrap();
        std::fs::write(
            git.join("config"),
            "[core]\n\tbare = false\n[remote \"upstream\"]\n\turl = https://example.com/other/thing\n[remote \"origin\"]\n\turl = git@example.com:team/project.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n",
        )
        .unwrap();
        let expected = repo_key_for_remote("https://example.com/team/project");
        assert_eq!(repo_key(main.path()), expected);

        let linked = tempfile::tempdir().unwrap();
        let worktree_git = git.join("worktrees").join("feature");
        std::fs::write(worktree_git.join("commondir"), "../..\n").unwrap();
        std::fs::write(linked.path().join(".git"), format!("gitdir: {}\n", worktree_git.display())).unwrap();
        assert_eq!(repo_key(linked.path()), expected, "a linked worktree is the same project");

        let plain = tempfile::tempdir().unwrap();
        assert_eq!(repo_key(plain.path()), None, "no repository, no key");
        std::fs::create_dir_all(plain.path().join(".git")).unwrap();
        std::fs::write(plain.path().join(".git").join("config"), "[core]\n\tbare = false\n").unwrap();
        assert_eq!(repo_key(plain.path()), None, "no origin, no key");
    }
}
