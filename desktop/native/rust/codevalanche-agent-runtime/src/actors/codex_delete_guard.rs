//! Trust exactly our session hook before dispatching any Full-mode prompt.
use super::codex::{CodexHandoff, CodexRun, ThreadAction};
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_agent_process::codex_delete_guard::{ARGUMENT, REFUSAL};
use codevalanche_codex_adapter::Session;
use codevalanche_process_supervisor::bounded_exchange::run_with_input;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};

const CLASS: &str = "^Bash$";
const TIMEOUT: u64 = 5;
const KEY: &str = r"C:\<session-flags>\config.toml:pre_tool_use:0:0";
const UNAVAILABLE: &str = "codex_delete_guard_unavailable";

pub(super) fn workspace(config: &CodexRun) -> Result<Option<&str>, String> {
    let thread = match &config.thread {
        ThreadAction::Start(params) | ThreadAction::Resume(params) | ThreadAction::Fork(params) => {
            params
        }
    };
    let full = |params: &Value| params["permissions"] == ":danger-full-access";
    let fresh = config.startup.fresh_on_missing.as_ref();
    let requires_guard = full(&config.turn) || full(thread) || fresh.is_some_and(|fresh| full(&fresh.params));
    if !cfg!(windows) || !requires_guard {
        return Ok(None);
    }
    config.turn["cwd"]
        .as_str()
        .filter(|cwd| Path::new(cwd).is_absolute())
        .map(Some)
        .ok_or_else(|| UNAVAILABLE.into())
}

fn declaration(helper: &Path, workspace: &str) -> Result<(String, String), String> {
    let path = helper.to_str().filter(|_| helper.is_absolute()).ok_or(UNAVAILABLE)?;
    if !helper.is_file() {
        return Err(UNAVAILABLE.into());
    }
    let path = path.replace('\'', "''");
    let trailing = workspace.chars().rev().take_while(|&ch| ch == '\\').count();
    let args = format!("{ARGUMENT} \"{workspace}{}\"", "\\".repeat(trailing)).replace('\'', "''");
    // The hook's PowerShell consumes native stdin unless it is redirected
    // explicitly. Keep the tool payload off command lines and out of env.
    let command = format!(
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
            "[Console]::Out.Write($output) }} catch {{ [Console]::Out.Write('{REFUSAL}') }} ",
            "finally {{ if ($null -ne $process) {{ $process.Dispose() }} }}"
        ),
        path, args, UNAVAILABLE = UNAVAILABLE, REFUSAL = REFUSAL,
    );
    // Codex 0.156.1 hashes canonical JSON of the normalized TOML handler.
    let canonical = format!(
        r#"{{"event_name":"pre_tool_use","hooks":[{{"async":false,"command":{},"timeout":{TIMEOUT},"type":"command"}}],"matcher":{}}}"#,
        json!(command), json!(CLASS),
    );
    let hash = format!("sha256:{:x}", Sha256::digest(canonical.as_bytes()));
    Ok((command, hash))
}

fn verify_execution(command: &str, workspace: &str) -> Result<(), String> {
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or(UNAVAILABLE)?;
    let shell = system_root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let encoded = STANDARD.encode(command.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
    // The helper evaluates this payload as text. Neither probe executes a tool.
    let allow = json!({
        "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_use_id": "guard_probe",
        "cwd": workspace, "tool_input": {"command": "Write-Output codevalanche_guard_probe"}
    }).to_string();
    let cancelled = AtomicBool::new(false);
    let deadline = Instant::now() + Duration::from_secs(TIMEOUT);
    for (input, expected) in [(allow.as_bytes(), ""), (b"{}", REFUSAL)] {
        let mut probe = Command::new(&shell);
        probe.current_dir(workspace)
            .env_clear()
            .env("SystemRoot", &system_root)
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded]);
        let remaining = deadline.saturating_duration_since(Instant::now());
        let output = run_with_input(&mut probe, input, remaining, 4096, &cancelled)
            .map_err(|_| UNAVAILABLE)?;
        if !output.success || !output.stderr.is_empty()
            || std::str::from_utf8(&output.stdout).ok().map(str::trim) != Some(expected)
        {
            return Err(UNAVAILABLE.into());
        }
    }
    Ok(())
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
        let (command, _) = declaration(&handoff.config.helper, workspace)?;
        verify_execution(&command, workspace)?;
    }
    handoff.resources.model.admit_turn().map_err(|error| error.code)
}

pub(super) fn launch_args(config: &CodexRun) -> Result<Vec<String>, String> {
    let mut args = config.args.clone();
    if let Some(workspace) = workspace(config)? {
        let (command, hash) = declaration(&config.helper, workspace)?;
        verify_execution(&command, workspace)?;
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
            "hooks.PreToolUse=[{{matcher={},hooks=[{{type=\"command\",command={},timeout={TIMEOUT}}}]}}]",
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
    let (command, hash) = declaration(helper, workspace)?;
    Ok(hook_args(&command, &hash).into())
}

pub(super) fn verify(config: &CodexRun, session: &mut Session, timeout: Duration) -> Result<(), String> {
    let Some(workspace) = workspace(config)? else { return Ok(()) };
    let (command, hash) = declaration(&config.helper, workspace)?;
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
        let (command, hash) = declaration(&helper, &workspace).unwrap();
        assert!(trusted_declaration(&hook, &command, &hash));
        assert!(command.contains(ARGUMENT));
    }
}
