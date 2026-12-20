//! Async zero is not proof of release unless the input context is readable.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeyState {
    Down,
    Up,
    Unknown,
}
#[derive(Clone)]
pub(crate) struct InputStateSnapshot {
    pub readable: bool,
    pub swapped: bool,
    pub keys: [KeyState; 256],
}
impl InputStateSnapshot {
    #[cfg(test)]
    pub fn up() -> Self {
        Self {
            readable: true,
            swapped: false,
            keys: [KeyState::Up; 256],
        }
    }
}

use windows::core::BOOL;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, IsValidSid,
    TokenIntegrityLevel, TokenStatistics, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_STATISTICS,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetThreadDesktop, GetUserObjectInformationW, OpenInputDesktop,
    DESKTOP_ACCESS_FLAGS, DESKTOP_CONTROL_FLAGS, DESKTOP_HOOKCONTROL, DESKTOP_READOBJECTS, UOI_IO,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentThread, GetCurrentThreadId, OpenProcess, OpenProcessToken,
    OpenThreadToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, SM_SWAPBUTTON,
};

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: Handle is created only from successful token/process opens; Drop closes its sole owned handle once.
        let _ = unsafe { CloseHandle(self.0) };
    }
}
#[derive(PartialEq, Eq)]
struct Context {
    desktop: usize,
    foreground: usize,
    thread: u32,
    pid: u32,
    own: TokenIdentity,
    target: TokenIdentity,
}
#[derive(PartialEq, Eq)]
struct TokenIdentity {
    integrity: u32,
    auth: (i32, u32),
    id: (i32, u32),
}

/// Neither an open desktop handle alone nor GetLastError==0 proves that
/// GetAsyncKeyState can read the foreground thread. Check all documented
/// failure contexts on both sides of the sample, and keep failures Unknown.
pub(crate) fn sample_os_input() -> InputStateSnapshot {
    let before = readable_context();
    // SAFETY: SM_SWAPBUTTON is a documented scalar index and GetSystemMetrics takes no borrowed memory.
    let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0;
    let mut keys = [KeyState::Up; 256];
    for (key, state) in (1..=255).zip(keys.iter_mut().skip(1)) {
        // SAFETY: The virtual-key loop is restricted to 1..=255, the documented GetAsyncKeyState range; the API takes no pointers.
        *state = if unsafe { GetAsyncKeyState(key) } < 0 {
            KeyState::Down
        } else {
            KeyState::Up
        };
    }
    let after = readable_context();
    finish_sample(
        before,
        after,
        swapped,
        // SAFETY: SM_SWAPBUTTON is a documented scalar index and GetSystemMetrics takes no borrowed memory.
        unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0,
        keys,
    )
}
fn finish_sample(
    before: Option<Context>,
    after: Option<Context>,
    swapped: bool,
    swapped_after: bool,
    mut keys: [KeyState; 256],
) -> InputStateSnapshot {
    let readable = before.is_some() && before == after && swapped == swapped_after;
    if !readable {
        for key in &mut keys {
            if *key == KeyState::Up {
                *key = KeyState::Unknown;
            }
        }
    }
    InputStateSnapshot {
        readable,
        swapped,
        keys,
    }
}
fn readable_context() -> Option<Context> {
    // SAFETY: Every Win32 output uses initialized local storage and its actual size. Owned handles are closed; desktop/current process/thread handles stay borrowed for the synchronous queries.
    unsafe {
        let desktop = GetThreadDesktop(GetCurrentThreadId()).ok()?;
        let mut active = BOOL(0);
        GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_IO,
            Some((&mut active as *mut BOOL).cast()),
            u32::try_from(std::mem::size_of::<BOOL>()).ok()?,
            None,
        )
        .ok()?;
        if !active.as_bool() {
            return None;
        }
        // Require the access GetAsyncKeyState documents for a foreign foreground.
        let input = OpenInputDesktop(
            DESKTOP_CONTROL_FLAGS(0),
            false,
            DESKTOP_ACCESS_FLAGS(DESKTOP_HOOKCONTROL.0 | DESKTOP_READOBJECTS.0),
        )
        .ok()?;
        let _ = CloseDesktop(input);
        let foreground = GetForegroundWindow();
        if foreground.0.is_null() {
            return None;
        }
        let mut pid = 0;
        let thread = GetWindowThreadProcessId(foreground, Some(&mut pid));
        if thread == 0 || pid == 0 {
            return None;
        }
        let own_token = effective_token()?;
        let process = Handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        let target_token = process_token(process.0)?;
        let own = token_identity(own_token.0)?;
        let target = token_identity(target_token.0)?;
        // UIAccess could grant additional access, but never infer it. Higher IL,
        // inaccessible/protected tokens and another logon remain Unknown.
        if !permitted_tokens(&own, &target) {
            return None;
        }
        Some(Context {
            desktop: desktop.0 as usize,
            foreground: foreground.0 as usize,
            thread,
            pid,
            own,
            target,
        })
    }
}
fn permitted_tokens(own: &TokenIdentity, target: &TokenIdentity) -> bool {
    own.integrity >= target.integrity && own.auth == target.auth
}
fn effective_token() -> Option<Handle> {
    // SAFETY: Token outputs refer to live HANDLE storage. Pseudo-handles are used only for querying and only successful token opens become owned Handle guards.
    unsafe {
        let mut token = HANDLE::default();
        match OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, &mut token) {
            Ok(()) => Some(Handle(token)),
            Err(error) if error.code().0 as u32 == 0x8007_03f0 => {
                process_token(GetCurrentProcess())
            } // ERROR_NO_TOKEN only
            Err(_) => None,
        }
    }
}
fn process_token(process: HANDLE) -> Option<Handle> {
    // SAFETY: OpenProcessToken treats process as an opaque OS handle and validates it; the writable local token output becomes owned only on success.
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
        Some(Handle(token))
    }
}
fn token_identity(token: HANDLE) -> Option<TokenIdentity> {
    // SAFETY: Token outputs use exact-sized initialized statistics or a checked, usize-aligned buffer. SID pointers are supplied by a successful token query and validated before subauthority access.
    unsafe {
        let mut statistics = TOKEN_STATISTICS::default();
        let mut needed = 0;
        GetTokenInformation(
            token,
            TokenStatistics,
            Some((&mut statistics as *mut TOKEN_STATISTICS).cast()),
            u32::try_from(std::mem::size_of::<TOKEN_STATISTICS>()).ok()?,
            &mut needed,
        )
        .ok()?;
        let mut label_bytes = 0;
        let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut label_bytes);
        if label_bytes < u32::try_from(std::mem::size_of::<TOKEN_MANDATORY_LABEL>()).ok()?
            || label_bytes > 16_384
        {
            return None;
        }
        let mut buffer =
            vec![0usize; (label_bytes as usize).div_ceil(std::mem::size_of::<usize>())];
        GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buffer.as_mut_ptr().cast()),
            label_bytes,
            &mut needed,
        )
        .ok()?;
        let label = &*(buffer.as_ptr() as *const TOKEN_MANDATORY_LABEL);
        if !IsValidSid(label.Label.Sid).as_bool() {
            return None;
        }
        let count = *GetSidSubAuthorityCount(label.Label.Sid);
        if count == 0 {
            return None;
        }
        Some(TokenIdentity {
            integrity: *GetSidSubAuthority(label.Label.Sid, u32::from(count - 1)),
            auth: (
                statistics.AuthenticationId.HighPart,
                statistics.AuthenticationId.LowPart,
            ),
            id: (statistics.TokenId.HighPart, statistics.TokenId.LowPart),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn context() -> Context {
        Context {
            desktop: 1,
            foreground: 2,
            thread: 3,
            pid: 4,
            own: TokenIdentity {
                integrity: 0x2000,
                auth: (0, 1),
                id: (0, 2),
            },
            target: TokenIdentity {
                integrity: 0x2000,
                auth: (0, 1),
                id: (0, 3),
            },
        }
    }
    #[test]
    fn v201_zero_from_unavailable_or_changing_context_is_unknown() {
        let unavailable = finish_sample(None, None, false, false, [KeyState::Up; 256]);
        assert!(!unavailable.readable);
        assert_eq!(unavailable.keys[0xa2], KeyState::Unknown);
        let mut after = context();
        after.desktop = 9;
        assert!(
            !finish_sample(
                Some(context()),
                Some(after),
                false,
                false,
                [KeyState::Up; 256]
            )
            .readable
        );
        assert!(
            !finish_sample(
                Some(context()),
                Some(context()),
                false,
                true,
                [KeyState::Up; 256]
            )
            .readable
        );
    }
    #[test]
    fn v201_uipi_or_another_logon_never_certifies_zero_as_released() {
        let mut source = context();
        source.target.integrity = 0x3000;
        assert!(!permitted_tokens(&source.own, &source.target));
        source.target.integrity = 0x2000;
        source.target.auth = (0, 9);
        assert!(!permitted_tokens(&source.own, &source.target));
        assert!(permitted_tokens(&context().own, &context().target));
    }
    #[test]
    fn v201_stable_readable_context_can_certify_up_and_preserves_down() {
        let mut keys = [KeyState::Up; 256];
        keys[0xa3] = KeyState::Down;
        let snapshot = finish_sample(Some(context()), Some(context()), true, true, keys);
        assert!(snapshot.readable);
        assert!(snapshot.swapped);
        assert_eq!(snapshot.keys[0xa2], KeyState::Up);
        assert_eq!(snapshot.keys[0xa3], KeyState::Down);
    }
}
