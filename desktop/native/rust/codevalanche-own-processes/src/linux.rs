//! Linux: `/proc/<pid>/stat` for the parent, start time, processor time and
//! resident pages; a pidfd pins the process between the stamp check and the
//! signal that ends it.
use super::{EndRefusal, Entry, Identity, Measure};
use std::io;

struct Stat {
    name: String,
    parent_pid: u32,
    start_ticks: u64,
    cpu_ticks: u64,
    rss_pages: u64,
}

fn stat(pid: u32) -> Option<Stat> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let open = text.find('(')?;
    let (head, rest) = text.rsplit_once(") ")?;
    let name = head.get(open + 1..)?.to_owned();
    let fields: Vec<&str> = rest.split_whitespace().collect();
    if matches!(fields.first(), Some(&"Z") | Some(&"X")) {
        return None;
    }
    let field = |i: usize| fields.get(i)?.parse::<u64>().ok();
    Some(Stat {
        name,
        parent_pid: field(1)? as u32,
        cpu_ticks: field(11)? + field(12)?,
        start_ticks: field(19)?,
        rss_pages: field(21)?,
    })
}

fn clock_ticks() -> u64 {
    // SAFETY: sysconf has no preconditions.
    let value = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    if value > 0 { value as u64 } else { 100 }
}

fn page_size() -> u64 {
    // SAFETY: sysconf has no preconditions.
    let value = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if value > 0 { value as u64 } else { 4096 }
}

fn boot_time_ms() -> u64 {
    std::fs::read_to_string("/proc/stat")
        .ok()
        .and_then(|text| {
            text.lines()
                .find_map(|line| line.strip_prefix("btime "))
                .and_then(|value| value.trim().parse::<u64>().ok())
        })
        .unwrap_or(0)
        * 1000
}

pub(crate) fn entries() -> io::Result<Vec<Entry>> {
    let mut out = Vec::new();
    for dir in std::fs::read_dir("/proc")? {
        let Some(pid) = dir.ok().and_then(|d| d.file_name().to_str()?.parse::<u32>().ok()) else { continue };
        if let Some(stat) = stat(pid) {
            out.push(Entry { pid, parent_pid: stat.parent_pid, name: stat.name });
        }
    }
    Ok(out)
}

pub(crate) fn birth(pid: u32) -> Option<u64> {
    stat(pid).map(|s| s.start_ticks)
}

pub(crate) fn measure(identity: Identity) -> Option<Measure> {
    let stat = stat(identity.pid).filter(|s| s.start_ticks == identity.birth)?;
    let hz = clock_ticks();
    Some(Measure {
        started_at_ms: boot_time_ms() + stat.start_ticks * 1000 / hz,
        cpu_time_ns: stat.cpu_ticks.saturating_mul(1_000_000_000 / hz),
        memory_bytes: stat.rss_pages.saturating_mul(page_size()),
    })
}

pub(crate) fn terminate(target: Identity) -> Result<(), EndRefusal> {
    // SAFETY: pidfd_open takes a pid and flags; a negative answer is an error.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, target.pid as libc::c_int, 0) };
    if fd < 0 {
        return Err(EndRefusal::Gone);
    }
    let fd = fd as libc::c_int;
    let result = match birth(target.pid) {
        None => Err(EndRefusal::Gone),
        Some(b) if b != target.birth => Err(EndRefusal::StartMismatch),
        // SAFETY: the pidfd names the checked process even if the pid is reused later.
        Some(_) => match unsafe { libc::syscall(libc::SYS_pidfd_send_signal, fd, libc::SIGKILL, std::ptr::null::<u8>(), 0) } {
            0 => Ok(()),
            _ => Err(EndRefusal::Failed),
        },
    };
    // SAFETY: the descriptor is owned here.
    unsafe { libc::close(fd) };
    result
}
