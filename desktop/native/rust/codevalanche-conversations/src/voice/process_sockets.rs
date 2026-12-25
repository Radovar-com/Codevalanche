use super::*;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
pub(super) fn assert_loopback(pid: u32, expected: u16) -> Result<()> {
    let sockets = observe(pid)?;
    if sockets.is_empty() {
        return Err(refusal("engine-start-failed",format!("The speech engine (process {pid}) answered its readiness probe, so it is listening, yet the machine's socket register attributes no listening socket to it; an unobservable bind is refused rather than assumed loopback.")));
    }
    let list = sockets
        .iter()
        .map(|(ip, port)| format!("{ip}:{port}"))
        .collect::<Vec<_>>()
        .join(", ");
    for (ip, port) in &sockets {
        if !ip.is_loopback() {
            return Err(refusal("engine-start-failed",format!("The speech engine (process {pid}) is listening on {ip}:{port}, which is not a loopback address, so it was stopped instead of being left published. The OS attributes these listening sockets to it: {list}.")));
        }
    }
    if !sockets.iter().any(|(_, port)| *port == expected) {
        return Err(refusal("engine-start-failed",format!("The speech engine (process {pid}) was told to bind port {expected} but the OS attributes {list} to it. Something else answered the readiness probe on that port, so the engine was stopped rather than trusted.")));
    }
    Ok(())
}
#[cfg(windows)]
fn observe(pid: u32) -> Result<Vec<(IpAddr, u16)>> {
    use windows_sys::Win32::{
        NetworkManagement::IpHelper::*,
        Networking::WinSock::{AF_INET, AF_INET6},
    };
    let mut result = Vec::new();
    for family in [AF_INET, AF_INET6] {
        let mut size = 0u32;
        unsafe {
            GetExtendedTcpTable(
                std::ptr::null_mut(),
                &mut size,
                0,
                family as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            );
        }
        if size == 0 {
            continue;
        }
        if size > 16 * 1024 * 1024 {
            return Err(refusal(
                "engine-start-failed",
                "The OS TCP register exceeded its bounded observation size.",
            ));
        }
        let mut memory = vec![0u64; (size as usize).div_ceil(8)];
        let status = unsafe {
            GetExtendedTcpTable(
                memory.as_mut_ptr() as _,
                &mut size,
                0,
                family as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if status != 0 {
            return Err(refusal(
                "engine-start-failed",
                format!(
                    "The OS TCP register could not observe the owned speech engine ({status})."
                ),
            ));
        }
        unsafe {
            if family == AF_INET {
                let table = &*(memory.as_ptr() as *const MIB_TCPTABLE_OWNER_PID);
                let rows = table.dwNumEntries as usize;
                if rows
                    > (size as usize).saturating_sub(4)
                        / std::mem::size_of::<MIB_TCPROW_OWNER_PID>()
                {
                    return Err(refusal(
                        "engine-start-failed",
                        "Invalid OS TCP register row count.",
                    ));
                }
                for i in 0..rows {
                    let row = &*table.table.as_ptr().add(i);
                    if row.dwOwningPid == pid {
                        result.push((
                            IpAddr::V4(Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes())),
                            u16::from_be(row.dwLocalPort as u16),
                        ));
                    }
                }
            } else {
                let table = &*(memory.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID);
                let rows = table.dwNumEntries as usize;
                if rows
                    > (size as usize).saturating_sub(4)
                        / std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>()
                {
                    return Err(refusal(
                        "engine-start-failed",
                        "Invalid OS TCP6 register row count.",
                    ));
                }
                for i in 0..rows {
                    let row = &*table.table.as_ptr().add(i);
                    if row.dwOwningPid == pid {
                        result.push((
                            IpAddr::V6(Ipv6Addr::from(row.ucLocalAddr)),
                            u16::from_be(row.dwLocalPort as u16),
                        ));
                    }
                }
            }
        }
    }
    Ok(result)
}
/// One listing of the socket register. A kernel without IPv6 has no tcp6
/// file: no listeners there. Any other failure stays a failure.
#[cfg(any(target_os = "linux", test))]
fn register(folder: &std::path::Path, name: &str) -> std::io::Result<String> {
    match std::fs::read_to_string(folder.join(name)) {
        Err(error) if name == "tcp6" && error.kind() == std::io::ErrorKind::NotFound => {
            Ok(String::new())
        }
        read => read,
    }
}
#[cfg(target_os = "linux")]
fn observe(pid: u32) -> Result<Vec<(IpAddr, u16)>> {
    let mut inodes = std::collections::BTreeSet::new();
    for entry in std::fs::read_dir(format!("/proc/{pid}/fd"))? {
        let entry = entry?;
        if let Ok(target) = std::fs::read_link(entry.path()) {
            if let Some(inode) = target
                .to_str()
                .and_then(|s| s.strip_prefix("socket:["))
                .and_then(|s| s.strip_suffix(']'))
            {
                inodes.insert(inode.to_string());
            }
        }
    }
    let mut result = Vec::new();
    for (ipv6, name) in [(false, "tcp"), (true, "tcp6")] {
        let source = register(
            &std::path::Path::new("/proc")
                .join(pid.to_string())
                .join("net"),
            name,
        )?;
        for line in source.lines().skip(1) {
            let fields = line.split_whitespace().collect::<Vec<_>>();
            if fields.len() < 10 || fields[3] != "0A" || !inodes.contains(fields[9]) {
                continue;
            }
            let Some((address, port)) = fields[1].split_once(':') else {
                continue;
            };
            let Ok(port) = u16::from_str_radix(port, 16) else {
                continue;
            };
            let ip = if ipv6 {
                if address.len() != 32 {
                    continue;
                }
                let mut bytes = [0u8; 16];
                for i in 0..4 {
                    let word = u32::from_str_radix(&address[i * 8..i * 8 + 8], 16)
                        .map_err(|_| refusal("engine-start-failed", "Invalid OS IPv6 address."))?;
                    bytes[i * 4..i * 4 + 4].copy_from_slice(&word.to_ne_bytes());
                }
                IpAddr::V6(Ipv6Addr::from(bytes))
            } else {
                let word = u32::from_str_radix(address, 16)
                    .map_err(|_| refusal("engine-start-failed", "Invalid OS IPv4 address."))?;
                IpAddr::V4(Ipv4Addr::from(word.to_ne_bytes()))
            };
            result.push((ip, port));
        }
    }
    Ok(result)
}
#[cfg(not(any(windows, target_os = "linux")))]
fn observe(pid: u32) -> Result<Vec<(IpAddr, u16)>> {
    let output = Command::new("/usr/sbin/lsof")
        .args([
            "-anP",
            "-p",
            &pid.to_string(),
            "-iTCP",
            "-sTCP:LISTEN",
            "-Fn",
        ])
        .output()?;
    if !output.status.success() {
        return Err(refusal(
            "engine-start-failed",
            "The OS socket register could not observe the owned speech engine.",
        ));
    }
    let mut result = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|l| l.strip_prefix('n'))
    {
        if let Some((host, port)) = line.rsplit_once(':') {
            if let (Ok(ip), Ok(port)) = (host.trim_matches(['[', ']']).parse(), port.parse()) {
                result.push((ip, port));
            }
        }
    }
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::register;

    #[test]
    fn only_a_missing_tcp6_register_counts_as_no_listeners() {
        let net = tempfile::tempdir().unwrap();
        assert_eq!(register(net.path(), "tcp6").unwrap(), "");
        assert_eq!(
            register(net.path(), "tcp").unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        // Present but unreadable as a file: still an error, for tcp6 too.
        std::fs::create_dir(net.path().join("tcp6")).unwrap();
        assert!(register(net.path(), "tcp6").is_err());
    }
}
