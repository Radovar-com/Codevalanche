//! Where the listener's LAN addresses come from. Which of them a phone is told
//! to reach, and in what order, is decided in ONE place:
//! [`crate::pairing::resolve_lan_endpoints`] (host.mjs `resolveLanEndpoints`,
//! home first: 192.168, 10, 172.16, other; virtual adapters and CGNAT last).
//! That ranking needs each address's adapter name, so the system sources here
//! report it (Windows: the adapter's FriendlyName; elsewhere: the interface name).

pub use crate::pairing::{resolve_lan_endpoints, InterfaceAddress};

/// The source of interface addresses; injected so tests are not at the mercy
/// of the machine's network (host.mjs takes `networkInterfaces` the same way).
pub trait NetworkInterfaces: Send + Sync + 'static {
    fn ipv4_addresses(&self) -> Vec<InterfaceAddress>;
}

/// The machine's own interfaces.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemInterfaces;

impl NetworkInterfaces for SystemInterfaces {
    fn ipv4_addresses(&self) -> Vec<InterfaceAddress> {
        system::ipv4_addresses()
    }
}

/// A fixed list (tests).
#[derive(Debug, Default, Clone)]
pub struct FixedInterfaces(pub Vec<InterfaceAddress>);

impl NetworkInterfaces for FixedInterfaces {
    fn ipv4_addresses(&self) -> Vec<InterfaceAddress> {
        self.0.clone()
    }
}

/// The endpoints a phone is told to reach, home address first.
pub fn lan_endpoints(interfaces: &dyn NetworkInterfaces, port: u16) -> Vec<String> {
    resolve_lan_endpoints(&interfaces.ipv4_addresses(), port)
}

#[cfg(windows)]
mod system {
    use super::InterfaceAddress;
    use std::net::Ipv4Addr;
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    pub(super) fn ipv4_addresses() -> Vec<InterfaceAddress> {
        let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
        // 15 KB is Microsoft's recommended first guess; grow on overflow.
        let mut size: u32 = 15 * 1024;
        for _ in 0..4 {
            // u64 elements keep the buffer aligned for the adapter structs.
            let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
            let first = buffer.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
            // SAFETY: the buffer is `size` bytes, writable and 8-aligned.
            let status = unsafe {
                GetAdaptersAddresses(
                    u32::from(AF_INET),
                    flags,
                    std::ptr::null(),
                    first,
                    &mut size,
                )
            };
            if status == ERROR_BUFFER_OVERFLOW {
                continue;
            }
            if status != NO_ERROR {
                return Vec::new();
            }
            let mut found = Vec::new();
            let mut adapter = first.cast_const();
            // SAFETY: a linked list the call wrote into `buffer`, alive here.
            unsafe {
                while let Some(current) = adapter.as_ref() {
                    // libuv (and so Node) lists only interfaces that are up.
                    if current.OperStatus == IfOperStatusUp {
                        let internal = current.IfType == IF_TYPE_SOFTWARE_LOOPBACK;
                        let name = wide_string(current.FriendlyName);
                        let mut unicast = current.FirstUnicastAddress.cast_const();
                        while let Some(entry) = unicast.as_ref() {
                            let socket = entry.Address.lpSockaddr;
                            if !socket.is_null() && (*socket).sa_family == AF_INET {
                                let ipv4 = &*socket.cast::<SOCKADDR_IN>();
                                let octets = ipv4.sin_addr.S_un.S_addr.to_ne_bytes();
                                found.push(InterfaceAddress {
                                    name: name.clone(),
                                    address: Ipv4Addr::from(octets).into(),
                                    internal: internal || Ipv4Addr::from(octets).is_loopback(),
                                });
                            }
                            unicast = entry.Next.cast_const();
                        }
                    }
                    adapter = current.Next.cast_const();
                }
            }
            return found;
        }
        Vec::new()
    }

    /// A NUL-terminated UTF-16 string the adapter list owns ("" when absent).
    ///
    /// # Safety
    /// `text` is null or points at a NUL-terminated UTF-16 string alive here.
    unsafe fn wide_string(text: *const u16) -> String {
        if text.is_null() {
            return String::new();
        }
        let mut length = 0;
        while *text.add(length) != 0 {
            length += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(text, length))
    }
}

#[cfg(unix)]
mod system {
    use super::InterfaceAddress;
    use std::net::Ipv4Addr;

    pub(super) fn ipv4_addresses() -> Vec<InterfaceAddress> {
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        // SAFETY: getifaddrs allocates the list; freed below.
        if unsafe { libc::getifaddrs(&mut head) } != 0 {
            return Vec::new();
        }
        let mut found = Vec::new();
        let mut cursor = head;
        // SAFETY: walking the list getifaddrs returned, before freeifaddrs.
        unsafe {
            while let Some(entry) = cursor.as_ref() {
                let up = entry.ifa_flags & (libc::IFF_UP as libc::c_uint) != 0;
                let loopback = entry.ifa_flags & (libc::IFF_LOOPBACK as libc::c_uint) != 0;
                let address = entry.ifa_addr;
                if up && !address.is_null() && i32::from((*address).sa_family) == libc::AF_INET {
                    let ipv4 = &*address.cast::<libc::sockaddr_in>();
                    let octets = ipv4.sin_addr.s_addr.to_ne_bytes();
                    let name = if entry.ifa_name.is_null() {
                        String::new()
                    } else {
                        std::ffi::CStr::from_ptr(entry.ifa_name).to_string_lossy().into_owned()
                    };
                    found.push(InterfaceAddress {
                        name,
                        address: Ipv4Addr::from(octets).into(),
                        internal: loopback,
                    });
                }
                cursor = entry.ifa_next;
            }
            libc::freeifaddrs(head);
        }
        found
    }
}

#[cfg(not(any(windows, unix)))]
mod system {
    pub(super) fn ipv4_addresses() -> Vec<super::InterfaceAddress> {
        Vec::new()
    }
}
