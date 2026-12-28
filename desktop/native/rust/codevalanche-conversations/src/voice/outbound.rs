//! The existing speech/artifact address classes, pinned through each native hop.
use codevalanche_voice::transcription::TransportFailure;
use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, OnceLock,
    },
    time::Duration,
};

#[cfg(test)]
#[path = "outbound_tests.rs"]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AddressClass {
    Public,
    Loopback,
    Forbidden,
}
pub fn classify_outbound_address(raw: &str) -> &'static str {
    match raw.parse::<IpAddr>().ok().map(classify) {
        Some(AddressClass::Public) => "public",
        Some(AddressClass::Loopback) => "loopback",
        _ => "forbidden",
    }
}
fn classify(ip: IpAddr) -> AddressClass {
    match ip {
        IpAddr::V4(ip) => {
            if ip.is_loopback() {
                return AddressClass::Loopback;
            }
            let n = u32::from(ip);
            for (network, bits) in [
                ("0.0.0.0", 8),
                ("10.0.0.0", 8),
                ("100.64.0.0", 10),
                ("127.0.0.0", 8),
                ("168.63.129.16", 32),
                ("169.254.0.0", 16),
                ("172.16.0.0", 12),
                ("192.0.0.0", 24),
                ("192.0.2.0", 24),
                ("192.88.99.0", 24),
                ("192.168.0.0", 16),
                ("198.18.0.0", 15),
                ("198.51.100.0", 24),
                ("203.0.113.0", 24),
                ("224.0.0.0", 4),
                ("240.0.0.0", 4),
            ] {
                if n >> (32 - bits)
                    == u32::from(network.parse::<Ipv4Addr>().unwrap()) >> (32 - bits)
                {
                    return AddressClass::Forbidden;
                }
            }
            AddressClass::Public
        }
        IpAddr::V6(ip) => {
            if ip.is_loopback() {
                return AddressClass::Loopback;
            }
            let n = u128::from(ip);
            for (network, bits) in [
                ("::", 128),
                ("::1", 128),
                ("::ffff:0:0", 96),
                ("64:ff9b::", 96),
                ("64:ff9b:1::", 48),
                ("100::", 64),
                ("2001::", 23),
                ("2001:db8::", 32),
                ("2002::", 16),
                ("3fff::", 20),
                ("fc00::", 7),
                ("fe80::", 10),
                ("ff00::", 8),
            ] {
                if n >> (128 - bits)
                    == u128::from(network.parse::<Ipv6Addr>().unwrap()) >> (128 - bits)
                {
                    return AddressClass::Forbidden;
                }
            }
            if n >> 125 == u128::from("2000::".parse::<Ipv6Addr>().unwrap()) >> 125 {
                AddressClass::Public
            } else {
                AddressClass::Forbidden
            }
        }
    }
}
#[derive(Clone, Copy)]
pub enum Kind {
    Speech,
    Artifact { loopback_fixture: bool },
    Loopback,
}
pub struct CheckedResponse {
    pub response: reqwest::Response,
    _permit: tokio::sync::OwnedSemaphorePermit,
}
fn lane(kind: Kind) -> Arc<tokio::sync::Semaphore> {
    static SPEECH: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    static ARTIFACT: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    static LOOPBACK: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    if matches!(kind, Kind::Loopback) {
        return LOOPBACK
            .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(8)))
            .clone();
    }
    if matches!(kind, Kind::Speech) {
        SPEECH
            .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(2)))
            .clone()
    } else {
        ARTIFACT
            .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(2)))
            .clone()
    }
}
static WAITING: AtomicUsize = AtomicUsize::new(0);
static LOOPBACK_WAITING: AtomicUsize = AtomicUsize::new(0);
async fn permit(kind: Kind) -> Result<tokio::sync::OwnedSemaphorePermit, TransportFailure> {
    if matches!(kind, Kind::Speech) {
        return lane(kind)
            .try_acquire_owned()
            .map_err(|_| TransportFailure::Unavailable);
    }
    let waiting = if matches!(kind, Kind::Loopback) {
        &LOOPBACK_WAITING
    } else {
        &WAITING
    };
    let cap = if matches!(kind, Kind::Loopback) {
        32
    } else {
        8
    };
    waiting
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
            (n < cap).then_some(n + 1)
        })
        .map_err(|_| TransportFailure::Unavailable)?;
    struct Waiting<'a>(&'a AtomicUsize);
    impl Drop for Waiting<'_> {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::AcqRel);
        }
    }
    let guard = Waiting(waiting);
    let result = tokio::time::timeout(
        Duration::from_secs(if matches!(kind, Kind::Loopback) {
            10
        } else {
            30
        }),
        lane(kind).acquire_owned(),
    )
    .await
    .map_err(|_| TransportFailure::Unavailable)?
    .map_err(|_| TransportFailure::Unavailable);
    drop(guard);
    result
}
fn parse(raw: &str) -> Result<url::Url, TransportFailure> {
    if raw.is_empty() || raw.len() > 16 * 1024 || raw.chars().any(super::contract::js_space) {
        return Err(TransportFailure::Unavailable);
    }
    let url = url::Url::parse(raw).map_err(|_| TransportFailure::Unavailable)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none_or(|h| h.contains('%'))
        || !["http", "https"].contains(&url.scheme())
    {
        return Err(TransportFailure::Unavailable);
    }
    Ok(url)
}
async fn pinned_client(
    url: &url::Url,
    required: Option<AddressClass>,
    kind: Kind,
) -> Result<(reqwest::Client, AddressClass), TransportFailure> {
    let host = url
        .host_str()
        .ok_or(TransportFailure::Unavailable)?
        .trim_matches(['[', ']']);
    let port = url
        .port_or_known_default()
        .ok_or(TransportFailure::Unavailable)?;
    let mut addresses = tokio::time::timeout(
        Duration::from_secs(if matches!(kind, Kind::Loopback) { 2 } else { 5 }),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| TransportFailure::Unavailable)?
    .map_err(|_| TransportFailure::Unavailable)?
    .collect::<Vec<_>>();
    addresses.dedup();
    if addresses.is_empty() || addresses.len() > 64 {
        return Err(TransportFailure::Unavailable);
    }
    let observed = classify(addresses[0].ip());
    let required = required.unwrap_or(observed);
    if required == AddressClass::Forbidden
        || addresses.iter().any(|a| classify(a.ip()) != required)
        || url.scheme() == "http" && required != AddressClass::Loopback
    {
        return Err(TransportFailure::Unavailable);
    }
    if host.eq_ignore_ascii_case("localhost") {
        addresses.sort_by_key(|a| !a.is_ipv4())
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .resolve_to_addrs(host, &addresses[..1])
        .build()
        .map_err(|_| TransportFailure::Unavailable)?;
    Ok((client, required))
}
pub async fn send(
    raw: &str,
    method: reqwest::Method,
    mut headers: Vec<(String, String)>,
    body: Option<Vec<u8>>,
    kind: Kind,
    follow: bool,
) -> Result<CheckedResponse, TransportFailure> {
    let mut url = parse(raw)?;
    let mut class = match kind {
        Kind::Speech => None,
        Kind::Loopback => Some(AddressClass::Loopback),
        Kind::Artifact { loopback_fixture } => Some(if loopback_fixture {
            AddressClass::Loopback
        } else {
            AddressClass::Public
        }),
    };
    let permit = permit(kind).await?;
    for hop in 0..=5 {
        let (client, observed) = pinned_client(&url, class, kind).await?;
        class = Some(observed);
        let mut request = client
            .request(method.clone(), url.clone())
            .header("accept-encoding", "identity");
        for (name, value) in &headers {
            request = request.header(name, value)
        }
        if let Some(body) = &body {
            request = request.body(body.clone())
        }
        let response = tokio::time::timeout(
            Duration::from_secs(match kind {
                Kind::Artifact { .. } => 30,
                Kind::Speech => 90,
                Kind::Loopback => 310,
            }),
            request.send(),
        )
        .await
        .map_err(|_| TransportFailure::Unavailable)?
        .map_err(|_| TransportFailure::Unavailable)?;
        if response
            .headers()
            .get("content-encoding")
            .is_some_and(|v| v.as_bytes() != b"identity")
        {
            return Err(TransportFailure::Unavailable);
        }
        let status = response.status().as_u16();
        let location = if [301, 302, 303, 307, 308].contains(&status) {
            response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
        } else {
            None
        };
        let Some(location) = location else {
            return Ok(CheckedResponse {
                response,
                _permit: permit,
            });
        };
        let allowed = match kind {
            Kind::Speech => follow && [307, 308].contains(&status) && hop < 2,
            Kind::Artifact { .. } => follow && hop < 5,
            Kind::Loopback => false,
        };
        if !allowed {
            return Err(TransportFailure::Unavailable);
        }
        let next = parse(
            url.join(location)
                .map_err(|_| TransportFailure::Unavailable)?
                .as_str(),
        )?;
        // The recording (and the words said before it) goes only to the
        // provider the person accepted: a redirect to another origin would
        // carry the same body there, so it ends the request (Sol audit P2).
        if matches!(kind, Kind::Speech) && next.origin() != url.origin() {
            return Err(TransportFailure::Unavailable);
        }
        if next.origin() != url.origin() {
            headers.retain(|(name, _)| {
                if matches!(kind, Kind::Speech) {
                    ["accept", "accept-encoding", "content-type", "user-agent"]
                        .contains(&name.to_lowercase().as_str())
                } else {
                    [
                        "accept",
                        "accept-encoding",
                        "cache-control",
                        "if-match",
                        "if-modified-since",
                        "if-none-match",
                        "if-range",
                        "if-unmodified-since",
                        "pragma",
                        "range",
                        "user-agent",
                    ]
                    .contains(&name.to_lowercase().as_str())
                }
            });
        }
        drop(response);
        url = next;
    }
    Err(TransportFailure::Unavailable)
}
