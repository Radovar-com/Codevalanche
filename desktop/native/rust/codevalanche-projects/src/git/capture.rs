//! Bound Git process completion and configuration reads.
use super::{Command, Duration, Instant, Path, ProjectsError, ProjectsResult, ceiling_text, error, output};
use std::process::{Child, Output};
use std::thread::JoinHandle;

pub(super) fn finish(
    mut child: Child,
    out: JoinHandle<Vec<u8>>,
    err: JoinHandle<Vec<u8>>,
    args: &[&str],
    timeout: Duration,
    transport: bool,
    difference: bool,
) -> ProjectsResult<Vec<u8>> {
    let start = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait()? {
            break s;
        }
        // From the start, also for a transfer that goes on: the panel's fetch and
        // push hold the project, and every file save waits behind them.
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error("git_timed_out","Git did not finish inspecting this folder in time. Retry after the local Git operation has finished."));
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let stdout = out.join().unwrap_or_default();
    let stderr = err.join().unwrap_or_default();
    if stdout.len() > output::LIMIT {
        return Err(error(
            "git_inspection_failed",
            super::texts::OUTPUT_LIMIT_EXCEEDED,
        ));
    }
    if !status.success() && !(difference && status.code() == Some(1)) {
        let mut msg = String::from_utf8_lossy(&stderr).trim().to_string();
        if transport {
            // `push --porcelain` reports each refused ref on stdout only.
            let out = String::from_utf8_lossy(&stdout);
            if !out.trim().is_empty() {
                msg = format!("{msg}\n{}", out.trim());
            }
        }
        if msg.contains("dubious ownership") {
            return Err(error("git_dubious_ownership","Git does not trust this folder's ownership. Review it in your Git client before using Git here."));
        }
        return Err(ProjectsError::new(
            500,
            "git_command_failed",
            format!(
                "git {} exited {}: {msg}",
                args.first().unwrap_or(&""),
                status.code().unwrap_or(-1)
            ),
        ));
    }
    Ok(stdout)
}

pub(super) fn configure_read(cmd: &mut Command, root: &Path, pattern: &str, ceiling: Option<&Path>) {
    cmd.current_dir(root)
        .args(["config", "--includes", "--null", "--get-regexp", pattern]);
    for (k, _) in std::env::vars_os() {
        let name = k.to_string_lossy();
        if name.starts_with("GIT_")
            && ![
                "GIT_CONFIG_GLOBAL",
                "GIT_CONFIG_SYSTEM",
                "GIT_CONFIG_NOSYSTEM",
            ]
            .contains(&name.as_ref())
        {
            cmd.env_remove(k);
        }
    }
    if let Some(ceiling) = ceiling {
        cmd.env("GIT_CEILING_DIRECTORIES", ceiling_text(ceiling));
    }
}

pub(super) fn read_configuration(
    root: &Path,
    read: impl Fn(Option<&Path>) -> ProjectsResult<Output>,
) -> ProjectsResult<String> {
    let read_ok = |output: &std::process::Output| output.status.success() || output.status.code() == Some(1);
    let mut output = read(None)?;
    // Final gate (C-2): a folder that is not a repository, inside a directory
    // whose `.git` is broken (a deleted worktree's pointer), makes Git's
    // repository search fail although native `git init` works there. Read
    // again without searching above this folder, as native Git would see it;
    // a broken `.git` in the folder itself still fails as natively.
    if !read_ok(&output) && !root.join(".git").exists() {
        if let Some(parent) = root.canonicalize().ok().and_then(|r| r.parent().map(Path::to_path_buf)) {
            output = read(Some(&parent))?;
        }
    }
    if read_ok(&output) {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(error(
            "git_inspection_failed",
            super::texts::CONFIG_INSPECTION_FAILED,
        ))
    }
}
