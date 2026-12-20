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

pub(super) fn github_manager_for_remote(
    root: &Path,
    args: &[&str],
    timeout: Duration,
    locate: impl FnOnce() -> Option<&'static str>,
) -> Option<&'static str> {
    let (remote, push) = match args {
        ["fetch", remote] => (*remote, false),
        ["pull", "--ff-only", "--", remote, _] => (*remote, false),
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
    allowed_github_remote(&addresses).then_some(manager)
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
        (&["pull", "--ff-only", "--", "origin", "main"], active, true),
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
