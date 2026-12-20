use sha2::{Digest, Sha256};

#[cfg(windows)]
pub fn process_start_ticks(pid: u32) -> Option<u64> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME},
        System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    if pid == 0 {
        return None;
    }
    // SAFETY: the OS validates the PID and handle; all FILETIME out-pointers live
    // until the call returns, and the owned process handle is always closed.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let (mut created, mut exited, mut kernel, mut user) = (
            std::mem::zeroed::<FILETIME>(),
            std::mem::zeroed::<FILETIME>(),
            std::mem::zeroed::<FILETIME>(),
            std::mem::zeroed::<FILETIME>(),
        );
        let ok = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        CloseHandle(handle);
        if !ok {
            return None;
        }
        Some(
            ((created.dwHighDateTime as u64) << 32 | created.dwLowDateTime as u64)
                + 504_911_232_000_000_000,
        )
    }
}
#[cfg(windows)]
pub fn process_alive(pid: u32) -> Option<bool> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER},
        System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    if pid == 0 {
        return Some(false);
    }
    // SAFETY: owned handle and valid out-pointer, checked before use.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return if GetLastError() == ERROR_INVALID_PARAMETER {
                Some(false)
            } else {
                None
            };
        }
        let mut code = 0;
        let ok = GetExitCodeProcess(h, &mut code) != 0;
        CloseHandle(h);
        if ok {
            Some(code == 259)
        } else {
            None
        }
    }
}
#[cfg(windows)]
pub fn process_fingerprint(pid: u32) -> Option<String> {
    let ticks = process_start_ticks(pid)?;
    Some(format!(
        "{:x}",
        Sha256::digest(format!("win32:{pid}:{ticks}").as_bytes())
    ))
}
#[cfg(target_os = "linux")]
pub fn process_fingerprint(pid: u32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let start = stat[stat.rfind(')')? + 2..]
        .split_whitespace()
        .nth(19)?
        .to_owned();
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some(format!(
        "{:x}",
        Sha256::digest(format!("linux:{pid}:{}:{start}", boot.trim()).as_bytes())
    ))
}
#[cfg(target_os = "linux")]
pub fn process_alive(pid: u32) -> Option<bool> {
    if pid == 0 {
        Some(false)
    } else {
        Some(std::path::Path::new(&format!("/proc/{pid}")).exists())
    }
}
#[cfg(not(any(windows, target_os = "linux")))]
pub fn process_fingerprint(pid: u32) -> Option<String> {
    let output = std::process::Command::new("ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let started = String::from_utf8(output.stdout).ok()?;
    if started.trim().is_empty() {
        return None;
    }
    Some(format!(
        "{:x}",
        Sha256::digest(format!("darwin:{pid}:{}", started.trim()).as_bytes())
    ))
}
#[cfg(not(any(windows, target_os = "linux")))]
pub fn process_alive(pid: u32) -> Option<bool> {
    process_fingerprint(pid).map(|_| true)
}
pub fn process_matches(pid: u32, expected: &str) -> bool {
    process_alive(pid) == Some(true) && process_fingerprint(pid).as_deref() == Some(expected)
}

#[cfg(windows)]
pub fn process_started_at_ms() -> Option<i64> {
    process_started_at_ms_for(std::process::id())
}

#[cfg(windows)]
pub(super) fn process_started_at_ms_for(pid: u32) -> Option<i64> {
    let ticks = process_start_ticks(pid)?;
    ticks
        .checked_sub(621_355_968_000_000_000)
        .map(|ticks| (ticks / 10_000) as i64)
}

#[cfg(target_os = "linux")]
pub fn process_started_at_ms() -> Option<i64> {
    process_started_at_ms_for(std::process::id())
}

#[cfg(target_os = "linux")]
pub(super) fn process_started_at_ms_for(pid: u32) -> Option<i64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let ticks = stat[stat.rfind(')')? + 2..]
        .split_whitespace()
        .nth(19)?
        .parse::<i64>()
        .ok()?;
    let boot = std::fs::read_to_string("/proc/stat")
        .ok()?
        .lines()
        .find_map(|line| {
            line.strip_prefix("btime ")
                .and_then(|s| s.parse::<i64>().ok())
        })?;
    // SAFETY: sysconf takes an integer selector and no pointers.
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    if hz <= 0 {
        return None;
    }
    Some(boot * 1000 + ticks * 1000 / hz)
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn process_started_at_ms() -> Option<i64> {
    process_started_at_ms_for(std::process::id())
}

#[cfg(not(any(windows, target_os = "linux")))]
pub(super) fn process_started_at_ms_for(pid: u32) -> Option<i64> {
    use chrono::TimeZone;
    let output = std::process::Command::new("ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let local = chrono::NaiveDateTime::parse_from_str(text.trim(), "%a %b %e %H:%M:%S %Y").ok()?;
    chrono::Local
        .from_local_datetime(&local)
        .single()
        .map(|v| v.timestamp_millis())
}
