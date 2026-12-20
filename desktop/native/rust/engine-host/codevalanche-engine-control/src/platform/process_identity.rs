//! OS-owned birth identity for in-memory round claims. This does not share the
//! persisted .NET-ticks format or the borrowed Win32-HANDLE wire protocol.
use super::ProcessProbe;

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn posix_pid(pid: u32) -> Option<libc::pid_t> {
    i32::try_from(pid).ok().filter(|pid| *pid > 0)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn process_absent(pid: u32) -> bool {
    let Some(pid) = posix_pid(pid) else { return false };
    // SAFETY: positive, representable PID and signal zero, which only queries
    // existence. Access denied is not evidence of absence.
    (unsafe { libc::kill(pid, 0) }) == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(windows)]
pub(crate) fn process_started(pid:u32) -> ProcessProbe {
    use windows_sys::Win32::Foundation::{CloseHandle,GetLastError,ERROR_INVALID_PARAMETER,FILETIME};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess,GetProcessTimes,OpenProcess,PROCESS_QUERY_LIMITED_INFORMATION};
    const STILL_ACTIVE:u32=0x103;
    if pid==0 { return ProcessProbe::Unknown; }
    // SAFETY: plain Win32 queries on a handle opened and closed in this scope.
    unsafe {
        let handle=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,0,pid);
        if handle.is_null() {
            // Only "no such process" proves absence; access denied etc. is unknown.
            return if GetLastError()==ERROR_INVALID_PARAMETER {ProcessProbe::Gone} else {ProcessProbe::Unknown};
        }
        let zero=FILETIME {dwLowDateTime:0,dwHighDateTime:0};
        let (mut created,mut exited,mut kernel,mut user)=(zero,zero,zero,zero);
        let mut code=0u32;
        let timed=GetProcessTimes(handle,&mut created,&mut exited,&mut kernel,&mut user)!=0;
        let coded=GetExitCodeProcess(handle,&mut code)!=0;
        CloseHandle(handle);
        if !timed||!coded { return ProcessProbe::Unknown; }
        if code!=STILL_ACTIVE { return ProcessProbe::Gone; }
        ProcessProbe::Running(((created.dwHighDateTime as u64)<<32)|created.dwLowDateTime as u64)
    }
}

#[cfg(target_os = "linux")]
fn linux_stat(pid: u32, text: &str) -> ProcessProbe {
    // comm is parenthesized and may itself contain spaces, ')' and newlines.
    let Some((head, rest)) = text.rsplit_once(") ") else { return ProcessProbe::Unknown };
    let Some((recorded_pid, _comm)) = head.split_once(" (") else { return ProcessProbe::Unknown };
    if recorded_pid.parse::<u32>().ok() != Some(pid) { return ProcessProbe::Unknown; }
    let fields: Vec<_> = rest.split_whitespace().collect();
    let Some(started) = fields.get(19).and_then(|value| value.parse::<u64>().ok()).filter(|value| *value > 0) else {
        return ProcessProbe::Unknown;
    };
    match fields.first().copied() {
        Some("Z" | "X" | "x") => ProcessProbe::Gone,
        Some("R" | "S" | "D" | "T" | "t" | "K" | "W" | "P" | "I") => ProcessProbe::Running(started),
        _ => ProcessProbe::Unknown,
    }
}

#[cfg(target_os = "linux")]
fn linux_read(pid: u32, result: std::io::Result<String>, absent: impl FnOnce() -> bool) -> ProcessProbe {
    match result {
        Ok(text) => linux_stat(pid, &text),
        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => ProcessProbe::Gone,
        // ENOENT can also mean /proc is unavailable. Only an independent OS
        // absence observation allows reclaiming a claim in that case.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && absent() => ProcessProbe::Gone,
        Err(_) => ProcessProbe::Unknown,
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn process_started(pid: u32) -> ProcessProbe {
    if posix_pid(pid).is_none() { return ProcessProbe::Unknown; }
    linux_read(pid, std::fs::read_to_string(format!("/proc/{pid}/stat")), || process_absent(pid))
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn macos_fields(pid: u32, recorded_pid: u32, status: u32, seconds: u64, micros: u64) -> ProcessProbe {
    if pid == 0 || recorded_pid != pid || !(1..=5).contains(&status) || micros >= 1_000_000 {
        return ProcessProbe::Unknown;
    }
    let Some(started) = seconds.checked_mul(1_000_000).and_then(|value| value.checked_add(micros)).filter(|value| *value > 0) else {
        return ProcessProbe::Unknown;
    };
    // Darwin's pbi_status values are SIDL=1 through SZOMB=5. A zombie has
    // already exited even while its parent retains the unreaped PID.
    if status == 5 { ProcessProbe::Gone } else { ProcessProbe::Running(started) }
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn macos_response(read: i32, size: i32, errno: i32, absent: impl FnOnce() -> bool,
    fields: impl FnOnce() -> ProcessProbe) -> ProcessProbe {
    if read <= 0 {
        return if errno == libc::ESRCH || ((errno == libc::ENOENT || errno == 0) && absent()) {
            ProcessProbe::Gone
        } else { ProcessProbe::Unknown };
    }
    if read != size { return ProcessProbe::Unknown; }
    fields()
}

#[cfg(target_os = "macos")]
#[link(name = "proc")]
unsafe extern "C" {}

#[cfg(target_os = "macos")]
pub(crate) fn process_started(pid: u32) -> ProcessProbe {
    let Some(native_pid) = posix_pid(pid) else { return ProcessProbe::Unknown };
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: the initialized buffer is exactly the libc ABI type and size
    // required by PROC_PIDTBSDINFO; proc_pidinfo writes at most that length.
    // __error points to this thread's errno. Clear it so a zero-sized response
    // without an error cannot inherit an unrelated earlier ESRCH.
    let read = unsafe {
        *libc::__error() = 0;
        libc::proc_pidinfo(native_pid, libc::PROC_PIDTBSDINFO, 0,
            (&mut info as *mut libc::proc_bsdinfo).cast(), size)
    };
    let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
    debug_assert_eq!(libc::SZOMB, 5);
    macos_response(read, size, errno, || process_absent(pid), ||
        macos_fields(pid, info.pbi_pid, info.pbi_status, info.pbi_start_tvsec, info.pbi_start_tvusec))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub(crate) fn process_started(_pid: u32) -> ProcessProbe { ProcessProbe::Unknown }

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn invalid_posix_pids_cannot_become_zero_negative_or_group_queries() {
        for pid in [0, i32::MAX as u32 + 1, u32::MAX] {
            assert_eq!(posix_pid(pid), None);
            assert_eq!(process_started(pid), ProcessProbe::Unknown);
            assert!(!process_absent(pid));
        }
        assert_eq!(posix_pid(1), Some(1));
        assert_eq!(posix_pid(i32::MAX as u32), Some(i32::MAX));
    }

    #[cfg(target_os = "linux")]
    fn stat(pid: u32, comm: &str, state: &str, birth: &str) -> String {
        format!("{pid} ({comm}) {state} {} {birth} 0 0", vec!["0"; 18].join(" "))
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_birth_uses_field_22_and_handles_hostile_comm_and_dead_states() {
        assert_eq!(linux_stat(42, &stat(42, "a ) b\n c)", "S", "987654")), ProcessProbe::Running(987654));
        for state in ["Z", "X", "x"] {
            assert_eq!(linux_stat(42, &stat(42, "child", state, "987654")), ProcessProbe::Gone);
        }
        for text in ["42 (short) S 0".to_string(), stat(43, "wrong pid", "S", "987654"),
            stat(42, "bad state", "?", "987654"), stat(42, "zero birth", "S", "0"),
            stat(42, "invalid birth", "Z", "not-a-number")] {
            assert_eq!(linux_stat(42, &text), ProcessProbe::Unknown, "{text}");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_unreadable_or_missing_proc_is_not_death_without_os_evidence() {
        use std::io::Error;
        for errno in [libc::EACCES, libc::EPERM, libc::EIO, libc::ENOTDIR] {
            assert_eq!(linux_read(42, Err(Error::from_raw_os_error(errno)), || panic!("not an absence query")), ProcessProbe::Unknown);
        }
        assert_eq!(linux_read(42, Err(Error::from_raw_os_error(libc::ENOENT)), || false), ProcessProbe::Unknown);
        assert_eq!(linux_read(42, Err(Error::from_raw_os_error(libc::ENOENT)), || true), ProcessProbe::Gone);
        assert_eq!(linux_read(42, Err(Error::from_raw_os_error(libc::ESRCH)), || false), ProcessProbe::Gone);
    }

    #[test]
    fn macos_creation_stamp_is_checked_and_zombies_are_not_live_owners() {
        assert_eq!(macos_fields(42, 42, 2, 1_700_000_000, 123456), ProcessProbe::Running(1_700_000_000_123456));
        assert_eq!(macos_fields(42, 42, 5, 1_700_000_000, 123456), ProcessProbe::Gone);
        for (pid, recorded, status, seconds, micros) in [(0, 0, 2, 1, 0), (42, 43, 2, 1, 0),
            (42, 42, 0, 1, 0), (42, 42, 6, 1, 0), (42, 42, 2, 1, 1_000_000),
            (42, 42, 2, u64::MAX, 0), (42, 42, 2, 0, 0)] {
            assert_eq!(macos_fields(pid, recorded, status, seconds, micros), ProcessProbe::Unknown);
        }
    }

    #[test]
    fn macos_partial_denied_or_zero_without_errno_is_unknown_not_owner_death() {
        let unread = || panic!("partial or failed queries cannot expose fields");
        for (read, errno) in [(0, libc::EPERM), (-1, libc::EACCES), (1, 0), (200, 0)] {
            assert_eq!(macos_response(read, 100, errno, || panic!("not an absence query"), unread), ProcessProbe::Unknown);
        }
        assert_eq!(macos_response(0, 100, libc::ESRCH, || false, unread), ProcessProbe::Gone);
        assert_eq!(macos_response(0, 100, 0, || false, unread), ProcessProbe::Unknown);
        assert_eq!(macos_response(0, 100, 0, || true, unread), ProcessProbe::Gone);
        assert_eq!(macos_response(0, 100, libc::ENOENT, || false, unread), ProcessProbe::Unknown);
        assert_eq!(macos_response(0, 100, libc::ENOENT, || true, unread), ProcessProbe::Gone);
        assert_eq!(macos_response(100, 100, libc::ESRCH, || false, || ProcessProbe::Running(7)), ProcessProbe::Running(7),
            "successful complete data wins over errno");
    }
}
