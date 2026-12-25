//! Where the bridge listens (the project's rule: local servers on 127.0.0.1; the LAN
//! only with an identity a phone can pin).
//!
//! The shell starts the bridge only while phone access is ON; with access OFF
//! there is no listener at all. Once started, the address depends on the TLS
//! identity alone, exactly as host.mjs decides it: without a certificate there
//! is nothing for a phone to pin, so binding the LAN would publish an
//! unauthenticated plaintext port; that stays on loopback.

use std::net::{IpAddr, Ipv4Addr};

pub const LOOPBACK_HOST: &str = "127.0.0.1";
pub const LAN_HOST: &str = "0.0.0.0";

/// The default port (`DEFAULT_BRIDGE_PORT` in host.mjs and the shell).
pub const DEFAULT_BRIDGE_PORT: u16 = 7788;

/// host.mjs: `host = tlsMaterial ? "0.0.0.0" : "127.0.0.1"`.
pub fn bind_host_for(has_tls: bool) -> &'static str {
    if has_tls {
        LAN_HOST
    } else {
        LOOPBACK_HOST
    }
}

pub fn bind_address_for(has_tls: bool) -> IpAddr {
    if has_tls {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    } else {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    }
}

/// `isLoopback` in start.mjs: `localhost`, any 127.0.0.0/8 address, or the
/// IPv6 loopback `::1` (bare or in brackets; macOS answers the Studio on
/// `[::1]`). A name that merely starts with `127.` is not an address.
pub fn is_loopback_host(host: &str) -> bool {
    host == "localhost"
        || host
            .strip_prefix('[')
            .and_then(|inner| inner.strip_suffix(']'))
            .unwrap_or(host)
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// The operator launcher's rule (start.mjs, `CODEVALANCHE_BRIDGE_HOST`): an
/// explicit address is honoured, but without TLS only a loopback one; the
/// default is the LAN with TLS and loopback without.
pub fn operator_bind_host(requested: Option<&str>, has_tls: bool) -> Result<String, &'static str> {
    let host = requested
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| bind_host_for(has_tls).to_owned());
    if !has_tls && !is_loopback_host(&host) {
        return Err("bridge_lan_requires_tls");
    }
    Ok(host)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Maintainer's rule for local servers (tests/contract/n10-reguli-servere-locale.test.mts
    /// names this test): without TLS the bridge socket is on the loopback only; the
    /// network is reached only with an identity a phone can pin.
    #[test]
    fn without_tls_the_bridge_listens_only_on_this_computer() {
        let plain = bind_address_for(false);
        assert!(plain.is_loopback() && !plain.is_unspecified(), "without TLS: {plain}");
        assert!(is_loopback_host(bind_host_for(false)));
        assert!(bind_address_for(true).is_unspecified(), "with TLS the phone can reach the PC");
        assert_eq!(bind_host_for(true), LAN_HOST);
        for has_tls in [false, true] {
            assert_eq!(bind_host_for(has_tls).parse::<IpAddr>(), Ok(bind_address_for(has_tls)), "reported host = bound address");
        }
    }

    #[test]
    fn the_ipv6_loopback_is_treated_exactly_like_127_0_0_1() {
        for loopback in ["127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost"] {
            assert!(is_loopback_host(loopback), "{loopback}");
            assert_eq!(operator_bind_host(Some(loopback), false), Ok(loopback.to_owned()), "{loopback} without TLS");
        }
        for outside in ["fd00::5", "[fd00::5]", "fe80::1", "::", "[::]", "0.0.0.0", "192.168.1.20", "127.example.com", "::ffff:192.168.1.20"] {
            assert!(!is_loopback_host(outside), "{outside}");
            assert_eq!(operator_bind_host(Some(outside), false), Err("bridge_lan_requires_tls"), "{outside} without TLS");
        }
    }
}
