//! Credential-free HTTPS verification, pinned to checked public DNS answers.
use std::{
    io::Read,
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
pub trait Verification: Send + Sync {
    fn proof(&self, url: &str, expected: &str, cancelled: &AtomicBool) -> bool;
    fn deployment(&self, url: &str, cancelled: &AtomicBool) -> bool;
}
pub struct NativeVerification;
fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let b = v.octets();
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_multicast()
                && !v.is_unspecified()
                && b[0] != 0
                && b[0] < 224
                && !(b[0] == 100 && (64..=127).contains(&b[1]))
                && !(b[0] == 192 && b[1] == 0)
                && !(b[0] == 192 && b[1] == 0 && b[2] == 2)
                && !(b[0] == 198 && [18, 19, 51].contains(&b[1]))
                && !(b[0] == 203 && b[1] == 0 && b[2] == 113)
        }
        IpAddr::V6(v) => {
            let b = v.octets();
            if let Some(v) = v.to_ipv4_mapped() {
                return public(IpAddr::V4(v));
            }
            !v.is_loopback()
                && !v.is_unspecified()
                && !v.is_multicast()
                && (b[0] & 0xfe) != 0xfc
                && !(b[0] == 0xfe && (b[1] & 0xc0) == 0x80)
                && !(b[0] == 0x20 && b[1] == 1 && b[2] == 0x0d && b[3] == 0xb8)
                && b[0] & 0xe0 == 0x20
        }
    }
}
fn fetch(url: &str, proof: Option<&str>, cancelled: &AtomicBool) -> bool {
    if cancelled.load(Ordering::Acquire) {
        return false;
    }
    let started = Instant::now();
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str().map(str::to_owned) else {
        return false;
    };
    if parsed.scheme() != "https"
        || parsed.port().is_some_and(|p| p != 443)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let valid = if proof.is_some() {
        host.ends_with(".github.io")
            && host
                .trim_end_matches(".github.io")
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    } else {
        super::vercel::deployment_url(url, "preview").is_some()
    };
    if !valid {
        return false;
    }
    let (tx, rx) = mpsc::sync_channel(1);
    let lookup = host.clone();
    std::thread::spawn(move || {
        let _ = tx.send(
            (lookup.as_str(), 443)
                .to_socket_addrs()
                .map(|v| v.collect::<Vec<SocketAddr>>()),
        );
    });
    let Ok(Ok(addresses)) = rx.recv_timeout(Duration::from_secs(5)) else {
        return false;
    };
    if addresses.is_empty()
        || addresses.iter().any(|a| !public(a.ip()))
        || cancelled.load(Ordering::Acquire)
    {
        return false;
    }
    let budget = Duration::from_secs(15).saturating_sub(started.elapsed());
    if budget.is_zero() {
        return false;
    }
    let Ok(client) = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(budget)
        .connect_timeout(budget.min(Duration::from_secs(5)))
        .resolve_to_addrs(&host, &addresses[..1])
        .build()
    else {
        return false;
    };
    let Ok(mut response) = client.get(url).header("cache-control", "no-store").send() else {
        return false;
    };
    if !response.status().is_success() || cancelled.load(Ordering::Acquire) {
        return false;
    }
    if let Some(proof) = proof {
        if response.content_length().is_some_and(|n| n > 1024) {
            return false;
        }
        let mut bytes = vec![];
        if response
            .by_ref()
            .take(1025)
            .read_to_end(&mut bytes)
            .is_err()
            || bytes.len() > 1024
        {
            return false;
        }
        return !cancelled.load(Ordering::Acquire)
            && String::from_utf8_lossy(&bytes).trim() == proof;
    }
    true
}
impl Verification for NativeVerification {
    fn proof(&self, url: &str, expected: &str, cancelled: &AtomicBool) -> bool {
        fetch(url, Some(expected), cancelled)
    }
    fn deployment(&self, url: &str, cancelled: &AtomicBool) -> bool {
        fetch(url, None, cancelled)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn non_public_addresses_are_never_pinned() {
        assert!(
            std::env::var_os("CARGO_TARGET_DIR").is_some(),
            "Set CARGO_TARGET_DIR to the approved external target before running native tests"
        );
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "100.64.0.1",
            "169.254.2.3",
            "192.168.0.1",
            "198.18.1.1",
            "224.1.1.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "fe80::1",
            "2001:db8::1",
        ] {
            assert!(!public(ip.parse().unwrap()), "{ip}")
        }
        assert!(public("8.8.8.8".parse().unwrap()));
    }
}
