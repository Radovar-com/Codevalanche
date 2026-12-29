//! One approved GET, one pinned connection, no redirects or response payload.
use codevalanche_ai_connections::transport::is_public_address;
use std::{
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream, ToSocketAddrs},
    sync::mpsc,
    time::{Duration, Instant},
};
use url::{Host, Position, Url};
use zeroize::{Zeroize, Zeroizing};

const HTTPS: u16 = 443;
const TOTAL: Duration = Duration::from_secs(12);
const CONNECT: Duration = Duration::from_secs(4);

fn public_name(name: &str) -> bool {
    if name.len() > 253 || !name.contains('.') {
        return false;
    }
    let valid = name.split('.').all(|label| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    });
    valid
        && ![
            "localhost",
            "local",
            "localdomain",
            "internal",
            "lan",
            "home",
            "home.arpa",
            "onion",
            "invalid",
            "test",
            "example",
        ]
        .iter()
        .any(|suffix| {
            name == *suffix || name.strip_suffix(*suffix).is_some_and(|s| s.ends_with('.'))
        })
}

fn canonical(input: &str) -> Option<Url> {
    if input.len() > 2048 || !input.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    let parsed = Url::parse(input).ok()?;
    // No implicit edits between the text a person read and the request target.
    if parsed.as_str() != input
        || parsed.scheme() != "https"
        || parsed.port_or_known_default() != Some(HTTPS)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let public = match parsed.host()? {
        Host::Domain(name) => public_name(name),
        Host::Ipv4(ip) => is_public_address(ip.into()),
        Host::Ipv6(ip) => is_public_address(ip.into()),
    };
    if !public {
        return None;
    }
    let target = &parsed[Position::BeforePath..];
    // URL parsers also accept malformed percent escapes. Do not rely on a
    // receiving server to disambiguate these or percent-encoded controls.
    for (i, _) in target.match_indices('%') {
        let octet = u8::from_str_radix(target.get(i + 1..i + 3)?, 16).ok()?;
        if octet.is_ascii_control() {
            return None;
        }
    }
    Some(parsed)
}

pub(super) fn destination(input: &str) -> Option<String> {
    canonical(input).map(|url| url.as_str().to_owned())
}

fn valid_value(secret: &[u8]) -> bool {
    (1..=4096).contains(&secret.len()) && secret.iter().all(u8::is_ascii_graphic)
}

fn pinned(answers: &[SocketAddr]) -> Option<SocketAddr> {
    if answers
        .iter()
        .any(|addr| addr.port() != HTTPS || !is_public_address(addr.ip()))
    {
        return None;
    }
    answers.first().copied()
}

fn resolve(host: Host<&str>, deadline: Instant) -> Option<SocketAddr> {
    let name = match host {
        Host::Ipv4(ip) => return pinned(&[SocketAddr::new(ip.into(), HTTPS)]),
        Host::Ipv6(ip) => return pinned(&[SocketAddr::new(ip.into(), HTTPS)]),
        // Query the absolute name, never a search-domain expansion.
        Host::Domain(name) => format!("{name}."),
    };
    let (reply, result) = mpsc::sync_channel(1);
    // A slow system resolver can outlive the deadline. It only owns a name,
    // never a value, a URL path, a socket to the destination or a retry.
    std::thread::Builder::new()
        .spawn(move || {
            let answers = (name.as_str(), HTTPS)
                .to_socket_addrs()
                .ok()
                .and_then(|addresses| pinned(&addresses.collect::<Vec<_>>()));
            let _ = reply.try_send(answers);
        })
        .ok()?;
    result
        .recv_timeout(remaining(deadline).ok()?.min(CONNECT))
        .ok()?
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| io::ErrorKind::TimedOut.into())
}

// Enforce the diminishing I/O budget during the TLS handshake as well.
struct Socket<'a> {
    tcp: TcpStream,
    deadline: Instant,
    live: &'a dyn Fn() -> bool,
}

impl<'a> Socket<'a> {
    fn open(address: SocketAddr, deadline: Instant, live: &'a dyn Fn() -> bool) -> Option<Self> {
        if !live() {
            return None;
        }
        let tcp =
            TcpStream::connect_timeout(&address, remaining(deadline).ok()?.min(CONNECT)).ok()?;
        Some(Self {
            tcp,
            deadline,
            live,
        })
    }

    fn budget(&self) -> io::Result<Duration> {
        if !(self.live)() {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        remaining(self.deadline)
    }
}

impl Read for Socket<'_> {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        self.tcp.set_read_timeout(Some(self.budget()?))?;
        self.tcp.read(data)
    }
}

impl Write for Socket<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.tcp.set_write_timeout(Some(self.budget()?))?;
        self.tcp.write(data)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.tcp.set_write_timeout(Some(self.budget()?))?;
        self.tcp.flush()
    }
}

// Read only the status line. The peer may even echo a value in the reason.
// Neither that text nor the status number is returned to the calling agent.
fn accepted(stream: &mut impl Read) -> bool {
    let mut line = Zeroizing::new([0_u8; 512]);
    for i in 0..line.len() {
        if stream.read_exact(&mut line[i..=i]).is_err() {
            return false;
        }
        if line[i] == b'\n' {
            return i >= 14
                && line[i - 1] == b'\r'
                && (&line[..9] == b"HTTP/1.1 " || &line[..9] == b"HTTP/1.0 ")
                && line[9] == b'2'
                && line[10..12].iter().all(u8::is_ascii_digit)
                && line[12] == b' '
                && !line[13..i - 1].iter().any(u8::is_ascii_control);
        }
    }
    false
}

fn exchange(
    stream: &mut (impl Read + Write),
    url: &Url,
    secret: &mut [u8],
    live: &dyn Fn() -> bool,
) -> Option<bool> {
    let target = &url[Position::BeforePath..];
    let prefix = format!(
        "GET {target} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nCache-Control: no-store\r\nAuthorization: Bearer ",
        url.host_str()?
    );
    {
        // Allocate once, before copying any sensitive bytes. Do not format,
        // encode, normalize, log or retain a second String with the value.
        let mut bytes = Zeroizing::new(Vec::with_capacity(prefix.len() + secret.len() + 4));
        bytes.extend_from_slice(prefix.as_bytes());
        bytes.extend_from_slice(secret);
        // Release the original before any network write, including a slow response.
        secret.zeroize();
        bytes.extend_from_slice(b"\r\n\r\n");
        if !live() {
            return None;
        }
        stream.write_all(&bytes).ok()?;
        stream.flush().ok()?;
    }
    Some(live() && accepted(stream) && live())
}

fn attempt(input: &str, secret: &mut [u8], live: &dyn Fn() -> bool) -> Option<bool> {
    if !valid_value(secret) || !live() {
        return None;
    }
    let url = canonical(input)?;
    let deadline = Instant::now() + TOTAL;
    let address = resolve(url.host()?, deadline)?;
    let connector = native_tls::TlsConnector::builder()
        .min_protocol_version(Some(native_tls::Protocol::Tlsv12))
        .build()
        .ok()?;
    let socket = Socket::open(address, deadline, live)?;
    // The TCP peer is numeric. Validate the server certificate for the
    // original host, with native trust and hostname verification enabled.
    let peer = url.host_str()?.trim_matches(['[', ']']);
    let mut stream = connector.connect(peer, socket).ok()?;
    exchange(&mut stream, &url, secret, live)
}

pub(super) fn send(url: &str, secret: &mut [u8], live: &dyn Fn() -> bool) -> bool {
    attempt(url, secret, live) == Some(true)
}

#[cfg(test)]
pub(super) fn send_test(
    input: &str,
    secret: &mut [u8],
    live: &dyn Fn() -> bool,
    address: SocketAddr,
) -> bool {
    if input != "https://api.example.com/check"
        || !address.ip().is_loopback()
        || !valid_value(secret)
    {
        return false;
    }
    let Some(url) = canonical(input) else {
        return false;
    };
    let Some(mut stream) = Socket::open(address, Instant::now() + TOTAL, live) else {
        return false;
    };
    exchange(&mut stream, &url, secret, live) == Some(true)
}

#[cfg(test)]
#[path = "transport_tests.rs"]
mod tests;
