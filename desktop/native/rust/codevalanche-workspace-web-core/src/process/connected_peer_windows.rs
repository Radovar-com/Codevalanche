use std::{
    mem::{offset_of, size_of},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, HANDLE, WAIT_TIMEOUT},
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID, MIB_TCP_STATE_ESTAB,
        TCP_TABLE_OWNER_PID_CONNECTIONS,
    },
    Networking::WinSock::AF_INET,
    System::{
        JobObjects::IsProcessInJob,
        Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE,
        },
    },
};

/// Read the server-side row of this exact connection. The listener table
/// cannot prove who accepted a particular TCP stream.
pub(super) fn server_pid(stream: &TcpStream) -> Option<u32> {
    let (SocketAddr::V4(client), SocketAddr::V4(server)) =
        (stream.local_addr().ok()?, stream.peer_addr().ok()?)
    else {
        return None;
    };
    if !client.ip().is_loopback() || !server.ip().is_loopback() {
        return None;
    }
    let mut size = 0;
    // SAFETY: a null buffer requests the size of the IPv4 owner table.
    let status = unsafe {
        GetExtendedTcpTable(
            ptr::null_mut(), &mut size, 0, AF_INET.into(), TCP_TABLE_OWNER_PID_CONNECTIONS, 0,
        )
    };
    if status != ERROR_INSUFFICIENT_BUFFER {
        return None;
    }
    let offset = offset_of!(MIB_TCPTABLE_OWNER_PID, table);
    // The table can grow between calls. Bound both allocation and retries.
    for _ in 0..2 {
        let capacity = size as usize;
        if !(offset..=16 * 1024 * 1024).contains(&capacity) {
            return None;
        }
        let mut buffer = vec![0u32; capacity.div_ceil(size_of::<u32>())];
        // SAFETY: buffer is DWORD aligned and holds at least capacity bytes.
        let status = unsafe {
            GetExtendedTcpTable(
                buffer.as_mut_ptr().cast(), &mut size, 0, AF_INET.into(),
                TCP_TABLE_OWNER_PID_CONNECTIONS, 0,
            )
        };
        if status == ERROR_INSUFFICIENT_BUFFER {
            continue;
        }
        let written = size as usize;
        if status != 0 || written < offset || written > capacity {
            return None;
        }
        let count = buffer[0] as usize;
        if count > (written - offset) / size_of::<MIB_TCPROW_OWNER_PID>() {
            return None;
        }
        // SAFETY: the API initialized the counted DWORD-aligned rows, bounded above.
        let rows = unsafe {
            std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>().add(offset).cast(), count)
        };
        let mut matching = rows.iter().filter(|row: &&MIB_TCPROW_OWNER_PID| {
            row.dwState == MIB_TCP_STATE_ESTAB as u32
                && Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()) == *server.ip()
                && Ipv4Addr::from(row.dwRemoteAddr.to_ne_bytes()) == *client.ip()
                && u16::from_be(row.dwLocalPort as u16) == server.port()
                && u16::from_be(row.dwRemotePort as u16) == client.port()
        });
        let pid = matching.next()?.dwOwningPid;
        return (pid != 0 && matching.next().is_none()).then_some(pid);
    }
    None
}

pub(super) fn belongs_to_job(stream: &TcpStream, job: HANDLE) -> bool {
    let Some(pid) = server_pid(stream) else { return false };
    // SAFETY: scalar inputs request only query and wait rights for this PID.
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid) };
    if process.is_null() {
        return false;
    }
    // SAFETY: OpenProcess returned a newly owned handle.
    let owner = unsafe { OwnedHandle::from_raw_handle(process.cast()) };
    let process = owner.as_raw_handle() as HANDLE;
    let mut member = 0;
    // Re-read the same tuple under the pinned identity. A replacement listener
    // cannot change the peer of the stream that the proxy will actually write.
    unsafe {
        WaitForSingleObject(process, 0) == WAIT_TIMEOUT
            && IsProcessInJob(process, job, &mut member) != 0
            && member != 0
            && server_pid(stream) == Some(pid)
            && WaitForSingleObject(process, 0) == WAIT_TIMEOUT
    }
}
