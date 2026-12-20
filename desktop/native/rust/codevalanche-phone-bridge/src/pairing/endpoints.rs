//! The LAN endpoints a QR names. Port of `resolveLanEndpoints` in
//! `desktop/bridge/host.mjs` (opus/telefon-releu-17d @ 999a0b36ca).
//!
//! The phone tries `endpoints[0]` first ("home first, then relay", with a
//! 1.5 s `/health` budget), so the home Wi-Fi/Ethernet address must lead.
//! The listener's addresses go through here too (the one resolver).
//! Kept: IPv4, not internal, not link-local (169.254/16), not 0.0.0.0, deduplicated. Order:
//! 192.168/16, then 10/8, then 172.16/12, then anything else; virtual adapters
//! (WSL, Hyper-V, VPNs, containers, by interface name) and carrier-grade NAT
//! (100.64/10) last; ties by address text. An address seen on several
//! interfaces keeps its best rank. The same list goes into every QR, with or
//! without the relay block, so `endpoints[0]` is the home address on the relay
//! path too.
use std::net::{IpAddr, Ipv4Addr};

/// One address of one network interface (Node's `os.networkInterfaces()` row).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InterfaceAddress {
    /// The adapter's name ("Wi-Fi", "vEthernet (WSL)", ...).
    pub name: String,
    pub address: IpAddr,
    /// Node's `internal` (loopback).
    pub internal: bool,
}

/// Node's `VIRTUAL_ADAPTER` regex: `vethernet|wsl|hyper-?v|virtualbox|vbox|
/// vmware|vmnet|docker|podman|tailscale|zerotier|wireguard|utun|tun\d|tap\d|
/// npcap|loopback`, case-insensitive, anywhere in the name.
pub fn is_virtual_adapter(name: &str) -> bool {
    let name = name.to_lowercase();
    const WORDS: [&str; 15] = [
        "vethernet", "wsl", "hyper-v", "hyperv", "virtualbox", "vbox", "vmware", "vmnet", "docker", "podman", "tailscale",
        "zerotier", "wireguard", "utun", "npcap",
    ];
    WORDS.iter().any(|word| name.contains(word))
        || name.contains("loopback")
        || ["tun", "tap"].iter().any(|prefix| {
            name.match_indices(prefix).any(|(at, _)| name[at + prefix.len()..].chars().next().is_some_and(|c| c.is_ascii_digit()))
        })
}

/// `lanAddressRank`: 0 = 192.168/16, 1 = 10/8, 2 = 172.16/12, 3 = other,
/// 4 = virtual adapter or CGNAT 100.64/10.
pub fn lan_address_rank(name: &str, address: Ipv4Addr) -> u8 {
    let [a, b, ..] = address.octets();
    if is_virtual_adapter(name) || (a == 100 && (64..=127).contains(&b)) {
        4
    } else if a == 192 && b == 168 {
        0
    } else if a == 10 {
        1
    } else if a == 172 && (16..=31).contains(&b) {
        2
    } else {
        3
    }
}

/// `https://<address>:<port>` for every usable address, home first.
pub fn resolve_lan_endpoints(interfaces: &[InterfaceAddress], port: u16) -> Vec<String> {
    let mut ranked: Vec<(String, u8)> = Vec::new();
    for entry in interfaces {
        let IpAddr::V4(address) = entry.address else { continue };
        if entry.internal || address.is_link_local() || address.is_unspecified() {
            continue;
        }
        let rank = lan_address_rank(&entry.name, address);
        let text = address.to_string();
        match ranked.iter_mut().find(|(seen, _)| *seen == text) {
            Some((_, best)) => *best = (*best).min(rank),
            None => ranked.push((text, rank)),
        }
    }
    ranked.sort_by(|(a, ra), (b, rb)| ra.cmp(rb).then_with(|| a.cmp(b)));
    ranked.into_iter().map(|(address, _)| format!("https://{address}:{port}")).collect()
}
