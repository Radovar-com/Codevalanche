//! Which program listens on a loopback port, as the operating system says
//! (the local-servers page, step 2, a port-to-process map). The table
//! walk mirrors `codevalanche-loopback-http::port_owner`, which answers the
//! opposite question (does this pid own that port) for the engine host.
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PortProcess {
    pub pid: u32,
    /// The executable's file name (`node.exe`), never its full path.
    pub name: String,
}

/// The one process listening on `port`; `None` when nobody listens, when
/// several different processes do, or when the system cannot be read.
pub fn port_process(port: u16) -> Option<PortProcess> {
    let mut pids = listener_pids(port)?;
    pids.sort_unstable();
    pids.dedup();
    let [pid] = pids[..] else { return None };
    Some(PortProcess { pid, name: process_name(pid)? })
}

#[cfg(windows)]
fn listener_pids(port: u16) -> Option<Vec<u32>> {
    use windows_sys::Win32::{
        NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
            MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
        },
        Networking::WinSock::{AF_INET, AF_INET6},
    };
    let mut owners = Vec::new();
    for family in [AF_INET, AF_INET6] {
        let mut size = 0u32;
        // SAFETY: a null table with a zero size only asks for the size.
        unsafe { GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, u32::from(family), TCP_TABLE_OWNER_PID_LISTENER, 0) };
        if size == 0 {
            continue;
        }
        if size > 16 * 1024 * 1024 {
            return None;
        }
        let mut memory = vec![0u64; (size as usize).div_ceil(8)];
        // SAFETY: `memory` is at least `size` bytes and 8-aligned.
        let status = unsafe { GetExtendedTcpTable(memory.as_mut_ptr().cast(), &mut size, 0, u32::from(family), TCP_TABLE_OWNER_PID_LISTENER, 0) };
        if status != 0 {
            return None;
        }
        // SAFETY: the OS wrote `dwNumEntries` rows into `memory`; the count is
        // checked against the bytes they can occupy before any row is read.
        unsafe {
            if family == AF_INET {
                let table = &*(memory.as_ptr() as *const MIB_TCPTABLE_OWNER_PID);
                let rows = table.dwNumEntries as usize;
                if rows > (size as usize).saturating_sub(4) / std::mem::size_of::<MIB_TCPROW_OWNER_PID>() {
                    return None;
                }
                for index in 0..rows {
                    let row = &*table.table.as_ptr().add(index);
                    if u16::from_be(row.dwLocalPort as u16) == port {
                        owners.push(row.dwOwningPid);
                    }
                }
            } else {
                let table = &*(memory.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID);
                let rows = table.dwNumEntries as usize;
                if rows > (size as usize).saturating_sub(4) / std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>() {
                    return None;
                }
                for index in 0..rows {
                    let row = &*table.table.as_ptr().add(index);
                    if u16::from_be(row.dwLocalPort as u16) == port {
                        owners.push(row.dwOwningPid);
                    }
                }
            }
        }
    }
    Some(owners)
}

#[cfg(windows)]
fn process_name(pid: u32) -> Option<String> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    // SAFETY: a failed open returns null and is checked; the handle is closed below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let mut buffer = vec![0u16; 32 * 1024];
    let mut length = buffer.len() as u32;
    // SAFETY: `buffer` holds `length` UTF-16 units; the call writes at most that.
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length) };
    // SAFETY: `handle` came from OpenProcess above and is closed once.
    unsafe { CloseHandle(handle) };
    if ok == 0 {
        return None;
    }
    let path = String::from_utf16_lossy(&buffer[..length as usize]);
    let name = path.rsplit(['\\', '/']).next()?.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

#[cfg(not(windows))]
fn listener_pids(_port: u16) -> Option<Vec<u32>> {
    None
}

#[cfg(not(windows))]
fn process_name(_pid: u32) -> Option<String> {
    None
}
