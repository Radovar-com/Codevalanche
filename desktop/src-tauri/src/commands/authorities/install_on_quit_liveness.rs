//! Live bug #37 (10 Oct 2026): a launch while the install at quit runs.
//!
//! The quit-time launch (`update_handoff_install_on_quit.rs`) starts the silent
//! installer about three seconds after the app closed, and the installer's
//! PREINSTALL hook stops the exact installed `Codevalanche.exe` before it
//! replaces a file. A person who reopened the app in that window got a session
//! that the installer then killed mid-use. The `.creator-installing.lock` marker
//! cannot answer "is an install running?": it appears only once PREINSTALL runs
//! (after the three-second wait) and an aborted install leaves it behind.
//!
//! The answer here comes from the OS. Before the installer chain is started,
//! the quitting app creates a named event, INHERITABLE, so the chain (`cmd`,
//! which waits for the installer, and the installer itself) holds it; the OS
//! destroys it when the last of them exits, whether the install finished,
//! failed or crashed. Nothing on disk can outlive the install.
//!
//! A launch that finds the event alive opens no window and exits at once (it
//! must not hold the executable the installer is about to replace, and it would
//! be killed anyway). Its intent is kept by a hidden PowerShell waiter outside
//! the install directory: when the event is gone it starts the (now updated)
//! app once, with the person's own token; no elevation, no relaunch of any
//! other kind. The waiter gives up after `RELAUNCH_WAIT_CEILING_MINUTES`.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// How long a deferred launch waits for the install at quit to end.
pub(crate) const RELAUNCH_WAIT_CEILING_MINUTES: u32 = 15;
const EVENT_ENV: &str = "CODEVALANCHE_INSTALL_ON_QUIT_EVENT";
const RELAUNCH_ENV: &str = "CODEVALANCHE_INSTALL_ON_QUIT_RELAUNCH";

/// `Local\Codevalanche.InstallOnQuit.<32 hex>`: one name per install directory,
/// so a second installed copy elsewhere is never held back by this one.
pub(crate) fn liveness_event_name(install_dir: &Path) -> String {
    let normalized = install_dir
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_lowercase();
    let digest = Sha256::digest(normalized.as_bytes());
    let hex: String = digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect();
    format!("Local\\Codevalanche.InstallOnQuit.{hex}")
}

/// The waiter: values travel in the environment, never through quoting.
pub(crate) fn deferred_launch_script() -> String {
    format!(
        "$ErrorActionPreference='Stop';$name=$env:{EVENT_ENV};$exe=$env:{RELAUNCH_ENV};\
         Remove-Item -Path Env:{EVENT_ENV},Env:{RELAUNCH_ENV};\
         $until=[DateTime]::UtcNow.AddMinutes({RELAUNCH_WAIT_CEILING_MINUTES});\
         while([DateTime]::UtcNow -lt $until){{$held=$null;\
         if(-not [System.Threading.EventWaitHandle]::TryOpenExisting($name,[ref]$held)){{Start-Process -FilePath $exe;exit 0}};\
         $held.Dispose();Start-Sleep -Milliseconds 500}};exit 1"
    )
}

/// Exactly what a deferred launch hands the OS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DeferredLaunch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(&'static str, String)>,
    /// Outside the install directory, so the waiter never holds a folder the
    /// installer must replace.
    pub current_dir: PathBuf,
}

pub(crate) fn deferred_launch(
    system_root: &Path,
    event_name: &str,
    executable: &Path,
    current_dir: &Path,
) -> DeferredLaunch {
    DeferredLaunch {
        program: system_root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
        args: [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
        ]
        .iter()
        .map(|arg| (*arg).to_owned())
        .chain(Some(deferred_launch_script()))
        .collect(),
        env: vec![
            (EVENT_ENV, event_name.to_owned()),
            (RELAUNCH_ENV, executable.to_string_lossy().into_owned()),
        ],
        current_dir: current_dir.to_path_buf(),
    }
}

#[cfg(windows)]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// This process's hold on the liveness event; dropping it closes the handle.
/// The installer chain keeps the copies it inherited.
pub(crate) struct LivenessHold {
    #[cfg(windows)]
    handle: windows_sys::Win32::Foundation::HANDLE,
}

impl Drop for LivenessHold {
    #[cfg(windows)]
    fn drop(&mut self) {
        // SAFETY: `handle` came from a successful CreateEventW and is closed once.
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
    #[cfg(not(windows))]
    fn drop(&mut self) {}
}

/// Creates the event, inheritable, right before the installer chain is spawned.
/// Refused when it already exists: an earlier install at quit is still running.
pub(crate) fn hold_liveness(event_name: &str) -> std::io::Result<LivenessHold> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, FALSE, TRUE};
        use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
        use windows_sys::Win32::System::Threading::CreateEventW;
        let name = wide(event_name);
        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: TRUE,
        };
        // SAFETY: `attributes` and `name` outlive the call; `name` is NUL-terminated.
        let handle = unsafe { CreateEventW(&attributes, TRUE, FALSE, name.as_ptr()) };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: read immediately after the call it describes.
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            // SAFETY: the handle was just returned and is closed once.
            unsafe { CloseHandle(handle) };
            return Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "an install at quit is already running",
            ));
        }
        Ok(LivenessHold { handle })
    }
    #[cfg(not(windows))]
    {
        let _ = event_name;
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "the install at quit is a Windows NSIS path",
        ))
    }
}

/// Whether an install at quit started for this event name is still running.
pub(crate) fn install_on_quit_running(event_name: &str) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, FALSE};
        use windows_sys::Win32::System::Threading::{OpenEventW, SYNCHRONIZATION_SYNCHRONIZE};
        let name = wide(event_name);
        // SAFETY: `name` is NUL-terminated and outlives the call.
        let handle = unsafe { OpenEventW(SYNCHRONIZATION_SYNCHRONIZE, FALSE, name.as_ptr()) };
        if handle.is_null() {
            return false;
        }
        // SAFETY: the handle was just returned and is closed once.
        unsafe { CloseHandle(handle) };
        true
    }
    #[cfg(not(windows))]
    {
        let _ = event_name;
        false
    }
}

/// The first step of `run()`, after logging: a launch during an install at quit
/// hands its intent to the waiter and exits before any window, lock or sidecar
/// exists. When the waiter cannot be started the launch still exits: a session
/// the installer would kill mid-use is worse than a click to repeat.
pub fn defer_launch_while_installing() {
    let Some(executable) = std::env::current_exe().ok() else {
        return;
    };
    let Some(install_dir) = executable.parent() else {
        return;
    };
    let event_name = liveness_event_name(install_dir);
    if !install_on_quit_running(&event_name) {
        return;
    }
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let launch = deferred_launch(&system_root, &event_name, &executable, &std::env::temp_dir());
    let waiter = spawn_deferred_launch(&launch);
    crate::logging::info(
        "launch deferred: the install at quit is still running",
        Some(serde_json::json!({
            "waiterStarted": waiter.is_ok(),
            "ceilingMinutes": RELAUNCH_WAIT_CEILING_MINUTES,
        })),
    );
    crate::logging::shutdown_file_logging();
    std::process::exit(0);
}

/// Starts a process meant to outlive this one (the relaunch waiter, the
/// reopen after a close). Listed in `scripts/disciplina/inventar-lansari.json`.
pub(crate) fn spawn_deferred_launch(launch: &DeferredLaunch) -> std::io::Result<()> {
    let mut command = std::process::Command::new(&launch.program);
    command
        .args(&launch.args)
        .current_dir(&launch.current_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    for (name, value) in &launch.env {
        command.env(name, value);
    }
    // The waiter relaunches the app after this process left: it must outlive it.
    #[cfg(windows)]
    let waiter = codevalanche_process_supervisor::windows_process::spawn_outliving_owner(&mut command);
    #[cfg(not(windows))]
    let waiter = codevalanche_platform::spawn_background(&mut command);
    waiter.map(|_| ())
}

#[cfg(test)]
#[path = "install_on_quit_liveness_tests.rs"]
mod tests;
