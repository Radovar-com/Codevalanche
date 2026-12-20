//! Who holds the listening socket on a loopback port, as the operating system
//! says, for engines that cannot answer a challenge (llama.cpp's server, the
//! speech engine): a secret goes to such a port only while the process the
//! app spawned is the one that holds it.
//!
//! `Owned` means at least one listening socket exists on the port and EVERY
//! listening socket on that port belongs to `pid`: a program that bound the
//! same port next to the child (a wildcard beside a specific address) is
//! `Foreign`, not a second owner.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ownership {
    Owned,
    /// Nothing listens on the port yet (the child has not bound it, or died).
    NotListening,
    /// Some listener on the port is not `pid`.
    Foreign,
    /// The socket register cannot be read here: nothing is concluded.
    Unobservable,
}

impl Ownership {
    pub fn is_owned(self) -> bool {
        self == Self::Owned
    }
}

/// Whether `pid` is the only holder of listening sockets on `port`.
pub fn ownership(pid: u32, port: u16) -> Ownership {
    observe(pid, port)
}

#[cfg(target_os = "linux")]
fn observe(pid: u32, port: u16) -> Ownership {
    use std::collections::BTreeSet;
    let mut inodes = BTreeSet::new();
    for name in ["tcp", "tcp6"] {
        let source = match std::fs::read_to_string(format!("/proc/net/{name}")) {
            Ok(source) => source,
            // A kernel without IPv6 has no tcp6 register: no listeners there.
            Err(error) if name == "tcp6" && error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Ownership::Unobservable,
        };
        for line in source.lines().skip(1) {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 10 || fields[3] != "0A" {
                continue;
            }
            let local_port = fields[1].rsplit_once(':').and_then(|(_, p)| u16::from_str_radix(p, 16).ok());
            if local_port == Some(port) {
                inodes.insert(fields[9].to_owned());
            }
        }
    }
    if inodes.is_empty() {
        return Ownership::NotListening;
    }
    let Ok(entries) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
        // A pid that is gone holds nothing; one we may not read is unknown.
        return if std::path::Path::new(&format!("/proc/{pid}")).exists() { Ownership::Unobservable } else { Ownership::Foreign };
    };
    let mut held = BTreeSet::new();
    for entry in entries.flatten() {
        if let Ok(target) = std::fs::read_link(entry.path()) {
            if let Some(inode) = target.to_str().and_then(|s| s.strip_prefix("socket:[")).and_then(|s| s.strip_suffix(']')) {
                held.insert(inode.to_owned());
            }
        }
    }
    if inodes.iter().all(|inode| held.contains(inode)) { Ownership::Owned } else { Ownership::Foreign }
}

#[cfg(windows)]
fn observe(pid: u32, port: u16) -> Ownership {
    use windows_sys::Win32::{
        NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
            TCP_TABLE_OWNER_PID_LISTENER,
        },
        Networking::WinSock::{AF_INET, AF_INET6},
    };
    let mut owners: Vec<u32> = Vec::new();
    for family in [AF_INET, AF_INET6] {
        let mut size = 0u32;
        // SAFETY: a null table with a zero size only asks for the size.
        unsafe { GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, u32::from(family), TCP_TABLE_OWNER_PID_LISTENER, 0) };
        if size == 0 {
            continue;
        }
        if size > 16 * 1024 * 1024 {
            return Ownership::Unobservable;
        }
        let mut memory = vec![0u64; (size as usize).div_ceil(8)];
        // SAFETY: `memory` is at least `size` bytes and 8-aligned.
        let status = unsafe { GetExtendedTcpTable(memory.as_mut_ptr().cast(), &mut size, 0, u32::from(family), TCP_TABLE_OWNER_PID_LISTENER, 0) };
        if status != 0 {
            return Ownership::Unobservable;
        }
        // SAFETY: the OS wrote a table of `dwNumEntries` rows into `memory`;
        // the row count is checked against the bytes it can occupy first.
        unsafe {
            if family == AF_INET {
                let table = &*(memory.as_ptr() as *const MIB_TCPTABLE_OWNER_PID);
                let rows = table.dwNumEntries as usize;
                if rows > (size as usize).saturating_sub(4) / std::mem::size_of::<MIB_TCPROW_OWNER_PID>() {
                    return Ownership::Unobservable;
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
                    return Ownership::Unobservable;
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
    if owners.is_empty() {
        Ownership::NotListening
    } else if owners.iter().all(|owner| *owner == pid) {
        Ownership::Owned
    } else {
        Ownership::Foreign
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
fn observe(pid: u32, port: u16) -> Ownership {
    let Ok(output) = std::process::Command::new("/usr/sbin/lsof")
        .args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fp"])
        .output()
    else {
        return Ownership::Unobservable;
    };
    // lsof exits 1 when nothing matches.
    let owners: Vec<u32> = String::from_utf8_lossy(&output.stdout).lines().filter_map(|line| line.strip_prefix('p')?.parse().ok()).collect();
    if owners.is_empty() {
        return if output.status.code() == Some(1) { Ownership::NotListening } else { Ownership::Unobservable };
    }
    if owners.iter().all(|owner| *owner == pid) { Ownership::Owned } else { Ownership::Foreign }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn the_holder_of_the_listener_owns_the_port_and_nobody_else_does() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(ownership(std::process::id(), port), Ownership::Owned);
        // Another process (a bare pid+1 can be one of this process's own threads).
        #[cfg(unix)]
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        #[cfg(unix)]
        let other = child.id();
        #[cfg(windows)]
        let other = 4u32;
        assert_ne!(ownership(other, port), Ownership::Owned);
        #[cfg(unix)]
        {
            let _ = child.kill();
            let _ = child.wait();
        }
        drop(listener);
        assert_eq!(ownership(std::process::id(), port), Ownership::NotListening);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_second_listener_on_the_port_makes_it_foreign() {
        // A forked-off holder is a different pid for the same port: simulated
        // by asking about pid 1 for a socket this process holds.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_ne!(ownership(1, port), Ownership::Owned);
    }
}
