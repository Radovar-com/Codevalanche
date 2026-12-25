//! Trust exactly our session hook before dispatching any Full-mode prompt.
use super::codex::{CodexHandoff, CodexRun, ThreadAction};
#[cfg(windows)]
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_agent_process::codex_delete_guard::{ADDED_FOLDER, ARGUMENT, COMMAND_FOLDER, REFUSAL};
#[cfg(not(windows))]
use codevalanche_agent_process::codex_delete_guard::{REASON, REFUSED};
use codevalanche_codex_adapter::Session;
use codevalanche_process_supervisor::{bounded_exchange::run_with_input, bounded_probe::ProbeError};
use codevalanche_process_supervisor::SystemTool;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
    time::{Duration, Instant},
};

/// The tools that can delete: the shell, and a patch with `Delete File` or `Move to`.
const CLASS: &str = "^(Bash|apply_patch)$";
/// Codex runs the command when its hook overruns this limit, so a busy PC must
/// wait for the answer, never outlast it. Stop interrupts the turn at any time.
const TIMEOUT: u64 = 600;
/// How long a launch waits for the guard to prove itself.
const PROOF: Duration = Duration::from_secs(60);
/// A kept CLI answers a hand-over within the run owner's 6 s.
const HANDOVER_PROOF: Duration = Duration::from_secs(5);
const KEY: &str = if cfg!(windows) { r"C:\<session-flags>\config.toml:pre_tool_use:0:0" } else { "/<session-flags>/config.toml:pre_tool_use:0:0" };
const UNAVAILABLE: &str = "codex_delete_guard_unavailable";
/// The guard did not answer in time: nothing was started, and it may answer later.
const BUSY: &str = "codex_delete_guard_busy";

pub(super) fn workspace(config: &CodexRun) -> Result<Option<&str>, String> {
    let thread = match &config.thread {
        ThreadAction::Start(params) | ThreadAction::Resume(params) | ThreadAction::Fork(params) => {
            params
        }
    };
    let full = |params: &Value| params["permissions"] == ":danger-full-access";
    let fresh = config.startup.fresh_on_missing.as_ref();
    let requires_guard = full(&config.turn) || full(thread) || fresh.is_some_and(|fresh| full(&fresh.params));
    if !requires_guard {
        return Ok(None);
    }
    // `/compact` has no turn parameters: its folder is the thread's.
    config.turn["cwd"].as_str().or_else(|| thread["cwd"].as_str())
        .filter(|cwd| Path::new(cwd).is_absolute())
        .map(Some)
        .ok_or_else(|| UNAVAILABLE.into())
}

fn declaration(helper: &Path, workspace: &str, added: &[PathBuf]) -> Result<(String, String), String> {
    let path = helper.to_str().filter(|_| helper.is_absolute()).ok_or(UNAVAILABLE)?;
    if !helper.is_file() {
        return Err(UNAVAILABLE.into());
    }
    let command = hook_command(path, workspace, added);
    // Codex hashes canonical JSON of the normalized TOML handler. `onFailure`
    // makes it refuse the command when the hook itself dies or overruns. One
    // older than 0.174 leaves the field out of the hash: its hook stays
    // untrusted and `verify` refuses the run, whatever version was expected.
    let canonical = format!(
        r#"{{"event_name":"pre_tool_use","hooks":[{{"async":false,"command":{},"onFailure":"block","timeout":{TIMEOUT},"type":"command"}}],"matcher":{}}}"#,
        json!(command), json!(CLASS),
    );
    let hash = format!("sha256:{:x}", Sha256::digest(canonical.as_bytes()));
    Ok((command, hash))
}

/// Codex runs it in the person's own shell (bash, zsh or sh), so it is plain
/// words, which all of them read alike. The guard answers by how it ends, and
/// `onFailure` refuses for one that does not start or dies.
#[cfg(not(windows))]
fn hook_command(path: &str, workspace: &str, added: &[PathBuf]) -> String {
    let quoted = |word: &str| format!("'{}'", word.replace('\'', r"'\''"));
    // One that cannot be written here stays outside: its deletes are refused.
    let added: String = added.iter().filter(|added| added.is_absolute()).filter_map(|added| added.to_str())
        .map(|added| format!(" {ADDED_FOLDER} {}", quoted(added))).collect();
    format!("{} {ARGUMENT} {} {COMMAND_FOLDER}{added}", quoted(path), quoted(workspace))
}

#[cfg(windows)]
fn hook_command(path: &str, workspace: &str, added: &[PathBuf]) -> String {
    let path = path.replace('\'', "''");
    let quoted = |folder: &str| format!("\"{folder}{}\"", "\\".repeat(folder.chars().rev().take_while(|&ch| ch == '\\').count()));
    // One that cannot be written here stays outside: its deletes are refused.
    let added: String = added.iter().filter(|added| added.is_absolute()).filter_map(|added| added.to_str()).filter(|added| !added.contains(['"', '\n', '\r']))
        .map(|added| format!(" {ADDED_FOLDER} {}", quoted(added))).collect();
    let args = format!("{ARGUMENT} {} {COMMAND_FOLDER}{added}", quoted(workspace)).replace('\'', "''");
    // The hook's PowerShell consumes native stdin unless it is redirected
    // explicitly. Keep the tool payload off command lines and out of env.
    format!(
        concat!(
            "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $process=$null; try {{ ",
            "$encoding=[Text.UTF8Encoding]::new($false); [Console]::InputEncoding=$encoding; ",
            "$bytes=$encoding.GetBytes([Console]::In.ReadToEnd()); ",
            "$info=[Diagnostics.ProcessStartInfo]::new(); $info.FileName='{0}'; $info.Arguments='{1}'; ",
            "$info.UseShellExecute=$false; $info.CreateNoWindow=$true; ",
            "$info.RedirectStandardInput=$true; $info.RedirectStandardOutput=$true; ",
            "$process=[Diagnostics.Process]::Start($info); ",
            "$process.StandardInput.BaseStream.Write($bytes,0,$bytes.Length); ",
            "$process.StandardInput.Close(); $output=$process.StandardOutput.ReadToEnd(); ",
            "$process.WaitForExit(); if ($process.ExitCode -ne 0) {{ throw '{UNAVAILABLE}' }}; ",
            // Codex reads an answer it does not know as leave to run the command.
            "$output=$output.Trim(); if ($output -cne '' -and $output -cne '{REFUSAL}') {{ throw '{UNAVAILABLE}' }}; ",
            "[Console]::Out.Write($output) }} catch {{ [Console]::Out.Write('{REFUSAL}') }} ",
            "finally {{ if ($null -ne $process) {{ $process.Dispose() }} }}"
        ),
        path, args, UNAVAILABLE = UNAVAILABLE, REFUSAL = REFUSAL,
    )
}

/// The guards that proved themselves, by command and the helper file they ran.
/// A busy PC is not asked for the same proof before every turn.
static PROVEN: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

fn proven(command: &str, helper: &Path, workspace: &str, wait: Duration, stop: &AtomicBool) -> Result<(), String> {
    let file = std::fs::metadata(helper).map_err(|_| UNAVAILABLE)?;
    let key = format!("{}|{:?}|{command}", file.len(), file.modified().ok());
    if PROVEN.lock().unwrap_or_else(|p| p.into_inner()).contains(&key) {
        return Ok(());
    }
    verify_execution(command, workspace, wait, stop)?;
    let mut proven = PROVEN.lock().unwrap_or_else(|p| p.into_inner());
    if proven.len() >= 64 {
        proven.clear();
    }
    proven.insert(key);
    Ok(())
}

/// A guard that could not prove itself is asked once more before the turn
/// fails; Stop asks nothing more.
fn once_more(stop: &AtomicBool, mut prove: impl FnMut() -> Result<(), String>) -> Result<(), String> {
    match prove() {
        Err(_) if !stop.load(Ordering::Acquire) => prove(),
        other => other,
    }
}

fn verify_execution(command: &str, workspace: &str, wait: Duration, stop: &AtomicBool) -> Result<(), String> {
    // The helper evaluates this payload as text. Neither probe executes a tool.
    let allow = json!({
        "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_use_id": "guard_probe",
        "cwd": workspace, "tool_input": {"command": "Write-Output codevalanche_guard_probe"}
    }).to_string();
    let deadline = Instant::now() + wait;
    for (input, expected) in [(allow.as_bytes(), ""), (b"{}", REFUSAL)] {
        if answer(command, workspace, input, deadline, stop)?.trim() != expected {
            return Err(UNAVAILABLE.into());
        }
    }
    Ok(())
}

/// What the hook command answers Codex for one payload.
#[cfg(not(windows))]
fn answer(command: &str, workspace: &str, input: &[u8], deadline: Instant, stop: &AtomicBool) -> Result<String, String> {
    let mut probe = SystemTool::PosixShell.command().map_err(|_| UNAVAILABLE)?;
    probe.current_dir(workspace).env_clear().args(["-c", command]);
    let remaining = deadline.saturating_duration_since(Instant::now());
    let output = run_with_input(&mut probe, input, remaining, 4096, stop)
        .map_err(|error| if matches!(error, ProbeError::TimedOut) { BUSY } else { UNAVAILABLE })?;
    match (output.status_code, output.stdout.as_slice(), std::str::from_utf8(&output.stderr)) {
        (Some(0), b"", Ok("")) => Ok(String::new()),
        (Some(REFUSED), _, Ok(told)) if told.trim() == REASON => Ok(REFUSAL.into()),
        _ => Err(UNAVAILABLE.into()),
    }
}

#[cfg(windows)]
fn answer(command: &str, workspace: &str, input: &[u8], deadline: Instant, stop: &AtomicBool) -> Result<String, String> {
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or(UNAVAILABLE)?;
    let encoded = STANDARD.encode(command.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
    let mut probe = SystemTool::WindowsPowerShellIn(system_root.clone()).command().map_err(|_| UNAVAILABLE)?;
    probe.current_dir(workspace)
        .env_clear()
        .env("SystemRoot", &system_root)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded]);
    let remaining = deadline.saturating_duration_since(Instant::now());
    let output = run_with_input(&mut probe, input, remaining, 4096, stop)
        .map_err(|error| if matches!(error, ProbeError::TimedOut) { BUSY } else { UNAVAILABLE })?;
    if !output.success || !output.stderr.is_empty() {
        return Err(UNAVAILABLE.into());
    }
    String::from_utf8(output.stdout).map_err(|_| UNAVAILABLE.into())
}

fn same_connection(a: &crate::ports::ModelChoice, b: &crate::ports::ModelChoice) -> bool {
    a.connection_id == b.connection_id && a.driver_id == b.driver_id && a.harness_id == b.harness_id
}

pub(super) fn admit_handoff(
    handoff: &CodexHandoff,
    thread: &str,
    key: &super::codex::CodexReuseKey,
    current: &super::ActorResources,
) -> Result<(), String> {
    let facts = handoff.resources.model.facts();
    if handoff.config.resumed_thread() != Some(thread)
        || &handoff.config.reuse_key() != key
        || !same_connection(&facts.choice, &current.model.facts().choice)
        || facts.credential_generation != current.model.facts().credential_generation
    {
        return Err("retained_child_binding_mismatch".into());
    }
    handoff.resources.assert_current().map_err(|error| error.code)?;
    if let Some(workspace) = workspace(&handoff.config)? {
        let (command, _) = declaration(&handoff.config.helper, workspace, &handoff.config.added_folders())?;
        // The kept CLI may still hold the last turn's Stop, which is not this one's.
        proven(&command, &handoff.config.helper, workspace, HANDOVER_PROOF, &AtomicBool::new(false))?;
    }
    handoff.resources.model.admit_turn().map_err(|error| error.code)
}

pub(super) fn launch_args(config: &CodexRun, stop: &AtomicBool) -> Result<Vec<String>, String> {
    let mut args = config.args.clone();
    if let Some(workspace) = workspace(config)? {
        let (command, hash) = declaration(&config.helper, workspace, &config.added_folders())?;
        once_more(stop, || proven(&command, &config.helper, workspace, PROOF, stop))?;
        args.extend(hook_args(&command, &hash));
    }
    Ok(args)
}

fn hook_args(command: &str, hash: &str) -> [String; 6] {
    [
        "-c".into(),
        "features.hooks=true".into(),
        "-c".into(),
        format!(
            "hooks.PreToolUse=[{{matcher={},hooks=[{{type=\"command\",command={},timeout={TIMEOUT},onFailure=\"block\"}}]}}]",
            json!(CLASS), json!(command)
        ),
        "-c".into(),
        format!("hooks.state={{{}={{trusted_hash={}}}}}", json!(KEY), json!(hash)),
    ]
}

/// The exact arguments a Full-mode Codex launch appends after
/// `app-server --stdio` (the session hook of the deletion guard), without
/// running the guard's own probe. For a launch authority that admits only
/// what the native actor sends (the playlist's simulated mission CLI) and
/// for its tests: the producer stays the one source of the shape.
pub fn session_hook_args(helper: &Path, workspace: &str) -> Result<Vec<String>, String> {
    let (command, hash) = declaration(helper, workspace, &[])?;
    Ok(hook_args(&command, &hash).into())
}

/// Whether `hook` and `state` are, to the byte, what `hook_args` writes for this
/// guard: `session_hook_args` for the authority.
pub fn is_session_hook(hook: &str, state: &str) -> bool {
    let quoted = |text: &str, before: &str| {
        let rest = text.split_once(before)?.1;
        serde_json::Deserializer::from_str(rest).into_iter::<String>().next()?.ok()
    };
    let (Some(command), Some(hash)) = (quoted(hook, ",command="), quoted(state, "trusted_hash=")) else { return false };
    let digest = hash.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    });
    let ours = hook_args(&command, &hash);
    digest && command.contains(&format!("{ARGUMENT} ")) && ours[3] == hook && ours[5] == state
}

pub(super) fn verify(config: &CodexRun, session: &mut Session, timeout: Duration) -> Result<(), String> {
    let Some(workspace) = workspace(config)? else { return Ok(()) };
    let (command, hash) = declaration(&config.helper, workspace, &config.added_folders())?;
    let response = session
        .request("hooks/list", json!({"cwds":[workspace]}), Some(timeout))
        .map_err(|_| UNAVAILABLE)?;
    let trusted = response["data"].as_array().into_iter().flatten()
        .filter_map(|entry| entry["hooks"].as_array()).flatten()
        .any(|hook| trusted_declaration(hook, &command, &hash));
    if trusted { Ok(()) } else { Err(UNAVAILABLE.into()) }
}

fn trusted_declaration(hook: &Value, command: &str, hash: &str) -> bool {
    hook["key"] == KEY
        && hook["source"] == "sessionFlags"
        && hook["matcher"] == CLASS
        && hook["eventName"] == "preToolUse"
        && hook["handlerType"] == "command"
        && hook["command"] == command
        && hook["currentHash"] == hash
        && hook["enabled"] == true
        && hook["trustStatus"] == "trusted"
}

#[cfg(test)]
mod session_hook_tests {
    use super::*;

    /// The command the hook declares, read back from the launch argument the
    /// way an app-server that only echoes its session flags reads it (the
    /// playlist's simulated mission CLI).
    fn declared(argument: &str, key: &str) -> String {
        let at = argument.find(key).unwrap() + key.len();
        serde_json::Deserializer::from_str(&argument[at..]).into_iter::<String>().next().unwrap().unwrap()
    }

    #[test]
    fn a_guard_that_fails_is_asked_once_more_and_never_after_stop() {
        for (stopped, answers, expected, asked) in [
            (false, vec![Err(BUSY), Ok(())], Ok(()), 2),
            (false, vec![Err(BUSY), Err(BUSY), Ok(())], Err(BUSY), 2),
            (false, vec![Ok(())], Ok(()), 1),
            (true, vec![Err(UNAVAILABLE), Ok(())], Err(UNAVAILABLE), 1),
        ] {
            let mut count = 0;
            let said = once_more(&AtomicBool::new(stopped), || { count += 1; answers[count - 1].map_err(str::to_owned) });
            assert_eq!((said, count), (expected.map_err(str::to_owned), asked));
        }
    }

    /// Too slow is told apart from broken: the person is told to try again.
    #[cfg(windows)]
    #[test]
    fn a_guard_that_does_not_answer_in_time_is_busy() {
        let dir = tempfile::tempdir().unwrap();
        let helper = dir.path().join("helper.cmd");
        std::fs::write(&helper, "@echo off\r\n%SystemRoot%\\System32\\ping.exe -n 30 127.0.0.1 >nul\r\n").unwrap();
        let workspace = dir.path().display().to_string();
        let (command, _) = declaration(&helper, &workspace, &[]).unwrap();
        let said = proven(&command, &helper, &workspace, Duration::from_secs(1), &AtomicBool::new(false));
        assert_eq!(said, Err(BUSY.to_owned()));
    }

    /// Codex takes an answer it does not know, and an overrun, as leave to run
    /// the command: the hook refuses for a helper that says anything else, and
    /// its limit outlasts a busy PC.
    #[cfg(windows)]
    #[test]
    fn a_helper_that_answers_anything_else_is_a_refusal() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().display().to_string();
        let stop = AtomicBool::new(false);
        for (says, expected) in [("echo not an answer", REFUSAL), ("exit /b 3", REFUSAL), ("rem quiet", ""), (&format!("echo {REFUSAL}"), REFUSAL)] {
            let helper = dir.path().join("helper.cmd");
            std::fs::write(&helper, format!("@echo off\r\n{says}\r\n")).unwrap();
            let (command, _) = declaration(&helper, &workspace, &[]).unwrap();
            let said = answer(&command, &workspace, b"{}", Instant::now() + PROOF, &stop).unwrap();
            assert_eq!(said.trim(), expected, "{says}");
        }
        assert!(session_hook_args(&dir.path().join("helper.cmd"), &workspace).unwrap()[3].contains("timeout=600"));
    }

    #[test]
    fn every_codex_is_told_to_refuse_when_the_guard_itself_fails() {
        let dir = tempfile::tempdir().unwrap();
        let helper = dir.path().join("helper.exe");
        std::fs::write(&helper, b"MZ").unwrap();
        let (command, hash) = declaration(&helper, "C:\\project", &[]).unwrap();
        #[cfg(windows)]
        assert!(command.contains(&format!(r#"{ARGUMENT} "C:\project" {COMMAND_FOLDER}'"#)));
        assert!(hook_args(&command, &hash)[3].contains(r#"timeout=600,onFailure="block"}"#));
        // What an older Codex answers: its hash leaves the field out.
        let older = json!({"key":KEY,"source":"sessionFlags","matcher":CLASS,"eventName":"preToolUse","handlerType":"command",
            "command":command,"timeoutSec":TIMEOUT,"enabled":true,"trustStatus":"modified","currentHash":"sha256:other"});
        assert!(!trusted_declaration(&older, &command, &hash));
    }

    #[cfg(windows)]
    #[test]
    fn the_folders_added_to_the_project_are_told_to_the_guard() {
        let dir = tempfile::tempdir().unwrap();
        let helper = dir.path().join("helper.exe");
        std::fs::write(&helper, b"MZ").unwrap();
        let (one, two) = (dir.path().join("it's shared"), dir.path().to_path_buf());
        let of = |added: &[PathBuf]| declaration(&helper, "C:\\project", added).unwrap();
        let (command, hash) = of(&[one.clone(), two.clone(), "relative".into()]);
        let told = format!(r#" {ADDED_FOLDER} "{}" {ADDED_FOLDER} "{}"'"#, one.display().to_string().replace('\'', "''"), two.display());
        assert!(command.contains(&format!("{COMMAND_FOLDER}{told}")), "{command}");
        assert!(!command.contains("relative"));
        // Another list is another hook, and without one nothing changes.
        assert_ne!(hash, of(&[one]).1);
        assert!(!of(&[]).0.contains(ADDED_FOLDER));
    }

    /// Every folder reaches the guard whole through the shell, and only its own
    /// refusal is one: a guard that says or does anything else is no guard.
    #[cfg(not(windows))]
    #[test]
    fn a_shell_hands_the_folders_over_and_only_the_guards_own_answer_counts() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("it's  a \"$HOME\" `x` \\ țară");
        std::fs::create_dir(&folder).unwrap();
        let (helper, workspace) = (folder.join("helper"), folder.display().to_string());
        let script = |body: &str| {
            std::fs::write(&helper, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let ask = |added: &[PathBuf]| {
            let (command, _) = declaration(&helper, &workspace, added).unwrap();
            answer(&command, &workspace, b"{}", Instant::now() + PROOF, &AtomicBool::new(false))
        };
        script("printf '%s\\n' \"$@\" > told");
        let added = folder.join("lib\nnew");
        assert_eq!(ask(&[added.clone(), "relative".into()]), Ok(String::new()));
        let told = std::fs::read_to_string(folder.join("told")).unwrap();
        assert_eq!(told, format!("{ARGUMENT}\n{workspace}\n{COMMAND_FOLDER}\n{ADDED_FOLDER}\n{}\n", added.display()));
        let refusal = format!("echo '{REFUSAL}'; echo '{REASON}' >&2; exit {REFUSED}");
        for (body, expected) in [
            (refusal.as_str(), Ok(REFUSAL.to_owned())),
            ("echo not an answer", Err(UNAVAILABLE.to_owned())),
            ("exit 2", Err(UNAVAILABLE.to_owned())),
            ("exit 3", Err(UNAVAILABLE.to_owned())),
            ("kill -9 $$", Err(UNAVAILABLE.to_owned())),
        ] {
            script(body);
            assert_eq!(ask(&[]), expected, "{body}");
        }
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(ask(&[]), Err(UNAVAILABLE.to_owned()));
        assert_eq!(session_hook_args(&helper, &workspace).unwrap().len(), 6);
    }

    /// The hook's PowerShell hands each folder over whole.
    #[cfg(windows)]
    #[test]
    fn an_added_folder_reaches_the_guard_as_one_argument() {
        let dir = tempfile::tempdir().unwrap();
        let (helper, log) = (dir.path().join("helper.cmd"), dir.path().join("log"));
        std::fs::write(&helper, format!("@echo off\r\n>\"{}\" echo %4^|%5^|%6\r\n", log.display())).unwrap();
        let (workspace, added) = (dir.path().display().to_string(), dir.path().join("it's shared"));
        let (command, _) = declaration(&helper, &workspace, std::slice::from_ref(&added)).unwrap();
        assert_eq!(answer(&command, &workspace, b"{}", Instant::now() + PROOF, &AtomicBool::new(false)).unwrap(), "");
        assert_eq!(std::fs::read_to_string(&log).unwrap().trim(), format!("{ADDED_FOLDER}|\"{}\"|", added.display()));
    }

    /// One proof serves the next turns until the helper file changes.
    #[cfg(windows)]
    #[test]
    fn a_proof_is_remembered_for_the_same_helper_only() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().display().to_string();
        let helper = dir.path().join("helper.cmd");
        let (stop, log) = (AtomicBool::new(false), dir.path().join("log"));
        // The second probe's payload is `{}`: only that one is refused.
        std::fs::write(&helper, format!("@echo off\r\necho x>>\"{}\"\r\n%SystemRoot%\\System32\\findstr.exe /x \"{{}}\" >nul && echo {REFUSAL}\r\nexit /b 0\r\n", log.display())).unwrap();
        let (command, _) = declaration(&helper, &workspace, &[]).unwrap();
        let runs = || std::fs::read_to_string(&log).unwrap().lines().count();
        for _ in 0..3 {
            proven(&command, &helper, &workspace, PROOF, &stop).unwrap();
        }
        assert_eq!(runs(), 2);
        std::fs::write(&helper, "@echo off\r\nexit /b 3\r\n").unwrap();
        assert_eq!(proven(&command, &helper, &workspace, PROOF, &stop).unwrap_err(), UNAVAILABLE);
    }

    /// Stop does not wait for a slow guard.
    #[cfg(windows)]
    #[test]
    fn stop_ends_a_slow_check() {
        let dir = tempfile::tempdir().unwrap();
        let helper = dir.path().join("helper.cmd");
        // The running helper calls here and gets no answer: the call is the sign to stop it.
        let door = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = door.local_addr().unwrap();
        std::fs::write(&helper, format!("@echo off\r\n%SystemRoot%\\System32\\curl.exe -s -m 40 http://{address}/\r\n")).unwrap();
        let workspace = dir.path().display().to_string();
        let (command, _) = declaration(&helper, &workspace, &[]).unwrap();
        let stop = AtomicBool::new(false);
        let (said, asked, waited) = std::thread::scope(|scope| {
            let caller = scope.spawn(|| {
                let call = door.accept().unwrap();
                stop.store(true, Ordering::Release);
                (Instant::now(), call)
            });
            let said = verify_execution(&command, &workspace, PROOF, &stop);
            let (ended, asked) = (Instant::now(), stop.load(Ordering::Acquire));
            // A check that ended before it called must not leave the door waiting.
            let _ = std::net::TcpStream::connect(address);
            (said, asked, ended.saturating_duration_since(caller.join().unwrap().0))
        });
        assert!(asked, "the check ended before its helper ran: {said:?}");
        assert_eq!(said.unwrap_err(), UNAVAILABLE);
        assert!(waited < Duration::from_secs(20), "{waited:?}");
    }

    #[test]
    fn an_app_server_that_echoes_the_session_flags_lists_a_trusted_declaration() {
        let dir = tempfile::tempdir().unwrap();
        let helper = dir.path().join("codevalanche-agent-process.exe");
        std::fs::write(&helper, b"MZ").unwrap();
        let workspace = dir.path().join("project").display().to_string();
        let args = session_hook_args(&helper, &workspace).unwrap();
        assert_eq!(args.len(), 6);
        assert_eq!((args[0].as_str(), args[1].as_str(), args[2].as_str(), args[4].as_str()), ("-c", "features.hooks=true", "-c", "-c"));
        assert!(args[3].starts_with("hooks.PreToolUse=") && args[5].starts_with("hooks.state="));
        let hook = json!({
            "key": declared(&args[5], "hooks.state={"), "source": "sessionFlags", "matcher": declared(&args[3], "matcher="),
            "eventName": "preToolUse", "handlerType": "command", "command": declared(&args[3], "command="),
            "currentHash": declared(&args[5], "trusted_hash="), "enabled": true, "trustStatus": "trusted",
        });
        let (command, hash) = declaration(&helper, &workspace, &[]).unwrap();
        assert!(trusted_declaration(&hook, &command, &hash));
        assert!(command.contains(ARGUMENT));
    }
}
