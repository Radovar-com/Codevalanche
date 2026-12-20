//! Read-only process generation observations for persisted ownership fences.
use crate::encoding::hash;
#[derive(Debug, PartialEq, Eq)]
pub enum Process {
    Dead,
    Live(Option<String>),
}
#[cfg(all(test, windows))]
thread_local! {
    static PROCESS_OPENS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}
#[cfg(windows)]
pub fn observe(pid: u32) -> Process {
    // The calling process is live here and its creation time is available
    // through the current-process pseudohandle. Fall back to the same
    // liveness check used for other PIDs if that query yields no generation.
    if pid == std::process::id() {
        if let Some(generation) = windows_generation(pid, codevalanche_process_birth::own_birth()) {
            return Process::Live(Some(generation));
        }
    }
    observe_windows_handle(pid)
}

#[cfg(windows)]
fn windows_generation(pid: u32, birth: Result<String, String>) -> Option<String> {
    birth.ok()
        .and_then(|stamp| stamp.parse::<u64>().ok())
        .and_then(|ticks| ticks.checked_add(504_911_232_000_000_000))
        .map(|ticks| hash(format!("win32:{pid}:{ticks}")))
}

#[cfg(windows)]
fn observe_windows_handle(pid: u32) -> Process {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0},
        System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE,
        },
    };
    #[cfg(test)]
    PROCESS_OPENS.with(|count| count.set(count.get() + 1));
    // SAFETY: OS validates the scalar process id and access mask. No user pointer is dereferenced.
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if handle.is_null() {
        // SAFETY: reads only this thread's last error immediately after OpenProcess failed.
        let error = unsafe { GetLastError() };
        return if error == ERROR_INVALID_PARAMETER {
            Process::Dead
        } else {
            Process::Live(None)
        };
    }
    // SAFETY: handle is owned and remains open through both read-only observations.
    let dead = unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0;
    let generation = windows_generation(pid, codevalanche_process_birth::birth_from_handle(handle));
    // SAFETY: this is the one close for our successfully opened handle.
    unsafe { CloseHandle(handle) };
    if dead {
        Process::Dead
    } else {
        Process::Live(generation)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::{worker_leases::WorkerLeases, Journal};
    use serde_json::json;

    #[test]
    fn current_process_fingerprint_matches_the_opened_handle() {
        let pid = std::process::id();
        let current = observe(pid);
        assert!(matches!(current, Process::Live(Some(_))));
        assert_eq!(current, observe_windows_handle(pid));
    }

    #[test]
    fn actor_launch_lease_and_journal_use_no_owned_handles_for_the_current_process() {
        const NOW: &str = "2026-11-18T10:00:00.000Z";
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("journal");
        let mut journal = Journal::open(&root, NOW, "owner").unwrap();
        let event = |seq, kind| {
            json!({"v":1,"runId":"run_fixture","seq":seq,"ts":NOW,
                "kind":kind,"payloadV":1,"payload":{}})
        };
        journal.append(&event(1, "run.started"), NOW).unwrap();

        PROCESS_OPENS.with(|count| count.set(0));
        let leases = WorkerLeases::current(&root).unwrap();
        let claimed = leases
            .claim("run_fixture", "owner", "runtime", NOW)
            .unwrap();
        let started = journal.append(&event(2, "tool.started"), NOW).unwrap();
        let entered = journal
            .append(&event(3, "tool.provider_entered"), NOW)
            .unwrap();
        let opened = PROCESS_OPENS.with(std::cell::Cell::get);
        assert_eq!(
            (started["seq"].as_u64(), entered["seq"].as_u64()),
            (Some(2), Some(3))
        );
        assert_eq!(claimed["processStartFingerprint"], leases.fingerprint());

        drop(journal);
        let mut reopened = Journal::open(&root, NOW, "owner").unwrap();
        assert_eq!(
            reopened.verified_events().unwrap(),
            vec![
                event(1, "run.started"),
                event(2, "tool.started"),
                event(3, "tool.provider_entered")
            ]
        );
        assert_eq!(leases.release(&claimed).unwrap(), "released");
        println!("B2 actor launch current-process handles opened={opened}");
        assert_eq!(opened, 0, "opening the current process repeatedly is unnecessary");
    }
}
#[cfg(target_os = "linux")]
pub fn observe(pid: u32) -> Process {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat"));
    match stat {
        Ok(stat) => {
            let generation = (|| {
                let fields = stat[stat.rfind(')')? + 1..]
                    .split_whitespace()
                    .collect::<Vec<_>>();
                let ticks = fields.get(19)?;
                let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
                Some(hash(format!("linux:{pid}:{}:{ticks}", boot.trim())))
            })();
            Process::Live(generation)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Process::Dead,
        Err(_) => Process::Live(None),
    }
}
#[cfg(not(any(windows, target_os = "linux")))]
pub fn observe(pid: u32) -> Process {
    // SAFETY: signal 0 only checks the scalar PID; it sends no signal.
    if unsafe { libc::kill(pid as i32, 0) } != 0
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    {
        Process::Dead
    } else {
        Process::Live(None)
    }
}
