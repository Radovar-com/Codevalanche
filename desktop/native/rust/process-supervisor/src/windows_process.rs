//! Fixed desktop tools and Windows launch modes for children owned by the app.

use std::{io, path::PathBuf, process::Command};
#[path = "../../shared/chromium_settings.rs"]
mod chromium_settings;
#[cfg(windows)]
use std::{
    ffi::{OsStr, OsString},
    os::windows::{ffi::OsStringExt, process::CommandExt},
    process::{Child, ExitStatus, Output, Stdio},
};
#[cfg(windows)]
#[path = "windows_owner_job.rs"]
mod owner_job;
#[cfg(windows)]
#[path = "windows_package_breakaway.rs"]
mod package_breakaway;
#[cfg(windows)]
pub use package_breakaway::{spawn_outside_package, spawn_outside_package_held, OutlivingChild};

#[cfg(windows)]
use windows_sys::Win32::System::{
    SystemInformation::GetSystemDirectoryW,
    Threading::{CREATE_NEW_CONSOLE, CREATE_NO_WINDOW},
};

#[cfg(windows)]
fn system_executable(name: &'static str) -> io::Result<PathBuf> {
    let mut buffer = [0_u16; 260];
    // SAFETY: The writable buffer has the number of UTF-16 units supplied.
    let written = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if written == 0 {
        return Err(io::Error::last_os_error());
    }
    let directory = buffer
        .get(..written)
        .filter(|_| written < buffer.len())
        .map(|units| PathBuf::from(OsString::from_wide(units)))
        .filter(|path| path.is_absolute())
        .ok_or(io::ErrorKind::InvalidData)?;
    Ok(directory.join(name))
}

/// The desktop handlers retain their own lookup policy. Windows utilities
/// always come from the OS system directory, never the caller's PATH.
#[derive(Debug, Clone)]
pub enum SystemTool {
    Explorer,
    ExplorerIn(PathBuf),
    /// Windows PowerShell under the given system root.
    WindowsPowerShellIn(PathBuf),
    MacOpen,
    MacFileOpen,
    XdgOpen,
    /// The person's code editor, at the program path its caller resolved.
    CodeEditorAt(PathBuf),
    /// Only a supported browser's own extension management page.
    BrowserExtensions(&'static str),
    /// The shell every Unix system has. The caller supplies `-c` and the command.
    #[cfg(not(windows))]
    PosixShell,
    #[cfg(windows)]
    CommandPrompt,
    #[cfg(windows)]
    Whoami,
    #[cfg(windows)]
    Icacls,
    #[cfg(windows)]
    ProcessTreeTerminator,
}

impl SystemTool {
    pub fn executable(&self) -> io::Result<PathBuf> {
        match self {
            Self::Explorer => Ok("explorer.exe".into()),
            Self::ExplorerIn(root) => Ok(root.join("explorer.exe")),
            Self::WindowsPowerShellIn(root) => Ok(root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe")),
            Self::MacOpen => Ok("open".into()),
            Self::MacFileOpen => Ok("/usr/bin/open".into()),
            Self::XdgOpen => Ok("xdg-open".into()),
            Self::CodeEditorAt(program) => Ok(program.clone()),
            Self::BrowserExtensions(family) => chromium_settings::executable(family, |name| {
                std::env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute())
            }).ok_or_else(|| io::ErrorKind::NotFound.into()),
            #[cfg(not(windows))]
            Self::PosixShell => Ok("/bin/sh".into()),
            #[cfg(windows)]
            Self::CommandPrompt => system_executable(crate::WINDOWS_COMMAND_PROMPT_FILE_NAME),
            #[cfg(windows)]
            Self::Whoami => system_executable("whoami.exe"),
            #[cfg(windows)]
            Self::Icacls => system_executable("icacls.exe"),
            #[cfg(windows)]
            Self::ProcessTreeTerminator => system_executable("taskkill.exe"),
        }
    }

    pub fn command(&self) -> io::Result<Command> {
        let mut command = Command::new(self.executable()?);
        if let Self::BrowserExtensions(family) = self {
            command.arg(chromium_settings::extension_page(family).ok_or(io::ErrorKind::InvalidInput)?);
        }
        Ok(command)
    }
}

#[cfg(windows)]
/// Build the system command interpreter without resolving a binary in the
/// working directory or on PATH. The caller supplies arguments and pipes.
pub fn windows_command_prompt() -> io::Result<Command> {
    SystemTool::CommandPrompt.command()
}

#[cfg(windows)]
/// Resolve the exact bare aliases used by the native control host. Explicit
/// programs, including absolute paths, still belong to the caller.
pub fn windows_command_prompt_for_alias(program: &OsStr) -> io::Result<Option<PathBuf>> {
    if program == OsStr::new("cmd") || program == OsStr::new(crate::WINDOWS_COMMAND_PROMPT_FILE_NAME) {
        return SystemTool::CommandPrompt.executable().map(Some);
    }
    Ok(None)
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy)]
pub enum InteractiveConsole {
    Inherit,
    NewConsole,
}

#[cfg(windows)]
/// Launch a program selected by an interactive action. The caller configures
/// its arguments and environment and receives the child without waiting.
pub fn spawn_interactive(command: &mut Command, console: InteractiveConsole) -> io::Result<Child> {
    if let InteractiveConsole::NewConsole = console {
        command.creation_flags(CREATE_NEW_CONSOLE);
    }
    command.spawn()
}

#[cfg(windows)]
/// Start a child whose existing stdio, working directory and environment are
/// set by its caller. The app owns the returned process handle, and the child
/// with everything it starts runs in its own kill-on-close Job held by this
/// process: Stop ends the whole tree, and so does this process's exit or crash.
pub fn spawn_hidden(command: &mut Command) -> io::Result<Child> {
    owner_job::spawn_owned(command, CREATE_NO_WINDOW)
}

#[cfg(windows)]
/// Start a child meant to outlive this process (a relaunch after an install
/// at quit). It runs in no Job of ours. Every caller is listed with its reason
/// in `scripts/disciplina/inventar-lansari.json`.
pub fn spawn_outliving_owner(command: &mut Command) -> io::Result<Child> {
    command.creation_flags(CREATE_NO_WINDOW).spawn()
}

#[cfg(windows)]
/// Run to completion with the same stream defaults as `Command::output`.
pub fn output_hidden(command: &mut Command) -> io::Result<Output> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    spawn_hidden(command)?.wait_with_output()
}

#[cfg(windows)]
/// Run to completion with the same stream defaults as `Command::status`.
pub fn status_hidden(command: &mut Command) -> io::Result<ExitStatus> {
    spawn_hidden(command)?.wait()
}

#[cfg(windows)]
/// Tree termination anchored to the held child handle: its Job when the
/// common launcher started it, `taskkill /T` otherwise.
pub fn terminate_owned_tree(child: &mut Child) {
    if owner_job::terminate_owned(child.id()) {
        let _ = child.wait();
        return;
    }
    if let Ok(mut command) = SystemTool::ProcessTreeTerminator.command() {
        command
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(mut cleanup) = spawn_hidden(&mut command) {
            let _ = cleanup.wait();
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}
