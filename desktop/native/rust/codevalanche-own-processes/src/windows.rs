//! Windows: the Toolhelp process list, and per process its creation time,
//! processor times and working set through a query-only handle.
use super::{EndRefusal, Entry, Identity, Measure};
use std::io;
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
        },
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::{
            GetExitCodeProcess, GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_TERMINATE,
        },
    },
};

const STILL_ACTIVE: u32 = 259;
/// FILETIME ticks (100 ns since 1601) at the Unix epoch.
const UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: the wrapper exclusively owns a handle the OS returned.
        unsafe { CloseHandle(self.0) };
    }
}

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

fn name_of(raw: &[u16]) -> String {
    let end = raw.iter().position(|&c| c == 0).unwrap_or(raw.len());
    let name = String::from_utf16_lossy(&raw[..end]);
    match name.len().checked_sub(4) {
        Some(cut) if name.is_char_boundary(cut) && name[cut..].eq_ignore_ascii_case(".exe") => name[..cut].to_owned(),
        _ => name,
    }
}

pub(crate) fn entries() -> io::Result<Vec<Entry>> {
    // SAFETY: a process snapshot of the whole system; the handle is owned below.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let snapshot = Owned(snapshot);
    let mut row: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    row.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut out = Vec::new();
    // SAFETY: live snapshot handle, initialized record with its size set.
    let mut more = unsafe { Process32FirstW(snapshot.0, &mut row) } != 0;
    while more {
        out.push(Entry { pid: row.th32ProcessID, parent_pid: row.th32ParentProcessID, name: name_of(&row.szExeFile) });
        // SAFETY: as above.
        more = unsafe { Process32NextW(snapshot.0, &mut row) } != 0;
    }
    Ok(out)
}

fn open(pid: u32, access: u32) -> Option<Owned> {
    if pid == 0 {
        return None;
    }
    // SAFETY: the OS validates the pid; a non-null handle is owned by the wrapper.
    let handle = unsafe { OpenProcess(access, 0, pid) };
    (!handle.is_null()).then_some(Owned(handle))
}

/// (creation, kernel + user) of a live process behind `handle`.
fn times(handle: &Owned) -> Option<(u64, u64)> {
    let mut code = 0u32;
    let (mut created, mut exited, mut kernel, mut user) =
        (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    // SAFETY: live handle with query access; every output buffer is live and writable.
    let ok = unsafe {
        GetExitCodeProcess(handle.0, &mut code) != 0
            && GetProcessTimes(handle.0, &mut created, &mut exited, &mut kernel, &mut user) != 0
    };
    (ok && code == STILL_ACTIVE).then(|| (ticks(created), ticks(kernel) + ticks(user)))
}

pub(crate) fn birth(pid: u32) -> Option<u64> {
    times(&open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?).map(|(created, _)| created)
}

pub(crate) fn measure(identity: Identity) -> Option<Measure> {
    let handle = open(identity.pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    let (created, cpu) = times(&handle)?;
    if created != identity.birth {
        return None;
    }
    let mut memory: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
    memory.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    // SAFETY: live handle with query access, record of the declared size.
    let read = unsafe { K32GetProcessMemoryInfo(handle.0, &mut memory, memory.cb) } != 0;
    Some(Measure {
        started_at_ms: created.saturating_sub(UNIX_EPOCH_TICKS) / 10_000,
        cpu_time_ns: cpu.saturating_mul(100),
        memory_bytes: if read { memory.WorkingSetSize as u64 } else { 0 },
    })
}

pub(crate) fn terminate(target: Identity) -> Result<(), EndRefusal> {
    let handle = open(target.pid, PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION).ok_or(EndRefusal::Failed)?;
    // The handle pins this one process: checked on it, the stamp cannot
    // belong to a later owner of the pid.
    match times(&handle) {
        None => return Err(EndRefusal::Gone),
        Some((created, _)) if created != target.birth => return Err(EndRefusal::StartMismatch),
        Some(_) => {}
    }
    // SAFETY: live handle with terminate access.
    if unsafe { TerminateProcess(handle.0, 1) } == 0 {
        return Err(EndRefusal::Failed);
    }
    Ok(())
}
