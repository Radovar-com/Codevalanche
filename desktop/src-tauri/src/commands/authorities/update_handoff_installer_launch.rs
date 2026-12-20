//! CV-015 (security audit, 17 Oct 2026): how an UNSIGNED staged installer is
//! handed to Windows, on every path that does it (open, dev install, install at
//! quit).
//!
//! Two defects lived here before:
//!
//!   * VERIFY, THEN LAUNCH LATER. The bytes were hashed through a handle that
//!     was dropped at once, and `cmd` started the installer about eight seconds
//!     later (a `ping` delay chained to `"<installer>"`). Anything that could write the
//!     staging directory had those seconds to swap the file the hash had just
//!     admitted.
//!   * A SHELL STRING. The installer path and `/D=` were interpolated into one
//!     raw `cmd` line, and only the install-at-quit path checked them for `cmd`
//!     syntax first.
//!
//! Now the bytes are hashed through ONE handle opened with `FILE_SHARE_READ`
//! only: while it is open nobody can write, truncate, delete or rename the
//! file. That handle is marked inheritable for the single `spawn` that starts
//! the installer itself — directly, an argv array, no shell — so the installer
//! process holds the lock on its own image for as long as it runs. There is no
//! moment between the hash and the running installer in which the file is
//! unlocked. The delay `cmd`/`ping` provided (let the shell finish exiting
//! before PREINSTALL looks for it) is now the installer's own: `/WAITPID=<pid>`
//! makes PREINSTALL wait, bounded, for this process to end
//! (`installer-hooks.nsh`, `codevalancheDesktopWaitForLaunchingShell`).
//!
//! NSIS reads `/D=` only as the LAST argument and only UNQUOTED, so it cannot be
//! an ordinary argv element (the standard library would quote a path with a
//! space). It is appended verbatim, after `is_cmd_safe_path` proved the
//! directory carries no quote, no control character and nothing a command
//! interpreter would read as syntax.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use sha2::{Digest, Sha512};

use super::{StagedInstaller, STAGED_INSTALLER_MISSING, STAGED_INSTALLER_UNTRUSTED};
use crate::commands::authorities::install_on_quit_liveness::hold_liveness;

/// A staged installer path, or the install directory handed to it, that is not
/// safe to put on a command line.
pub const INSTALLER_PATH_UNSAFE: &str = "update_installer_path_unsafe";

/// A path that is absolute and that neither NSIS nor any command interpreter
/// could read as anything but one path: no quote (NSIS takes `/D=` raw to the
/// end of the line), no control character, and none of `cmd`'s syntax
/// characters. Applied to the package AND the install directory on every
/// unsigned launch path.
pub(crate) fn is_cmd_safe_path(path: &Path) -> bool {
    let text = path.to_string_lossy();
    path.is_absolute()
        && !text.is_empty()
        && text.trim() == text
        && !text
            .chars()
            .any(|c| matches!(c, '"' | '&' | '|' | '<' | '>' | '^' | '%' | '!') || c.is_control())
}

/// The staged installer, hashed and LOCKED: the file this handle names cannot
/// be written, deleted or renamed while the handle (or an inherited copy of it
/// in the installer process) is open.
pub(crate) struct VerifiedInstaller {
    file: File,
    path: PathBuf,
}

impl VerifiedInstaller {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// Whether a child created now inherits the lock. Only ever `true` around
    /// the single spawn of the installer itself.
    #[cfg(windows)]
    fn set_inheritable(&self, inheritable: bool) -> std::io::Result<()> {
        use std::os::windows::io::AsRawHandle as _;
        use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT};
        // SAFETY: the handle is owned by `self.file` and live for the call.
        let changed = unsafe {
            SetHandleInformation(
                self.file.as_raw_handle() as HANDLE,
                HANDLE_FLAG_INHERIT,
                if inheritable { HANDLE_FLAG_INHERIT } else { 0 },
            )
        };
        if changed == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(not(windows))]
    fn set_inheritable(&self, _inheritable: bool) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(windows)]
fn open_exclusive_for_execution(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt as _;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ};
    // FILE_SHARE_READ and nothing else: no writer, no delete, no rename (a
    // rename needs DELETE access, which this share mode denies) while it is
    // open. OPEN_REPARSE_POINT: a link is opened as itself and refused below,
    // never followed to bytes somewhere else.
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(windows))]
fn open_exclusive_for_execution(path: &Path) -> std::io::Result<File> {
    File::open(path)
}

/// The opened handle names one regular, single-link file of `expected_size`
/// bytes — asked of the HANDLE, so it describes the bytes about to be hashed.
#[cfg(windows)]
fn handle_is_single_regular_file(file: &File, expected_size: u64) -> bool {
    use std::os::windows::io::AsRawHandle as _;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT,
    };
    let mut information = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    // SAFETY: `file` owns a live handle; `information` is writable storage of
    // the required type.
    let read = unsafe {
        GetFileInformationByHandle(
            file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            information.as_mut_ptr(),
        )
    };
    if read == 0 {
        return false;
    }
    // SAFETY: the call succeeded, so the structure is initialized.
    let information = unsafe { information.assume_init() };
    let size = (u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow);
    information.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == 0
        && information.nNumberOfLinks == 1
        && size == expected_size
}

#[cfg(not(windows))]
fn handle_is_single_regular_file(file: &File, expected_size: u64) -> bool {
    file.metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() == expected_size)
}

/// Opens the staged installer under the exclusive share mode above and checks,
/// through that same handle, exactly what the dev feed announced: one regular
/// file, the exact size, the exact SHA-512. A file someone else holds open for
/// writing cannot be opened this way and is refused.
pub(crate) fn lock_and_verify_staged_installer(
    staged: &StagedInstaller,
) -> Result<VerifiedInstaller, &'static str> {
    let mut file = open_exclusive_for_execution(&staged.package_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            STAGED_INSTALLER_MISSING
        } else {
            STAGED_INSTALLER_UNTRUSTED
        }
    })?;
    if !handle_is_single_regular_file(&file, staged.size_bytes) {
        return Err(STAGED_INSTALLER_UNTRUSTED);
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| STAGED_INSTALLER_UNTRUSTED)?;
    let mut hasher = Sha512::new();
    let mut buffer = vec![0u8; 1 << 20];
    let mut total = 0u64;
    loop {
        let read = file.read(&mut buffer).map_err(|_| STAGED_INSTALLER_UNTRUSTED)?;
        if read == 0 {
            break;
        }
        total += read as u64;
        hasher.update(&buffer[..read]);
    }
    if total != staged.size_bytes || BASE64_STANDARD.encode(hasher.finalize()) != staged.sha512 {
        return Err(STAGED_INSTALLER_UNTRUSTED);
    }
    Ok(VerifiedInstaller {
        file,
        path: staged.package_path.clone(),
    })
}

/// Exactly what an unsigned installer launch hands the OS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InstallerLaunch {
    /// The verified installer itself. Never `cmd`, never any shell.
    pub program: PathBuf,
    /// One argv element each, quoted (when needed) by the standard library.
    pub args: Vec<String>,
    /// `/D=<dir>`, appended verbatim as the LAST argument (NSIS's own rule).
    pub install_dir_argument: Option<String>,
    /// `__COMPAT_LAYER`, when Windows must be told never to elevate it.
    pub compat_layer: Option<&'static str>,
    pub creation_flags: u32,
    /// Live bug #37: the named event the installer holds while it runs.
    pub liveness_event: Option<String>,
}

impl InstallerLaunch {
    /// The arguments as the installer reads them (tests compare it).
    #[cfg(test)]
    pub(crate) fn arguments_line(&self) -> String {
        self.args
            .iter()
            .map(String::as_str)
            .chain(self.install_dir_argument.as_deref())
            .collect::<Vec<_>>()
            .join(" ")
    }
}

/// `/WAITPID=<pid>`: PREINSTALL waits (bounded) for this process to end before
/// it looks for a running Codevalanche — the job the `ping` delay used to do.
pub(crate) fn wait_for_process_argument(process_id: u32) -> String {
    format!("/WAITPID={process_id}")
}

/// `/D=<dir>`, or a refusal when the directory could be misread.
pub(crate) fn install_dir_argument(install_dir: &Path) -> Result<String, &'static str> {
    if !is_cmd_safe_path(install_dir) {
        return Err(INSTALLER_PATH_UNSAFE);
    }
    Ok(format!("/D={}", install_dir.to_string_lossy()))
}

/// Starts the verified installer, holding the lock across process creation and
/// handing an inherited copy of it to the installer.
pub(crate) fn spawn_verified_installer(
    launch: &InstallerLaunch,
    verified: &VerifiedInstaller,
) -> std::io::Result<u64> {
    if launch.program != verified.path() || !is_cmd_safe_path(&launch.program) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "the launch does not name the verified installer",
        ));
    }
    if let Some(argument) = &launch.install_dir_argument {
        let safe = argument
            .strip_prefix("/D=")
            .is_some_and(|dir| is_cmd_safe_path(Path::new(dir)));
        if !safe {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "unsafe install directory argument",
            ));
        }
    }
    // Held across the spawn so the installer inherits it (live bug #37).
    let _liveness = match &launch.liveness_event {
        Some(name) => Some(hold_liveness(name)?),
        None => None,
    };
    let mut command = std::process::Command::new(&launch.program);
    command.args(&launch.args);
    if let Some(layer) = launch.compat_layer {
        command.env("__COMPAT_LAYER", layer);
    }
    verified.set_inheritable(true)?;
    let spawned = spawn_installer_process(&mut command, launch);
    let _ = verified.set_inheritable(false);
    spawned.map(u64::from)
}

/// P34 (execuție 36): the installer runs outside the app's package identity,
/// so its HKCU writes (Apps & Features, the recovery RunOnce) are the real ones
/// also when the app was started from a packaged app.
#[cfg(windows)]
fn spawn_installer_process(command: &mut std::process::Command, launch: &InstallerLaunch) -> std::io::Result<u32> {
    let tail = launch.install_dir_argument.as_deref().map(std::ffi::OsStr::new);
    codevalanche_process_supervisor::windows_process::spawn_outside_package(command, tail, launch.creation_flags)
}
#[cfg(not(windows))]
fn spawn_installer_process(command: &mut std::process::Command, launch: &InstallerLaunch) -> std::io::Result<u32> {
    if let Some(argument) = &launch.install_dir_argument {
        command.arg(argument);
    }
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    Ok(command.spawn()?.id())
}
