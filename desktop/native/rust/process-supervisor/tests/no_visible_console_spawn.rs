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
    ("codevalanche-projects/src/git.rs", "let mut cmd = Command::new(&executable);", "spawn_background starts it after setting Git's environment and streams"),
    ("codevalanche-platform/src/external.rs", "Command::new(explorer)", "SystemRoot explorer.exe: window program"),
    ("codevalanche-platform/src/external.rs", "Command::new(uri_opener(super::CURRENT)?)", "non-Windows desktop handlers"),
    ("codevalanche-ai-connections/src/accounts/login_launch.rs", "let mut command = Command::new(program);", "#[cfg(unix)]"),
    ("codevalanche-device-preview/src/ios/simulator.rs", "std::process::Command::new(file)", "macOS only"),
    ("computer-use/codevalanche-computer-use-host/src/windows.rs", "Command::new(explorer)", "explorer.exe: a window program"),
    ("engine-host/codevalanche-engine-control/src/runtime/launch.rs", "let mut command = Command::new(&host_exe);", "spawned by contained_spawn, which sets CREATE_NO_WINDOW"),
    ("process-supervisor/src/turn_guardian.rs", "std::process::Command::new(&launch.executable)", "unix: process_group"),
    ("src-tauri/src/contained_process_guardian.rs", "let mut command = Command::new(helper);", "unix: inherited descriptors"),
    ("src-tauri/src/platform/contained_process.rs", "Command::new(executable)", "#[cfg(not(windows))]"),
    ("codevalanche-platform/src/external.rs", "Command::new(\"explorer.exe\")", "explorer.exe: a window program"),
    ("codevalanche-platform/src/external.rs", "Command::new(\"xdg-open\")", "Linux only"),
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
        let lines: Vec<&str> = text.lines().collect();
        // Unit tests at the end of a file are not shipped.
        let end = lines
            .windows(2)
            .position(|pair| pair[0].trim() == "#[cfg(test)]" && pair[1].trim_start().starts_with("mod "))
            .unwrap_or(lines.len());
        for (index, line) in lines[..end].iter().enumerate() {
            let trimmed = line.trim();
            if !trimmed.contains("Command::new(") || trimmed.starts_with("//") {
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
            let relative = file.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
            found.push((relative, trimmed.to_owned(), index + 1));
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
