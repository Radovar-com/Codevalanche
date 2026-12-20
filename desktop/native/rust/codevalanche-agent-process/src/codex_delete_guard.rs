//! The pinned Codex hook supplies the turn cwd. Its current exec_command
//! record supplies the tool's own workdir before the tool is dispatched.
use crate::delete_scope::refuses_delete_with_cwd;
use serde::Deserialize;
use serde_json::Value;
use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

pub const ARGUMENT: &str = "--codex-delete-guard";
const MAX_BYTES: u64 = 4 * 1024 * 1024;
pub const REFUSAL: &str = r#"{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"terminal_command_blocked"}}"#;

#[derive(Deserialize)]
struct Hook {
    hook_event_name: String,
    tool_name: String,
    tool_use_id: String,
    cwd: PathBuf,
    transcript_path: Option<PathBuf>,
    tool_input: Command,
}
#[derive(Deserialize)]
struct Command {
    command: String,
}
#[derive(Deserialize)]
struct ExecCommand {
    cmd: String,
    workdir: Option<PathBuf>,
    environment_id: Option<String>,
}

pub fn workspace_argument() -> Option<PathBuf> {
    let mut args = std::env::args_os().skip(1);
    (args.next()?.to_str()? == ARGUMENT).then(|| args.next().unwrap_or_default().into())
}

pub fn run(workspace: &Path) {
    let input = std::io::stdin().lock().take(MAX_BYTES);
    let refuse = serde_json::from_reader::<_, Hook>(input)
        .map_or(true, |hook| refuses(&hook, workspace));
    if refuse {
        println!("{REFUSAL}");
    }
}

fn refuses(hook: &Hook, workspace: &Path) -> bool {
    let command = &hook.tool_input.command;
    if hook.hook_event_name != "PreToolUse" || hook.tool_name != "Bash" {
        return true;
    }
    if !refuses_delete_with_cwd(command, workspace, None) {
        return false;
    }
    let cwd = effective_cwd(hook);
    refuses_delete_with_cwd(command, workspace, cwd.as_deref())
}

fn effective_cwd(hook: &Hook) -> Option<PathBuf> {
    let path = hook.transcript_path.as_ref()?.canonicalize().ok()?;
    let home = PathBuf::from(std::env::var_os("CODEX_HOME")?).canonicalize().ok()?;
    let sessions = home.join("sessions").canonicalize().ok()?;
    if !hook.cwd.is_absolute()
        || !path.starts_with(&sessions)
        || !sessions.starts_with(&home)
        || path.extension()? != "jsonl"
        || hook.tool_use_id.is_empty()
    {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let offset = size.saturating_sub(MAX_BYTES);
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut reader = BufReader::new(file.take(size - offset));
    if offset > 0 {
        reader.skip_until(b'\n').ok()?;
    }
    let mut found = None;
    for line in reader.lines() {
        let line = line.ok()?;
        let record: Value = serde_json::from_str(&line).ok()?;
        if record["type"] != "response_item" {
            continue;
        }
        let call = &record["payload"];
        if call["type"] != "function_call" || call["call_id"] != hook.tool_use_id {
            continue;
        }
        if found.is_some() || call["name"] != "exec_command" {
            return None;
        }
        let args: ExecCommand = serde_json::from_str(call["arguments"].as_str()?).ok()?;
        if args.cmd != hook.tool_input.command
            || args.environment_id.as_deref().is_some_and(|id| id != "local")
        {
            return None;
        }
        found = Some(hook.cwd.join(args.workdir.unwrap_or_default()));
    }
    found
}
