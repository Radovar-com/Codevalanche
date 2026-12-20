#![allow(unsafe_code)]

use std::ffi::OsStr;
use std::fs;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt as _;
use std::path::{Path, PathBuf};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_CANCELLED, ERROR_ELEVATION_REQUIRED, HANDLE,
};
use windows_sys::Win32::System::Threading::{
    GetProcessId, OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Shell::{
    ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS,
    SHELLEXECUTEINFOW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchMode {
    Open,
    Install,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchError {
    ElevationRequired,
    ElevationCancelled,
    ProcessImageMismatch,
    ProcessCreationFailed,
}

impl LaunchError {
    pub fn code(self) -> &'static str {
        match self {
            Self::ElevationRequired => "elevation_required",
            Self::ElevationCancelled => "elevation_cancelled",
            Self::ProcessImageMismatch => "process_image_mismatch",
            Self::ProcessCreationFailed => "handoff_process_creation_failed",
        }
    }
}

pub fn map_shell_error(error: u32) -> LaunchError {
    if error == ERROR_CANCELLED {
        LaunchError::ElevationCancelled
    } else if error == ERROR_ELEVATION_REQUIRED {
        LaunchError::ElevationRequired
    } else {
        LaunchError::ProcessCreationFailed
    }
}

pub struct LaunchedProcess {
    handle: HANDLE,
    process_id: u32,
    image_path: PathBuf,
}

impl LaunchedProcess {
    pub fn process_id(&self) -> u32 {
        self.process_id
    }

    pub fn image_path(&self) -> &Path {
        &self.image_path
    }

    pub fn terminate(&self) {
        // SAFETY: handle remains owned and live until Drop.
        unsafe { TerminateProcess(self.handle, 127) };
    }
}

impl Drop for LaunchedProcess {
    fn drop(&mut self) {
        // SAFETY: this wrapper owns exactly one process handle.
        unsafe { CloseHandle(self.handle) };
    }
}

fn wide_null(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

fn query_process_image(handle: HANDLE) -> Result<PathBuf, LaunchError> {
    let mut image = vec![0u16; 32_768];
    let mut image_len = 32_768u32;
    // SAFETY: buffer is writable for image_len UTF-16 code units and handle is live.
    if unsafe { QueryFullProcessImageNameW(handle, 0, image.as_mut_ptr(), &mut image_len) } == 0 {
        return Err(LaunchError::ProcessCreationFailed);
    }
    image.truncate(image_len as usize);
    Ok(PathBuf::from(String::from_utf16_lossy(&image)))
}

fn image_matches(handle: HANDLE, expected: &Path) -> Result<PathBuf, LaunchError> {
    let image_path = query_process_image(handle)?;
    let exact = fs::canonicalize(expected)
        .ok()
        .zip(fs::canonicalize(&image_path).ok())
        .is_some_and(|(expected, actual)| expected == actual);
    if exact {
        Ok(image_path)
    } else {
        Err(LaunchError::ProcessImageMismatch)
    }
}

fn shell_execute(
    path: &Path,
    verb: &str,
    parameters: Option<&str>,
) -> Result<LaunchedProcess, LaunchError> {
    let path_wide = wide_null(path.as_os_str());
    let verb_wide = wide_null(OsStr::new(verb));
    let parameters_wide = parameters.map(|value| wide_null(OsStr::new(value)));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: u32::try_from(size_of::<SHELLEXECUTEINFOW>())
            .map_err(|_| LaunchError::ProcessCreationFailed)?,
        ..SHELLEXECUTEINFOW::default()
    };
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    info.lpVerb = verb_wide.as_ptr();
    info.lpFile = path_wide.as_ptr();
    info.lpParameters = parameters_wide
        .as_ref()
        .map_or(std::ptr::null(), |value| value.as_ptr());
    info.nShow = SW_SHOWNORMAL;
    // SAFETY: info is initialized as required and its backing strings remain live.
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        // SAFETY: called immediately after the failed Win32 call.
        return Err(map_shell_error(unsafe { GetLastError() }));
    }
    if info.hProcess.is_null() {
        return Err(LaunchError::ProcessCreationFailed);
    }
    // SAFETY: ShellExecuteExW returned an owned live process handle.
    let process_id = unsafe { GetProcessId(info.hProcess) };
    if process_id == 0 {
        // SAFETY: handle is owned here and has not been wrapped yet.
        unsafe { CloseHandle(info.hProcess) };
        return Err(LaunchError::ProcessCreationFailed);
    }
    let image_path = match image_matches(info.hProcess, path) {
        Ok(image_path) => image_path,
        Err(error) => {
            // SAFETY: ShellExecuteExW transferred this live process handle to
            // us; it has not been wrapped or closed. Termination is requested
            // before the sole CloseHandle, with no later handle access.
            unsafe {
                TerminateProcess(info.hProcess, 126);
                CloseHandle(info.hProcess);
            }
            return Err(error);
        }
    };
    Ok(LaunchedProcess {
        handle: info.hProcess,
        process_id,
        image_path,
    })
}

pub fn verify_live_process_image(process_id: u32, expected: &Path) -> Result<(), LaunchError> {
    // SAFETY: requested handle is query-only and closed on every path below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id) };
    if handle.is_null() {
        return Err(LaunchError::ProcessCreationFailed);
    }
    let result = image_matches(handle, expected).map(|_| ());
    // SAFETY: OpenProcess returned this owned handle, still live after the
    // synchronous image query. This is its only close on this path.
    unsafe { CloseHandle(handle) };
    result
}

pub fn launch_exact(path: &Path, mode: LaunchMode) -> Result<LaunchedProcess, LaunchError> {
    match mode {
        LaunchMode::Open => match shell_execute(path, "open", None) {
            Err(LaunchError::ElevationRequired) => shell_execute(path, "runas", None),
            result => result,
        },
        LaunchMode::Install => match shell_execute(path, "open", Some("/S --force-run")) {
            Err(LaunchError::ElevationRequired) => {
                shell_execute(path, "runas", Some("/S --force-run"))
            }
            result => result,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_errors_preserve_elevation_required_and_user_cancellation() {
        assert_eq!(map_shell_error(740), LaunchError::ElevationRequired);
        assert_eq!(map_shell_error(1223), LaunchError::ElevationCancelled);
        assert_eq!(map_shell_error(5), LaunchError::ProcessCreationFailed);
        assert_eq!(LaunchError::ElevationRequired.code(), "elevation_required");
        assert_eq!(
            LaunchError::ElevationCancelled.code(),
            "elevation_cancelled"
        );
    }
}
