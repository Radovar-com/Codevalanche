//! PID plus an OS birth stamp identifies one owner incarnation, never a PID alone.
use super::CustodyOwner;
impl CustodyOwner {
    pub(crate) fn observe(pid: u32) -> Result<Self, String> {
        let birth = read_live_birth(pid)?.ok_or("turn_custody_owner_not_alive")?;
        Ok(Self { pid, birth })
    }
    pub(crate) fn is_current(&self) -> Result<bool, String> {
        if self.birth.is_empty() {
            return Err("turn_custody_owner_birth_missing".into());
        }
        Ok(read_live_birth(self.pid)?.as_deref() == Some(self.birth.as_str()))
    }
}
#[cfg(target_os = "linux")]
fn read_live_birth(pid: u32) -> Result<Option<String>, String> {
    let stat = match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(x) => x,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("turn_custody_owner_unknown".into()),
    };
    let fields = stat
        .rsplit_once(") ")
        .ok_or("turn_custody_owner_stat_invalid")?
        .1
        .split_whitespace()
        .collect::<Vec<_>>();
    if matches!(fields.first(), Some(&"Z") | Some(&"X")) {
        return Ok(None);
    }
    let start = fields
        .get(19)
        .filter(|x| x.bytes().all(|b| b.is_ascii_digit()))
        .ok_or("turn_custody_owner_birth_missing")?;
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .map_err(|_| "turn_custody_boot_identity_unknown")?;
    Ok(Some(format!("linux:{}:{start}", boot.trim())))
}
#[cfg(windows)]
fn read_live_birth(pid: u32) -> Result<Option<String>, String> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, FILETIME},
        System::Threading::{
            GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    };
    // SAFETY: the OS validates the PID; successful handles are owned below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        // Invalid PID is absence; access denied and all other failures are unknown.
        return if unsafe { GetLastError() } == 87 {
            Ok(None)
        } else {
            Err("turn_custody_owner_unknown".into())
        };
    }
    let mut code = 0;
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: the owned process handle and all output FILETIME/u32 buffers stay live.
    let ok = unsafe {
        GetExitCodeProcess(handle, &mut code) != 0
            && GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0
    };
    // SAFETY: this is the sole owner of the successful OpenProcess handle.
    unsafe { CloseHandle(handle) };
    if !ok {
        return Err("turn_custody_owner_unknown".into());
    }
    if code != 259 {
        return Ok(None);
    }
    Ok(Some(format!(
        "windows:{}",
        (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)
    )))
}
#[cfg(any(target_os = "macos", test))]
fn darwin_birth(boot: &str, seconds: u64, micros: u64) -> Result<String, String> {
    if boot.len() != 36 || micros >= 1_000_000 {
        return Err("turn_custody_owner_birth_invalid".into());
    }
    let boot = uuid::Uuid::parse_str(boot).map_err(|_| "turn_custody_boot_identity_unknown")?;
    Ok(format!("darwin:{}:{seconds}:{micros}", boot.hyphenated()))
}
#[cfg(target_os = "macos")]
fn read_live_birth(pid: u32) -> Result<Option<String>, String> {
    let pid_number = i32::try_from(pid).map_err(|_| "turn_custody_owner_unknown")?;
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    // SAFETY: flavor PROC_PIDTBSDINFO writes at most the initialized ABI struct.
    // arg=0 excludes already-reaped/zombie incarnations from the live lookup.
    let read = unsafe {
        libc::proc_pidinfo(
            pid_number,
            3,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            std::mem::size_of::<libc::proc_bsdinfo>() as i32,
        )
    };
    if read == 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
        return Ok(None);
    }
    if read != std::mem::size_of::<libc::proc_bsdinfo>() as i32 || info.pbi_pid != pid {
        return Err("turn_custody_owner_unknown".into());
    }
    if info.pbi_status == 5 {
        return Ok(None);
    }
    let name = std::ffi::CString::new("kern.bootsessionuuid").expect("static sysctl name");
    let mut bytes = [0u8; 128];
    let mut length = bytes.len();
    // SAFETY: writable initialized output/length; null new-value args read only.
    if unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            bytes.as_mut_ptr().cast(),
            &mut length,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || length > bytes.len()
    {
        return Err("turn_custody_boot_identity_unknown".into());
    }
    let boot = std::str::from_utf8(&bytes[..length])
        .map_err(|_| "turn_custody_boot_identity_unknown")?
        .trim_end_matches('\0');
    Ok(Some(darwin_birth(
        boot,
        info.pbi_start_tvsec,
        info.pbi_start_tvusec,
    )?))
}
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn read_live_birth(_pid: u32) -> Result<Option<String>, String> {
    Err("turn_custody_owner_platform_unsupported".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn darwin_birth_uses_boot_session_and_microseconds() {
        let boot = "12345678-1234-4234-8234-123456789ABC";
        assert_eq!(
            darwin_birth(boot, 42, 100).unwrap(),
            "darwin:12345678-1234-4234-8234-123456789abc:42:100"
        );
        assert_ne!(
            darwin_birth(boot, 42, 100).unwrap(),
            darwin_birth(boot, 42, 101).unwrap()
        );
        assert!(darwin_birth("not-a-boot-session", 42, 100).is_err());
        assert!(darwin_birth(boot, 42, 1_000_000).is_err());
    }

    #[test]
    fn current_process_birth_is_stable_and_reuse_is_not_current() {
        let own = CustodyOwner::observe(std::process::id()).unwrap();
        assert!(own.is_current().unwrap());
        assert_eq!(CustodyOwner::observe(std::process::id()).unwrap(), own);
        let changed = CustodyOwner {
            birth: format!("{}-different", own.birth),
            ..own
        };
        assert!(!changed.is_current().unwrap());
        let unknown = CustodyOwner { birth: String::new(), ..changed };
        assert_eq!(unknown.is_current().unwrap_err(), "turn_custody_owner_birth_missing");
    }
    #[test]
    fn an_exited_process_is_proved_gone_without_reusing_its_pid_as_authority() {
        // The child is a copy of this test that only waits to be killed.
        if std::env::var_os(BIRTH_CHILD).is_some() {
            std::thread::sleep(std::time::Duration::from_secs(30));
            return;
        }
        let test = std::thread::current().name().expect("libtest names each test thread").to_owned();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &test])
            .env(BIRTH_CHILD, "1")
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let identity = CustodyOwner::observe(child.id()).unwrap();
        assert!(identity.is_current().unwrap());
        child.kill().unwrap();
        let _ = child.wait();
        assert!(!identity.is_current().unwrap());
    }
    const BIRTH_CHILD: &str = "CODEVALANCHE_TEST_BIRTH_CHILD";
}
