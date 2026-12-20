//! Windows owns the lease, so a dead process cannot strand it on disk.
//! The mutex is scoped to logon/session/window-station/desktop, not a profile path.
use std::collections::HashSet;
use std::marker::PhantomData;
use std::rc::Rc;
use std::sync::{Mutex, OnceLock};

use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode};
use sha2::{Digest, Sha256};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Security::{
    GetTokenInformation, TokenStatistics, TOKEN_QUERY, TOKEN_STATISTICS,
};
use windows::Win32::System::StationsAndDesktops::{
    GetProcessWindowStation, GetThreadDesktop, GetUserObjectInformationW, UOI_NAME,
};
use windows::Win32::System::Threading::{
    CreateMutexW, GetCurrentProcess, GetCurrentThreadId, OpenProcessToken, ReleaseMutex,
    WaitForSingleObject,
};

static HELD: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

#[derive(Debug)]
pub struct DesktopLease {
    handle: HANDLE,
    name: String,
    // Windows mutex ownership is thread-bound. Never move the guard to a worker.
    _thread_bound: PhantomData<Rc<()>>,
}

impl DesktopLease {
    pub fn acquire() -> Result<Self, ComputerUseError> {
        let name = desktop_mutex_name()?;
        let mut held = HELD
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| unavailable("lease registry poisoned"))?;
        // Win32 mutex acquisition is recursive on one thread. Our public lease is not.
        if held.contains(&name) {
            return Err(busy());
        }
        let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        // SAFETY: wide is a live NUL-terminated UTF-16 name during CreateMutexW; the returned handle is owned until released/closed on this thread.
        let handle = unsafe { CreateMutexW(None, false, PCWSTR(wide.as_ptr())) }
            .map_err(|_| unavailable("create desktop mutex"))?;
        // SAFETY: handle comes from a successful CreateMutexW and remains open during the nonblocking wait.
        match unsafe { WaitForSingleObject(handle, 0) } {
            WAIT_OBJECT_0 | WAIT_ABANDONED => {
                held.insert(name.clone());
                Ok(Self {
                    handle,
                    name,
                    _thread_bound: PhantomData,
                })
            }
            status => {
                // SAFETY: This is the sole owned mutex handle; acquisition failed so it is closed without ReleaseMutex.
                let _ = unsafe { CloseHandle(handle) };
                if status == WAIT_TIMEOUT {
                    Err(busy())
                } else {
                    Err(unavailable("acquire desktop mutex"))
                }
            }
        }
    }
}

impl Drop for DesktopLease {
    fn drop(&mut self) {
        // SAFETY: This guard owns the acquired mutex on its creating thread, enforced by PhantomData<Rc<()>>; release precedes its single CloseHandle.
        unsafe {
            let _ = ReleaseMutex(self.handle);
            let _ = CloseHandle(self.handle);
        }
        if let Ok(mut held) = HELD.get_or_init(Default::default).lock() {
            held.remove(&self.name);
        }
    }
}

fn desktop_mutex_name() -> Result<String, ComputerUseError> {
    // SAFETY: All token/statistics output pointers refer to initialized local storage with exact sizes; opened token is closed and desktop/station handles remain borrowed.
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)
            .map_err(|_| unavailable("open current logon identity"))?;
        let mut statistics = TOKEN_STATISTICS::default();
        let mut returned = 0;
        let result = GetTokenInformation(
            token,
            TokenStatistics,
            Some((&mut statistics as *mut TOKEN_STATISTICS).cast()),
            u32::try_from(std::mem::size_of::<TOKEN_STATISTICS>())
                .map_err(|_| unavailable("token statistics size"))?,
            &mut returned,
        );
        let _ = CloseHandle(token);
        result.map_err(|_| unavailable("read current logon identity"))?;
        let station = GetProcessWindowStation().map_err(|_| unavailable("read window station"))?;
        let desktop =
            GetThreadDesktop(GetCurrentThreadId()).map_err(|_| unavailable("read desktop"))?;
        // Local\\ is the OS-session namespace; AuthenticationId separates logons.
        let scope = format!(
            "{}:{}:{}:{}",
            statistics.AuthenticationId.HighPart,
            statistics.AuthenticationId.LowPart,
            object_name(HANDLE(station.0))?,
            object_name(HANDLE(desktop.0))?
        );
        Ok(format!(
            "Local\\Radovar.Codevalanche.ComputerUse.v2.{:x}",
            Sha256::digest(scope.as_bytes())
        ))
    }
}

fn object_name(handle: HANDLE) -> Result<String, ComputerUseError> {
    // SAFETY: USER32 validates the opaque handle. The queried byte count is bounded, the u16 buffer holds that capacity, and the second query receives its actual allocated size.
    unsafe {
        let mut needed = 0;
        let _ = GetUserObjectInformationW(handle, UOI_NAME, None, 0, Some(&mut needed));
        if !(2..=65_536).contains(&needed) {
            return Err(unavailable("invalid desktop identity size"));
        }
        let mut name = vec![0u16; (needed as usize).div_ceil(2)];
        GetUserObjectInformationW(
            handle,
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            needed,
            Some(&mut needed),
        )
        .map_err(|_| unavailable("read desktop identity"))?;
        let length = name
            .iter()
            .position(|unit| *unit == 0)
            .ok_or_else(|| unavailable("unterminated desktop identity"))?;
        String::from_utf16(
            name.get(..length)
                .ok_or_else(|| unavailable("desktop identity size"))?,
        )
        .map_err(|_| unavailable("invalid desktop identity"))
    }
}

fn busy() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::SessionBusy,
        "Another Codevalanche run owns Computer Use on this interactive desktop.",
        true,
    )
}
fn unavailable(operation: &str) -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::Unavailable,
        format!("Computer Use ownership could not {operation}."),
        false,
    )
}
