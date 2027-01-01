use std::process::Command;

/// Git reaches an `http://` remote through a program of its own, `git-remote-http`, and a Git built
/// without curl has none: a fetch then ends before any connection. Said here in words, because the
/// tests that serve such a remote would only see that nobody came.
pub fn git_reaches_http_remotes() {
    let asked = Command::new("git")
        .args(["-c", "http.proxy=", "ls-remote", "http://127.0.0.1:1/none.git"])
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&asked.stderr);
    assert!(
        !said.contains("remote-http"),
        "the Git on PATH has no git-remote-http, so it opens no http remote; put a complete Git first: {said}"
    );
}
