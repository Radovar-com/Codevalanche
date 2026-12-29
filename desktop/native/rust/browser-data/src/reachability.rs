use crate::{BrowserAnswer, PortProcess, data::js_len};
use serde::{Deserialize, Serialize};
use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::Path,
    time::Duration,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReachabilityTarget {
    pub origin: String,
    pub hosts: Vec<String>,
    pub port: u16,
}
/// Admit only literal loopback spellings before WHATWG normalization. In
/// particular URL aliases, credentials, DNS names and IPv4-mapped IPv6 fail.
pub fn parse_reachability_target(value: &str) -> Option<ReachabilityTarget> {
    if js_len(value) > 4096 || value.chars().any(|c| c <= '\u{20}' || c == '\u{7f}') {
        return None;
    }
    let (scheme, rest) = value.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    let (host, port_text) = if let Some(tail) = authority.strip_prefix("[::1]") {
        ("[::1]", tail)
    } else {
        let (h, p) = authority
            .split_once(':')
            .map(|(h, p)| (h, Some(p)))
            .unwrap_or((authority, None));
        if !h.eq_ignore_ascii_case("localhost") && h != "127.0.0.1" {
            return None;
        }
        (
            h,
            if p.is_some() {
                &authority[h.len()..]
            } else {
                ""
            },
        )
    };
    if !port_text.is_empty() {
        let p = port_text.strip_prefix(':')?;
        if p.is_empty() || p.len() > 5 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    let parsed = url::Url::parse(value).ok()?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || !parsed.host_str()?.eq_ignore_ascii_case(host)
    {
        return None;
    }
    let port = parsed.port_or_known_default()?;
    if port == 0 {
        return None;
    }
    let hosts = if host.eq_ignore_ascii_case("localhost") {
        vec!["127.0.0.1".into(), "::1".into()]
    } else if host == "[::1]" {
        vec!["::1".into()]
    } else {
        vec!["127.0.0.1".into()]
    };
    Some(ReachabilityTarget {
        origin: parsed.origin().ascii_serialization(),
        hosts,
        port,
    })
}
/// Explicit refusal is false; a timeout or unexpected local failure is unknown.
pub fn classify_probe_error(error: &io::Error) -> Option<bool> {
    if error.kind() == io::ErrorKind::ConnectionRefused {
        Some(false)
    } else {
        None
    }
}
pub fn combine_reachability(answers: &[Option<bool>]) -> Option<bool> {
    if answers.contains(&Some(true)) {
        Some(true)
    } else if answers.iter().all(|v| *v == Some(false)) {
        Some(false)
    } else {
        None
    }
}
pub fn probe_loopback_port(port: u16, timeout: Duration, ipv6: bool) -> Option<bool> {
    let address = SocketAddr::new(
        if ipv6 {
            IpAddr::V6(Ipv6Addr::LOCALHOST)
        } else {
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        },
        port,
    );
    let domain = if ipv6 {
        socket2::Domain::IPV6
    } else {
        socket2::Domain::IPV4
    };
    let socket =
        match socket2::Socket::new(domain, socket2::Type::STREAM, Some(socket2::Protocol::TCP)) {
            Ok(s) => s,
            Err(_) => return None,
        };
    configure_loopback_fast_fail(&socket);
    match socket.connect_timeout(&address.into(), timeout) {
        Ok(()) => Some(true),
        Err(e) => classify_probe_error(&e),
    }
}
pub fn read_reachability(value: &str) -> Option<(ReachabilityTarget, Option<bool>)> {
    let target = parse_reachability_target(value)?;
    let answers = std::thread::scope(|scope| {
        let handles = target
            .hosts
            .iter()
            .map(|h| {
                scope.spawn(move || {
                    probe_loopback_port(target.port, Duration::from_millis(400), h == "::1")
                })
            })
            .collect::<Vec<_>>();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or(None))
            .collect::<Vec<_>>()
    });
    let reachable = combine_reachability(&answers);
    Some((target, reachable))
}

#[derive(Serialize)]
pub struct ReachabilityObservation {
    pub ok: bool,
    pub origin: String,
    pub reachable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process: Option<PortProcess>,
}

#[derive(Serialize)]
pub enum ReachabilityError {
    #[serde(rename = "local_browser_url_invalid")]
    InvalidUrl,
    #[serde(rename = "local_browser_reachability_unavailable")]
    Unavailable,
}

#[derive(Serialize)]
pub struct ReachabilityRefusal {
    pub ok: bool,
    pub error: ReachabilityError,
}

/// Only TCP is attempted: no URL path, HTTP request, TLS bytes or DNS lookup.
pub fn reachability_route(
    _data_dir: &Path,
    method: &str,
    query: &[(String, String)],
    _body: &[u8],
) -> BrowserAnswer {
    if method == "OPTIONS" {
        return BrowserAnswer::options("GET, HEAD, OPTIONS");
    }
    if method == "HEAD" {
        let mut a = reachability_route(_data_dir, "GET", query, _body);
        a.body.clear();
        return a;
    }
    if method != "GET" {
        return BrowserAnswer::method_not_allowed();
    }
    let urls = query
        .iter()
        .filter(|(k, _)| k == "url")
        .map(|(_, v)| v)
        .collect::<Vec<_>>();
    let observation = if urls.len() == 1 {
        read_reachability(urls[0])
    } else {
        None
    };
    let mut answer = match observation {
        None => BrowserAnswer::serialized(
            400,
            &ReachabilityRefusal {
                ok: false,
                error: ReachabilityError::InvalidUrl,
            },
        ),
        Some((_, None)) => BrowserAnswer::serialized(
            503,
            &ReachabilityRefusal {
                ok: false,
                error: ReachabilityError::Unavailable,
            },
        ),
        Some((target, Some(reachable))) => BrowserAnswer::serialized(
            200,
            &ReachabilityObservation {
                ok: true,
                origin: target.origin,
                reachable,
                // Which program holds the port, when exactly one does.
                process: reachable.then(|| crate::port_process(target.port)).flatten(),
            },
        ),
    };
    answer
        .headers
        .insert(0, ("cache-control".into(), "no-store".into()));
    answer
}

#[cfg(not(windows))]
fn configure_loopback_fast_fail(_socket: &socket2::Socket) {}
#[cfg(windows)]
fn configure_loopback_fast_fail(socket: &socket2::Socket) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{
        SIO_TCP_INITIAL_RTO, TCP_INITIAL_RTO_DEFAULT_RTT, TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS,
        TCP_INITIAL_RTO_PARAMETERS, WSAIoctl,
    };
    let options = TCP_INITIAL_RTO_PARAMETERS {
        Rtt: TCP_INITIAL_RTO_DEFAULT_RTT as u16,
        MaxSynRetransmissions: TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS as u8,
    };
    let mut bytes = 0;
    // Like libuv's loopback connector: older Windows may reject this optional
    // ioctl, in which case the ordinary bounded probe remains available.
    unsafe {
        WSAIoctl(
            socket.as_raw_socket() as _,
            SIO_TCP_INITIAL_RTO,
            (&options as *const TCP_INITIAL_RTO_PARAMETERS).cast(),
            std::mem::size_of_val(&options) as u32,
            std::ptr::null_mut(),
            0,
            &mut bytes,
            std::ptr::null_mut(),
            None,
        );
    }
}
