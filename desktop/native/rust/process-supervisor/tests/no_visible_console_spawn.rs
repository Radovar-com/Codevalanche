//! Check of 1.1.57 (11 Nov 2026): a black console window flashed on the
//! owner's screen. Codevalanche is a window program; a console program it
//! starts without `CREATE_NO_WINDOW` opens a visible console. This guard reads
//! every shipped Rust source under `desktop/native/rust` and
//! `desktop/src-tauri/src` and refuses a `Command::new(` whose launch neither
//! hides the console nor goes through one of the hidden launchers, unless it is
//! a reviewed exception below (a window program, or code that never builds on
//! Windows).
use std::path::{Path, PathBuf};

/// What hides a console, at the launch or in the launcher it is handed to.
const HIDDEN: &[&str] = &[
    "creation_flags",
    "CREATE_NO_WINDOW",
    "OwnedProcess::spawn",
    "bounded_probe",
    "bounded_exchange",
    "run_with_input",
    "exchange_in",
    "fn base_command",
    "hidden(",
    "run_bounded_process",
    "windows_process::spawn_hidden(&mut command)",
    "codevalanche_process_supervisor::spawn_background(",
    "codevalanche_platform::spawn_background(",
    "codevalanche_platform::ProcessTree::spawn(",
    "codevalanche_platform::launch::hide_console(",
    "codevalanche_platform::launch::prepare_background_group(",

];

/// Reviewed launches: (file, the launch line, why it opens no console window).
const REVIEWED: &[(&str, &str, &str)] = &[
    ("codevalanche-projects/src/git.rs", "let mut cmd = Command::new(executable);", "started by output_within, which uses spawn_background"),
    ("codevalanche-conversations/src/voice/media_focus.rs", "let mut command = Command::new(exe);", "started by spawn_outliving_owner, which sets CREATE_NO_WINDOW"),
    ("codevalanche-ai-connections/src/accounts/login_launch.rs", "let mut command = Command::new(program);", "#[cfg(unix)]"),
    ("codevalanche-device-preview/src/ios/simulator.rs", "std::process::Command::new(file)", "macOS only"),
    ("computer-use/codevalanche-computer-use-host/src/windows.rs", "Command::new(explorer)", "explorer.exe: a window program"),
    ("engine-host/codevalanche-engine-control/src/runtime/launch.rs", "let mut command = Command::new(&host_exe);", "spawned by contained_spawn, which sets CREATE_NO_WINDOW"),
    ("process-supervisor/src/turn_guardian.rs", "std::process::Command::new(&launch.executable)", "unix: process_group"),
    ("src-tauri/src/contained_process_guardian.rs", "let mut command = Command::new(helper);", "unix: inherited descriptors"),
    ("src-tauri/src/platform/contained_process.rs", "Command::new(executable)", "#[cfg(not(windows))]"),
    ("codevalanche-ai-connections/src/codex_metadata.rs", "Command::new(executable)", "spawned by OwnedProcess::spawn further down"),
    ("src-tauri/src/commands/authorities/install_rollback_recovery.rs", "let mut command = std::process::Command::new(&launch.program);", "the recovery executor: spawn_outside_package_held with DETACHED_PROCESS, no console"),
    ("codevalanche-ai-connections/src/models/zcode.rs", "Command::new(node)", "spawned by OwnedProcess::spawn further down"),
    ("codevalanche-workspace-web-core/src/process.rs", "Command::new(program)", "spawned with CREATE_NO_WINDOW | CREATE_SUSPENDED"),
    ("native/rust/codevalanche-missions/src/merge/git_process.rs", "Command::new(\"kill\").args([\"-KILL\", \"--\"", "Unix-only process-group teardown in stop_tree"),
    ("src-tauri/src/native_composition/missions_worktrees.rs", "let mut c = Command::new(\"git\");", "the Git builder goes through run, which uses windows_process::spawn_hidden"),
];

fn desktop() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            let skipped = ["target", "tests", "vendor", "node_modules", "examples", "benches", "posix"].contains(&name.as_str())
                || name.ends_with("_tests");
            if !skipped {
                sources(&path, out);
            }
        } else if name.ends_with(".rs") && !name.contains("test") && !["posix", "macos", "unix", "linux"].iter().any(|p| name.contains(p)) {
            out.push(path);
        }
    }
}

/// The names a file uses for a process builder: `Command` unless the file defines or imports its own
/// `Command`, plus every alias of `std::process::Command` / `tokio::process::Command`.
fn process_builders(text: &str) -> (bool, Vec<String>) {
    let imports_process_command = text.lines().any(|l| {
        let l = l.trim();
        l.starts_with("use ") && l.contains("process::") && {
            let tail = &l[l.find("process::").unwrap() + "process::".len()..];
            tail.starts_with("Command") || (tail.starts_with('{') && tail.split(|c: char| !c.is_alphanumeric() && c != '_').any(|w| w == "Command"))
        }
    });
    let own_command = text.lines().any(|l| {
        let l = l.trim_start();
        let l = l.strip_prefix("pub(crate) ").or_else(|| l.strip_prefix("pub ")).unwrap_or(l);
        l.starts_with("struct Command") || l.starts_with("enum Command") || l.starts_with("type Command")
            || (l.starts_with("use ") && !l.contains("process::") && (l.contains("::Command;") || l.contains("::Command,") || l.contains(" Command}") || l.contains("{Command")))
    });
    let mut aliases = Vec::new();
    for line in text.lines() {
        if let Some(at) = line.find("process::Command as ") {
            let alias: String = line[at + "process::Command as ".len()..].chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
            if !alias.is_empty() {
                aliases.push(alias);
            }
        }
    }
    (imports_process_command || !own_command, aliases)
}

/// Whether this line builds an operating-system process. `crate::policy::dispatch::Command::new` (a record
/// that only shares the name) does not; `std::process::Command::new`, `tokio::process::Command::new`, an
/// imported `Command::new` and an alias of either do. A bare `Command` the file never resolves counts as a
/// process, so an unknown builder is checked rather than skipped.
fn builds_a_process(trimmed: &str, bare_command_is_process: bool, aliases: &[String]) -> bool {
    for (at, _) in trimmed.match_indices("Command::new(") {
        let path: String = trimmed[..at].chars().rev().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == ':').collect::<Vec<_>>().into_iter().rev().collect();
        let is_word_start = path.is_empty() && !trimmed[..at].ends_with(|c: char| c.is_alphanumeric() || c == '_');
        if path.contains("process::") || (is_word_start && bare_command_is_process) {
            return true;
        }
    }
    aliases.iter().any(|alias| {
        trimmed.match_indices(&format!("{alias}::new(")).any(|(at, _)| !trimmed[..at].ends_with(|c: char| c.is_alphanumeric() || c == '_' || c == ':'))
    })
}

/// Unhidden launches in one source text as (the trimmed line, line number).
fn unhidden_in_text(text: &str) -> Vec<(String, usize)> {
    let lines: Vec<&str> = text.lines().collect();
    let (bare_command_is_process, aliases) = process_builders(text);
    // Unit tests at the end of a file are not shipped.
    let end = lines
        .windows(2)
        .position(|pair| pair[0].trim() == "#[cfg(test)]" && pair[1].trim_start().starts_with("mod "))
        .unwrap_or(lines.len());
    let mut found = Vec::new();
    for (index, line) in lines[..end].iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("//") || !builds_a_process(trimmed, bare_command_is_process, &aliases) {
            continue;
        }
        // Absolute unix programs and shells never run on Windows.
        if ["Command::new(\"/", "Command::new(\"sh\"", "Command::new(\"ps\"", "Command::new(\"open\"", "Command::new(\"launchctl\""]
            .iter()
            .any(|p| trimmed.contains(p))
        {
            continue;
        }
        if lines[index.saturating_sub(40)..index].iter().any(|l| l.contains("#[test]")) {
            continue;
        }
        let window = lines[index.saturating_sub(6)..(index + 45).min(end)].join("\n");
        if HIDDEN.iter().any(|marker| window.contains(marker)) {
            continue;
        }
        found.push((trimmed.to_owned(), index + 1));
    }
    found
}

/// Each unhidden launch as (path relative to desktop, with `/`, the trimmed line, line number).
fn unhidden() -> Vec<(String, String, usize)> {
    let root = desktop();
    let mut files = Vec::new();
    sources(&root.join("native/rust"), &mut files);
    sources(&root.join("src-tauri/src"), &mut files);
    assert!(files.len() > 500, "the guard must read the shipped sources ({} found)", files.len());
    let mut found = Vec::new();
    for file in files {
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        let relative = file.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
        for (line, number) in unhidden_in_text(&text) {
            found.push((relative.clone(), line, number));
        }
    }
    found
}

fn reviewed(path: &str, line: &str) -> bool {
    REVIEWED.iter().any(|(file, launch, _)| path.ends_with(file) && line.contains(launch.trim_end_matches(';')))
}

#[test]
fn every_launch_on_windows_hides_its_console_window() {
    let supervisor = desktop().join("native/rust/process-supervisor/src");
    let launcher = std::fs::read_to_string(supervisor.join("windows_process.rs")).unwrap();
    let background = std::fs::read_to_string(supervisor.join("lib.rs")).unwrap();
    let platform = desktop().join("native/rust/codevalanche-platform/src");
    let adapter = std::fs::read_to_string(platform.join("launch.rs")).unwrap();
    let exports = std::fs::read_to_string(platform.join("lib.rs")).unwrap();
    assert!(adapter.contains("command.creation_flags(0x0800_0000);")
        && adapter.contains("hide_console(command);")
        && exports.contains("bounded_exchange::OwnedProcess as ProcessTree")
        && exports.contains("bounded_probe, spawn_background"));
    assert!(
        launcher.contains("command.creation_flags(CREATE_NO_WINDOW).spawn()")
            && background.contains("let child = windows_process::spawn_hidden(command);"),
        "shared Windows launches must hide the console"
    );
    let offenders: Vec<_> = unhidden().into_iter().filter(|(path, line, _)| !reviewed(path, line)).collect();
    assert!(
        offenders.is_empty(),
        "these launches open a visible console on Windows; set CREATE_NO_WINDOW (or use a hidden launcher):\n{}",
        offenders.iter().map(|(p, l, n)| format!("  {p}:{n}: {l}")).collect::<Vec<_>>().join("\n")
    );
}

#[test]
fn every_reviewed_exception_still_exists() {
    let found = unhidden();
    for (file, launch, why) in REVIEWED {
        assert!(
            found.iter().any(|(path, line, _)| path.ends_with(file) && line.contains(launch.trim_end_matches(';'))),
            "reviewed exception no longer present, remove it: {file} ({why})"
        );
    }
}

/// The checker still finds every real visible launch, and only skips a record that shares the name.
#[test]
fn the_checker_tells_process_launches_from_records_named_command() {
    let flagged = |text: &str| !unhidden_in_text(text).is_empty();
    // Real launches without a hidden console: all caught.
    assert!(flagged("fn f() { std::process::Command::new(\"cmd\").spawn(); }"));
    assert!(flagged("fn f() { tokio::process::Command::new(\"cmd\").spawn(); }"));
    assert!(flagged("use std::process::Command;\nfn f() { Command::new(\"cmd\").spawn(); }"));
    assert!(flagged("use std::{io, process::{Child, Command}};\nfn f() { Command::new(\"cmd\").spawn(); }"));
    assert!(flagged("use tokio::process::Command;\nfn f() { let c = Command::new(\"git\"); }"));
    assert!(flagged("use std::process::Command as Launch;\nfn f() { Launch::new(\"cmd\").spawn(); }"));
    // A bare `Command` the file never resolves is treated as a process.
    assert!(flagged("fn f() { Command::new(\"cmd\").spawn(); }"));
    // A file with its own `Command` record still gets its real launches checked.
    assert!(flagged("pub struct Command;\nfn f() { std::process::Command::new(\"cmd\").spawn(); }"));
    // Hidden launches pass.
    assert!(!flagged("fn f() { std::process::Command::new(\"cmd\").creation_flags(CREATE_NO_WINDOW).spawn(); }"));
    // Records that are not processes pass.
    assert!(!flagged("fn f() { let c = crate::policy::dispatch::Command::new(id, format!(\"browser:{s}\")); }"));
    assert!(!flagged("pub struct Command { id: u64 }\nimpl Command { fn make() -> Self { Command::new(1) } }"));
    assert!(!flagged("use crate::policy::dispatch::Command;\nfn f() { Command::new(id, x); }"));
    assert!(!flagged("fn f() { let c = MyCommand::new(1); }"));
}
