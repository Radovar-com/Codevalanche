//! "Open in editor" starts the editor itself, with the file or folder as its
//! one argument, the way the person would from Explorer or a terminal.
//!
//! VS Code and the editors built on it ask "An external application wants to
//! open..." about every `vscode://file/...` link, whoever sends it, so the link
//! is only the fallback for an editor whose program cannot be found.
use super::external;
use codevalanche_process_supervisor::SystemTool;
use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    process::Command,
};

/// Starts `scheme`'s editor on `path`. An error means nothing was started, and
/// the caller may hand the link to the system instead.
pub fn open_in_editor(scheme: &str, path: &Path) -> Result<(), ()> {
    let program = editor_program(scheme).ok_or(())?;
    let names = std::env::vars_os().map(|(name, _)| name);
    external::start_detached(&mut editor_command(&program, path, names)?)
}

/// Whether `scheme`'s editor can open something here. An uninstalled editor can
/// leave its link registration behind, so the program it names must exist too.
pub fn editor_installed(scheme: &str) -> bool {
    #[cfg(windows)]
    if let Some(command) = external::url_scheme_command(scheme) {
        return names_no_missing_program(&command);
    }
    external::url_scheme_registered(scheme)
}

/// A registration of another shape is left to the system to judge.
#[cfg(any(windows, test))]
fn names_no_missing_program(command: &str) -> bool {
    link_program(command).map_or(true, |program| program.is_file())
}

/// The path is one argument of its own, never part of a command line, and it is
/// absolute, so no name can be read as an option of the editor.
fn editor_command(
    program: &Path,
    path: &Path,
    environment: impl Iterator<Item = OsString>,
) -> Result<Command, ()> {
    if !path.is_absolute() {
        return Err(());
    }
    let mut command = SystemTool::CodeEditorAt(program.into())
        .command()
        .map_err(|_| ())?;
    command
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    for name in environment.filter(|name| app_only(name)) {
        command.env_remove(name);
    }
    Ok(command)
}

/// The editor's own terminals inherit its environment, so the app's switches
/// stay here. `ELECTRON_RUN_AS_NODE` would start the editor without a window.
fn app_only(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_ascii_uppercase();
    name.starts_with("CODEVALANCHE_") || name == "ELECTRON_RUN_AS_NODE"
}

/// The program the editor's installer registered for its links.
#[cfg(windows)]
fn editor_program(scheme: &str) -> Option<PathBuf> {
    link_program(&external::url_scheme_command(scheme)?).filter(|program| program.is_file())
}

/// `"C:\...\Code.exe" "--open-url" "--" "%1"` gives `C:\...\Code.exe`. Only
/// this shape is known to also take a plain path; anything else (a batch file,
/// another program that took the links over) keeps the link.
#[cfg(any(windows, test))]
fn link_program(command: &str) -> Option<PathBuf> {
    let (program, arguments) = command.trim_start().strip_prefix('"')?.split_once('"')?;
    let bytes = program.as_bytes();
    let on_a_drive = bytes.len() > 3 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == br":\";
    let known = on_a_drive
        && program.to_ascii_lowercase().ends_with(".exe")
        && arguments
            .split_whitespace()
            .any(|argument| argument.trim_matches('"') == "--open-url");
    known.then(|| PathBuf::from(program))
}

#[cfg(target_os = "linux")]
fn editor_program(scheme: &str) -> Option<PathBuf> {
    editor_on_path(scheme, std::env::var("PATH").ok().as_deref())
}

#[cfg(target_os = "linux")]
fn editor_on_path(scheme: &str, path: Option<&str>) -> Option<PathBuf> {
    let launcher = match scheme {
        "vscode" => "code",
        "cursor" => "cursor",
        "windsurf" => "windsurf",
        _ => return None,
    };
    super::launch::executable_on_path(launcher, path, None, false)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn editor_program(_scheme: &str) -> Option<PathBuf> {
    None
}

#[cfg(test)]
#[path = "editor_tests.rs"]
mod tests;
