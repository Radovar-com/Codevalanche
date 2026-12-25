//! From 0.174.0 on, the first Codex measured to do so, the hook names the
//! folder the command itself runs in. An older one names the turn's; there the
//! exec_command record supplies the tool's own workdir before the dispatch.
use crate::delete_scope::{holds, moves, refuses_delete_with_cwd, ProjectFolders};
use serde::Deserialize;
use serde_json::Value;
use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

pub const ARGUMENT: &str = "--codex-delete-guard";
/// Follows the workspace when this Codex's hook names the command's own folder.
pub const COMMAND_FOLDER: &str = "--command-folder";
/// Before each folder the person added to the project.
pub const ADDED_FOLDER: &str = "--added-folder";
const MAX_BYTES: u64 = 4 * 1024 * 1024;
pub const REFUSAL: &str = r#"{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"terminal_command_blocked: a delete must stay inside the project, and its files must be known from the command itself. Name the files to delete directly, as paths inside the project."}}"#;
/// How the guard ends outside Windows when it refuses.
pub const REFUSED: i32 = 2;
/// What an agent is told of a refused delete: the code, and what to do instead.
pub const REASON: &str = "terminal_command_blocked: a delete must stay inside the project, and its files must be known from the command itself. Name the files to delete directly, as paths inside the project.";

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

/// The project, and whether the hook names the command's own folder.
pub fn arguments() -> Option<(ProjectFolders, bool)> {
    let mut args = std::env::args_os().skip(1);
    if args.next()?.to_str()? != ARGUMENT {
        return None;
    }
    let root = PathBuf::from(args.next().unwrap_or_default());
    let (mut added, mut command_folder) = (vec![], false);
    while let Some(arg) = args.next() {
        if arg == ADDED_FOLDER {
            added.extend(args.next().map(PathBuf::from));
        } else {
            command_folder |= arg == COMMAND_FOLDER;
        }
    }
    Some((ProjectFolders::new(&root, added), command_folder))
}

pub fn run(workspace: &ProjectFolders, command_folder: bool) {
    let input = std::io::stdin().lock().take(MAX_BYTES);
    let refuse = serde_json::from_reader::<_, Hook>(input)
        .map_or(true, |hook| refuses(&hook, workspace, command_folder));
    if refuse {
        println!("{REFUSAL}");
        // Elsewhere Codex starts this program itself, in the person's own shell,
        // whose startup files may print beside the answer: Codex would then not
        // know the answer and run the command. It refuses on this code whatever
        // was printed, and tells the agent what stands on stderr.
        #[cfg(not(windows))]
        {
            eprintln!("{REASON}");
            std::process::exit(REFUSED);
        }
    }
}

fn refuses(hook: &Hook, workspace: &ProjectFolders, command_folder: bool) -> bool {
    let command = &hook.tool_input.command;
    if hook.hook_event_name != "PreToolUse" || !matches!(hook.tool_name.as_str(), "Bash" | "apply_patch") {
        return true;
    }
    if (hook.tool_name == "apply_patch" || command.contains("apply_patch")) && patch_removes_outside(command, workspace, &hook.cwd) {
        return true;
    }
    if hook.tool_name == "apply_patch" {
        return false;
    }
    if !refuses_delete_with_cwd(command, workspace, None) {
        return false;
    }
    let refused_in = |cwd: &Path| !cwd.is_absolute() || refuses_delete_with_cwd(command, workspace, Some(cwd));
    if command_folder {
        // The record would add the workdir a second time, and it does not hold
        // a command nested in the `exec` tool.
        return refused_in(&hook.cwd);
    }
    // A Codex of unknown age may mean either folder: both must hold the delete.
    refused_in(&hook.cwd) || effective_cwd(hook).is_none_or(|cwd| refused_in(&cwd))
}

/// A patch removes the file it deletes and the one it moves elsewhere.
fn patch_removes_outside(patch: &str, workspace: &ProjectFolders, cwd: &Path) -> bool {
    // `cd other && apply_patch`: a relative path no longer starts at `cwd`.
    let moved = patch.split_once("apply_patch").is_some_and(|(before, _)| before.split_whitespace().any(|word| moves(&word.to_ascii_lowercase())));
    let mut updated = None;
    patch.lines().any(|line| {
        let line = line.trim();
        if let Some(path) = line.strip_prefix("*** Update File:") {
            updated = Some(path);
        }
        let removed = if line.starts_with("*** Move to:") { updated } else { line.strip_prefix("*** Delete File:") };
        removed.is_some_and(|path| !holds(workspace, &cwd.join(path.trim())) || (moved && !Path::new(path.trim()).is_absolute()))
    })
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
