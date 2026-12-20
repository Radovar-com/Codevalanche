//! Existing Windows observation functions; only visibility changes for delegation.

pub(super) fn system_idle_seconds() -> u64 {
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: `info` is a correctly-sized, initialised structure this scope owns.
    if unsafe { GetLastInputInfo(&mut info) } == 0 {
        return 0;
    }
    // SAFETY: GetTickCount takes no pointers or handles and has no caller preconditions.
    let now = unsafe { GetTickCount() };
    // Both are 32-bit tick counts that wrap every ~49 days. `wrapping_sub` is
    // the right arithmetic across that wrap; a saturating subtract would report
    // a machine as freshly used for 49 days after the wrap.
    u64::from(now.wrapping_sub(info.dwTime)) / 1_000
}

pub(super) fn read_power_status() -> Option<(u8, u8)> {
    use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

    let mut status = SYSTEM_POWER_STATUS::default();
    // SAFETY: the structure is owned by this scope and fully written by the call.
    if unsafe { GetSystemPowerStatus(&mut status) } == 0 {
        return None;
    }
    Some((status.ACLineStatus, status.BatteryLifePercent))
}

