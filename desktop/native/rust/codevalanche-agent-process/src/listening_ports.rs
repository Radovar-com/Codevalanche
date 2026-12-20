//! DRUM-ZI 28 Nov 2026: the ports the agent's own processes listen on.
//!
//! A dev server the agent starts with its own command (`npm run dev`) is a
//! member of the helper's kill-on-close Job, like everything the CLI starts.
//! The helper reads its Job's process list and the system's TCP listener
//! table and tells its owner which members listen where, so the Browser's
//! local-servers list can show the agent's server without a port scan of the
//! whole computer: membership comes only from the Job, never from a name.
//! The CLI itself (the helper's direct child) and the helper are left out.
use std::{
    path::Path,
    sync::{Arc, Mutex, Weak},
};

/// The frame kind the helper sends when the set changes. Sent only to an
/// owner that asked for it in the setup (`reportListeningPorts`).
pub const FRAME: u8 = 7;
/// The setup key an owner sets to receive [`FRAME`].
pub const SETUP_KEY: &str = "reportListeningPorts";
/// At most this many listeners are reported.
pub const MAX: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Listening {
    pub pid: u32,
    pub port: u16,
    pub ipv6: bool,
}

/// `[pid: u32 LE][port: u16 LE][family: 4 | 6]` per listener.
pub fn encode(listening: &[Listening]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(listening.len() * 7);
    for row in listening.iter().take(MAX) {
        bytes.extend_from_slice(&row.pid.to_le_bytes());
        bytes.extend_from_slice(&row.port.to_le_bytes());
        bytes.push(if row.ipv6 { 6 } else { 4 });
    }
    bytes
}

pub fn decode(bytes: &[u8]) -> Option<Vec<Listening>> {
    if bytes.len() % 7 != 0 || bytes.len() / 7 > MAX {
        return None;
    }
    bytes
        .chunks_exact(7)
        .map(|row| {
            let ipv6 = match row[6] {
                4 => false,
                6 => true,
                _ => return None,
            };
            Some(Listening {
                pid: u32::from_le_bytes(row[..4].try_into().ok()?),
                port: u16::from_le_bytes(row[4..6].try_into().ok()?),
                ipv6,
            })
        })
        .collect()
}

/// The listeners among `members`, other than the ones in `excluded`; sorted, one row each.
pub fn of_members(table: &[Listening], members: &[u32], excluded: &[u32]) -> Vec<Listening> {
    let mut rows: Vec<Listening> = table
        .iter()
        .copied()
        .filter(|row| members.contains(&row.pid) && !excluded.contains(&row.pid))
        .collect();
    rows.sort_unstable();
    rows.dedup();
    rows.truncate(MAX);
    rows
}

/// The helper's own Job's listeners now; `None` when it cannot be read.
pub fn own_job_listeners(root: u32) -> Option<Vec<Listening>> {
    let members = crate::turn_processes::own_job_pids()?;
    Some(of_members(&tcp_listeners()?, &members, &[std::process::id(), root]))
}

#[cfg(windows)]
fn tcp_listeners() -> Option<Vec<Listening>> {
    use windows_sys::Win32::{
        NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
            MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
        },
        Networking::WinSock::{AF_INET, AF_INET6},
    };
    let mut rows = Vec::new();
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
                let count = table.dwNumEntries as usize;
                if count > (size as usize).saturating_sub(4) / std::mem::size_of::<MIB_TCPROW_OWNER_PID>() {
                    return None;
                }
                for index in 0..count {
                    let row = &*table.table.as_ptr().add(index);
                    rows.push(Listening { pid: row.dwOwningPid, port: u16::from_be(row.dwLocalPort as u16), ipv6: false });
                }
            } else {
                let table = &*(memory.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID);
                let count = table.dwNumEntries as usize;
                if count > (size as usize).saturating_sub(4) / std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>() {
                    return None;
                }
                for index in 0..count {
                    let row = &*table.table.as_ptr().add(index);
                    rows.push(Listening { pid: row.dwOwningPid, port: u16::from_be(row.dwLocalPort as u16), ipv6: true });
                }
            }
        }
    }
    Some(rows)
}
#[cfg(not(windows))]
fn tcp_listeners() -> Option<Vec<Listening>> {
    None
}

type Shared = Arc<Mutex<Vec<Listening>>>;
static OWNERS: Mutex<Vec<(String, Weak<Mutex<Vec<Listening>>>)>> = Mutex::new(Vec::new());

fn folder_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let text = text.trim_end_matches('/');
    if cfg!(windows) { text.to_lowercase() } else { text.to_owned() }
}

/// The owner side: one agent process's listeners, readable by folder while it lives.
pub(crate) fn register(cwd: &Path) -> Shared {
    let shared = Shared::default();
    let mut owners = OWNERS.lock().unwrap_or_else(|p| p.into_inner());
    owners.retain(|(_, owner)| owner.strong_count() > 0);
    owners.push((folder_key(cwd), Arc::downgrade(&shared)));
    shared
}

/// The ports the live agent processes started in `root` (or a folder under
/// it) listen on, as their helpers last reported them.
pub fn under(root: &Path) -> Vec<Listening> {
    let root = folder_key(root);
    if root.is_empty() {
        return Vec::new();
    }
    let owners = OWNERS.lock().unwrap_or_else(|p| p.into_inner());
    let mut rows: Vec<Listening> = owners
        .iter()
        .filter(|(cwd, _)| *cwd == root || cwd.strip_prefix(&root).is_some_and(|rest| rest.starts_with('/')))
        .filter_map(|(_, owner)| owner.upgrade())
        .flat_map(|shared| shared.lock().map(|rows| rows.clone()).unwrap_or_default())
        .collect();
    rows.sort_unstable();
    rows.dedup();
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip_and_refuse_malformed_rows() {
        let rows = vec![Listening { pid: 7, port: 5173, ipv6: false }, Listening { pid: 9, port: 3000, ipv6: true }];
        assert_eq!(decode(&encode(&rows)), Some(rows));
        assert_eq!(decode(&[1, 2, 3]), None);
        assert_eq!(decode(&[0, 0, 0, 0, 0, 0, 5]), None);
    }

    #[test]
    fn only_job_members_other_than_the_helper_and_the_cli_count() {
        let table = [
            Listening { pid: 10, port: 5173, ipv6: false },
            Listening { pid: 10, port: 5173, ipv6: false },
            Listening { pid: 11, port: 9000, ipv6: false },
            Listening { pid: 12, port: 4000, ipv6: false },
            Listening { pid: 99, port: 8080, ipv6: false },
        ];
        assert_eq!(of_members(&table, &[1, 10, 11, 12], &[1, 11]), vec![table[0], table[3]]);
    }

    #[test]
    fn a_folder_reads_only_its_own_and_nested_agents() {
        let project = register(Path::new("C:\\Work\\Shop"));
        let nested = register(Path::new("c:/work/shop/web/"));
        let sibling = register(Path::new("C:\\Work\\Shopping"));
        *project.lock().unwrap() = vec![Listening { pid: 1, port: 3000, ipv6: false }];
        *nested.lock().unwrap() = vec![Listening { pid: 2, port: 5173, ipv6: false }];
        *sibling.lock().unwrap() = vec![Listening { pid: 3, port: 8000, ipv6: false }];
        let ports: Vec<u16> = under(Path::new("C:/Work/Shop")).iter().map(|row| row.port).collect();
        if cfg!(windows) {
            assert_eq!(ports, vec![3000, 5173]);
        }
        drop(nested);
        assert!(under(Path::new("C:/Work/Shop/web")).is_empty(), "a closed agent reports nothing");
    }
}
