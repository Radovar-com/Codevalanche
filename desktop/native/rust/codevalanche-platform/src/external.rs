//! Invoke the native handler only after the caller validates URI or path.
use super::DesktopPlatform;
use codevalanche_process_supervisor::SystemTool;
use std::{path::Path, process::Command};

/// f45: whether a link handler for `scheme` is registered (HKCU or HKLM,
/// both seen through HKEY_CLASSES_ROOT).
#[cfg(windows)]
pub fn url_scheme_registered(scheme: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CLASSES_ROOT, KEY_READ,
    };
    if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric()) {
        return false;
    }
    let subkey: Vec<u16> = std::ffi::OsStr::new(&format!("{scheme}\\shell\\open\\command"))
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut key: HKEY = std::ptr::null_mut();
    // SAFETY: HKEY_CLASSES_ROOT is predefined. The NUL-terminated UTF-16
    // subkey and the exclusive, writable HKEY output live through the call.
    let status = unsafe {
        RegOpenKeyExW(HKEY_CLASSES_ROOT, subkey.as_ptr(), 0, KEY_READ, &mut key)
    };
    if status != 0 {
        return false;
    }
    // SAFETY: success for this nonempty subkey returned a new owned key.
    // It has not escaped, and this is its only close and last use.
    unsafe { RegCloseKey(key) };
    true
}

/// The command line registered for `scheme`'s links (the key's default value).
#[cfg(windows)]
pub(crate) fn url_scheme_command(scheme: &str) -> Option<String> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CLASSES_ROOT, RRF_RT_REG_SZ};
    if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let subkey: Vec<u16> = format!("{scheme}\\shell\\open\\command")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut text = [0u16; 2048];
    let mut bytes = std::mem::size_of_val(&text) as u32;
    // SAFETY: HKEY_CLASSES_ROOT is predefined. The NUL-terminated subkey, the
    // exclusive UTF-16 array and its byte count live through the call. A null
    // name reads the default value and the type output is optional.
    let status = unsafe {
        RegGetValueW(
            HKEY_CLASSES_ROOT,
            subkey.as_ptr(),
            std::ptr::null(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            text.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    if status != 0 {
        return None;
    }
    let end = text.iter().position(|unit| *unit == 0)?;
    String::from_utf16(&text[..end]).ok()
}

#[cfg(not(windows))]
pub fn url_scheme_registered(_scheme: &str) -> bool {
    true
}

/// Keep the OS call in the interactive desktop host. Both buffers are valid
/// for the synchronous call and ShellExecuteW reports success only above 32.
#[cfg(windows)]
pub fn open_uri_with(uri: &str, execute: impl FnOnce(&[u16], &[u16]) -> isize) -> Result<(), ()> {
    let verb: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
    let target: Vec<u16> = uri.encode_utf16().chain(std::iter::once(0)).collect();
    (execute(&verb, &target) > 32).then_some(()).ok_or(())
}

#[cfg(any(not(windows), test))]
fn uri_command(platform: DesktopPlatform, target: &std::ffi::OsStr) -> Result<Command, ()> {
    let handler = match platform {
        DesktopPlatform::Linux => SystemTool::XdgOpen,
        DesktopPlatform::MacOs => SystemTool::MacOpen,
        _ => return Err(()),
    };
    let mut command = handler.command().map_err(|_| ())?;
    command.arg(target);
    Ok(command)
}

/// The desktop handler (`xdg-open`, `open`) is a short-lived child of the app.
/// Dropping its `Child` never waits for it, which left a zombie behind until
/// the app exited (Linux 1.1.85.2): a small thread now reaps it.
#[cfg(not(windows))]
pub(crate) fn start_detached(command: &mut Command) -> Result<(), ()> {
    start_reaped(command).map(|_| ())
}

/// Starts the handler with its reaper and answers its process id, so a test
/// can watch exactly this child (and no other) leave the process table.
#[cfg(not(windows))]
fn start_reaped(command: &mut Command) -> Result<u32, ()> {
    let mut child = start_handler(command).map_err(|_| ())?;
    let pid = child.id();
    let _ = std::thread::Builder::new()
        .name("desktop-handler-reaper".into())
        .spawn(move || {
            let _ = child.wait();
        });
    Ok(pid)
}

#[cfg(not(windows))]
pub fn open_uri(uri: &str) -> Result<(), ()> {
    start_detached(&mut uri_command(super::CURRENT, uri.as_ref())?)
}

#[cfg(windows)]
pub fn reveal_item(path: &Path) -> Result<(), ()> {
    let mut command = explorer_item(path)?;
    start_detached(&mut command)
}

#[cfg(windows)]
fn explorer_item(path: &Path) -> Result<Command, ()> {
    // Explorer splits `/select,<path>` on commas, so a file named `a,b.txt`
    // selected the wrong item (security review 1.1.17). The path goes in
    // quotes, passed raw so Rust does not escape them; a Windows path cannot
    // itself contain a quote, and one that somehow does is refused.
    use std::os::windows::process::CommandExt;
    let text = path.display().to_string();
    if text.contains('"') {
        return Err(());
    }
    let mut command = SystemTool::Explorer.command().map_err(|_| ())?;
    command.raw_arg(format!("/select,\"{text}\""));
    Ok(command)
}

#[cfg(windows)]
pub(crate) fn start_detached(command: &mut Command) -> Result<(), ()> {
    start_handler(command).map(|_| ()).map_err(|_| ())
}

/// Explorer belongs to the interactive desktop, outside the agent's Job.
/// Inherit preserves the no-console flag when opening a file with a timeout.
#[cfg(windows)]
fn start_handler(command: &mut Command) -> std::io::Result<std::process::Child> {
    use codevalanche_process_supervisor::windows_process::{spawn_interactive, InteractiveConsole};
    spawn_interactive(command, InteractiveConsole::Inherit)
}

#[cfg(not(windows))]
fn start_handler(command: &mut Command) -> std::io::Result<std::process::Child> {
    super::spawn_background(command)
}

#[cfg(any(not(windows), test))]
fn desktop_item(platform: DesktopPlatform, path: &Path) -> Result<Command, ()> {
    if platform == DesktopPlatform::MacOs {
        let mut command = SystemTool::MacOpen.command().map_err(|_| ())?;
        command.arg("-R").arg(path);
        Ok(command)
    } else {
        let mut command = SystemTool::XdgOpen.command().map_err(|_| ())?;
        command.arg(path.parent().unwrap_or(path));
        Ok(command)
    }
}

#[cfg(not(windows))]
pub fn reveal_item(path: &Path) -> Result<(), ()> {
    start_detached(&mut desktop_item(super::CURRENT, path)?)
}

pub fn can_open_files(platform: DesktopPlatform) -> bool {
    use DesktopPlatform::*;
    matches!(platform, Windows | MacOs | Linux)
}

/// A user-selected browser family. The platform resolves the installed program
/// and its one fixed settings page. Neither is supplied by the renderer.
pub fn open_browser_extensions(family: &'static str) -> Result<(), ()> {
    use std::process::Stdio;
    let mut command = SystemTool::BrowserExtensions(family)
        .command()
        .map_err(|_| ())?;
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    start_detached(&mut command)
}

#[test]
fn browser_extensions_only_prepare_the_matching_settings_page() {
    // Inspect the launch plan only. No real process, browser or user profile.
    for unsupported in ["", "file:///test", "chrome://history", "chrome --help", "../chrome"] {
        assert!(SystemTool::BrowserExtensions(unsupported).command().is_err());
    }
    for (name, settings) in [
        ("chrome", "chrome://extensions/"),
        ("brave", "brave://extensions/"),
        ("edge", "edge://extensions/"),
    ] {
        let tool = SystemTool::BrowserExtensions(name);
        match tool.command() {
            Ok(command) => {
                let program = Path::new(command.get_program());
                assert!(program.is_absolute() && program.is_file());
                assert_eq!(program, tool.executable().unwrap());
                assert_eq!(command.get_args().collect::<Vec<_>>(), [settings]);
            }
            Err(error) => assert_eq!(error.kind(), std::io::ErrorKind::NotFound),
        }
    }
}

fn file_command(platform: DesktopPlatform, path: &Path) -> Result<Command, ()> {
    let handler = match platform {
        DesktopPlatform::Windows => SystemTool::Explorer,
        DesktopPlatform::MacOs => SystemTool::MacFileOpen,
        DesktopPlatform::Linux if path.is_absolute() => SystemTool::XdgOpen,
        _ => return Err(()),
    };
    let mut command = handler.command().map_err(|_| ())?;
    if platform == DesktopPlatform::MacOs {
        command.arg("--");
    }
    command.arg(path);
    super::launch::hide_console(&mut command);
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    Ok(command)
}

/// The system's file opener on the file itself. Explorer's exit code says
/// nothing about whether it opened the file, so on Windows only a failure to
/// start counts; `open` on macOS must succeed.
pub fn open_externally(path: &Path, timeout: std::time::Duration) -> bool {
    let Ok(mut command) = file_command(super::CURRENT, path) else {
        return false;
    };
    let Ok(mut child) = start_handler(&mut command) else {
        return false;
    };
    let started = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return super::WINDOWS || status.success(),
            Ok(None) if started.elapsed() < timeout => {
                std::thread::sleep(std::time::Duration::from_millis(50))
            }
            _ => {
                let _ = child.kill();
                return false;
            }
        }
    }
}

/// Keep the model host's explicit SystemRoot and macOS folder-opening behavior.
pub fn reveal_model(path: &Path, system_root: Option<&str>) -> Result<(), ()> {
    #[cfg(windows)]
    {
        let mut command = reveal_model_command(path, system_root)?;
        start_detached(&mut command)
    }
    #[cfg(not(windows))]
    {
        let _ = system_root;
        start_detached(&mut model_folder(super::CURRENT, path)?)
    }
}

#[cfg(windows)]
fn reveal_model_command(path: &Path, system_root: Option<&str>) -> Result<Command, ()> {
    let root = system_root.unwrap_or(r"C:\Windows");
    let mut command = SystemTool::ExplorerIn(root.into())
        .command()
        .map_err(|_| ())?;
    command.arg(format!("/select,{}", path.display()));
    Ok(command)
}

#[cfg(any(not(windows), test))]
fn model_folder(platform: DesktopPlatform, path: &Path) -> Result<Command, ()> {
    uri_command(platform, path.parent().ok_or(())?.as_os_str())
}

#[test]
fn linux_links_go_to_the_desktop_handler() {
    use DesktopPlatform::*;
    let target = std::ffi::OsStr::new("https://example.invalid");
    assert_eq!(
        uri_command(Linux, target).unwrap().get_program(),
        "xdg-open"
    );
    assert_eq!(uri_command(MacOs, target).unwrap().get_program(), "open");
    assert!(uri_command(Windows, target).is_err());
}

#[cfg(test)]
#[path = "external_tests.rs"]
mod tests;

#[cfg(all(test, windows))]
#[test]
fn scheme_rejects_malformed_and_absent_handlers() {
    assert!(!url_scheme_registered("invalid\\path"));
    assert!(!url_scheme_registered("cvtestmissinghandler805f"));
}
