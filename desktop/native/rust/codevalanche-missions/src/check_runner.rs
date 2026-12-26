//! n10 D1 (K6.4, D1.5): the app runs the check command itself.
//!
//! - In the folder it is given (the agent's checkout, or the project
//!   folder), hidden window, standard input closed.
//! - With the agents' environment (the host gives it, native rule of 15 Nov
//!   2026: the command has what an agent has, no more and no less), plus
//!   `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=Never`.
//! - Stopped at its time limit with every process it started, by the same
//!   means the merge stops a hook (`merge::stop_tree`, its own process group
//!   on Unix, the whole tree on Windows). Only the check's own processes:
//!   never an agent's.
//! - The whole output goes to a file; the last 8 KiB go in the evidence.
//!
//! No lock of any kind (native rule, B2-limita): checks run side by side, as
//! two commands of a CLI would, and an agent's start never waits on one.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// What the evidence keeps of the output (K6.4).
pub const TAIL_BYTES: usize = 8 * 1024;
mod other_runners;
mod test_summary;
/// The limit when the coordinator gives none (K6.4: 1,800 s).
pub const DEFAULT_TIMEOUT_SEC: u64 = 1_800;
/// What `recompute` reads of the standard output at most.
const STDOUT_KEEP: usize = 64 * 1024;

/// One run of a check command.
#[derive(Debug, Clone)]
pub struct CheckSpec {
    pub cwd: PathBuf,
    pub command: String,
    pub timeout: Duration,
    /// The whole environment (`None`: the app's own, inherited).
    pub env: Option<Vec<(String, String)>>,
    /// The file the whole output goes to.
    pub output_path: PathBuf,
}

/// How it went.
#[derive(Debug, Clone, PartialEq)]
pub struct CheckRun {
    /// `None` when stopped, timed out, or unable to start.
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    /// Only true if this runner actually observed and acted on a stop request.
    pub(crate) stopped: bool,
    /// Why it could not start.
    pub error: Option<String>,
    /// The last 8 KiB of the output: the standard output, then the standard
    /// error after it (two pipes; their interleaving is not kept).
    pub output_tail: String,
    /// The standard output alone (for `recompute`), at most 64 KiB.
    pub stdout: String,
    /// Parsed before truncating the transcript. None for other commands.
    pub tests: Option<serde_json::Value>,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    /// The shell it ran in (`git-bash`, `cmd`, `sh`; empty when it never ran).
    pub shell: &'static str,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// R4 (1.1.69.8): on Windows a check runs in Git Bash, the shell the
/// Coordinator's own CLI (Claude Code) runs its commands in, so `test`,
/// `grep` and `&&` mean what they mean when it tries them itself. Found as
/// Claude Code finds it: `CLAUDE_CODE_GIT_BASH_PATH`, then Git for Windows'
/// usual places. Without Git Bash, or for a check written for cmd.exe
/// ([`written_for_cmd`]), cmd.exe as before.
pub fn git_bash(var: impl Fn(&str) -> Option<String>, exists: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    let mut places: Vec<PathBuf> = vec![];
    if let Some(path) = var("CLAUDE_CODE_GIT_BASH_PATH").filter(|p| !p.trim().is_empty()) {
        places.push(PathBuf::from(path.trim()));
    }
    for (root, tail) in [("ProgramFiles", &["Git", "bin", "bash.exe"][..]), ("ProgramW6432", &["Git", "bin", "bash.exe"][..]), ("ProgramFiles(x86)", &["Git", "bin", "bash.exe"][..]), ("LOCALAPPDATA", &["Programs", "Git", "bin", "bash.exe"][..])] {
        if let Some(root) = var(root).filter(|r| !r.trim().is_empty()) {
            places.push(tail.iter().fold(PathBuf::from(root), |p, part| p.join(part)));
        }
    }
    places.into_iter().find(|p| exists(p))
}

/// `text` as one quoted argument on a Windows command line, read back
/// exactly by MSYS (Git Bash) as by the MSVC runtime: always in quotes, a
/// quote escaped, the backslashes just before a quote (or the closing one)
/// doubled, every other backslash kept as it is (`C:\dir\file`).
pub fn bash_argument(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    let mut slashes = 0usize;
    for c in text.chars() {
        match c {
            '\\' => slashes += 1,
            '"' => {
                out.extend(std::iter::repeat('\\').take(slashes * 2 + 1));
                out.push('"');
                slashes = 0;
                continue;
            }
            _ => {}
        }
        if c != '\\' {
            out.extend(std::iter::repeat('\\').take(slashes));
            slashes = 0;
            out.push(c);
        }
    }
    out.extend(std::iter::repeat('\\').take(slashes * 2));
    out.push('"');
    out
}

/// A check written for cmd.exe (as checks were run before Git Bash, up to
/// 1.1.69.8) still runs in cmd.exe: `%NAME%` of a variable the check has
/// (`has_var`: its environment, the two this runner sets, cmd's own `%CD%`,
/// `%ERRORLEVEL%`...), a `.cmd`/`.bat` started as the command (first word of
/// a part), `call`, or cmd's own forms (`exit /b`, `echo.`, `> nul`,
/// `if exist`, `for /`, `set /a`, `start /b`). Anything else runs in Git
/// Bash, the Coordinator's own shell: `date +%Y-%m-%dT%H:%M`,
/// `test -f gradlew.bat`, `make |& tail`, a background `&`.
pub fn written_for_cmd(command: &str, has_var: impl Fn(&str) -> bool) -> bool {
    let lower = command.to_ascii_lowercase();
    // %NAME%: a variable this check really has.
    // Written in capitals only, so git's `%cd%x09` (committer date) stays bash's.
    const RUNNER: &[&str] = &["GIT_TERMINAL_PROMPT", "GCM_INTERACTIVE", "CD", "DATE", "TIME", "ERRORLEVEL", "RANDOM", "CMDCMDLINE", "CMDEXTVERSION"];
    let marks: Vec<usize> = command.char_indices().filter(|(_, c)| *c == '%').map(|(i, _)| i).collect();
    for pair in marks.windows(2) {
        let name = &command[pair[0] + 1..pair[1]];
        let is_name = name.len() >= 2 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !name.starts_with(|c: char| c.is_ascii_digit());
        if is_name && (RUNNER.contains(&name) || has_var(name)) {
            return true;
        }
    }
    let forms = ["exit /b", "echo.", ">nul", "> nul", "if exist ", "if not exist ", "for /", "set /a", "set /p", "start /b", "start \"\""];
    if forms.iter().any(|f| lower.contains(f)) {
        return true;
    }
    // The first word of each part (split on `&`, `|`, `;`, `(` outside quotes).
    let (mut single, mut double, mut part) = (false, false, String::new());
    let mut parts = vec![];
    for c in lower.chars() {
        match c {
            '\'' if !double => single = !single,
            '"' if !single => double = !double,
            '&' | '|' | ';' | '(' | '\n' if !single && !double => {
                parts.push(std::mem::take(&mut part));
                continue;
            }
            _ => {}
        }
        part.push(c);
    }
    parts.push(part);
    parts.iter().filter_map(|p| first_word(p)).any(|w| w == "call" || w.ends_with(".cmd") || w.ends_with(".bat"))
}

/// The first word of a command part, its quotes taken off.
fn first_word(part: &str) -> Option<String> {
    let part = part.trim_start();
    let token = match part.strip_prefix('"') {
        Some(rest) => rest.split('"').next()?.to_owned(),
        None => match part.strip_prefix('\'') {
            Some(rest) => rest.split('\'').next()?.to_owned(),
            None => part.split_whitespace().next()?.to_owned(),
        },
    };
    (!token.is_empty()).then_some(token)
}

/// R4 (1.1.69.8): the check's own command was not found by its shell (the
/// Coordinator's mistake, not the agent's work): sh/bash 127, cmd 9009, or
/// the shell's own "not found" words.
pub fn command_not_found(exit_code: Option<i32>, output: &str) -> bool {
    matches!(exit_code, Some(127) | Some(9009))
        || (exit_code.is_some_and(|c| c != 0)
            && (output.contains("is not recognized as an internal or external command") || output.contains(": command not found")))
}

/// A runner that has no such script or target: `npm run tets` ran nothing, so
/// it says nothing about the work.
pub fn script_not_found(output: &str) -> bool {
    // The program started and could not open the script it was given.
    if output.contains("can't open file '") && output.contains("[Errno 2]") || output.contains("code: 'MODULE_NOT_FOUND'") && output.contains("requireStack: []") {
        return true;
    }
    output.lines().map(str::trim_start).any(|line| ["npm error Missing script:", "npm ERR! Missing script:", "npm ERR! missing script:",
        "ERR_PNPM_NO_SCRIPT", "error: no such command:", "error: Script not found"].iter().any(|said| line.starts_with(said)))
}

/// The last `max` bytes of `bytes`, cut on a character boundary.
pub fn tail(bytes: &[u8], max: usize) -> String {
    let start = bytes.len().saturating_sub(max);
    let text = String::from_utf8_lossy(&bytes[start..]).into_owned();
    if start == 0 {
        return text;
    }
    // A cut inside a character shows as U+FFFD at the start: drop it.
    text.trim_start_matches('\u{FFFD}').to_owned()
}

/// Runs `spec` to its end or its limit. Never panics.
pub fn run(spec: &CheckSpec) -> CheckRun {
    run_until(spec, || false)
}

pub(crate) fn run_until(spec: &CheckSpec, cancelled: impl Fn() -> bool) -> CheckRun {
    let started_at_ms = now_ms();
    let failed = |error: String| CheckRun {
        exit_code: None,
        timed_out: false,
        stopped: false,
        error: Some(error),
        output_tail: String::new(),
        stdout: String::new(),
        tests: None,
        started_at_ms,
        ended_at_ms: now_ms(),
        shell: "",
    };
    let before_start = || CheckRun { stopped: true, ..failed("Stopped before launch.".to_owned()) };
    if cancelled() { return before_start(); }
    if let Some(dir) = spec.output_path.parent() {
        if let Err(error) = std::fs::create_dir_all(dir) {
            return failed(format!("The output folder could not be made: {error}"));
        }
    }
    #[cfg(windows)]
    let (mut command, shell_name) = {
        use std::os::windows::process::CommandExt;
        let var = |name: &str| match spec.env.as_deref() {
            Some(env) => env.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone()),
            None => std::env::var(name).ok(),
        };
        let bash = git_bash(&var, |path| path.is_file())
            .filter(|_| !written_for_cmd(&spec.command, |name| var(name).is_some()));
        if let Some(bash) = bash {
            let mut command = Command::new(bash);
            // Preserve the quoting understood by the MSYS argument parser.
            command.raw_arg("-c").raw_arg(bash_argument(&spec.command));
            (command, "git-bash")
        } else {
            let mut command = match codevalanche_process_supervisor::windows_process::windows_command_prompt() {
                Ok(command) => command,
                Err(error) => return failed(format!("The command could not start: {error}")),
            };
            command.raw_arg(format!("/D /S /C \"{}\"", spec.command));
            (command, "cmd")
        }
    };
    #[cfg(not(windows))]
    let (mut command, shell_name) = {
        let mut command = Command::new("sh");
        command.args(["-c", &spec.command]);
        (command, "sh")
    };
    command.current_dir(&spec.cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(env) = &spec.env {
        command.env_clear().envs(env.iter().map(|(k, v)| (k, v)));
    }
    command.env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "Never");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0); // its processes are stopped with it
    }
    if cancelled() { return before_start(); }
    #[cfg(windows)]
    let launched = codevalanche_process_supervisor::windows_process::spawn_hidden(&mut command);
    #[cfg(not(windows))]
    let launched = command.spawn();
    let mut child = match launched {
        Ok(child) => child,
        Err(error) => return failed(format!("The command could not start: {error}")),
    };
    let stdout = crate::merge::drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>));
    let stderr = crate::merge::drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>));
    let begun = Instant::now();
    let mut stopped = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if begun.elapsed() >= spec.timeout => {
                crate::merge::stop_tree(&mut child);
                break None;
            }
            Ok(None) if cancelled() => {
                stopped = true;
                crate::merge::stop_tree(&mut child);
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(error) => return failed(error.to_string()),
        }
    };
    // A process that left the group may keep the pipes open: wait a little.
    let until = Some(Instant::now() + Duration::from_secs(2));
    let (out, err) = (stdout.wait(until), stderr.wait(until));
    let mut whole = out.clone();
    if !err.is_empty() {
        if !whole.is_empty() && !whole.ends_with(b"\n") {
            whole.push(b'\n');
        }
        whole.extend_from_slice(&err);
    }
    let written = codevalanche_fs_journal::atomic::write_scratch_file(&spec.output_path, &whole);
    CheckRun {
        exit_code: status.and_then(|s| s.code()),
        timed_out: status.is_none() && !stopped,
        stopped,
        error: written.err().map(|e| format!("The output could not be saved: {e}")),
        output_tail: tail(&whole, TAIL_BYTES),
        stdout: tail(&out, STDOUT_KEEP),
        tests: test_summary::summaries(&whole),
        started_at_ms,
        ended_at_ms: now_ms(),
        shell: shell_name,
    }
}

/// A file name for one run's output under `dir`, its own even for two runs
/// of one agent started in the same millisecond (checks run side by side).
pub fn output_file(dir: &Path, workspace_id: &str, agent_id: &str, at_ms: i64) -> PathBuf {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let safe = |s: &str| s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect::<String>();
    dir.join(format!("{}-{}-{at_ms}-{}-{seq}.log", safe(workspace_id), safe(agent_id), std::process::id()))
}

#[cfg(test)]
mod tests {
    #[test]
    fn two_checks_of_one_agent_in_one_millisecond_write_two_files() {
        // RV3 runda 3: checks run side by side now, so the same agent and
        // the same millisecond must still give each run its own output file.
        let dir = std::path::Path::new("out");
        assert_ne!(super::output_file(dir, "w", "a", 1), super::output_file(dir, "w", "a", 1));
    }

    use super::*;

    #[test]
    fn the_tail_is_the_last_bytes_on_a_character_boundary() {
        let text = "ă".repeat(10);
        let cut = tail(text.as_bytes(), 5);
        assert!(text.ends_with(&cut) && !cut.contains('\u{FFFD}'), "{cut}");
        assert_eq!(tail(b"short", 100), "short");
    }
}
