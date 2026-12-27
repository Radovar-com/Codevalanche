use super::{run, run_with_timeout};
use serde_json::{json, Value};
use std::{path::Path, time::Duration};

fn allowed_github_remote(raw: &str) -> bool {
    let Some(path) = raw
        .trim_end_matches(['\r', '\n'])
        .strip_prefix("https://github.com/")
    else {
        return false;
    };
    let path = path.strip_suffix('/').unwrap_or(path);
    let Some((owner, name)) = path.split_once('/') else {
        return false;
    };
    [owner, name].iter().all(|s| {
        !matches!(*s, "" | "." | "..")
            && s.len() <= 100
            && s.bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || b"-_.".contains(&ch))
    })
}

/// A fetch of branches and of nothing else: no tag, no repository inside, and
/// none of the places the project's own settings would write to.
pub(super) const BRANCHES: [&str; 6] = ["fetch", "--refmap=", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--"];

/// The remote's branches into `refs/remotes`, for a caller nobody clicked for.
/// The rules are those of the Fetch button: no program the project names.
pub fn fetch_branches(root: &Path, remote: &str, timeout: Duration) -> crate::ProjectsResult<()> {
    let into = format!("+refs/heads/*:refs/remotes/{remote}/*");
    let args = BRANCHES.into_iter().chain([remote, into.as_str()]).collect::<Vec<_>>();
    run_with_timeout(root, &args, timeout).map(drop)
}

pub(super) fn github_manager_for_remote(
    root: &Path,
    args: &[&str],
    timeout: Duration,
    locate: impl FnOnce() -> Option<&'static str>,
) -> Option<(&'static str, String)> {
    let (remote, push) = match args {
        ["fetch", remote] | ["fetch", "--", remote, _] => (*remote, false),
        [before @ .., remote, _] if before == BRANCHES => (*remote, false),
        ["push", "--porcelain", .., remote, _] => (*remote, true),
        _ => return None,
    };
    if remote.starts_with('-') || remote.is_empty() || timeout.is_zero() {
        return None;
    }
    let manager = locate()?;
    let mut query = vec!["remote", "get-url", "--all"];
    if push {
        query.push("--push");
    }
    query.push(remote);
    let addresses = run_with_timeout(root, &query, timeout.min(Duration::from_secs(5))).ok()?;
    if !allowed_github_remote(&addresses) {
        return None;
    }
    // With certificates of its own a project can stand in for GitHub.
    let own = super::execute(
        root,
        &["config", "--includes", "--null", "--name-only", "--get-regexp", r"^http\.(.*\.)?sslca(info|path)$"],
        None,
        true,
    );
    own.is_ok_and(|names| names.is_empty())
        .then(|| (manager, addresses.trim_end_matches(['\r', '\n']).to_owned()))
}

/// The connection that carries the login. The setting for the longest address
/// wins, so the exact one is named too, after whatever the project says.
pub(super) fn connection(address: &str) -> [String; 4] {
    let of = |address: &str, setting: &str| format!("http.{address}.{setting}");
    [
        of("https://github.com/", "followRedirects=false"),
        of("https://github.com/", "sslVerify=true"),
        of(address, "followRedirects=false"),
        of(address, "sslVerify=true"),
    ]
}

pub(super) fn read_repository_remote(root: &Path) -> Value {
    let Ok(raw) = run(root, &["remote", "-v"]) else {
        return Value::Null;
    };
    if let Some(name) = raw.lines().find_map(display_name) {
        return json!({"nameWithOwner":name,"url":format!("https://github.com/{name}")});
    }
    Value::Null
}

// For display only. Credential eligibility is deliberately narrower.
fn display_name(line: &str) -> Option<&str> {
    let mut fields = line.split_whitespace();
    fields.next()?;
    let address = fields.next()?;
    if fields.next()? != "(fetch)" || fields.next().is_some() {
        return None;
    }
    let path = if let Some(https) = address.strip_prefix("https://github.com/") {
        https.strip_suffix('/').unwrap_or(https)
    } else {
        address.strip_prefix("git@github.com:")?
    };
    let (owner, repo) = path.split_once('/')?;
    if owner.is_empty() || repo.is_empty() || repo.contains('/') {
        return None;
    }
    Some(if repo == ".git" {
        path
    } else {
        path.strip_suffix(".git").unwrap_or(path)
    })
}

#[cfg(test)]
mod adapter_refusal_tests {
    use super::*;

    #[test]
    fn connections_manager_is_bound_to_single_canonical_github_https_remote() {
        let eligible = |address: &str| allowed_github_remote(address);
        assert!(eligible("https://github.com/team/app.git\n"));
        assert!(eligible("https://github.com/team/name-2/"));
        for address in [
            "https://github.com.other/team/app",
            "https://other@github.com/org/name",
            "http://github.com/team/app",
            "git@github.com:team/app",
            "https://github.com/a/../b",
            "https://github.com/a/b#hash",
            "https://github.com/a/b\nhttps://github.com/a/c",
            "file:///tmp/other",
        ] {
            assert!(!eligible(address), "{address}");
        }
    }
}

#[test]
fn only_live_remote_operations_need_a_manager_lookup() {
    let active = Duration::from_secs(5);
    let commands: &[(&[&str], Duration, bool)] = &[
        (&["status", "--porcelain"], active, false),
        (&["rev-parse", "--show-toplevel", "HEAD"], active, false),
        (&["diff", "--cached"], active, false),
        (&["remote", "get-url", "--all", "origin"], active, false),
        (&["pull", "--ff-only", "--", "", "main"], active, false),
        (&["fetch", "--all"], active, false),
        (&["fetch", "origin"], Duration::ZERO, false),
        (&["fetch", "origin"], active, true),
        (&["fetch", "--", "origin", "main"], active, true),
        (&["fetch", "--refmap=", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", "origin", "+refs/heads/*:refs/remotes/origin/*"], active, true),
        (
            &["push", "--porcelain", "--", "origin", "main"],
            active,
            true,
        ),
    ];
    let mut actual = Vec::new();
    for &(args, timeout, _) in commands {
        let mut called = false;
        let manager = github_manager_for_remote(Path::new(""), args, timeout, || {
            called = true;
            None
        });
        assert!(manager.is_none());
        actual.push(called);
    }
    assert_eq!(actual, commands.iter().map(|c| c.2).collect::<Vec<_>>());
}

#[test]
fn the_login_goes_only_over_a_checked_connection() {
    use super::private_tests::{git, plain, project};
    let dir = project();
    let root = dir.path().join("work");
    let address = "https://github.com/team/app.git";
    git(&root, &["remote", "add", "origin", address]);
    let login = || github_manager_for_remote(&root, &["fetch", "origin"], Duration::from_secs(5), || Some("manager"));
    git(&root, &["config", "http.postBuffer", "1000000"]);
    for (setting, own, wanted) in [("sslVerify", "false", "true"), ("followRedirects", "true", "false")] {
        for place in ["http".to_owned(), "http.https://github.com/".into(), format!("http.{address}"), format!("http.{address}/")] {
            git(&root, &["config", &format!("{place}.{setting}"), own]);
        }
        let ask = |settings: &[String]| {
            let mut args = settings.iter().flat_map(|s| ["-c", s.as_str()]).collect::<Vec<_>>();
            let name = format!("http.{setting}");
            args.extend(["config", "--get-urlmatch", &name, address]);
            String::from_utf8(plain(&root, &args).stdout).unwrap().trim().to_owned()
        };
        assert_eq!(ask(&connection(address)), wanted);
        assert_eq!(ask(&connection(address)[..2]), own, "the exact address changes nothing");
    }
    assert_eq!(login(), Some(("manager", address.to_owned())));
    git(&root, &["config", &format!("http.{address}.sslCAInfo"), "own.pem"]);
    assert_eq!(login(), None);
}

#[test]
fn repository_display_accepts_fetch_lines_only_and_keeps_nonempty_names() {
    for (line, name) in [
        (
            "upstream git@github.com:team/item.git (fetch)",
            Some("team/item"),
        ),
        (
            "a\thttps://github.com/șir/item.git/ (fetch)\r",
            Some("șir/item"),
        ),
        (
            "a https://github.com/owner/.git (fetch)",
            Some("owner/.git"),
        ),
        (
            "a https://github.com/owner/a.git.git (fetch)",
            Some("owner/a.git"),
        ),
        ("a https://github.com/owner/a/b (fetch)", None),
        ("a git@github.com:owner/a/ (fetch)", None),
        ("a https://github.com/owner/a (push)", None),
        ("a https://github.com/owner/a (fetch) extra", None),
        ("a https://github.com.other/owner/a (fetch)", None),
    ] {
        assert_eq!(display_name(line), name, "{line}");
    }
}
