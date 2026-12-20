//! Git failures in plain words (the native owner of `gitPlainWords.ts`).
//!
//! Git's stderr is written for people who already know what happened. This
//! maps the measured shapes of Git's messages onto one sentence that names what
//! happened and what to do next, and keeps Git's own words as `detail`.
//! Pure: no I/O. Unknown messages pass through unchanged.

use regex::Regex;
use std::sync::OnceLock;

pub struct PlainWords {
    pub code: &'static str,
    pub message: String,
    pub detail: String,
}

const RULES: &[(&str, &str, &str)] = &[
    // ONLY Git's own lease refusal; its hints for an ordinary rejection can
    // mention --force-with-lease as advice.
    ("lease_stale", r"(?i)stale info", "The remote branch moved since Codevalanche last saw it, so the push was refused to protect that work. Pull or rebase onto the new commits, then push again."),
    ("remote_moved", r"(?i)fetch first|\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)|Updates were rejected because the remote contains work", "The remote branch has commits you do not have yet. Pull first, then push again."),
    ("authentication_failed", r"(?i)authentication failed|could not read username|permission denied \(publickey\)|(?:returned error:\s*|http(?:\s+error)?(?:\s+|:\s*)|^)\b403\b|\b403 forbidden\b|invalid username or (?:password|token)|terminal prompts disabled", "GitHub did not accept Codevalanche's credentials for this repository. Sign in to GitHub (gh auth login) and try again."),
    ("remote_unreachable", r"(?i)could not resolve host|failed to connect|connection (?:refused|timed out|reset)|network is unreachable|unable to access", "The remote could not be reached. Check your connection and try again."),
    ("remote_not_found", r"(?i)repository not found|does not appear to be a git repository|remote: not found", "The remote repository was not found. Check the remote URL and that you still have access."),
    ("no_upstream", r"(?i)no upstream|has no upstream branch|no tracking information|set-upstream", "This branch is not linked to a remote branch yet. Push with upstream tracking to publish it."),
    ("merge_conflict", r"(?i)conflict", "The pull produced merge conflicts. Resolve them in Changes, or ask the agent to resolve them."),
    ("not_fast_forward", r"(?i)not possible to fast-forward|non-fast-forward|diverging|divergent branches", "The local and remote branches have diverged, so a fast-forward pull is not possible. Commit or discard local changes, then merge or rebase the remote branch."),
    ("uncommitted_changes", r"(?i)local changes to the following files would be overwritten|please commit your changes or stash them|uncommitted changes", "Local changes would be overwritten. Commit, stage, or discard them first."),
    ("branch_exists", r"(?i)already exists", "A branch with that name already exists. Choose another name or switch to it."),
    ("branch_not_found", r"(?i)invalid reference|did not match any|not a valid|unknown revision|no such ref", "That branch was not found. Refresh the branch list and try again."),
    ("nothing_to_commit", r"(?i)nothing to commit|no changes added to commit", "There is nothing to commit."),
    ("protected_branch", r"(?i)protected branch|GH006", "The remote branch is protected, so it cannot be pushed to directly. Open a pull request instead."),
    ("timed_out", r"(?i)git_timeout_after|timed out", "Git did not finish in time. Check the connection to the remote and try again."),
];

fn compiled() -> &'static [(&'static str, Regex, &'static str)] {
    static CELL: OnceLock<Vec<(&'static str, Regex, &'static str)>> = OnceLock::new();
    CELL.get_or_init(|| {
        RULES
            .iter()
            .map(|(code, test, message)| (*code, Regex::new(test).unwrap(), *message))
            .collect()
    })
}

/// `describeCodevalancheGitFailure(text)` for a remote operation. A native
/// timeout (`timed_out`) is classified as the timed-out rule whatever its text.
pub fn describe(text: &str, timed_out: bool) -> PlainWords {
    let joined = text
        .replace('\r', "")
        .split('\n')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let detail = utf16_prefix(&joined, 2000);
    let rules = compiled();
    if timed_out {
        let (code, _, message) = rules.last().unwrap();
        return PlainWords {
            code,
            message: (*message).into(),
            detail,
        };
    }
    for (code, test, message) in rules {
        if test.is_match(text) {
            return PlainWords {
                code,
                message: (*message).into(),
                detail,
            };
        }
    }
    let message = if detail.is_empty() {
        "Git command failed.".to_string()
    } else {
        format!("Git reported: {}", utf16_prefix(&detail, 300))
    };
    PlainWords {
        code: "unknown",
        message,
        detail,
    }
}

/// JavaScript's `slice(0, n)`: counted in UTF-16 code units.
fn utf16_prefix(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

#[cfg(test)]
mod tests {
    use super::describe;

    #[test]
    fn a_commit_containing_403_is_not_a_login_failure() {
        let detail = "From origin b5ea40e..d954032 main -> origin/main\nfatal: Not possible to fast-forward, aborting.";
        assert_eq!(describe(detail, false).code, "not_fast_forward");
        let denied = "fatal: unable to access repository: The requested URL returned error: 403";
        assert_eq!(describe(denied, false).code, "authentication_failed");
    }

    #[test]
    fn measured_git_shapes_read_as_plain_words() {
        let stale = describe(
            "git push exited 1: error: failed to push\n!\trefs/heads/main:refs/heads/main\t[rejected] (stale info)",
            false,
        );
        assert_eq!(stale.code, "lease_stale");
        let moved = describe(
            "hint: Updates were rejected because the remote contains work that you do not have locally. hint: use --force-with-lease",
            false,
        );
        assert_eq!(moved.code, "remote_moved");
        assert_eq!(
            describe("fatal: Could not read Username for 'https://x'", false).code,
            "authentication_failed"
        );
        assert_eq!(
            describe(
                "fatal: 'nowhere' does not appear to be a git repository",
                false
            )
            .code,
            "remote_not_found"
        );
        assert_eq!(
            describe("fatal: Not possible to fast-forward, aborting.", false).code,
            "not_fast_forward"
        );
        assert_eq!(describe("anything", true).code, "timed_out");
        let unknown = describe("  weird\r\n  thing  ", false);
        assert_eq!(unknown.code, "unknown");
        assert_eq!(unknown.detail, "weird thing");
        assert_eq!(unknown.message, "Git reported: weird thing");
        assert_eq!(describe("", false).message, "Git command failed.");
    }
}
